/**
 * REST bug fixes: select-role admin guard, Stripe OAuth callback auth,
 * change-password field names, refund / location-history populate, payments dashboard.
 * Real MongoDB / Redis / app code; only Stripe and Twilio are faked here.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fakeStripe = vi.hoisted(() => ({
  oauth: { token: vi.fn() },
}));
vi.mock('stripe', () => ({
  default: class {
    constructor() {
      return fakeStripe;
    }
  },
}));
vi.mock('twilio', () => ({
  default: () => ({ messages: { create: async () => ({ sid: 'SM_test' }) } }),
}));

import app from '../../src/app';
import initializeSocketIO, { getIO } from '../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import { MONGO_OPTIONS } from '../../src/app/config/database.config';
import { createToken } from '../../src/app/modules/auth/auth.utils';
import { User } from '../../src/app/modules/user/user.model';
import { Refund } from '../../src/app/modules/refund/refund.model';
import { LocationHistory } from '../../src/app/modules/locationHistory/locationHistory.model';
import { getEmailQueueInstance } from '../../src/app/utils/queueHelper';
import { startServer } from './contract/contractKit';

const ACCESS = 'it-access-secret';
const PASSWORD = 'Passw0rd!x';

let srv: Awaited<ReturnType<typeof startServer>>;
let seq = 0;

type Role = 'user' | 'provider' | 'admin';
type TUser = { id: string; token: string; email: string; role: Role };

const mk = async (role: Role): Promise<TUser> => {
  seq += 1;
  const email = `p1d-${role}-${seq}@example.com`;
  const u = await User.create({
    status: 'active',
    isKycVerified: true,
    isDeleted: false,
    isSignUpOtpVerified: true,
    language: 'en',
    name: `P1D ${role} ${seq}`,
    email,
    phone: `+3579800${String(seq).padStart(4, '0')}`,
    countryCode: '+357',
    password: PASSWORD,
    role,
  } as any);
  const token = createToken({ userId: u._id, email, role }, ACCESS, '1h');
  return { id: String(u._id), token, email, role };
};

const call = (method: string, path: string, token?: string, body?: unknown) =>
  srv.api(path, { method, token, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string, MONGO_OPTIONS);
  await mongoose.connection.dropDatabase();
  await connectRedis();
  await getRedisClient().flushdb();
  srv = await startServer(app, initializeSocketIO);
});

afterAll(async () => {
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  await srv.close();
  try {
    await (await getEmailQueueInstance()).close();
  } catch {
    /* ignore */
  }
  await getRedisClient().quit();
  await mongoose.disconnect();
});

describe('select-role', () => {
  for (const method of ['POST', 'PUT']) {
    it(`${method} /auth/select-role: an admin cannot change their own role`, async () => {
      const admin = await mk('admin');
      const res = await call(method, '/auth/select-role', admin.token, { role: 'provider' });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.message).toBe('An admin cannot change their own role');
      const stored = await User.findById(admin.id).lean();
      expect(stored?.role).toBe('admin');
    });
  }

  it('a rider can still switch to provider', async () => {
    const rider = await mk('user');
    const res = await call('POST', '/auth/select-role', rider.token, { role: 'provider' });
    expect(res.status).toBe(200);
    expect((await User.findById(rider.id).lean())?.role).toBe('provider');
  });
});

