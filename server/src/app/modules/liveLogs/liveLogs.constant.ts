// Redis keys shared with the worker (worker/src/app/utils/liveLog.utils.ts).
// Keep both sides in sync when changing a key.
export const LIVE_LOG_KEYS = {
  SEQ: 'logs:live:seq',
  RECENT: 'logs:live:recent',
  STATS: 'logs:live:stats',
  CHANNEL: 'logs:live:channel',
  HEARTBEAT: (service: 'api' | 'worker') => `logs:live:heartbeat:${service}`,
} as const;

export const LIVE_LOG_RECENT_LIMIT = 1000;
// A new viewer gets the whole recent list, so the dashboard shows all stored logs.
export const LIVE_LOG_INITIAL_REPLAY = LIVE_LOG_RECENT_LIMIT;
export const LIVE_LOG_HEARTBEAT_TTL_SECONDS = 60;
export const LIVE_LOG_HEARTBEAT_INTERVAL_MS = 20_000;
export const LIVE_LOG_SSE_PING_MS = 15_000;
export const LIVE_LOG_MAX_VIEWERS = 20;
export const LIVE_LOG_BASE_PATH = '/api/internal/logs';

export const LIVE_LOG_COUNTERS = {
  requests: 'requests',
  success: 'success',
  clientErrors: 'clientErrors',
  serverErrors: 'serverErrors',
  appErrors: 'appErrors',
  workerCompleted: 'workerCompleted',
  workerFailed: 'workerFailed',
} as const;

export type TLiveLogCounter = keyof typeof LIVE_LOG_COUNTERS;
export type TLiveLogLevel = 'info' | 'warn' | 'error';
export type TLiveLogService = 'api' | 'socket' | 'worker';

export type TLiveLogEntry = {
  id?: number;
  ts: string;
  level: TLiveLogLevel;
  service: TLiveLogService;
  message: string;
  method?: string;
  endpoint?: string;
  statusCode?: number;
  durationMs?: number;
  requestId?: string;
  error?: {
    name?: string;
    message?: string;
    // Field-level problems (e.g. validation errors), sanitized.
    details?: Array<{ path?: string; message?: string }>;
  };
};

// INCR id -> prepend {"id":N,...} to the capped list -> bump counters -> publish.
// Atomic, so ids are strictly increasing and replay after reconnect is exact.
export const LIVE_LOG_RECORD_SCRIPT = `
local id = redis.call('INCR', KEYS[1])
local entry = '{"id":' .. id .. ',' .. string.sub(ARGV[1], 2)
redis.call('LPUSH', KEYS[2], entry)
redis.call('LTRIM', KEYS[2], 0, tonumber(ARGV[2]) - 1)
redis.call('HSETNX', KEYS[3], 'since', ARGV[4])
for i = 5, #ARGV do redis.call('HINCRBY', KEYS[3], ARGV[i], 1) end
redis.call('PUBLISH', ARGV[3], entry)
return id
`;
