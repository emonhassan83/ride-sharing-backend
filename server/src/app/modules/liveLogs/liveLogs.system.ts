import { promises as fs } from 'fs';
import os from 'os';
import mongoose from 'mongoose';
import { getRedisClient } from '../../config/redis.config';
import { analyse, downsample, samplesSince } from './liveLogs.analysis';
import {
  getLatestSample,
  getPerCoreUsage,
  getSamples,
  HISTORY_MINUTES,
  isMonitorRunning,
  readMemory,
  SAMPLE_INTERVAL_MS,
} from './liveLogs.monitor';

// VPS resource usage for the admin dashboard. Inside Docker, os.* reports the
// host kernel (the whole VPS); the `container` block reads the cgroup limits so
// the container's own memory use is visible too.

const MB = 1024 * 1024;
const GB = 1024 * MB;
const CPU_SAMPLE_MS = 500;
const DISK_PATH = process.env.SYSTEM_DISK_PATH || '/';

const round1 = (value: number) => Math.round(value * 10) / 10;
const pct = (part: number, total: number) => (total > 0 ? round1((part / total) * 100) : 0);
const toMB = (bytes: number) => round1(bytes / MB);
const toGB = (bytes: number) => round1(bytes / GB);

const cpuTimes = () =>
  os.cpus().reduce(
    (acc, cpu) => {
      const { user, nice, sys, idle, irq } = cpu.times;
      acc.idle += idle;
      acc.total += user + nice + sys + idle + irq;
      return acc;
    },
    { idle: 0, total: 0 },
  );

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Two snapshots of the kernel's CPU counters, CPU_SAMPLE_MS apart.
const sampleCpuUsage = async () => {
  const start = cpuTimes();
  await sleep(CPU_SAMPLE_MS);
  const end = cpuTimes();
  const total = end.total - start.total;
  const idle = end.idle - start.idle;
  return total > 0 ? round1(((total - idle) / total) * 100) : 0;
};

const getDisk = async () => {
  try {
    const s = await fs.statfs(DISK_PATH);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    const used = total - s.bfree * s.bsize;
    return {
      path: DISK_PATH,
      totalGB: toGB(total),
      usedGB: toGB(used),
      freeGB: toGB(free),
      usagePercent: pct(used, used + free), // same formula as `df`
    };
  } catch {
    return null;
  }
};

const readCgroupNumber = async (file: string) => {
  try {
    const raw = (await fs.readFile(file, 'utf8')).trim();
    const value = Number(raw);
    return raw === 'max' || !Number.isFinite(value) ? null : value;
  } catch {
    return null;
  }
};

// cgroup v2 (current Docker default). Returns null outside a container.
const getContainerMemory = async () => {
  const used = await readCgroupNumber('/sys/fs/cgroup/memory.current');
  if (used === null) return null;
  const limit = await readCgroupNumber('/sys/fs/cgroup/memory.max');
  return {
    usedMB: toMB(used),
    limitMB: limit === null ? null : toMB(limit),
    usagePercent: limit === null ? null : pct(used, limit),
  };
};

const MONGO_STATES: Record<number, string> = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

const getRedisStatus = () => {
  try {
    return getRedisClient().status;
  } catch {
    return 'not-initialized';
  }
};

export const getSystemStats = async () => {
  const latest = getLatestSample();
  // Before the monitor's first sample (or if it is off), measure directly.
  const [cpuUsage, disk, containerMemory, memory] = await Promise.all([
    latest ? Promise.resolve(latest.cpu) : sampleCpuUsage(),
    getDisk(),
    getContainerMemory(),
    readMemory(),
  ]);

  const cpus = os.cpus();
  const usedMem = memory.total - memory.available;
  const proc = process.memoryUsage();
  const services = {
    mongo: MONGO_STATES[mongoose.connection.readyState] || 'unknown',
    redis: getRedisStatus(),
  };
  const now = Date.now();

  return {
    cpu: {
      cores: cpus.length,
      model: cpus[0]?.model?.trim() || null,
      usagePercent: cpuUsage,
      /** This Node process, % of all cores. */
      processPercent: latest?.cpuProcess ?? null,
      /** Container, % of its cgroup CPU limit. */
      containerPercent: latest?.cpuContainer ?? null,
      perCore: getPerCoreUsage(),
      loadAverage: os.loadavg().map(round1), // 1, 5, 15 minutes (0 on Windows)
    },
    memory: {
      totalMB: toMB(memory.total),
      usedMB: toMB(usedMem),
      freeMB: toMB(memory.available),
      availableMB: toMB(memory.available),
      cachedMB: memory.cached === null ? null : toMB(memory.cached),
      usagePercent: pct(usedMem, memory.total),
      swap:
        memory.swapTotal > 0
          ? {
              totalMB: toMB(memory.swapTotal),
              usedMB: toMB(memory.swapUsed),
              usagePercent: pct(memory.swapUsed, memory.swapTotal),
            }
          : null,
    },
    container: containerMemory ? { memory: containerMemory } : null,
    process: {
      pid: process.pid,
      rssMB: toMB(proc.rss),
      heapUsedMB: toMB(proc.heapUsed),
      heapTotalMB: toMB(proc.heapTotal),
      externalMB: toMB(proc.external),
      uptimeSec: Math.round(process.uptime()),
    },
    eventLoop: latest
      ? {
          delayP99Ms: latest.loopDelayP99Ms,
          delayMaxMs: latest.loopDelayMaxMs,
          utilizationPercent: latest.loopUtilization,
        }
      : null,
    network: latest && latest.netRxKBps !== null ? { rxKBps: latest.netRxKBps, txKBps: latest.netTxKBps } : null,
    sockets: latest?.sockets ?? null,
    requests: latest
      ? {
          perSecond: latest.reqPerSec,
          errors5xx: latest.errors5xx,
          latencyP95Ms: latest.latencyP95Ms,
        }
      : null,
    disk,
    uptime: {
      systemSec: Math.round(os.uptime()),
      processSec: Math.round(process.uptime()),
    },
    host: {
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      nodeVersion: process.version,
    },
    services,
    /** The latest monitor sample, for clients that append it to a chart. */
    sample: latest,
    analysis: analyse(getSamples(), now, {
      disk: disk ? { usagePercent: disk.usagePercent } : null,
      containerMemoryPercent: containerMemory?.usagePercent ?? null,
      cores: cpus.length,
      services,
    }),
    monitor: {
      running: isMonitorRunning(),
      intervalMs: SAMPLE_INTERVAL_MS,
      historyMinutes: HISTORY_MINUTES,
    },
    generatedAt: new Date(now).toISOString(),
  };
};

/** Samples from the last `minutes`, averaged down to at most `maxPoints`. */
export const getSystemHistory = (minutes: number, maxPoints: number) => {
  const window = Math.min(Math.max(minutes, 1), HISTORY_MINUTES);
  const points = Math.min(Math.max(maxPoints, 10), 1000);
  const inWindow = samplesSince(getSamples(), Date.now(), window);
  return {
    minutes: window,
    intervalMs: SAMPLE_INTERVAL_MS,
    totalSamples: inWindow.length,
    samples: downsample(inWindow, points),
    generatedAt: new Date().toISOString(),
  };
};