describe('stripe oauth callback', () => {
  it('rejects an unauthenticated callback without touching any user', async () => {
    fakeStripe.oauth.token.mockReset().mockResolvedValue({ stripe_user_id: 'acct_p1d' });
    const res = await call('GET', '/stripe/oauth/callback?code=ac_test');
    expect(res.status).toBe(401);
    expect(fakeStripe.oauth.token).not.toHaveBeenCalled();
    expect(await User.countDocuments({ stripeAccountId: 'acct_p1d' })).toBe(0);
  });

  it('rejects a rider (callback is driver-only)', async () => {
    const rider = await mk('user');
    const res = await call('GET', '/stripe/oauth/callback?code=ac_test', rider.token);
    expect(res.status).toBe(403);
  });

  it('links the Stripe account of the authenticated driver', async () => {
    fakeStripe.oauth.token.mockReset().mockResolvedValue({ stripe_user_id: 'acct_p1d_drv' });
    const driver = await mk('provider');
    const res = await srv.api('/stripe/oauth/callback?code=ac_test', { token: driver.token, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect((await User.findById(driver.id).lean())?.stripeAccountId).toBe('acct_p1d_drv');
  });
});

describe('change-password', () => {
  it('changes the password with the client body; the old password stops working', async () => {
    const rider = await mk('user');
    const res = await call('POST', '/auth/change-password', rider.token, {
      currentPassword: PASSWORD,
      password: 'NewPassw0rd!',
      confirmPassword: 'NewPassw0rd!',
    });
    expect(res.status).toBe(200);

    const oldLogin = await call('POST', '/auth/login-with-email', undefined, {
      email: rider.email, password: PASSWORD, role: 'user',
    });
    expect(oldLogin.status).toBeGreaterThanOrEqual(400);
    expect(oldLogin.status).toBeLessThan(500);

    const newLogin = await call('POST', '/auth/login-with-email', undefined, {
      email: rider.email, password: 'NewPassw0rd!', role: 'user',
    });
    expect(newLogin.status).toBe(200);
  });

  it('rejects a wrong current password with 403 and keeps the password', async () => {
    const rider = await mk('user');
    const res = await call('POST', '/auth/change-password', rider.token, {
      currentPassword: 'WrongPassw0rd!',
      password: 'NewPassw0rd!',
      confirmPassword: 'NewPassw0rd!',
    });
    expect(res.status).toBe(403);
    const login = await call('POST', '/auth/login-with-email', undefined, {
      email: rider.email, password: PASSWORD, role: 'user',
    });
    expect(login.status).toBe(200);
  });

  it('rejects a confirmPassword mismatch with 400', async () => {
    const rider = await mk('user');
    const res = await call('POST', '/auth/change-password', rider.token, {
      currentPassword: PASSWORD,
      password: 'NewPassw0rd!',
      confirmPassword: 'OtherPassw0rd!',
    });
    expect(res.status).toBe(400);
  });
});

describe('refund and location-history detail', () => {
  it('GET /refunds/:id returns 200 with the ride populated', async () => {
    const admin = await mk('admin');
    const rider = await mk('user');
    const ride = new mongoose.Types.ObjectId();
    const refund = await Refund.create({
      user: rider.id, ride, type: 'cancel_ride', amount: 5, reason: 'Ride cancelled', note: 'test',
    } as any);
    const res = await call('GET', `/refunds/${refund._id}`, admin.token);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.user.email).toBe(rider.email);
  });

  it('GET /location-histories/ride/:rideId returns 200 with driver and passengers populated', async () => {
    const admin = await mk('admin');
    const driver = await mk('provider');
    const rider = await mk('user');
    const rideId = new mongoose.Types.ObjectId();
    await LocationHistory.create({
      rideId, driverId: driver.id, passengerIds: [rider.id],
      locations: [{ lat: 35.17, lng: 33.36, event: 'TRIP_STARTED' }],
      startTime: new Date(Date.now() - 3600_000), endTime: new Date(Date.now() - 1800_000),
      totalDistance: 10, totalDuration: 30, averageSpeed: 20, maxSpeed: 40,
    } as any);
    const res = await call('GET', `/location-histories/ride/${rideId}`, admin.token);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.driverId.email).toBe(driver.email);
    expect(body.data.passengerIds[0].email).toBe(rider.email);
  });
});

describe('payments dashboard', () => {
  it('GET /payments/dashboard-data responds to an admin', async () => {
    const admin = await mk('admin');
    const res = await srv.api('/payments/dashboard-data', { token: admin.token, signal: AbortSignal.timeout(5000) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.data.totalEarning).toBe('number');
    expect(typeof body.data.totalRefunded).toBe('number');
    expect(body.data.salesReport).toBeTruthy();
  });

  it('GET /payments/dashboard-data is admin-only', async () => {
    const rider = await mk('user');
    const driver = await mk('provider');
    expect((await call('GET', '/payments/dashboard-data', rider.token)).status).toBe(403);
    expect((await call('GET', '/payments/dashboard-data', driver.token)).status).toBe(403);
    expect((await call('GET', '/payments/dashboard-data')).status).toBe(401);
  });
});
