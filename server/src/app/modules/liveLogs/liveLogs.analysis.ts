// Pure analysis of the system monitor's samples (no I/O, unit tested).
// Thresholds look at sustained averages, not single readings, so one busy
// second never raises an alert.

export type TSystemSample = {
  /** Epoch milliseconds. */
  ts: number;
  /** Whole-machine CPU, % of all cores. */
  cpu: number;
  /** This Node process's CPU, % of all cores. */
  cpuProcess: number;
  /** Container CPU, % of its cgroup limit (null outside a container). */
  cpuContainer: number | null;
  /** Machine RAM in use (excludes reclaimable cache on Linux), %. */
  mem: number;
  memUsedMB: number;
  /** Swap in use, % (null when the machine has no swap). */
  swap: number | null;
  rssMB: number;
  heapUsedMB: number;
  /** Event loop delay over the interval, milliseconds. */
  loopDelayP99Ms: number;
  loopDelayMaxMs: number;
  /** Share of time the event loop was busy, %. */
  loopUtilization: number;
  /** Connected Socket.io clients (null before Socket.io starts). */
  sockets: number | null;
  /** Network throughput, KB/s (null where /proc/net/dev is unavailable). */
  netRxKBps: number | null;
  netTxKBps: number | null;
  /** HTTP requests per second finished in the interval. */
  reqPerSec: number;
  /** 5xx responses in the interval. */
  errors5xx: number;
  /** p95 response time in the interval, ms (null with no requests). */
  latencyP95Ms: number | null;
  load1: number;
};

export type TMetricKey =
  | 'cpu'
  | 'cpuProcess'
  | 'mem'
  | 'rssMB'
  | 'heapUsedMB'
  | 'loopDelayP99Ms'
  | 'loopUtilization'
  | 'sockets'
  | 'reqPerSec'
  | 'latencyP95Ms';

export const ANALYSED_METRICS: TMetricKey[] = [
  'cpu',
  'cpuProcess',
  'mem',
  'rssMB',
  'heapUsedMB',
  'loopDelayP99Ms',
  'loopUtilization',
  'sockets',
  'reqPerSec',
  'latencyP95Ms',
];

export type TMetricSummary = {
  min: number;
  avg: number;
  p95: number;
  max: number;
  /** When the maximum was seen (ISO). */
  maxAt: string;
  samples: number;
};

export type TTrend = {
  /** Change per minute (units of the metric) from a least-squares fit. */
  perMinute: number;
  /** Fit quality 0..1; near 1 means a steady climb or fall, not noise. */
  r2: number;
  direction: 'rising' | 'falling' | 'stable';
};

export type TAlertSeverity = 'warning' | 'critical';

export type TAlert = {
  id: string;
  severity: TAlertSeverity;
  metric: string;
  message: string;
  value: number | string;
  threshold?: number;
};

export type TPointInTime = {
  disk: { usagePercent: number } | null;
  containerMemoryPercent: number | null;
  cores: number;
  services: { mongo: string; redis: string };
};

export const WINDOWS = { '5m': 5, '15m': 15, '1h': 60 } as const;
export type TWindowKey = keyof typeof WINDOWS;

const MINUTE = 60_000;
const round = (value: number, digits = 1) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

/** Nearest-rank percentile of an unsorted list (`p` in 0..100). */
export const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1];
};

export const samplesSince = (samples: TSystemSample[], now: number, minutes: number) =>
  samples.filter((s) => s.ts > now - minutes * MINUTE);

const valuesOf = (samples: TSystemSample[], key: TMetricKey) =>
  samples
    .map((s) => ({ ts: s.ts, v: s[key] }))
    .filter((p): p is { ts: number; v: number } => typeof p.v === 'number' && Number.isFinite(p.v));

