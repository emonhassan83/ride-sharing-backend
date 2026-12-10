/**
 * Plan P1.4: successful `GET /` uptime probes stay out of the live-log history;
 * everything else is recorded exactly as before.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@src/app/modules/liveLogs/liveLogs.utils', () => ({ recordLiveLog: vi.fn() }));
vi.mock('@src/app/modules/liveLogs/liveLogs.monitor', () => ({ recordRequestMetric: vi.fn() }));

import requestLogger from '@src/app/middlewares/requestLogger';
import { recordLiveLog } from '@src/app/modules/liveLogs/liveLogs.utils';
import { recordRequestMetric } from '@src/app/modules/liveLogs/liveLogs.monitor';

const runRequest = (method: string, url: string, statusCode: number) => {
  const req: any = { method, originalUrl: url, headers: {} };
  const res: any = Object.assign(new EventEmitter(), { statusCode, locals: {}, setHeader: vi.fn() });
  const next = vi.fn();
  requestLogger(req, res, next);
  expect(next).toHaveBeenCalledTimes(1);
  res.emit('finish');
};

describe('requestLogger', () => {
  it('a successful GET / probe is not recorded (but still feeds the request metric)', () => {
    runRequest('GET', '/', 201);
    runRequest('GET', '/?ping=1', 200);
    expect(recordLiveLog).not.toHaveBeenCalled();
    expect(recordRequestMetric).toHaveBeenCalledTimes(2);
  });

  it('a failing GET / is recorded', () => {
    runRequest('GET', '/', 500);
    expect(recordLiveLog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordLiveLog).mock.calls[0][0]).toMatchObject({ level: 'error', endpoint: '/', statusCode: 500 });
  });

  it('other routes, and other methods on /, are recorded as before', () => {
    runRequest('GET', '/api/v1/setting/generals', 200);
    runRequest('POST', '/', 201);
    expect(recordLiveLog).toHaveBeenCalledTimes(2);
    expect(vi.mocked(recordLiveLog).mock.calls[0][1]).toEqual(['requests', 'success']);
  });

  it('the log endpoints themselves are still skipped', () => {
    runRequest('GET', '/api/internal/logs/stats', 200);
    expect(recordLiveLog).not.toHaveBeenCalled();
  });
});
