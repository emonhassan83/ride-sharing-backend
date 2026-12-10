import { errorLogger } from '../config/logger.config';
import { recordAppError } from '../modules/liveLogs/liveLogs.utils';

/**
 * Plan P2.1: an unhandled promise rejection is one failed async operation (for
 * example a fire-and-forget DB write). It used to `process.exit(1)`, which
 * dropped every connected socket and every in-flight request with it. It is now
 * logged and counted as an app error (visible on the live-log dashboard) and the
 * process keeps serving. `uncaughtException` still exits: after a synchronous
 * throw the process state is unknown.
 */
export const handleUnhandledRejection = (reason: unknown): void => {
  try {
    console.error('😈 unhandledRejection (process kept running):', reason);
    errorLogger.error(reason as any);
    recordAppError('api', 'Unhandled promise rejection', reason);
  } catch {
    // Never let the handler itself throw.
  }
};