export const summarize = (samples: TSystemSample[], key: TMetricKey): TMetricSummary | null => {
  const points = valuesOf(samples, key);
  if (points.length === 0) return null;
  let maxPoint = points[0];
  let min = points[0].v;
  let sum = 0;
  for (const p of points) {
    sum += p.v;
    if (p.v < min) min = p.v;
    if (p.v > maxPoint.v) maxPoint = p;
  }
  return {
    min: round(min),
    avg: round(sum / points.length),
    p95: round(percentile(points.map((p) => p.v), 95)),
    max: round(maxPoint.v),
    maxAt: new Date(maxPoint.ts).toISOString(),
    samples: points.length,
  };
};

/** Least-squares slope (per minute) and r² of a metric over the given samples. */
export const trend = (
  samples: TSystemSample[],
  key: TMetricKey,
  stableBelowPerMinute: number,
): TTrend | null => {
  const points = valuesOf(samples, key);
  if (points.length < 3) return null;
  const t0 = points[0].ts;
  const xs = points.map((p) => (p.ts - t0) / MINUTE);
  const ys = points.map((p) => p.v);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const r2 = syy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  const direction =
    Math.abs(slope) < stableBelowPerMinute || r2 < 0.3 ? 'stable' : slope > 0 ? 'rising' : 'falling';
  return { perMinute: round(slope, 2), r2: round(r2, 2), direction };
};

const level = (value: number, warning: number, critical: number): TAlertSeverity | null =>
  value >= critical ? 'critical' : value >= warning ? 'warning' : null;

/** Minutes of data the samples cover. */
const spanMinutes = (samples: TSystemSample[]) =>
  samples.length < 2 ? 0 : (samples[samples.length - 1].ts - samples[0].ts) / MINUTE;

export const THRESHOLDS = {
  cpu: { warning: 75, critical: 90 },
  mem: { warning: 85, critical: 95 },
  containerMem: { warning: 85, critical: 95 },
  swap: { warning: 20, critical: 50 },
  disk: { warning: 85, critical: 95 },
  loopDelayP99Ms: { warning: 50, critical: 200 },
  loopUtilization: { warning: 70, critical: 90 },
  errorRate: { warning: 1, critical: 5 },
  latencyP95Ms: { warning: 1000, critical: 3000 },
  /** Load average per core. */
  loadPerCore: { warning: 1.5, critical: 3 },
  /** Heap growth that counts as a leak suspicion, MB per minute. */
  heapLeakMBPerMinute: 0.5,
};

