import { getRedisClient } from '../../config/redis.config';
import {
  LIVE_LOG_HEARTBEAT_INTERVAL_MS,
  LIVE_LOG_HEARTBEAT_TTL_SECONDS,
  LIVE_LOG_KEYS,
  LIVE_LOG_RECENT_LIMIT,
  LIVE_LOG_RECORD_SCRIPT,
  TLiveLogCounter,
  TLiveLogEntry,
} from './liveLogs.constant';

const MAX_TEXT = 300;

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
  // Phone numbers, card numbers, OTP codes.
  [/\+?\d[\d\s-]{6,}\d/g, '[NUMBER]'],
  [/\b\d{4,}\b/g, '[NUMBER]'],
];

/** Strips tokens, secrets and personal data from free text before it is logged. */
export const sanitizeLogText = (value: unknown): string => {
  let text = typeof value === 'string' ? value : String(value ?? '');
  for (const [pattern, replacement] of REDACTIONS) {
    text = text.replace(pattern, replacement);
  }
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
};

/** Path only (query strings can carry tokens, emails and phone numbers). */
export const sanitizeLogPath = (url: string): string =>
  sanitizeLogText(String(url || '').split('?')[0]);

const getReadyClient = () => {
  try {
    const client = getRedisClient();
    // Skip while disconnected so commands never pile up in the offline queue.
    return client.status === 'ready' ? client : null;
  } catch {
    return null;
  }
};

/**
 * Records one log event. Fire-and-forget: never throws, never awaited by
 * business code, and silently skipped when Redis is unavailable.
 */
export const recordLiveLog = (
  entry: Omit<TLiveLogEntry, 'id' | 'ts'> & { ts?: string },
  counters: TLiveLogCounter[] = [],
): void => {
  const client = getReadyClient();
  if (!client) return;

  try {
    const payload: TLiveLogEntry = {
      ts: entry.ts ?? new Date().toISOString(),
      level: entry.level,
      service: entry.service,
      message: sanitizeLogText(entry.message),
      ...(entry.method ? { method: entry.method } : {}),
      ...(entry.endpoint ? { endpoint: sanitizeLogPath(entry.endpoint) } : {}),
      ...(entry.statusCode !== undefined ? { statusCode: entry.statusCode } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(entry.requestId ? { requestId: entry.requestId } : {}),
      ...(entry.error
        ? {
            error: {
              name: sanitizeLogText(entry.error.name || 'Error'),
              message: sanitizeLogText(entry.error.message || ''),
              ...(entry.error.details?.length
                ? {
                    details: entry.error.details.slice(0, 10).map((d) => ({
                      path: sanitizeLogText(d?.path || ''),
                      message: sanitizeLogText(d?.message || ''),
                    })),
                  }
                : {}),
            },
          }
        : {}),
    };

    client
      .eval(
        LIVE_LOG_RECORD_SCRIPT,
        3,
        LIVE_LOG_KEYS.SEQ,
        LIVE_LOG_KEYS.RECENT,
        LIVE_LOG_KEYS.STATS,
        JSON.stringify(payload),
        String(LIVE_LOG_RECENT_LIMIT),
        LIVE_LOG_KEYS.CHANNEL,
        payload.ts,
        ...counters,
      )
      .catch(() => {});
  } catch {
    // Logging must never affect the request or job that triggered it.
  }
};

/** Records a process-level or background error (counts as an application error). */
export const recordAppError = (
  service: TLiveLogEntry['service'],
  message: string,
  error?: unknown,
): void => {
  const err = error as { name?: string; message?: string } | undefined;
  recordLiveLog(
    {
      level: 'error',
      service,
      message,
      ...(err ? { error: { name: err.name, message: err.message ?? String(error) } } : {}),
    },
    ['appErrors'],
  );
};

let heartbeatTimer: NodeJS.Timeout | null = null;

/** Keeps `logs:live:heartbeat:api` alive while this process is running. */
export const startApiHeartbeat = (): void => {
  if (heartbeatTimer) return;
  const beat = () => {
    const client = getReadyClient();
    client
      ?.set(LIVE_LOG_KEYS.HEARTBEAT('api'), new Date().toISOString(), 'EX', LIVE_LOG_HEARTBEAT_TTL_SECONDS)
      .catch(() => {});
  };
  beat();
  heartbeatTimer = setInterval(beat, LIVE_LOG_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();
};
