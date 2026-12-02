import { Response } from 'express';
import type { Redis } from 'ioredis';
import { getRedisClient } from '../../config/redis.config';
import {
  LIVE_LOG_INITIAL_REPLAY,
  LIVE_LOG_KEYS,
  LIVE_LOG_MAX_VIEWERS,
  LIVE_LOG_RECENT_LIMIT,
  LIVE_LOG_SSE_PING_MS,
  TLiveLogEntry,
} from './liveLogs.constant';

const round1 = (value: number) => Math.round(value * 10) / 10;
const pct = (part: number, total: number) => (total > 0 ? round1((part / total) * 100) : 0);

const parseEntries = (raw: string[]): TLiveLogEntry[] =>
  raw
    .map((line) => {
      try {
        return JSON.parse(line) as TLiveLogEntry;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is TLiveLogEntry => !!entry);

// ─── Stats ──────────────────────────────────────────────────────────────────

const RECENT_WINDOW = 200;
const DEGRADED_RATIO = 0.2;

const getStats = async () => {
  const redis = getRedisClient();
  const [counters, recentRaw, workerBeat] = await Promise.all([
    redis.hgetall(LIVE_LOG_KEYS.STATS),
    redis.lrange(LIVE_LOG_KEYS.RECENT, 0, RECENT_WINDOW - 1),
    redis.get(LIVE_LOG_KEYS.HEARTBEAT('worker')),
  ]);

  const n = (key: string) => Number(counters[key] || 0);
  const totalRequests = n('requests');
  const successfulRequests = n('success');
  const clientErrors = n('clientErrors');
  const serverErrors = n('serverErrors');
  const failedRequests = clientErrors + serverErrors;
  const totalErrors = n('appErrors');
  const workerCompleted = n('workerCompleted');
  const workerFailed = n('workerFailed');

  // Health = share of all handled operations (requests + worker jobs) that did
  // not end in an application error. 4xx are client mistakes, not ill health.
  const operations = totalRequests + workerCompleted + workerFailed;
  const healthRatio =
    operations > 0 ? round1(Math.max(0, ((operations - totalErrors) / operations) * 100)) : 100;

  // Service status from the most recent activity window.
  const recent = parseEntries(recentRaw);
  const recentHttp = recent.filter((e) => e.service === 'api' && e.statusCode !== undefined);
  const recentHttp5xx = recentHttp.filter((e) => (e.statusCode ?? 0) >= 500).length;
  const recentJobs = recent.filter((e) => e.service === 'worker' && e.level !== 'warn');
  const recentJobFails = recentJobs.filter((e) => e.level === 'error').length;

  const api =
    recentHttp.length >= 10 && recentHttp5xx / recentHttp.length > DEGRADED_RATIO
      ? 'degraded'
      : 'healthy';
  const worker = !workerBeat
    ? 'down'
    : recentJobs.length >= 5 && recentJobFails / recentJobs.length > DEGRADED_RATIO
      ? 'degraded'
      : 'healthy';

  return {
    totalRequests,
    successfulRequests,
    failedRequests,
    totalErrors,
    successRate: pct(successfulRequests, totalRequests),
    errorRate: pct(failedRequests, totalRequests),
    healthRatio,
    services: { api, worker },
    details: {
      clientErrors,
      serverErrors,
      workerJobsCompleted: workerCompleted,
      workerJobsFailed: workerFailed,
      workerLastHeartbeat: workerBeat || null,
      countingSince: counters.since || null,
      generatedAt: new Date().toISOString(),
    },
  };
};

// ─── Error log search ───────────────────────────────────────────────────────

export type TErrorLogQuery = {
  level?: string;
  service?: string;
  requestId?: string;
  statusCode?: number;
  endpoint?: string;
  limit: number;
};

const getErrors = async (query: TErrorLogQuery) => {
  const raw = await getRedisClient().lrange(LIVE_LOG_KEYS.RECENT, 0, LIVE_LOG_RECENT_LIMIT - 1);
  const wantedLevels = query.level ? [query.level] : ['error', 'warn'];

  const items = parseEntries(raw).filter(
    (e) =>
      wantedLevels.includes(e.level) &&
      (!query.service || e.service === query.service) &&
      (!query.requestId || e.requestId === query.requestId) &&
      (query.statusCode === undefined || e.statusCode === query.statusCode) &&
      (!query.endpoint || (e.endpoint || '').includes(query.endpoint)),
  );

  return {
    total: items.length,
    returned: Math.min(items.length, query.limit),
    items: items.slice(0, query.limit), // newest first
  };
};

// ─── Lookup by trace (request) id ───────────────────────────────────────────

const getByTraceId = async (traceId: string) => {
  const raw = await getRedisClient().lrange(LIVE_LOG_KEYS.RECENT, 0, LIVE_LOG_RECENT_LIMIT - 1);
  // Cheap string pre-filter before JSON.parse.
  const matches = parseEntries(raw.filter((line) => line.includes(traceId))).filter(
    (e) => e.requestId === traceId,
  );
  if (!matches.length) return null;

  const logs = matches.reverse(); // oldest first
  const primary = logs.find((e) => e.statusCode !== undefined) ?? logs[0];
  return {
    traceId,
    summary: {
      time: primary.ts,
      level: primary.level,
      service: primary.service,
      method: primary.method ?? null,
      endpoint: primary.endpoint ?? null,
      statusCode: primary.statusCode ?? null,
      durationMs: primary.durationMs ?? null,
      error: primary.error ?? null,
    },
    logs,
  };
};

// ─── Live stream hub ────────────────────────────────────────────────────────
// One Redis subscriber per process fans out to every connected viewer.
// History comes from the persisted list, so a reconnect with Last-Event-ID
// replays exactly what was missed.

type TViewer = {
  res: Response;
  lastSentId: number;
  // Live events that arrive while history is still being sent.
  pending: string[] | null;
};

const viewers = new Set<TViewer>();
let subscriber: Redis | null = null;
let pingTimer: NodeJS.Timeout | null = null;

const writeEvent = (viewer: TViewer, raw: string, id: number) => {
  if (id <= viewer.lastSentId || viewer.res.writableEnded) return;
  viewer.lastSentId = id;
  viewer.res.write(`id: ${id}\nevent: log\ndata: ${raw}\n\n`);
};

const idOf = (raw: string): number => {
  const match = /^\{"id":(\d+)/.exec(raw);
  return match ? Number(match[1]) : 0;
};

const ensureSubscriber = async () => {
  if (subscriber) return;
  const sub = getRedisClient().duplicate();
  subscriber = sub;
  sub.on('error', () => {});
  sub.on('message', (_channel: string, raw: string) => {
    const id = idOf(raw);
    for (const viewer of viewers) {
      if (viewer.pending) viewer.pending.push(raw);
      else writeEvent(viewer, raw, id);
    }
  });
  if (sub.status === 'wait') await sub.connect();
  await sub.subscribe(LIVE_LOG_KEYS.CHANNEL);

  pingTimer = setInterval(() => {
    for (const viewer of viewers) {
      if (!viewer.res.writableEnded) viewer.res.write(`: ping ${Date.now()}\n\n`);
    }
  }, LIVE_LOG_SSE_PING_MS);
  pingTimer.unref();
};

const releaseSubscriberIfIdle = () => {
  if (viewers.size > 0 || !subscriber) return;
  const sub = subscriber;
  subscriber = null;
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
  sub.quit().catch(() => sub.disconnect());
};

const canAcceptViewer = () => viewers.size < LIVE_LOG_MAX_VIEWERS;

const openStream = async (res: Response, lastEventId: number) => {
  const viewer: TViewer = { res, lastSentId: lastEventId, pending: [] };
  viewers.add(viewer);

  const cleanup = () => {
    viewers.delete(viewer);
    releaseSubscriberIfIdle();
  };
  res.on('close', cleanup);

  try {
    await ensureSubscriber();

    const raw = await getRedisClient().lrange(
      LIVE_LOG_KEYS.RECENT,
      0,
      (lastEventId > 0 ? LIVE_LOG_RECENT_LIMIT : LIVE_LOG_INITIAL_REPLAY) - 1,
    );
    // List is newest-first; send oldest-first.
    for (const line of raw.reverse()) writeEvent(viewer, line, idOf(line));

    const buffered = viewer.pending || [];
    viewer.pending = null;
    for (const line of buffered) writeEvent(viewer, line, idOf(line));
  } catch {
    if (!res.writableEnded) {
      res.write(`event: error\ndata: ${JSON.stringify({ message: 'Log stream unavailable' })}\n\n`);
      res.end();
    }
    cleanup();
  }
};

export const LiveLogService = {
  getStats,
  getErrors,
  getByTraceId,
  openStream,
  canAcceptViewer,
};
