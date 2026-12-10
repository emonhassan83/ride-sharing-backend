/**
 * Socket reliability (docs/socket_failer_plan.md, section 4.1), end to end against
 * REAL MongoDB + Redis, the real Express app and the real Socket.io server with JWT
 * auth. Only Firebase / Google Maps are faked (setup.ts).
 *
 * Covers: socket setup time under DB latency, reconnects after network drops,
 * repeated drops, multi-device riders, concurrent rides, a full private-ride
 * lifecycle with start-OTP delivery counts, and the diagnostic log entries.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import app from '../../src/app';
import initializeSocketIO, { getIO, onlineUsers } from '../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import { getChatPushQueue, initChatPushWorker } from '../../src/app/queues/chatPush.queue';
import { createToken } from '../../src/app/modules/auth/auth.utils';
import { User } from '../../src/app/modules/user/user.model';
import { Vehicle } from '../../src/app/modules/vehicle/vehicle.model';
import { Ride } from '../../src/app/modules/ride/ride.model';
import { Passenger } from '../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../src/app/modules/booking/booking.model';
import { Payment } from '../../src/app/modules/payment/payment.model';
import { Setting } from '../../src/app/modules/settings/settings.model';
import { getRideStartOtpKey } from '../../src/app/utils/rideStartOtp.utils';
import { connectClient, localParts, wait, type RawClient } from './helpers';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const tomorrow = localParts(new Date(Date.now() + 26 * 3600_000)).date;

let server: http.Server;
let port: number;
const opened: RawClient[] = [];

type TUser = { id: string; token: string };
let seq = 0;
const makeUser = async (role: 'user' | 'provider'): Promise<TUser> => {
  seq += 1;
  const n = seq; // captured: concurrent makeUser calls must not share it
  const email = `rel-${role}-${n}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `Rel ${role} ${n}`, email, phone: `+3579700${String(n).padStart(4, '0')}`, role,
    fcmToken: `fcm-rel-${role}-${n}`,
    ...(role === 'provider' ? { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } } : {}),
  } as any);
  if (role === 'provider') {
    await Vehicle.create({ userId: u._id, name: 'Skoda Octavia', number: `REL ${n}`, year: 2022, seats: 4, isDefault: true } as any);
  }
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

const connect = async (u: TUser) => {
  const c = await connectClient(port, u.token);
  opened.push(c);
  return c;
};

const makeRide = async (riderId: string) => {
  const ride = await Ride.create({
    type: 'private', rideCreatedBy: riderId, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: tomorrow, departureTime: '10:00', totalSeats: 0, status: 'pending',
  } as any);
  const passenger = await Passenger.create({
    userId: riderId, rideId: ride._id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: tomorrow, departureTime: '10:00', requestedSeats: 1, fareType: 'day', estimatedFare: 20,
    status: 'pending', paymentStatus: 'authorized',
  } as any);
  await Booking.create({
    passengerId: passenger._id, userId: riderId, rideId: ride._id, totalFare: 20, amountPaid: 0, paymentStatus: 'authorized',
  } as any);
  return { rideId: String(ride._id), passengerId: String(passenger._id) };
};

/** User ids of the sockets currently in a room. */
const membersOf = async (room: string) =>
  (await getIO().in(room).fetchSockets()).map((s) => String((s.data as any)?.user?._id));

const waitUntil = async (check: () => Promise<boolean> | boolean, timeoutMs = 5000, stepMs = 10) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return true;
    await wait(stepMs);
  }
  return false;
};

const recentLogs = async () =>
  (await getRedisClient().lrange('logs:live:recent', 0, 200)).map((x) => JSON.parse(x));

/** Adds `ms` to every Mongoose query, like a database ~ms away. */
const injectDbLatency = (ms: number) => {
  const original = mongoose.Query.prototype.exec;
  const spy = vi.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(async function (this: any, ...args: any[]) {
    await wait(ms);
    return original.apply(this, args as any);
  });
  return () => spy.mockRestore();
};

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.syncIndexes(), Ride.syncIndexes(), Passenger.syncIndexes(), Booking.syncIndexes(),
    Vehicle.syncIndexes(), Payment.syncIndexes(),
  ]);
  await connectRedis();
  await getRedisClient().flushdb();
  server = http.createServer(app);
  initializeSocketIO(server);
  initChatPushWorker();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
  // Open the trip-start window so start-trip works for tomorrow's fixture rides.
  await Setting.updateOne(
    { key: 'tripStartEarlyWindowMinutes' },
    { $set: { key: 'tripStartEarlyWindowMinutes', value: 3 * 24 * 60 } },
    { upsert: true },
  );
});

