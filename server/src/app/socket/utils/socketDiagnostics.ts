import crypto from 'crypto';
import { config } from '../../config/env.config';
import { recordLiveLog } from '../../modules/liveLogs/liveLogs.utils';

/**
 * Socket connection diagnostics for the live log (docs/socket_failer_plan.md P0.1).
 *
 * The live log never stores user ids. To tell one looping device from many, and
 * to match server entries to app logs, entries carry a short keyed hash of the
 * user id: stable per user, not reversible without the server secret.
 */

/** Connections shorter than this are logged at `warn`: a healthy app socket lives for minutes. */
export const SHORT_LIVED_SOCKET_MS = 10_000;

const DIGIT_TO_LETTER = 'ghijklmnop';

/**
 * 10-letter keyed hash of a user id. Letters only: the log sanitizer replaces
 * digit runs (phone / OTP patterns), which would mangle a hex hash.
 */
export const hashUserKey = (userId: unknown): string =>
  crypto
    .createHmac('sha256', String(config.jwt.accessSecret || 'split-ride'))
    .update(String(userId ?? ''))
    .digest('hex')
    .slice(0, 10)
    .replace(/[0-9]/g, (d) => DIGIT_TO_LETTER[Number(d)]);

type TSocketLike = {
  conn?: { transport?: { name?: string } };
};

const transportOf = (socket: TSocketLike): string => socket?.conn?.transport?.name || 'unknown';

export const logSocketConnected = (socket: TSocketLike, role: string | undefined, userId: string): void => {
  recordLiveLog({
    level: 'info',
    service: 'socket',
    message: `Socket connected (${role || 'unknown'}) user=${hashUserKey(userId)} transport=${transportOf(socket)}`,
  });
};

export const logSocketDisconnected = (params: {
  socket: TSocketLike;
  role: string | undefined;
  userId: string;
  reason: string;
  connectedAt: number;
  otherSockets: number;
}): void => {
  const lifetimeMs = Math.max(0, Date.now() - params.connectedAt);
  const shortLived = lifetimeMs < SHORT_LIVED_SOCKET_MS;
  recordLiveLog({
    level: shortLived ? 'warn' : 'info',
    service: 'socket',
    message:
      `Socket disconnected (${params.role || 'unknown'}): ${params.reason} ` +
      `user=${hashUserKey(params.userId)} lifetime=${lifetimeMs}ms ` +
      `transport=${transportOf(params.socket)} otherSockets=${params.otherSockets}` +
      (shortLived ? ' short-lived' : ''),
    durationMs: lifetimeMs,
  });
};

/** Stable reason codes for rejected handshakes (never the token itself). */
export type TSocketAuthRejectCode =
  | 'NO_TOKEN'
  | 'INVALID_TOKEN'
  | 'INVALID_PAYLOAD'
  | 'USER_NOT_FOUND'
  | 'BLOCKED'
  | 'DELETED'
  | 'TOKEN_REVOKED'
  | 'AUTH_ERROR';

export const logSocketAuthRejected = (code: TSocketAuthRejectCode, userId?: string): void => {
  recordLiveLog({
    level: code === 'AUTH_ERROR' ? 'error' : 'warn',
    service: 'socket',
    message: `Socket auth rejected: ${code}${userId ? ` user=${hashUserKey(userId)}` : ''}`,
  });
};

/**
 * Ride-lifecycle events whose ack outcome is logged (plan P1.3). High-frequency
 * events (location updates, nearby searches, chat, typing) are left out so they
 * cannot flood the 1,000-entry live-log history.
 */
export const LOGGED_ACK_EVENTS: ReadonlySet<string> = new Set([
  'driver:go-online',
  'driver:go-offline',
  'driver:accept-ride',
  'driver:reject-ride',
  'driver:cancel-ride',
  'driver:arrived-pickup',
  'driver:send-start-otp',
  'passenger:send-start-otp',
  'driver:verify-start-otp',
  'passenger:verify-start-otp',
  'driver:start-trip',
  'driver:pickup-ride',
  'driver:drop-off-passenger',
  'driver:complete-trip',
  'driver:rate-passenger',
  'ride:request',
  'ride:join-split-ride',
  'ride:cancel-before-accept',
  'ride:cancel-after-accept',
  'ride:submit-rating',
]);

type TAuthLike = { auth?: { _id?: unknown; role?: string } };

/**
 * Wraps a client's ack callback so the outcome of a lifecycle event is recorded:
 * `warn` when the server answers `success: false`, `info` otherwise. The response
 * passed to the client is untouched. Without a client callback (or for an event
 * not in LOGGED_ACK_EVENTS) the original value is returned as is.
 */
export const withAckLog = <T>(event: string, socket: TAuthLike, callback: T): T => {
  if (typeof callback !== 'function' || !LOGGED_ACK_EVENTS.has(event)) return callback;
  const started = Date.now();
  let recorded = false;
  const wrapped = (response: any, ...rest: unknown[]) => {
    if (!recorded) {
      recorded = true;
      try {
        const failed = response?.success === false;
        const code = response?.code ?? response?.status ?? (failed ? 'FAILED' : 'OK');
        const role = socket?.auth?.role || 'unknown';
        const user = socket?.auth?._id ? ` user=${hashUserKey(socket.auth._id)}` : '';
        const detail = failed && typeof response?.message === 'string' ? `: ${response.message.slice(0, 120)}` : '';
        recordLiveLog({
          level: failed ? 'warn' : 'info',
          service: 'socket',
          message: `Socket event ${event} (${role}) ${failed ? 'failed' : 'ok'} code=${code}${user}${detail}`,
          durationMs: Date.now() - started,
        });
      } catch {
        // Logging must never affect the ack.
      }
    }
    return (callback as any)(response, ...rest);
  };
  return wrapped as unknown as T;
};
