import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'http';

/**
 * Graceful shutdown on SIGTERM / SIGINT (docker compose sends SIGTERM to the
 * old container on every redeploy).
 *
 *   1. Stop accepting new connections; stop the cron schedules and release the
 *      job lease, so the new container can take the jobs at once.
 *   2. Let in-flight HTTP requests finish, for at most DRAIN_TIMEOUT_MS.
 *   3. Close Socket.IO (clients get a clean disconnect and reconnect to the new
 *      container), then give the disconnect handlers a moment to write.
 *   4. Close the queue worker, Redis and MongoDB.
 *   5. Exit 0.
 *
 * A second signal, or FORCE_EXIT_MS without finishing, exits at once with
 * code 1. `stop_grace_period` in docker-compose.yml is longer than
 * FORCE_EXIT_MS, so Docker never has to SIGKILL a healthy shutdown.
 */
export const DRAIN_TIMEOUT_MS = 10_000;
export const SOCKET_CLOSE_TIMEOUT_MS = 3_000;
export const DISCONNECT_HANDLER_GRACE_MS = 1_000;
export const FORCE_EXIT_MS = 25_000;

/** Long-lived requests that never "finish": not waited for. */
const isLongLived = (url = '') => url.startsWith('/socket.io') || url.includes('/logs/stream');

/** Counts HTTP requests that are being handled right now. */
export const trackInFlightRequests = (server: HttpServer) => {
  let inFlight = 0;
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    if (isLongLived(req.url)) return;
    inFlight += 1;
    res.once('close', () => {
      inFlight -= 1;
    });
  });
  return { count: () => inFlight };
};

type TStep = () => Promise<unknown> | unknown;

export type TShutdownDeps = {
  /** Stops accepting connections. */
  stopAccepting: TStep;
  inFlightCount: () => number;
  stopJobs: TStep;
  closeSockets: TStep;
  /** Drops the HTTP connections still open after the drain. */
  closeConnections: TStep;
  closeQueues: TStep;
  closeRedis: TStep;
  closeDatabase: TStep;
  log: (message: string) => void;
  logError: (message: string) => void;
  exit: (code: number) => void;
  drainTimeoutMs?: number;
  socketCloseTimeoutMs?: number;
  disconnectGraceMs?: number;
  forceExitMs?: number;
  pollMs?: number;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let shuttingDown = false;
export const isShuttingDown = () => shuttingDown;

export const createShutdown = (deps: TShutdownDeps) => {
  const drainTimeoutMs = deps.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;
  const socketCloseTimeoutMs = deps.socketCloseTimeoutMs ?? SOCKET_CLOSE_TIMEOUT_MS;
  const disconnectGraceMs = deps.disconnectGraceMs ?? DISCONNECT_HANDLER_GRACE_MS;
  const forceExitMs = deps.forceExitMs ?? FORCE_EXIT_MS;
  const pollMs = deps.pollMs ?? 50;
  let started = false;

  /** A failed step is logged and the shutdown goes on to the next one. */
  const step = async (name: string, fn: TStep, timeoutMs?: number) => {
    try {
      const run = Promise.resolve().then(fn);
      if (timeoutMs === undefined) {
        await run;
      } else {
        let timedOut = false;
        await Promise.race([run, sleep(timeoutMs).then(() => (timedOut = true))]);
        if (timedOut) deps.logError(`[shutdown] ${name} did not finish within ${timeoutMs} ms, continuing`);
      }
    } catch (error: any) {
      deps.logError(`[shutdown] ${name} failed: ${error?.message || error}`);
    }
  };

  return async (signal: string): Promise<void> => {
    if (started) {
      deps.logError(`[shutdown] ${signal} received again, exiting now`);
      deps.exit(1);
      return;
    }
    started = true;
    shuttingDown = true;
    const startedAt = Date.now();
    deps.log(`[shutdown] ${signal} received, shutting down gracefully`);

    const forceTimer = setTimeout(() => {
      deps.logError(`[shutdown] not finished after ${forceExitMs} ms, forcing exit`);
      deps.exit(1);
    }, forceExitMs);
    forceTimer.unref?.();

    // 1. No new connections; the jobs stop in parallel with the drain.
    await step('stop accepting connections', deps.stopAccepting);
    const jobsStopped = step('stop background jobs', deps.stopJobs);

    // 2. Drain in-flight requests.
    const drainDeadline = Date.now() + drainTimeoutMs;
    while (deps.inFlightCount() > 0 && Date.now() < drainDeadline) await sleep(pollMs);
    const left = deps.inFlightCount();
    deps.log(
      left > 0
        ? `[shutdown] ${left} request(s) still running after ${drainTimeoutMs} ms, closing them`
        : '[shutdown] all in-flight requests finished',
    );
    await jobsStopped;

    // 3. Sockets.
    await step('close Socket.IO', deps.closeSockets, socketCloseTimeoutMs);
    await sleep(disconnectGraceMs);
    await step('close HTTP connections', deps.closeConnections);

    // 4. Queues, Redis, MongoDB.
    await step('close queues', deps.closeQueues, 5_000);
    await step('close Redis', deps.closeRedis, 3_000);
    await step('close MongoDB', deps.closeDatabase, 5_000);

    clearTimeout(forceTimer);
    deps.log(`[shutdown] clean exit after ${Date.now() - startedAt} ms`);
    deps.exit(0);
  };
};