afterAll(async () => {
  opened.forEach((c) => c.close());
  await wait(300);
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  await new Promise<void>((r) => server.close(() => r()));
  await initChatPushWorker().close();
  await getChatPushQueue().close();
  await getRedisClient().quit();
  await mongoose.disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
describe('setup time under database latency (C3)', () => {
  it('a reconnecting driver with an accepted ride is back in the ride room quickly', async () => {
    const driver = await makeUser('provider');
    const rider = await makeUser('user');
    const d1 = await connect(driver);
    expect((await d1.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    const r = await makeRide(rider.id);
    expect((await d1.request('driver:accept-ride', { rideId: r.rideId, passengerId: r.passengerId }))?.success).toBe(true);
    d1.terminate();
    await wait(300);

    const DELAY = 150;
    const restore = injectDbLatency(DELAY);
    try {
      const t0 = Date.now();
      const d2 = await connect(driver);
      const tConnected = Date.now() - t0;
      const joined = await waitUntil(async () => (await membersOf(`ride:${r.rideId}`)).includes(driver.id), 8000, 5);
      const tJoined = Date.now() - t0;
      await d2.waitFor('driver:status', 8000);
      const tStatus = Date.now() - t0;
      // Recorded in the plan's progress log.
      console.info(`[measure] delay=${DELAY}ms handshake=${tConnected}ms rideRoomJoin=${tJoined}ms driverStatus=${tStatus}ms`);
      process.stdout.write(`[measure] delay=${DELAY}ms handshake=${tConnected}ms rideRoomJoin=${tJoined}ms driverStatus=${tStatus}ms\n`);

      expect(joined).toBe(true);
      // Two dependent round-trips (auth, then the active-ride lookup) plus overhead.
      expect(tJoined).toBeLessThan(DELAY * 4);
    } finally {
      restore();
    }
  });
});

describe('reconnects after network drops', () => {
  it('driver and rider both rejoin the ride room after a drop and receive the next broadcast', async () => {
    const driver = await makeUser('provider');
    const rider = await makeUser('user');
    const d1 = await connect(driver);
    expect((await d1.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    const r1 = await connect(rider);
    const ride = await makeRide(rider.id);
    expect((await d1.request('driver:accept-ride', { rideId: ride.rideId, passengerId: ride.passengerId }))?.success).toBe(true);

    d1.terminate();
    r1.terminate();
    await waitUntil(async () => (await membersOf(`ride:${ride.rideId}`)).length === 0);
    expect(await membersOf(`ride:${ride.rideId}`)).toEqual([]);

    const d2 = await connect(driver);
    const r2 = await connect(rider);
    const both = await waitUntil(async () => {
      const m = await membersOf(`ride:${ride.rideId}`);
      return m.includes(driver.id) && m.includes(rider.id);
    });
    expect(both).toBe(true);

    getIO().to(`ride:${ride.rideId}`).emit('test:ride-broadcast', { n: 1 });
    expect(await d2.waitFor('test:ride-broadcast')).toEqual({ n: 1 });
    expect(await r2.waitFor('test:ride-broadcast')).toEqual({ n: 1 });
    // The driver stays online across the drop.
    expect((await User.findById(driver.id).lean())?.isOnline).toBe(true);
  });

  it('10 rapid drop/reconnect cycles leave exactly one live driver socket, still online', async () => {
    const driver = await makeUser('provider');
    const first = await connect(driver);
    expect((await first.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    first.terminate();

    let last: RawClient | null = null;
    for (let i = 0; i < 10; i++) {
      last = await connect(driver);
      await wait(50 + Math.floor(Math.random() * 100));
      if (i < 9) last.terminate();
    }
    await wait(500);

    const sockets = await getIO().in(`user:${driver.id}`).fetchSockets();
    expect(sockets).toHaveLength(1);
    expect(onlineUsers[driver.id]?.id).toBe(sockets[0].id);
    expect((await User.findById(driver.id).lean())?.isOnline).toBe(true);
    expect(await getRedisClient().sismember('users:online', driver.id)).toBe(1);
    // The surviving socket still works.
    expect((await last!.request('driver:location-update', { ...PICKUP }))?.success).toBe(true);
  });
});

describe('multi-device rider', () => {
  it('P1.1: after accept, BOTH of the rider\'s sockets are in the ride room', async () => {
    const driver = await makeUser('provider');
    const rider = await makeUser('user');
    const d = await connect(driver);
    expect((await d.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    const older = await connect(rider);
    const newer = await connect(rider);
    const ride = await makeRide(rider.id); // created after both connected: no rejoin on connect

    expect((await d.request('driver:accept-ride', { rideId: ride.rideId, passengerId: ride.passengerId }))?.success).toBe(true);
    await wait(200);

    const riderSocketsInRoom = (await membersOf(`ride:${ride.rideId}`)).filter((id) => id === rider.id);
    expect(riderSocketsInRoom).toHaveLength(2);
    getIO().to(`ride:${ride.rideId}`).emit('test:ride-broadcast', { n: 2 });
    expect(await older.waitFor('test:ride-broadcast')).toEqual({ n: 2 });
    expect(await newer.waitFor('test:ride-broadcast')).toEqual({ n: 2 });
  });

  it('P1.2: closing the NEWER socket keeps the rider online on the older one', async () => {
    const rider = await makeUser('user');
    const older = await connect(rider);
    const newer = await connect(rider);
    await wait(200);

    newer.close();
    await wait(400);

    expect(await getRedisClient().sismember('users:online', rider.id)).toBe(1);
    expect(onlineUsers[rider.id]).toBeDefined();
    const live = await getIO().in(`user:${rider.id}`).fetchSockets();
    expect(live).toHaveLength(1);
    expect(onlineUsers[rider.id]?.id).toBe(live[0].id);
    getIO().to(`user:${rider.id}`).emit('test:user-broadcast', { n: 3 });
    expect(await older.waitFor('test:user-broadcast')).toEqual({ n: 3 });
  });

  it('closing the LAST socket still marks the rider offline (unchanged behaviour)', async () => {
    const rider = await makeUser('user');
    const only = await connect(rider);
    await wait(200);
    expect(await getRedisClient().sismember('users:online', rider.id)).toBe(1);

    only.close();
    await waitUntil(async () => (await getRedisClient().sismember('users:online', rider.id)) === 0);

    expect(await getRedisClient().sismember('users:online', rider.id)).toBe(0);
    expect(onlineUsers[rider.id]).toBeUndefined();
    expect((await User.findById(rider.id).lean())?.isOnline).toBe(false);
  });
});

describe('concurrent rides', () => {
  it('two rides at once: each rider only gets their own ride events', async () => {
    const [drA, drB, riA, riB] = await Promise.all([
      makeUser('provider'), makeUser('provider'), makeUser('user'), makeUser('user'),
    ]);
    const [dA, dB, rA, rB] = await Promise.all([connect(drA), connect(drB), connect(riA), connect(riB)]);
    expect((await dA.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    expect((await dB.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    const [rideA, rideB] = await Promise.all([makeRide(riA.id), makeRide(riB.id)]);

    const acks = await Promise.all([
      dA.request('driver:accept-ride', { rideId: rideA.rideId, passengerId: rideA.passengerId }),
      dB.request('driver:accept-ride', { rideId: rideB.rideId, passengerId: rideB.passengerId }),
    ]);
    expect(acks.map((a) => a?.success)).toEqual([true, true]);

    const starts = await Promise.all([
      dA.request('driver:start-trip', { rideId: rideA.rideId }),
      dB.request('driver:start-trip', { rideId: rideB.rideId }),
    ]);
    expect(starts.map((s) => s?.success)).toEqual([true, true]);
    await wait(500);

    const startedA = rA.named('ride:trip-started').map((e) => String(e.rideId));
    const startedB = rB.named('ride:trip-started').map((e) => String(e.rideId));
    expect(startedA).toEqual([rideA.rideId]);
    expect(startedB).toEqual([rideB.rideId]);
    expect(await membersOf(`ride:${rideA.rideId}`)).not.toContain(riB.id);
    expect(await membersOf(`ride:${rideB.rideId}`)).not.toContain(riA.id);
  });
});

describe('full private-ride lifecycle over sockets', () => {
  it('accept -> start -> arrived -> OTP -> pickup -> drop-off -> complete, each event delivered once', async () => {
    const driver = await makeUser('provider');
    const rider = await makeUser('user');
    const d = await connect(driver);
    expect((await d.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    const r = await connect(rider);
    const ride = await makeRide(rider.id);
    // Like the ride:request handler: the requesting socket is also in passenger:<id>.
    getIO().in(`user:${rider.id}`).socketsJoin(`passenger:${ride.passengerId}`);

    const steps: Record<string, any> = {};
    steps.accept = await d.request('driver:accept-ride', { rideId: ride.rideId, passengerId: ride.passengerId });
    await r.waitFor('ride:driver-accepted');
    steps.start = await d.request('driver:start-trip', { rideId: ride.rideId });
    await r.waitFor('ride:trip-started');
    steps.arrived = await d.request('driver:arrived-pickup', { rideId: ride.rideId, ...PICKUP });
    await r.waitFor('ride:driver-arrived');
    await wait(500); // the start OTP is issued at arrival (B-09)

    // Arrival delivers the code by push/SMS/email only (inApp: false). The in-app
    // popup comes when the driver asks for the code:
    steps.sendOtp = await d.request('driver:send-start-otp', { rideId: ride.rideId, passengerId: ride.passengerId });
    await wait(300);
    const otp = await getRedisClient().get(getRideStartOtpKey(ride.rideId, ride.passengerId));
    expect(otp).toMatch(/^\d{6}$/);
    steps.verify = await d.request('driver:verify-start-otp', { rideId: ride.rideId, passengerId: ride.passengerId, otp });
    await wait(300);
    // verify-start-otp consumed the code and approved the start, so pickup goes without it.
    steps.pickup = await d.request('driver:pickup-ride', { rideId: ride.rideId, passengerId: ride.passengerId });
    steps.drop = await d.request('driver:drop-off-passenger', { rideId: ride.rideId });
    steps.complete = await d.request('driver:complete-trip', { rideId: ride.rideId });
    await wait(500);
    steps.rate = await r.request('ride:submit-rating', { rideId: ride.rideId, rating: 5, feedback: 'Great' });
    await wait(300);

    for (const [name, ack] of Object.entries(steps)) {
      expect({ name, success: ack?.success, message: ack?.success ? undefined : ack?.message }).toEqual({
        name,
        success: true,
        message: undefined,
      });
    }
    expect(r.named('ride:driver-accepted')).toHaveLength(1);
    // Documented contract (APP_INTEGRATION_ROUND4.md): the legacy copy at "start"
    // (phase driver_en_route) plus the real one at pickup. One of each.
    const tripStarted = r.named('ride:trip-started');
    expect(tripStarted.filter((e) => e.phase === 'driver_en_route')).toHaveLength(1);
    expect(tripStarted.filter((e) => e.phase !== 'driver_en_route')).toHaveLength(1);
    expect(r.named('ride:driver-en-route')).toHaveLength(1);
    expect(r.named('ride:passenger-picked-up')).toHaveLength(1);
    expect(r.named('ride:driver-arrived')).toHaveLength(1);
    // P2.2: the rider socket is in user:<id> AND passenger:<id>; one OTP event, not two.
    expect(r.named('ride:start-otp')).toHaveLength(1);
    expect(r.named('ride:start-otp-verified')).toHaveLength(1);
    // The driver socket is in driver:<id> AND user:<id>; one event, not two.
    expect(d.named('ride:start-otp-verified')).toHaveLength(1);
    expect(r.named('ride:trip-completed')).toHaveLength(1);
    // P2.2: the driver socket is in driver:<id> AND user:<id>; one rating event.
    expect(d.named('ride:rating-received')).toHaveLength(1);
    expect((await Ride.findById(ride.rideId).lean())?.status).toBe('completed');
  });
});

describe('diagnostic log entries (P0.1 / P1.3)', () => {
  it('a dropped socket logs reason, lifetime and a hashed user key, never the raw id', async () => {
    const driver = await makeUser('provider');
    const c = await connect(driver);
    await wait(150);
    c.terminate();
    await wait(400);

    const entries = await recentLogs();
    const hit = entries.find((e) => e.service === 'socket' && /disconnected \(provider\): transport close/.test(e.message));
    expect(hit).toBeDefined();
    expect(hit.message).toMatch(/lifetime=\d+ms/);
    expect(hit.message).toMatch(/user=[a-p]{10}/);
    expect(hit.level).toBe('warn'); // short-lived
    expect(JSON.stringify(entries)).not.toContain(driver.id);
  });

  it('a rejected handshake is logged as a warning with a reason code and no token', async () => {
    await expect(connectClient(port, 'not-a-jwt')).rejects.toThrow();
    await wait(300);
    const hit = (await recentLogs()).find((e) => e.service === 'socket' && /auth rejected/i.test(e.message));
    expect(hit).toMatchObject({ level: 'warn' });
    expect(hit.message).toContain('INVALID_TOKEN');
    expect(hit.message).not.toContain('not-a-jwt');
  });

  it('a failed lifecycle ack is logged as a warning with the event and code; the ack itself is unchanged', async () => {
    const driver = await makeUser('provider');
    const d = await connect(driver);
    expect((await d.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    const ack = await d.request('driver:accept-ride', { rideId: new mongoose.Types.ObjectId().toString() });
    expect(ack?.success).toBe(false);
    await wait(300);

    const hit = (await recentLogs()).find((e) => e.service === 'socket' && /driver:accept-ride/.test(e.message) && e.level === 'warn');
    expect(hit).toBeDefined();
    expect(typeof hit.durationMs).toBe('number');
  });
});
