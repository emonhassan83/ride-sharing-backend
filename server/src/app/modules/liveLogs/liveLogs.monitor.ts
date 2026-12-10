import { promises as fs } from 'fs';
import os from 'os';
import { monitorEventLoopDelay, performance } from 'perf_hooks';
import type { EventLoopUtilization } from 'perf_hooks';
import { percentile, TSystemSample } from './liveLogs.analysis';

// In-process resource monitor. One sample every SAMPLE_INTERVAL_MS, kept for
// HISTORY_MINUTES in memory (about 720 small objects), so the admin dashboard
// can show trends from before it was opened. History restarts with the process.

export const SAMPLE_INTERVAL_MS = 5_000;
export const HISTORY_MINUTES = 60;
const MAX_SAMPLES = Math.ceil((HISTORY_MINUTES * 60_000) / SAMPLE_INTERVAL_MS);
/** Bounded latency reservoir per interval, so a request flood cannot grow memory. */
const MAX_LATENCIES = 2_000;

const MB = 1024 * 1024;
const round1 = (value: number) => Math.round(value * 10) / 10;
const pct = (part: number, total: number) => (total > 0 ? round1((part / total) * 100) : 0);
const clampPct = (value: number) => Math.min(100, Math.max(0, round1(value)));

const samples: TSystemSample[] = [];
let timer: NodeJS.Timeout | null = null;
let ticking = false;

// ---------- request metrics (fed by requestLogger) ----------

let reqCount = 0;
let err5xx = 0;
let latencies: number[] = [];

/** Called once per finished HTTP request. Cheap: two increments and a push. */
export const recordRequestMetric = (statusCode: number, durationMs: number): void => {
  reqCount += 1;
  if (statusCode >= 500) err5xx += 1;
  if (latencies.length < MAX_LATENCIES) latencies.push(durationMs);
  else latencies[Math.floor(Math.random() * MAX_LATENCIES)] = durationMs;
};

// ---------- CPU ----------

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

const perCoreTimes = () =>
  os.cpus().map((cpu) => {
    const { user, nice, sys, idle, irq } = cpu.times;
    return { idle, total: user + nice + sys + idle + irq };
  });

const readFileSafe = async (file: string) => {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
};

/** cgroup v2 CPU time (µs) and the number of CPUs the container may use. */
const readContainerCpu = async () => {
  const stat = await readFileSafe('/sys/fs/cgroup/cpu.stat');
  const usage = stat?.match(/^usage_usec\s+(\d+)/m);
  if (!usage) return null;
  const max = (await readFileSafe('/sys/fs/cgroup/cpu.max'))?.trim().split(/\s+/);
  const quota = max && max[0] !== 'max' ? Number(max[0]) : NaN;
  const period = max ? Number(max[1]) : NaN;
  const limitCpus = quota > 0 && period > 0 ? quota / period : os.cpus().length;
  return { usageUsec: Number(usage[1]), limitCpus };
};

// ---------- memory ----------

/**
 * Linux: MemAvailable (excludes reclaimable page cache) and swap from
 * /proc/meminfo. Elsewhere: Node's free memory and no swap figure.
 */
export const readMemory = async () => {
  const total = os.totalmem();
  const meminfo = await readFileSafe('/proc/meminfo');
  if (meminfo) {
    const kb = (name: string) => {
      const m = meminfo.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'));
      return m ? Number(m[1]) * 1024 : null;
    };
    const memTotal = kb('MemTotal') ?? total;
    const available = kb('MemAvailable') ?? os.freemem();
    const swapTotal = kb('SwapTotal') ?? 0;
    const swapFree = kb('SwapFree') ?? 0;
    return {
      total: memTotal,
      available,
      cached: (kb('Cached') ?? 0) + (kb('Buffers') ?? 0),
      swapTotal,
      swapUsed: swapTotal - swapFree,
    };
  }
  return { total, available: os.freemem(), cached: null, swapTotal: 0, swapUsed: 0 };
};

// ---------- network ----------

/** Total bytes received/sent on all non-loopback interfaces (Linux only). */
const readNetBytes = async () => {
  const raw = await readFileSafe('/proc/net/dev');
  if (!raw) return null;
  let rx = 0;
  let tx = 0;
  for (const line of raw.split('\n').slice(2)) {
    const [name, rest] = line.split(':');
    if (!rest || name.trim() === 'lo') continue;
    const fields = rest.trim().split(/\s+/).map(Number);
    rx += fields[0] || 0;
    tx += fields[8] || 0;
  }
  return { rx, tx };
};

// ---------- sockets ----------

const socketCount = (): number | null => {
  const io = (global as { socketio?: { engine?: { clientsCount?: number } } }).socketio;
  const count = io?.engine?.clientsCount;
  return typeof count === 'number' ? count : null;
};