export const analyse = (samples: TSystemSample[], now: number, point: TPointInTime) => {
  const windows = Object.fromEntries(
    (Object.keys(WINDOWS) as TWindowKey[]).map((w) => {
      const inWindow = samplesSince(samples, now, WINDOWS[w]);
      return [
        w,
        Object.fromEntries(ANALYSED_METRICS.map((key) => [key, summarize(inWindow, key)])),
      ];
    }),
  ) as Record<TWindowKey, Record<TMetricKey, TMetricSummary | null>>;

  const last15 = samplesSince(samples, now, 15);
  const last60 = samplesSince(samples, now, 60);
  const trends = {
    cpu: trend(last15, 'cpu', 0.5),
    mem: trend(last15, 'mem', 0.1),
    rssMB: trend(last60, 'rssMB', 0.2),
    heapUsedMB: trend(last60, 'heapUsedMB', 0.2),
    sockets: trend(last15, 'sockets', 0.2),
    reqPerSec: trend(last15, 'reqPerSec', 0.05),
  };

  const alerts: TAlert[] = [];
  const push = (
    id: string,
    metric: string,
    value: number,
    t: { warning: number; critical: number },
    message: string,
  ) => {
    const severity = level(value, t.warning, t.critical);
    if (severity) {
      alerts.push({
        id,
        severity,
        metric,
        message,
        value: round(value),
        threshold: severity === 'critical' ? t.critical : t.warning,
      });
    }
  };

  const latest = samples[samples.length - 1];
  const w5 = windows['5m'];
  // Sustained values; fall back to the latest reading right after a restart.
  const sustained = (key: TMetricKey) => w5[key]?.avg ?? (latest ? (latest[key] as number | null) : null);

  const cpu5 = sustained('cpu');
  if (cpu5 !== null) push('cpu-high', 'cpu', cpu5, THRESHOLDS.cpu, `CPU averaged ${round(cpu5)}% over the last 5 minutes`);

  if (latest) {
    push('mem-high', 'mem', latest.mem, THRESHOLDS.mem, `RAM is ${round(latest.mem)}% used`);
    if (latest.swap !== null) {
      push('swap-high', 'swap', latest.swap, THRESHOLDS.swap, `Swap is ${round(latest.swap)}% used: the machine is short of RAM`);
    }
  }
  if (point.containerMemoryPercent !== null) {
    push(
      'container-mem-high',
      'containerMem',
      point.containerMemoryPercent,
      THRESHOLDS.containerMem,
      `Container uses ${round(point.containerMemoryPercent)}% of its memory limit; it will be killed at 100%`,
    );
  }
  if (point.disk) {
    push('disk-high', 'disk', point.disk.usagePercent, THRESHOLDS.disk, `Disk is ${round(point.disk.usagePercent)}% full`);
  }

  const delay5 = w5.loopDelayP99Ms?.avg ?? null;
  if (delay5 !== null) {
    push(
      'loop-delay',
      'loopDelayP99Ms',
      delay5,
      THRESHOLDS.loopDelayP99Ms,
      `Event loop p99 delay averaged ${round(delay5)} ms: requests and socket events are waiting`,
    );
  }
  const elu5 = w5.loopUtilization?.avg ?? null;
  if (elu5 !== null) {
    push(
      'loop-busy',
      'loopUtilization',
      elu5,
      THRESHOLDS.loopUtilization,
      `The Node.js main thread was busy ${round(elu5)}% of the time (it uses one core, whatever the machine has)`,
    );
  }

  const last5 = samplesSince(samples, now, 5);
  const requests5 = last5.reduce((sum, s) => sum + s.reqPerSec, 0);
  const errors5 = last5.reduce((sum, s) => sum + s.errors5xx, 0);
  // Rates are per second per sample, so compare like with like.
  const errorRate = requests5 > 0 ? (errors5 / (requests5 * monitorIntervalSeconds(last5))) * 100 : 0;
  if (errors5 >= 5) {
    push('error-rate', 'errorRate', errorRate, THRESHOLDS.errorRate, `${round(errorRate)}% of requests failed with 5xx in the last 5 minutes`);
  }
  const latency5 = w5.latencyP95Ms?.avg ?? null;
  if (latency5 !== null) {
    push('latency', 'latencyP95Ms', latency5, THRESHOLDS.latencyP95Ms, `p95 response time averaged ${round(latency5, 0)} ms`);
  }

  if (latest && latest.load1 > 0 && point.cores > 0) {
    const perCore = latest.load1 / point.cores;
    push('load', 'load1', perCore, THRESHOLDS.loadPerCore, `Load average is ${round(perCore, 2)} per core: processes are queueing for CPU`);
  }

  // Leak suspicion: heap climbing steadily for at least 30 minutes.
  const heap = trends.heapUsedMB;
  if (
    heap &&
    spanMinutes(last60) >= 30 &&
    heap.r2 >= 0.8 &&
    heap.perMinute >= THRESHOLDS.heapLeakMBPerMinute
  ) {
    alerts.push({
      id: 'heap-leak',
      severity: 'warning',
      metric: 'heapUsedMB',
      message: `Heap grew steadily by ${round(heap.perMinute * 60, 0)} MB/hour (fit r² ${heap.r2}): possible memory leak`,
      value: heap.perMinute,
      threshold: THRESHOLDS.heapLeakMBPerMinute,
    });
  }

  // RAM running out: steady climb that reaches 100% within the hour.
  const memTrend = trends.mem;
  let memFullInMinutes: number | null = null;
  if (latest && memTrend && memTrend.direction === 'rising' && memTrend.r2 >= 0.7 && spanMinutes(last15) >= 10) {
    memFullInMinutes = Math.max(0, round((100 - latest.mem) / memTrend.perMinute, 0));
    if (memFullInMinutes <= 60) {
      alerts.push({
        id: 'mem-exhaustion',
        severity: memFullInMinutes <= 15 ? 'critical' : 'warning',
        metric: 'mem',
        message: `At the current rate RAM will be full in about ${memFullInMinutes} minutes`,
        value: memFullInMinutes,
      });
    }
  }

  if (point.services.mongo !== 'connected') {
    alerts.push({ id: 'mongo', severity: 'critical', metric: 'mongo', message: `MongoDB is ${point.services.mongo}`, value: point.services.mongo });
  }
  if (point.services.redis !== 'ready') {
    alerts.push({ id: 'redis', severity: 'critical', metric: 'redis', message: `Redis is ${point.services.redis}`, value: point.services.redis });
  }

  alerts.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
  const status = alerts.some((a) => a.severity === 'critical')
    ? 'critical'
    : alerts.length > 0
      ? 'warning'
      : 'healthy';

  return {
    status,
    alerts,
    windows,
    trends,
    projections: { memFullInMinutes },
    coverageMinutes: round(spanMinutes(samples), 1),
    thresholds: THRESHOLDS,
  };
};

