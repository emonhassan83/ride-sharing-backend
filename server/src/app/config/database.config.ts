import mongoose, { ConnectOptions } from 'mongoose';
import { errorLogger, logger } from './logger.config';
import { recordAppError } from '../modules/liveLogs/liveLogs.utils';

/**
 * - serverSelectionTimeoutMS: how long an operation waits for a reachable
 *   MongoDB before failing (driver default 30 s). 10 s keeps API calls from
 *   hanging for half a minute during an outage.
 * - socketTimeoutMS: a query stuck longer than this on a dead connection fails.
 * - heartbeatFrequencyMS: how often the driver probes the server; this is how
 *   fast a restart of MongoDB is noticed and recovered from.
 * - autoIndex off: indexes are created explicitly by ensureDatabaseIndexes()
 *   (config/dbIndexes.ts), once, with a log line, in every environment.
 */
export const MONGO_OPTIONS: ConnectOptions = {
  serverSelectionTimeoutMS: 10_000,
  socketTimeoutMS: 45_000,
  heartbeatFrequencyMS: 10_000,
  autoIndex: false,
};

export const INITIAL_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;

/** 1 s, 2 s, 4 s … capped at 30 s. */
export const backoffDelayMs = (attempt: number): number =>
  Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));

/** Never print credentials from the connection string. */
export const redactMongoUrl = (url: string): string => url.replace(/\/\/[^@/]*@/, '//***@');

type TConnectDeps = {
  connect?: (url: string, options: ConnectOptions) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  /** Stops the retry loop (set by graceful shutdown). */
  shouldStop?: () => boolean;
  maxAttempts?: number;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * First connection, retried with backoff instead of crashing: a MongoDB that is
 * still starting (same host, reboot, restart of the database container) no
 * longer needs a restart of the API container. After the first success the
 * driver reconnects on its own; see registerConnectionEvents().
 */
export const connectDatabase = async (url: string, deps: TConnectDeps = {}): Promise<void> => {
  const connect = deps.connect ?? ((u, o) => mongoose.connect(u, o));
  const sleep = deps.sleep ?? defaultSleep;
  const maxAttempts = deps.maxAttempts ?? Infinity;

  for (let attempt = 1; ; attempt += 1) {
    try {
      await connect(url, MONGO_OPTIONS);
      logger.info(`🚀 MongoDB connected (${redactMongoUrl(url)})${attempt > 1 ? ` after ${attempt} attempts` : ''}`);
      return;
    } catch (error: any) {
      const delay = backoffDelayMs(attempt);
      errorLogger.error(
        `MongoDB connection attempt ${attempt} failed: ${error?.message || error}. Retrying in ${delay / 1000}s`,
      );
      if (attempt === 1) recordAppError('api', 'MongoDB initial connection failed', error);
      if (attempt >= maxAttempts || deps.shouldStop?.()) throw error;
      await sleep(delay);
      if (deps.shouldStop?.()) throw error;
    }
  }
};

let eventsRegistered = false;

/** Logs every connection state change, so an outage is visible in the logs. */
export const registerConnectionEvents = (connection: mongoose.Connection = mongoose.connection): void => {
  if (eventsRegistered && connection === mongoose.connection) return;
  if (connection === mongoose.connection) eventsRegistered = true;

  let downSince: number | null = null;

  connection.on('disconnected', () => {
    downSince = downSince ?? Date.now();
    errorLogger.error('🔌 MongoDB disconnected. The driver keeps retrying; requests fail until it is back.');
    recordAppError('api', 'MongoDB disconnected', new Error('MongoDB disconnected'));
  });
  const onBack = (label: string) => () => {
    const downFor = downSince ? ` after ${Math.round((Date.now() - downSince) / 1000)}s` : '';
    if (downSince || label === 'reconnected') logger.info(`✅ MongoDB ${label}${downFor}`);
    downSince = null;
  };
  connection.on('connected', onBack('connected'));
  connection.on('reconnected', onBack('reconnected'));
  connection.on('error', (error: any) => {
    errorLogger.error(`MongoDB connection error: ${error?.message || error}`);
  });
  connection.on('close', () => logger.info('MongoDB connection closed'));
};
