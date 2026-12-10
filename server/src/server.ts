import './bootstrap'; // loads .env and validates it; must stay the first import
import { createServer, Server } from 'http';
import colors from 'colors';
import mongoose from 'mongoose';
import app from './app';
import { errorLogger, logger } from './app/config/logger.config';
import { config } from './app/config/env.config';
import { connectRedis, disconnectRedis } from './app/config/redis.config';
import { connectDatabase, registerConnectionEvents } from './app/config/database.config';
import { ensureDatabaseIndexes } from './app/config/dbIndexes';
import initializeSocketIO from './app/socket/socket.init';
import { startBackgroundJobs, stopBackgroundJobs } from './app/job/jobScheduler';
import { closeChatPush, initChatPushWorker } from './app/queues/chatPush.queue';
import { recordAppError, startApiHeartbeat } from './app/modules/liveLogs/liveLogs.utils';
import { startSystemMonitor, stopSystemMonitor } from './app/modules/liveLogs/liveLogs.monitor';
import { handleUnhandledRejection } from './app/utils/processErrorHandlers';
import { createShutdown, isShuttingDown, trackInFlightRequests } from './app/utils/gracefulShutdown';

// ✅ One server, created once, never reassigned
const server: Server = createServer(app);
export const io = initializeSocketIO(server);
const inFlight = trackInFlightRequests(server);

async function main() {
  try {
    await connectRedis();
    console.log(colors.cyan.bold('✅ Redis Connected'));

    // Retries with backoff until MongoDB answers; never crashes the process.
    registerConnectionEvents();
    await connectDatabase(config.database.mongoUrl as string, { shouldStop: isShuttingDown });

    // autoIndex is off: this is where indexes are checked and created.
    await ensureDatabaseIndexes({
      info: (m) => logger.info(m),
      warn: (m) => logger.warn(m),
      error: (m) => errorLogger.error(m),
    }).catch((err) => errorLogger.error(`Index check failed: ${err?.message || err}`));

    const port =
      typeof config.port === 'number' ? config.port : Number(config.port);

    // ✅ server.listen() — NOT app.listen() — never reassign `server`
    server.listen(port, config.backend.ip as string, () => {
      logger.info(
        colors.yellow(
          `♻️  Application listening on port ${config.backend.baseUrl}`
        )
      );

      // B-02: make a wrong NODE_ENV visible in the logs on every start.
      if (config.exposeDevSecrets) {
        logger.warn(
          colors.red.bold(
            `⚠️  NODE_ENV=${config.environment}: OTP codes are returned in API responses and SMS is mocked. Never expose this server publicly; set NODE_ENV=production.`
          )
        );
      } else if (config.environment !== 'production') {
        logger.warn(
          colors.yellow(
            `⚠️  NODE_ENV is "${config.environment ?? ''}" (not production). Running with production-safe OTP behaviour.`
          )
        );
      }

      // Start cron jobs & BullMQ chat push worker AFTER the server is fully listening —
      startBackgroundJobs().catch((err) =>
        errorLogger.error(`Background jobs failed to start: ${err?.message || err}`)
      );
      initChatPushWorker();
      startApiHeartbeat();
      startSystemMonitor();
    });

    // @ts-ignore
    global.socketio = io;
  } catch (error) {
    if (isShuttingDown()) return;
    // Redis unreachable at start: exit so Docker restarts the container
    // (restart: unless-stopped) instead of leaving a process that serves nothing.
    console.log(error);
    errorLogger.error(colors.red('🤢 Startup failed'));
    recordAppError('api', 'Startup failed', error);
    process.exit(1);
  }
}

main();

// SIGTERM is what `docker compose up -d --build` sends to the old container.
const shutdown = createShutdown({
  stopAccepting: () => {
    server.close();
    // Idle keep-alive connections would otherwise keep sending new requests.
    server.closeIdleConnections();
    stopSystemMonitor();
  },
  inFlightCount: inFlight.count,
  stopJobs: () => stopBackgroundJobs(),
  closeSockets: () => io.close(),
  closeConnections: () => server.closeAllConnections(),
  closeQueues: () => closeChatPush(),
  closeRedis: () => disconnectRedis(),
  closeDatabase: () => mongoose.disconnect(),
  log: (m) => logger.info(m),
  logError: (m) => errorLogger.error(m),
  exit: (code) => process.exit(code),
});
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// Plan P2.1: logged and counted, no longer exits (see processErrorHandlers.ts).
process.on('unhandledRejection', handleUnhandledRejection);

process.on('uncaughtException', (err) => {
  console.log(`😈 uncaughtException is detected , shutting down ...`);
  errorLogger.error('uncaughtException is detected');
  recordAppError('api', 'Uncaught exception', err);
  process.exit(1);
});