/** Average spacing of the samples in seconds (defaults to 5). */
const monitorIntervalSeconds = (samples: TSystemSample[]) =>
  samples.length < 2 ? 5 : (samples[samples.length - 1].ts - samples[0].ts) / 1000 / (samples.length - 1);

/** Averages consecutive samples into at most `maxPoints` buckets for charts. */
export const downsample = (samples: TSystemSample[], maxPoints: number): TSystemSample[] => {
  if (samples.length <= maxPoints) return samples;
  const size = Math.ceil(samples.length / maxPoints);
  const out: TSystemSample[] = [];
  for (let i = 0; i < samples.length; i += size) {
    const bucket = samples.slice(i, i + size);
    const avg = (key: keyof TSystemSample) => {
      const vals = bucket.map((s) => s[key]).filter((v): v is number => typeof v === 'number');
      return vals.length ? round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
    };
    const max = (key: keyof TSystemSample) => {
      const vals = bucket.map((s) => s[key]).filter((v): v is number => typeof v === 'number');
      return vals.length ? Math.max(...vals) : null;
    };
    const sum = (key: keyof TSystemSample) =>
      bucket.reduce((acc, s) => acc + ((s[key] as number | null) ?? 0), 0);
    const last = bucket[bucket.length - 1];
    out.push({
      ts: last.ts,
      cpu: avg('cpu') ?? 0,
      cpuProcess: avg('cpuProcess') ?? 0,
      cpuContainer: avg('cpuContainer'),
      mem: avg('mem') ?? 0,
      memUsedMB: avg('memUsedMB') ?? 0,
      swap: avg('swap'),
      rssMB: avg('rssMB') ?? 0,
      heapUsedMB: avg('heapUsedMB') ?? 0,
      // Delay spikes must survive downsampling, so keep the worst.
      loopDelayP99Ms: max('loopDelayP99Ms') ?? 0,
      loopDelayMaxMs: max('loopDelayMaxMs') ?? 0,
      loopUtilization: avg('loopUtilization') ?? 0,
      sockets: avg('sockets'),
      netRxKBps: avg('netRxKBps'),
      netTxKBps: avg('netTxKBps'),
      reqPerSec: avg('reqPerSec') ?? 0,
      errors5xx: sum('errors5xx'),
      latencyP95Ms: max('latencyP95Ms'),
      load1: last.load1,
    });
  }
  return out;
};