// ---------- sampler ----------

type TPrev = {
  at: number;
  cpu: { idle: number; total: number };
  cores: { idle: number; total: number }[];
  proc: NodeJS.CpuUsage;
  elu: EventLoopUtilization;
  container: { usageUsec: number; limitCpus: number } | null;
  net: { rx: number; tx: number } | null;
};

let prev: TPrev | null = null;
let loopDelay: ReturnType<typeof monitorEventLoopDelay> | null = null;
/** Per-core usage from the latest interval. */
let lastPerCore: number[] = [];

const snapshot = async (): Promise<TPrev> => ({
  at: Date.now(),
  cpu: cpuTimes(),
  cores: perCoreTimes(),
  proc: process.cpuUsage(),
  elu: performance.eventLoopUtilization(),
  container: await readContainerCpu(),
  net: await readNetBytes(),
});

const tick = async () => {
  if (ticking || !prev) return;
  ticking = true;
  try {
    const now = await snapshot();
    const elapsedMs = now.at - prev.at;
    if (elapsedMs <= 0) return;
    const cores = now.cores.length || 1;

    const cpuTotal = now.cpu.total - prev.cpu.total;
    const cpuIdle = now.cpu.idle - prev.cpu.idle;
    const cpu = cpuTotal > 0 ? clampPct(((cpuTotal - cpuIdle) / cpuTotal) * 100) : 0;

    lastPerCore = now.cores.map((c, i) => {
      const p = prev?.cores[i];
      if (!p) return 0;
      const total = c.total - p.total;
      return total > 0 ? clampPct(((total - (c.idle - p.idle)) / total) * 100) : 0;
    });

    const procUsec = now.proc.user - prev.proc.user + (now.proc.system - prev.proc.system);
    const cpuProcess = clampPct((procUsec / 1000 / (elapsedMs * cores)) * 100);

    const cpuContainer =
      now.container && prev.container
        ? clampPct(
            ((now.container.usageUsec - prev.container.usageUsec) / 1000 /
              (elapsedMs * now.container.limitCpus)) *
              100,
          )
        : null;

    const elu = performance.eventLoopUtilization(now.elu, prev.elu);

    const memory = await readMemory();
    const used = memory.total - memory.available;
    const proc = process.memoryUsage();

    const netSeconds = elapsedMs / 1000;
    const net =
      now.net && prev.net
        ? {
            rx: round1(Math.max(0, now.net.rx - prev.net.rx) / 1024 / netSeconds),
            tx: round1(Math.max(0, now.net.tx - prev.net.tx) / 1024 / netSeconds),
          }
        : null;

    const delay = loopDelay;
    const sample: TSystemSample = {
      ts: now.at,
      cpu,
      cpuProcess,
      cpuContainer,
      mem: pct(used, memory.total),
      memUsedMB: round1(used / MB),
      swap: memory.swapTotal > 0 ? pct(memory.swapUsed, memory.swapTotal) : null,
      rssMB: round1(proc.rss / MB),
      heapUsedMB: round1(proc.heapUsed / MB),
      loopDelayP99Ms: delay ? round1(delay.percentile(99) / 1e6) : 0,
      loopDelayMaxMs: delay ? round1(delay.max / 1e6) : 0,
      loopUtilization: clampPct(elu.utilization * 100),
      sockets: socketCount(),
      netRxKBps: net?.rx ?? null,
      netTxKBps: net?.tx ?? null,
      reqPerSec: round1(reqCount / (elapsedMs / 1000)),
      errors5xx: err5xx,
      latencyP95Ms: latencies.length ? round1(percentile(latencies, 95)) : null,
      load1: round1(os.loadavg()[0]),
    };

    delay?.reset();
    reqCount = 0;
    err5xx = 0;
    latencies = [];
    prev = now;

    samples.push(sample);
    if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
  } catch {
    // Monitoring must never affect the server.
  } finally {
    ticking = false;
  }
};

/** Starts sampling (idempotent). Call once the server is listening. */
export const startSystemMonitor = (): void => {
  if (timer) return;
  loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  void snapshot().then((first) => {
    prev = first;
  });
  timer = setInterval(() => void tick(), SAMPLE_INTERVAL_MS);
  timer.unref();
};

export const stopSystemMonitor = (): void => {
  if (timer) clearInterval(timer);
  timer = null;
  loopDelay?.disable();
  loopDelay = null;
  prev = null;
  samples.length = 0;
};

export const isMonitorRunning = () => timer !== null;
export const getSamples = (): TSystemSample[] => samples;
export const getLatestSample = (): TSystemSample | null => samples[samples.length - 1] ?? null;
export const getPerCoreUsage = (): number[] => lastPerCore;
