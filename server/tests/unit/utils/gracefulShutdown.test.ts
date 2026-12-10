import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createShutdown, trackInFlightRequests } from '@src/app/utils/gracefulShutdown';

const makeDeps = (overrides: Record<string, unknown> = {}) => {
  const order: string[] = [];
  const mark = (name: string) => async () => {
    order.push(name);
  };
  const deps = {
    stopAccepting: mark('stopAccepting'),
    inFlightCount: () => 0,
    stopJobs: mark('stopJobs'),
    closeSockets: mark('closeSockets'),
    closeConnections: mark('closeConnections'),
    closeQueues: mark('closeQueues'),
    closeRedis: mark('closeRedis'),
    closeDatabase: mark('closeDatabase'),
    log: vi.fn(),
    logError: vi.fn(),
    exit: vi.fn((code: number) => {
      order.push(`exit:${code}`);
    }),
    drainTimeoutMs: 200,
    disconnectGraceMs: 5,
    pollMs: 5,
    ...overrides,
  };
  return { deps, order };
};

describe('graceful shutdown', () => {
  it('stops accepting, drains, closes sockets, then Redis and MongoDB, then exits 0', async () => {
    const { deps, order } = makeDeps();
    await createShutdown(deps as any)('SIGTERM');
    expect(order).toEqual([
      'stopAccepting', 'stopJobs', 'closeSockets', 'closeConnections',
      'closeQueues', 'closeRedis', 'closeDatabase', 'exit:0',
    ]);
  });

  it('waits for in-flight requests before closing sockets', async () => {
    let inFlight = 2;
    setTimeout(() => (inFlight = 0), 60);
    const { deps, order } = makeDeps({ inFlightCount: () => inFlight });
    const started = Date.now();
    await createShutdown(deps as any)('SIGTERM');
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(order.indexOf('closeSockets')).toBeGreaterThan(order.indexOf('stopAccepting'));
    expect(deps.log.mock.calls.flat().join('\n')).toMatch(/all in-flight requests finished/);
  });

  it('gives up on a request that never finishes after the drain timeout', async () => {
    const { deps, order } = makeDeps({ inFlightCount: () => 1, drainTimeoutMs: 80 });
    const started = Date.now();
    await createShutdown(deps as any)('SIGTERM');
    expect(Date.now() - started).toBeGreaterThanOrEqual(75);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(deps.log.mock.calls.flat().join('\n')).toMatch(/1 request\(s\) still running after 80 ms/);
    expect(order[order.length - 1]).toBe('exit:0');
  });

  it('a failing step is logged and the rest still runs', async () => {
    const { deps, order } = makeDeps({
      closeRedis: async () => {
        throw new Error('redis gone');
      },
    });
    await createShutdown(deps as any)('SIGINT');
    expect(deps.logError.mock.calls.flat().join('\n')).toMatch(/close Redis failed: redis gone/);
    expect(order.slice(-2)).toEqual(['closeDatabase', 'exit:0']);
  });

  it('a step that hangs is abandoned after its timeout', async () => {
    const { deps, order } = makeDeps({ closeSockets: () => new Promise(() => undefined), socketCloseTimeoutMs: 30 });
    await createShutdown(deps as any)('SIGTERM');
    expect(deps.logError.mock.calls.flat().join('\n')).toMatch(/close Socket.IO did not finish within 30 ms/);
    expect(order[order.length - 1]).toBe('exit:0');
  });

  it('a second signal exits immediately with code 1', async () => {
    const { deps } = makeDeps({ inFlightCount: () => 1, drainTimeoutMs: 100 });
    const shutdown = createShutdown(deps as any);
    const first = shutdown('SIGTERM');
    await shutdown('SIGTERM');
    expect(deps.exit).toHaveBeenCalledWith(1);
    await first;
  });
});

describe('trackInFlightRequests', () => {
  it('counts API requests until the response closes and ignores socket.io / log stream', () => {
    const server = new EventEmitter();
    const tracker = trackInFlightRequests(server as any);
    const res = new EventEmitter();
    server.emit('request', { url: '/api/v1/ride/1' }, res);
    server.emit('request', { url: '/socket.io/?EIO=4' }, new EventEmitter());
    server.emit('request', { url: '/api/internal/logs/stream' }, new EventEmitter());
    expect(tracker.count()).toBe(1);
    res.emit('close');
    expect(tracker.count()).toBe(0);
  });
});
