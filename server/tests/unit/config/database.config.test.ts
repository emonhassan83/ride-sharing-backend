import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@src/app/config/logger.config', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  errorLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@src/app/modules/liveLogs/liveLogs.utils', () => ({ recordAppError: vi.fn() }));

import {
  MONGO_OPTIONS,
  backoffDelayMs,
  connectDatabase,
  redactMongoUrl,
  registerConnectionEvents,
} from '@src/app/config/database.config';
import { errorLogger, logger } from '@src/app/config/logger.config';

beforeEach(() => vi.clearAllMocks());

describe('MongoDB connection options', () => {
  it('sets explicit timeouts and turns autoIndex off', () => {
    expect(MONGO_OPTIONS).toMatchObject({ serverSelectionTimeoutMS: 10_000, autoIndex: false });
    expect(MONGO_OPTIONS.socketTimeoutMS).toBeGreaterThan(0);
  });

  it('backs off 1s, 2s, 4s … capped at 30s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(backoffDelayMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });

  it('never logs credentials', () => {
    expect(redactMongoUrl('mongodb://admin:s3cret@db:27017/app')).toBe('mongodb://***@db:27017/app');
    expect(redactMongoUrl('mongodb://db:27017/app')).toBe('mongodb://db:27017/app');
  });
});

describe('connectDatabase', () => {
  it('retries a failed first connection with backoff instead of throwing', async () => {
    const connect = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(undefined);
    const sleep = vi.fn(async (_ms: number) => undefined);

    await connectDatabase('mongodb://u:p@db/app', { connect, sleep });

    expect(connect).toHaveBeenCalledTimes(3);
    expect(connect).toHaveBeenCalledWith('mongodb://u:p@db/app', MONGO_OPTIONS);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
    expect(vi.mocked(errorLogger.error).mock.calls.flat().join('\n')).toMatch(/attempt 2 failed/);
    expect(vi.mocked(logger.info).mock.calls.flat().join('\n')).toMatch(/after 3 attempts/);
    expect(vi.mocked(logger.info).mock.calls.flat().join('\n')).not.toContain('u:p');
  });

  it('stops retrying when the process is shutting down', async () => {
    const connect = vi.fn().mockRejectedValue(new Error('down'));
    await expect(
      connectDatabase('mongodb://db/app', { connect, sleep: async () => undefined, shouldStop: () => true }),
    ).rejects.toThrow('down');
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe('registerConnectionEvents', () => {
  it('logs disconnect and reconnect', () => {
    const connection = new EventEmitter();
    registerConnectionEvents(connection as any);

    connection.emit('disconnected');
    expect(vi.mocked(errorLogger.error).mock.calls.flat().join('\n')).toMatch(/MongoDB disconnected/);

    connection.emit('reconnected');
    expect(vi.mocked(logger.info).mock.calls.flat().join('\n')).toMatch(/MongoDB reconnected after \d+s/);
  });
});
