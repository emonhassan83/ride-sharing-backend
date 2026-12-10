import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { LIVE_LOG_BASE_PATH, TLiveLogEntry } from '../modules/liveLogs/liveLogs.constant';
import { recordLiveLog } from '../modules/liveLogs/liveLogs.utils';
import { recordRequestMetric } from '../modules/liveLogs/liveLogs.monitor';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Feeds every finished HTTP request into the live log stream and counters.
 * Work happens after the response is sent, so it adds no latency.
 */
const requestLogger = (req: Request, res: Response, next: NextFunction) => {
  const path = req.originalUrl.split('?')[0];
  // Skip CORS preflight and the log endpoints themselves (avoids feedback loops).
  // Collapse repeated slashes so `//api/internal/logs/...` is skipped too.
  const normalized = path.replace(/\/{2,}/g, '/');
  if (req.method === 'OPTIONS' || normalized.startsWith(LIVE_LOG_BASE_PATH)) return next();

  // Plan P1.4: an external uptime monitor polls `GET /` every few seconds. Its
  // successful answers filled ~40% of the 1,000-entry history, pushing real
  // traffic out after ~35 minutes. Failures on `/` are still recorded.
  const isUptimeProbe = req.method === 'GET' && normalized === '/';

  const incoming = req.headers['x-request-id'];
  const requestId =
    typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming)
      ? incoming
      : crypto.randomUUID();
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const started = process.hrtime.bigint();

  res.on('finish', () => {
    const status = res.statusCode;
    const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10;
    recordRequestMetric(status, durationMs);
    if (isUptimeProbe && status < 400) return;
    const counters: Parameters<typeof recordLiveLog>[1] = ['requests'];
    if (status >= 500) counters.push('serverErrors', 'appErrors');
    else if (status >= 400) counters.push('clientErrors');
    else counters.push('success');

    const error = res.locals.liveLogError as TLiveLogEntry['error'] | undefined;

    recordLiveLog(
      {
        level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
        service: 'api',
        message: `${req.method} ${path} ${status}`,
        method: req.method,
        endpoint: path,
        statusCode: status,
        durationMs,
        requestId,
        ...(error ? { error } : {}),
      },
      counters,
    );
  });

  next();
};

export default requestLogger;
