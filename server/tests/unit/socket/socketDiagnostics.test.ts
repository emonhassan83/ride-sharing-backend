/**
 * Plan P0.1: socket connection diagnostics in the live log.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@src/app/modules/liveLogs/liveLogs.utils', () => ({ recordLiveLog: vi.fn() }));

import {
  hashUserKey,
  logSocketAuthRejected,
  logSocketConnected,
  logSocketDisconnected,
  SHORT_LIVED_SOCKET_MS,
  withAckLog,
} from '@src/app/socket/utils/socketDiagnostics';
import { recordLiveLog } from '@src/app/modules/liveLogs/liveLogs.utils';

const USER = '6b1a7a8626aa802730aa6889';
const socket = { conn: { transport: { name: 'websocket' } } };
const lastEntry = () => vi.mocked(recordLiveLog).mock.lastCall?.[0] as any;

describe('hashUserKey', () => {
  it('is stable, 10 letters a-p, and never contains the raw id', () => {
    const a = hashUserKey(USER);
    expect(a).toBe(hashUserKey(USER));
    expect(a).toMatch(/^[a-p]{10}$/);
    expect(a).not.toContain(USER);
  });

  it('differs between users', () => {
    expect(hashUserKey(USER)).not.toBe(hashUserKey('6b1a7a8626aa802730aa6890'));
  });
});

describe('logSocketConnected', () => {
  it('records role, hashed user and transport at info, without the raw id', () => {
    logSocketConnected(socket, 'provider', USER);
    const e = lastEntry();
    expect(e).toMatchObject({ level: 'info', service: 'socket' });
    expect(e.message).toBe(`Socket connected (provider) user=${hashUserKey(USER)} transport=websocket`);
    expect(e.message).not.toContain(USER);
  });
});

describe('logSocketDisconnected', () => {
  it('a short-lived socket is a warning with reason, lifetime and the other-socket count', () => {
    logSocketDisconnected({
      socket, role: 'provider', userId: USER, reason: 'transport close', connectedAt: Date.now() - 2700, otherSockets: 0,
    });
    const e = lastEntry();
    expect(e.level).toBe('warn');
    expect(e.message).toMatch(
      new RegExp(`^Socket disconnected \\(provider\\): transport close user=${hashUserKey(USER)} lifetime=27\\d\\dms transport=websocket otherSockets=0 short-lived$`),
    );
    expect(e.durationMs).toBeGreaterThanOrEqual(2700);
  });

  it('a long-lived socket is info and not marked short-lived', () => {
    logSocketDisconnected({
      socket, role: 'user', userId: USER, reason: 'client namespace disconnect',
      connectedAt: Date.now() - SHORT_LIVED_SOCKET_MS - 5000, otherSockets: 1,
    });
    const e = lastEntry();
    expect(e.level).toBe('info');
    expect(e.message).toContain('otherSockets=1');
    expect(e.message).not.toContain('short-lived');
  });

  it('the message survives the live-log sanitizer unchanged (no digit runs to redact)', async () => {
    const { sanitizeLogText } = await vi.importActual<typeof import('@src/app/modules/liveLogs/liveLogs.utils')>(
      '@src/app/modules/liveLogs/liveLogs.utils',
    );
    logSocketDisconnected({
      socket, role: 'provider', userId: USER, reason: 'transport close', connectedAt: Date.now() - 123456, otherSockets: 0,
    });
    const { message } = lastEntry();
    expect(sanitizeLogText(message)).toBe(message);
  });
});

describe('logSocketAuthRejected', () => {
  it('records the reason code at warn, with a hashed user when known', () => {
    logSocketAuthRejected('BLOCKED', USER);
    expect(lastEntry()).toMatchObject({ level: 'warn', message: `Socket auth rejected: BLOCKED user=${hashUserKey(USER)}` });
    logSocketAuthRejected('INVALID_TOKEN');
    expect(lastEntry()).toMatchObject({ level: 'warn', message: 'Socket auth rejected: INVALID_TOKEN' });
  });

  it('an unexpected auth failure is an error', () => {
    logSocketAuthRejected('AUTH_ERROR');
    expect(lastEntry()).toMatchObject({ level: 'error' });
  });
});

describe('withAckLog (plan P1.3)', () => {
  const driverSocket = { auth: { _id: USER, role: 'provider' } };

  it('passes the response (and any extra args) to the client callback unchanged', () => {
    const cb = vi.fn();
    const response = { success: false, code: 'NOT_FOUND', message: 'Ride not found' };
    withAckLog('driver:accept-ride', driverSocket, cb)(response, 'extra');
    expect(cb).toHaveBeenCalledWith(response, 'extra');
    expect(cb.mock.calls[0][0]).toBe(response);
  });

  it('a failed ack is a warning with event, role, code, hashed user and duration', () => {
    withAckLog('driver:accept-ride', driverSocket, vi.fn())({ success: false, code: 'NOT_FOUND', message: 'Ride not found' });
    const e = lastEntry();
    expect(e).toMatchObject({ level: 'warn', service: 'socket' });
    expect(e.message).toBe(
      `Socket event driver:accept-ride (provider) failed code=NOT_FOUND user=${hashUserKey(USER)}: Ride not found`,
    );
    expect(typeof e.durationMs).toBe('number');
  });

  it('a successful ack is info', () => {
    withAckLog('driver:complete-trip', driverSocket, vi.fn())({ success: true, message: 'done' });
    expect(lastEntry()).toMatchObject({ level: 'info' });
    expect(lastEntry().message).toBe(`Socket event driver:complete-trip (provider) ok code=OK user=${hashUserKey(USER)}`);
  });

  it('records once even if the handler calls the ack twice', () => {
    const cb = vi.fn();
    const ack = withAckLog('driver:start-trip', driverSocket, cb);
    ack({ success: true });
    ack({ success: true });
    expect(cb).toHaveBeenCalledTimes(2);
    expect(recordLiveLog).toHaveBeenCalledTimes(1);
  });

  it('high-frequency / unlisted events and missing callbacks are returned untouched', () => {
    const cb = vi.fn();
    expect(withAckLog('driver:location-update', driverSocket, cb)).toBe(cb);
    expect(withAckLog('send-message', driverSocket, cb)).toBe(cb);
    expect(withAckLog('driver:accept-ride', driverSocket, undefined)).toBeUndefined();
    expect(recordLiveLog).not.toHaveBeenCalled();
  });

  it('a logging failure never breaks the ack', () => {
    vi.mocked(recordLiveLog).mockImplementation(() => {
      throw new Error('boom');
    });
    const cb = vi.fn();
    withAckLog('driver:accept-ride', driverSocket, cb)({ success: true });
    expect(cb).toHaveBeenCalledTimes(1);
  });
});
