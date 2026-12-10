/**
 * Unit tests: system monitor analysis (pure functions behind GET /api/internal/logs/system).
 */
import { describe, expect, it } from 'vitest';
import {
  analyse,
  downsample,
  percentile,
  summarize,
  trend,
  TPointInTime,
  TSystemSample,
} from '@src/app/modules/liveLogs/liveLogs.analysis';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const STEP = 5_000;

const base: Omit<TSystemSample, 'ts'> = {
  cpu: 10,
  cpuProcess: 2,
  cpuContainer: null,
  mem: 40,
  memUsedMB: 4000,
  swap: null,
  rssMB: 200,
  heapUsedMB: 100,
  loopDelayP99Ms: 12,
  loopDelayMaxMs: 20,
  loopUtilization: 5,
  sockets: 3,
  netRxKBps: 1,
  netTxKBps: 1,
  reqPerSec: 2,
  errors5xx: 0,
  latencyP95Ms: 40,
  load1: 0,
};

/** `count` samples ending at NOW, one per STEP, with per-index overrides. */
const series = (count: number, over: (i: number) => Partial<TSystemSample> = () => ({})) =>
  Array.from({ length: count }, (_, i) => ({
    ...base,
    ts: NOW - (count - 1 - i) * STEP,
    ...over(i),
  }));

const healthyPoint: TPointInTime = {
  disk: { usagePercent: 40 },
  containerMemoryPercent: null,
  cores: 4,
  services: { mongo: 'connected', redis: 'ready' },
};

describe('percentile', () => {
  it('uses nearest rank and handles empty input', () => {
    expect(percentile([], 95)).toBe(0);
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95);
  });
});

describe('summarize', () => {
  it('reports min/avg/p95/max and when the max happened', () => {
    const s = series(4, (i) => ({ cpu: [10, 50, 20, 40][i] }));
    const out = summarize(s, 'cpu');
    expect(out).toMatchObject({ min: 10, avg: 30, max: 50, samples: 4 });
    expect(out?.maxAt).toBe(new Date(s[1].ts).toISOString());
  });

  it('skips null values and returns null with no data', () => {
    const mixed = series(3, (i) => ({ latencyP95Ms: i === 1 ? null : 40 }));
    expect(summarize(mixed, 'latencyP95Ms')?.samples).toBe(2);
    expect(summarize(series(3, () => ({ latencyP95Ms: null })), 'latencyP95Ms')).toBeNull();
  });
});

describe('trend', () => {
  it('detects a steady rise per minute', () => {
    // +1 MB every 5 s = +12 MB/min.
    const t = trend(series(60, (i) => ({ heapUsedMB: 100 + i })), 'heapUsedMB', 0.2);
    expect(t?.direction).toBe('rising');
    expect(t?.perMinute).toBeCloseTo(12, 1);
    expect(t?.r2).toBeCloseTo(1, 2);
  });

  it('calls a flat or noisy series stable', () => {
    expect(trend(series(20), 'cpu', 0.5)?.direction).toBe('stable');
    const noisy = trend(series(40, (i) => ({ cpu: i % 2 ? 90 : 10 })), 'cpu', 0.5);
    expect(noisy?.direction).toBe('stable');
  });
});

describe('analyse', () => {
  it('is healthy when everything is within limits', () => {
    const result = analyse(series(60), NOW, healthyPoint);
    expect(result.status).toBe('healthy');
    expect(result.alerts).toEqual([]);
    expect(result.windows['5m'].cpu?.avg).toBe(10);
  });

  it('alerts on sustained CPU, not a single spike', () => {
    const spike = analyse(series(60, (i) => ({ cpu: i === 59 ? 100 : 10 })), NOW, healthyPoint);
    expect(spike.alerts.find((a) => a.id === 'cpu-high')).toBeUndefined();

    const sustained = analyse(series(60, () => ({ cpu: 95 })), NOW, healthyPoint);
    expect(sustained.alerts.find((a) => a.id === 'cpu-high')?.severity).toBe('critical');
    expect(sustained.status).toBe('critical');
  });

  it('flags a busy event loop, disk, swap and down services', () => {
    const result = analyse(
      series(60, () => ({ loopDelayP99Ms: 80, loopUtilization: 75, swap: 30 })),
      NOW,
      { ...healthyPoint, disk: { usagePercent: 96 }, services: { mongo: 'disconnected', redis: 'ready' } },
    );
    const ids = result.alerts.map((a) => a.id);
    expect(ids).toEqual(expect.arrayContaining(['loop-delay', 'loop-busy', 'swap-high', 'disk-high', 'mongo']));
    // Critical alerts come first.
    expect(result.alerts[0].severity).toBe('critical');
  });

  it('suspects a leak only after 30+ minutes of steady heap growth', () => {
    const short = analyse(series(120, (i) => ({ heapUsedMB: 100 + i })), NOW, healthyPoint); // 10 min
    expect(short.alerts.find((a) => a.id === 'heap-leak')).toBeUndefined();

    const long = analyse(series(480, (i) => ({ heapUsedMB: 100 + i * 0.1 })), NOW, healthyPoint); // 40 min, 1.2 MB/min
    expect(long.alerts.find((a) => a.id === 'heap-leak')?.severity).toBe('warning');
  });

  it('projects when RAM will run out', () => {
    // 60% -> 72% over 15 minutes: +0.8%/min, full in about 35 minutes.
    const result = analyse(series(180, (i) => ({ mem: 60 + i * (12 / 179) })), NOW, healthyPoint);
    expect(result.projections.memFullInMinutes).toBeGreaterThan(30);
    expect(result.projections.memFullInMinutes).toBeLessThan(40);
    expect(result.alerts.find((a) => a.id === 'mem-exhaustion')?.severity).toBe('warning');
  });

  it('reports 5xx error rate once there are enough errors', () => {
    const result = analyse(series(60, () => ({ reqPerSec: 1, errors5xx: 1 })), NOW, healthyPoint);
    // 60 errors out of 60 samples x 5 s x 1 req/s = 20%.
    const alert = result.alerts.find((a) => a.id === 'error-rate');
    expect(alert?.severity).toBe('critical');
    expect(alert?.value).toBeCloseTo(20, 0);
  });
});

describe('downsample', () => {
  it('averages buckets but keeps the worst event-loop delay', () => {
    const s = series(10, (i) => ({ cpu: i * 10, loopDelayP99Ms: i === 3 ? 500 : 10, errors5xx: 1 }));
    const out = downsample(s, 2);
    expect(out).toHaveLength(2);
    expect(out[0].cpu).toBe(20);
    expect(out[0].loopDelayP99Ms).toBe(500);
    expect(out[0].errors5xx).toBe(5);
    expect(out[1].ts).toBe(s[9].ts);
  });

  it('returns the input when it is already small enough', () => {
    const s = series(5);
    expect(downsample(s, 10)).toBe(s);
  });
});
