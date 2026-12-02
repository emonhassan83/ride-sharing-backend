import crypto from 'crypto';
import { Request, Response } from 'express';
import catchAsync from '../../utils/catchAsync';
import { LiveLogService } from './liveLogs.service';
import { renderLiveLogViewer } from './liveLogs.viewer';

const noStore = (res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
};

const stream = catchAsync(async (req: Request, res: Response) => {
  noStore(res);
  const accept = String(req.headers.accept || '');

  // A browser tab navigating here gets a small live viewer that connects back
  // to this same URL with EventSource (which asks for text/event-stream).
  if (!accept.includes('text/event-stream') && accept.includes('text/html')) {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'`,
    );
    res.type('html').send(renderLiveLogViewer(nonce));
    return;
  }

  if (!LiveLogService.canAcceptViewer()) {
    res.status(503).json({ code: 503, message: 'Too many log viewers connected' });
    return;
  }

  const lastEventId = Number(req.headers['last-event-id'] || req.query.lastEventId || 0) || 0;

  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable nginx response buffering
  res.flushHeaders();
  res.write('retry: 3000\n\n');

  await LiveLogService.openStream(res, lastEventId);
});

const stats = catchAsync(async (_req: Request, res: Response) => {
  noStore(res);
  const result = await LiveLogService.getStats();
  res.status(200).type('json').send(JSON.stringify(result, null, 2));
});

export const LiveLogController = { stream, stats };
