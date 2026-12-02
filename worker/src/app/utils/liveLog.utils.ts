import { getRedisClient } from '@/app/configs/redis.configs';

// Mirrors server/src/app/modules/liveLogs/liveLogs.constant.ts and
// liveLogs.utils.ts. The worker writes into the same Redis structures so the
// server's /api/internal/logs endpoints can show worker events and health.
const KEYS = {
  SEQ: 'logs:live:seq',
  RECENT: 'logs:live:recent',
  STATS: 'logs:live:stats',
  CHANNEL: 'logs:live:channel',
  HEARTBEAT: 'logs:live:heartbeat:worker',
} as const;

const RECENT_LIMIT = 1000;
const HEARTBEAT_TTL_SECONDS = 60;
const HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_TEXT = 300;

const RECORD_SCRIPT = `
local id = redis.call('INCR', KEYS[1])
local entry = '{"id":' .. id .. ',' .. string.sub(ARGV[1], 2)
redis.call('LPUSH', KEYS[2], entry)
redis.call('LTRIM', KEYS[2], 0, tonumber(ARGV[2]) - 1)
redis.call('HSETNX', KEYS[3], 'since', ARGV[4])
for i = 5, #ARGV do redis.call('HINCRBY', KEYS[3], ARGV[i], 1) end
redis.call('PUBLISH', ARGV[3], entry)
return id
`;

const REDACTIONS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]'],
  [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[JWT]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]+/g, '[STRIPE_KEY]'],
  [/\bwhsec_[A-Za-z0-9]+/g, '[STRIPE_SECRET]'],
  [/\b[a-z]+_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g, '[CLIENT_SECRET]'],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL]'],
  [
    /((?:password|passwd|pwd|otp|token|secret|authorization|api[_-]?key|pin|cvc|cvv|iban)["']?\s*[:=]\s*)["']?[^\s"',&}]+/gi,
    '$1[REDACTED]',
  ],
  [/\+?\d[\d\s-]{6,}\d/g, '[NUMBER]'],
  [/\b\d{4,}\b/g, '[NUMBER]'],
];

const sanitize = (value: unknown): string => {
  let text = typeof value === 'string' ? value : String(value ?? '');
  for (const [pattern, replacement] of REDACTIONS) {
    text = text.replace(pattern, replacement);
  }
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
};

const getReadyClient = () => {
  try {
    const client = getRedisClient();
    return client.status === 'ready' ? client : null;
  } catch {
    return null;
  }
};

type TCounter = 'workerCompleted' | 'workerFailed' | 'appErrors';

const record = (
  level: 'info' | 'warn' | 'error',
  message: string,
  counters: TCounter[],
  error?: unknown,
): void => {
  const client = getReadyClient();
  if (!client) return;
  try {
    const err = error as { name?: string; message?: string } | undefined;
    const ts = new Date().toISOString();
    const payload = {
      ts,
      level,
      service: 'worker',
      // Built internally from queue/job name/id (no user data); kept as-is so
      // long job ids are not masked by the number redaction.
      message: message.slice(0, MAX_TEXT),
      ...(err
        ? { error: { name: sanitize(err.name || 'Error'), message: sanitize(err.message ?? String(error)) } }
        : {}),
    };
    client
      .eval(
        RECORD_SCRIPT,
        3,
        KEYS.SEQ,
        KEYS.RECENT,
        KEYS.STATS,
        JSON.stringify(payload),
        String(RECENT_LIMIT),
        KEYS.CHANNEL,
        ts,
        ...counters,
      )
      .catch(() => {});
  } catch {
    // Never let log recording affect job processing.
  }
};

/** BullMQ job finished successfully. */
export const recordJobCompleted = (queue: string, jobName?: string, jobId?: string) =>
  record('info', `${queue} job ${jobName ?? ''}#${jobId ?? '?'} completed`, ['workerCompleted']);

/** BullMQ job failed (counts as an application error). */
export const recordJobFailed = (queue: string, jobName: string | undefined, jobId: string | undefined, error: unknown) =>
  record('error', `${queue} job ${jobName ?? ''}#${jobId ?? '?'} failed`, ['workerFailed', 'appErrors'], error);

/** Process-level worker error. */
export const recordWorkerError = (message: string, error?: unknown) =>
  record('error', message, ['appErrors'], error);

let heartbeatTimer: NodeJS.Timeout | null = null;

/** Keeps the worker heartbeat key alive; its absence marks the worker as down. */
export const startWorkerHeartbeat = (): void => {
  if (heartbeatTimer) return;
  const beat = () => {
    getReadyClient()
      ?.set(KEYS.HEARTBEAT, new Date().toISOString(), 'EX', HEARTBEAT_TTL_SECONDS)
      .catch(() => {});
  };
  beat();
  heartbeatTimer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();
};

/** Removes the heartbeat on clean shutdown so status flips to "down" immediately. */
export const stopWorkerHeartbeat = async (): Promise<void> => {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  await getReadyClient()?.del(KEYS.HEARTBEAT).catch(() => {});
};
