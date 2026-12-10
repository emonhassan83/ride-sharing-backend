/**
 * Plan P2.3: the start-OTP socket handlers (registered in socket.event.ts without
 * eventHandler) now localize their ack message, keep the response shape, and no
 * longer send raw internal error text to the app.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@src/app/utils/rideStartOtp.utils', () => ({
  sendRideStartOtp: vi.fn(),
  verifyRideStartOtp: vi.fn(),
  isPassengerStartOtpVerified: vi.fn(),
  getRideStartOtpKey: vi.fn(),
}));
vi.mock('@src/app/modules/liveLogs/liveLogs.utils', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordAppError: vi.fn(),
  recordLiveLog: vi.fn(),
}));

import registerSocketEvents from '@src/app/socket/socket.event';
import { sendRideStartOtp, verifyRideStartOtp } from '@src/app/utils/rideStartOtp.utils';
import { recordAppError } from '@src/app/modules/liveLogs/liveLogs.utils';
import ApiError from '@src/app/errors/ApiError';

const SENT_EN = 'Ride start OTP sent to passenger phone, notification, and email successfully.';
const EXPIRED_EN = 'Ride start OTP has expired or was not requested. Please request a new OTP.';
const locale = (lang: string) =>
  JSON.parse(
    fs.readFileSync(path.join(__dirname, `../../../src/app/i18n/locales/${lang}/translation.json`), 'utf8'),
  ).messages as Record<string, string>;

/** Registers the real events on a fake socket and returns the handler of `event`. */
const handlerFor = (event: string, language = 'en') => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const socket: any = {
    auth: { _id: 'driver-1', role: 'provider', language },
    handshake: { auth: {}, headers: {} },
    on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
    emit: vi.fn(),
  };
  registerSocketEvents(socket);
  return handlers.get(event)!;
};

const call = async (event: string, data: unknown, language?: string) => {
  const ack = vi.fn();
  await handlerFor(event, language)(data, ack);
  return ack.mock.calls[0]?.[0];
};

describe('start-OTP socket handlers', () => {
  it('success ack is translated to the socket language, shape unchanged', async () => {
    vi.mocked(sendRideStartOtp).mockResolvedValue({ rideId: 'r1', expiresInSeconds: 300 } as any);
    const el = locale('el')[SENT_EN];
    expect(el).toBeTruthy();
    expect(el).not.toBe(SENT_EN);

    const res = await call('driver:send-start-otp', { rideId: 'r1' }, 'el');

    expect(res).toEqual({ success: true, message: el, data: { rideId: 'r1', expiresInSeconds: 300 } });
  });

  it('English stays English', async () => {
    vi.mocked(sendRideStartOtp).mockResolvedValue({} as any);
    expect((await call('passenger:send-start-otp', { rideId: 'r1' }, 'en')).message).toBe(SENT_EN);
  });

  it('a user-facing ApiError keeps its (translated) message', async () => {
    vi.mocked(verifyRideStartOtp).mockRejectedValue(new ApiError(400, EXPIRED_EN));
    const res = await call('driver:verify-start-otp', { rideId: 'r1', otp: '123456' }, 'ru');
    expect(res).toEqual({ success: false, message: locale('ru')[EXPIRED_EN] });
    expect(recordAppError).not.toHaveBeenCalled();
  });

  it('an internal error is not leaked to the app and is recorded', async () => {
    const internal = new Error('E11000 duplicate key error collection: passengers');
    vi.mocked(verifyRideStartOtp).mockRejectedValue(internal);
    const res = await call('passenger:verify-start-otp', { rideId: 'r1', otp: '1' }, 'en');
    expect(res).toEqual({ success: false, message: 'Failed to verify ride start OTP' });
    expect(recordAppError).toHaveBeenCalledWith('socket', 'Failed to verify ride start OTP (unexpected error)', internal);
  });

  it('a 5xx ApiError is treated as internal too', async () => {
    vi.mocked(sendRideStartOtp).mockRejectedValue(new ApiError(500, 'Twilio credentials missing'));
    const res = await call('driver:send-start-otp', { rideId: 'r1' }, 'en');
    expect(res.message).toBe('Failed to send ride start OTP');
  });

  it('a client without an ack callback does not crash the handler', async () => {
    vi.mocked(sendRideStartOtp).mockResolvedValue({} as any);
    await expect(handlerFor('driver:send-start-otp')({ rideId: 'r1' }, undefined)).resolves.toBeUndefined();
  });
});
