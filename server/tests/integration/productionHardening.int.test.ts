/**
 * Production hardening, against REAL MongoDB + Redis and the real Socket.io server:
 *  - MongoDB indexes: every declared index is created by ensureDatabaseIndexes()
 *    with autoIndex off, a dropped one is reported and rebuilt.
 *  - Background job lease: one owner, standby, takeover after expiry, production
 *    over development, release on shutdown, stale instance records.
 *  - `ride:state`: one full snapshot on every (re)connect of a user with an
 *    active ride, and on request (`ride:get-state`).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import app from '../../src/app';
import initializeSocketIO, { getIO } from '../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import { MONGO_OPTIONS } from '../../src/app/config/database.config';
import {
  checkDatabaseIndexes,
  ensureDatabaseIndexes,
  listExpectedIndexes,
  summarizeIndexReport,
} from '../../src/app/config/dbIndexes';
import {
  INSTANCE_ID,
  JOB_LOCK_ID,
  LEASE_MS,
  __setIdentityForTests,
  heartbeat,
  ownsBackgroundJobs,
  stopInstanceHeartbeat,
} from '../../src/app/job/jobOwnership';
import { JobLock, ServerInstance } from '../../src/app/modules/serverInstance/serverInstance.model';
import { getChatPushQueue, initChatPushWorker } from '../../src/app/queues/chatPush.queue';
import { createToken } from '../../src/app/modules/auth/auth.utils';
import { User } from '../../src/app/modules/user/user.model';
import { Vehicle } from '../../src/app/modules/vehicle/vehicle.model';
import { Ride } from '../../src/app/modules/ride/ride.model';
import { Passenger } from '../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../src/app/modules/booking/booking.model';
import { connectClient, localParts, wait, type RawClient } from './helpers';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const tomorrow = localParts(new Date(Date.now() + 26 * 3600_000)).date;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

let server: http.Server;
let port: number;
const opened: RawClient[] = [];

type TUser = { id: string; token: string };
let seq = 0;
const makeUser = async (role: 'user' | 'provider'): Promise<TUser> => {
  seq += 1;
  const n = seq;
  const email = `hard-${role}-${n}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `Hard ${role} ${n}`, email, phone: `+3579800${String(n).padStart(4, '0')}`, role,
    ...(role === 'provider' ? { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } } : {}),
  } as any);
  if (role === 'provider') {
    await Vehicle.create({ userId: u._id, name: 'Skoda Octavia', number: `HARD ${n}`, year: 2022, seats: 4, isDefault: true } as any);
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

beforeAll(async () => {
  // Same options as production: autoIndex is OFF.
  await mongoose.connect(process.env.MONGODB_URL as string, MONGO_OPTIONS);
  await mongoose.connection.dropDatabase();
  await connectRedis();
  await getRedisClient().flushdb();
  server = http.createServer(app);
  initializeSocketIO(server);
  initChatPushWorker();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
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
describe('MongoDB indexes', () => {
  it('the schemas declare the geo, TTL and unique indexes the app depends on', () => {
    const expected = listExpectedIndexes();
    const find = (collection: string, key: Record<string, unknown>) =>
      expected.find((r) => r.collection === collection && JSON.stringify(r.key) === JSON.stringify(key));

    expect(find('users', { location: '2dsphere' })?.kinds).toContain('geo');
    expect(find('users', { expireAt: 1 })?.options).toEqual({ expireAfterSeconds: 0 });
    expect(find('users', { email: 1 })?.kinds).toContain('unique');
    expect(find('rides', { 'pickup.coordinates': '2dsphere' }) ?? find('rides', { pickup: '2dsphere' })).toBeTruthy();
    expect(find('vehicles', { number: 1 })?.options).toMatchObject({ unique: true, partialFilterExpression: { isDeleted: false } });
    expect(find('serverinstances', { seenAt: 1 })?.kinds).toContain('ttl');
  });

  it('with autoIndex off, nothing exists until ensureDatabaseIndexes() creates every index', async () => {
    const before = summarizeIndexReport(await checkDatabaseIndexes({ create: false }));
    expect(before.present).toBe(0);
    expect(before.missing).toBe(before.expected);

    const report = await ensureDatabaseIndexes(log);
    const s = summarizeIndexReport(report);
    expect(s).toMatchObject({ failed: 0, differs: 0, missing: 0 });
    // The two vehicle indexes are built by syncVehicleIndexes() just before.
    expect(s.created + s.present).toBe(s.expected);
    expect(report.rows.filter((r) => r.status === 'present').every((r) => r.collection === 'vehicles')).toBe(true);

    const after = summarizeIndexReport(await checkDatabaseIndexes({ create: false }));
    expect(after).toMatchObject({ present: after.expected, missing: 0, created: 0 });
  });

  it('a dropped index is reported as missing, rebuilt, and logged', async () => {
    await User.collection.dropIndex('location_2dsphere');
    const dry = await checkDatabaseIndexes({ create: false });
    expect(dry.rows.filter((r) => r.status === 'missing').map((r) => `${r.collection}.${r.name}`)).toEqual([
      'users.location_2dsphere',
    ]);

    log.warn.mockClear();
    await ensureDatabaseIndexes(log);
    expect(log.warn.mock.calls.flat().join('\n')).toMatch(/was missing, created: users\.location_2dsphere \[geo\]/);
    expect((await User.collection.indexes()).some((i) => i.name === 'location_2dsphere')).toBe(true);
  });

  it('an index with different options is reported, not replaced; an undeclared one is listed, not dropped', async () => {
    await User.collection.dropIndex('expireAt_1');
    await User.collection.createIndex({ expireAt: 1 }, { expireAfterSeconds: 999 });
    await User.collection.createIndex({ someLegacyField: 1 });

    const report = await checkDatabaseIndexes({ create: true });
    const row = report.rows.find((r) => r.collection === 'users' && r.name === 'expireAt_1');
    expect(row?.status).toBe('differs');
    expect(report.extra).toContainEqual({ collection: 'users', name: 'someLegacyField_1', key: { someLegacyField: 1 } });
    expect((await User.collection.indexes()).some((i) => i.name === 'someLegacyField_1')).toBe(true);

    await User.collection.dropIndex('expireAt_1');
    await User.collection.dropIndex('someLegacyField_1');
    await ensureDatabaseIndexes(log);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('background job lease', () => {
  const lock = () => JobLock.findById(JOB_LOCK_ID).lean();
  const quiet = () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return vi.spyOn(console, 'error').mockImplementation(() => undefined);
  };

  it('the first instance takes the lease and registers itself', async () => {
    quiet();
    await JobLock.deleteMany({});
    await ServerInstance.deleteMany({});
    __setIdentityForTests({ env: 'production', timeZone: 'Europe/Nicosia', jobsEnabled: true });

    expect(await heartbeat()).toBe(true);
    expect(ownsBackgroundJobs()).toBe(true);
    expect(await lock()).toMatchObject({ owner: INSTANCE_ID, ownerEnv: 'production' });
    expect(await ServerInstance.findById(INSTANCE_ID).lean()).toMatchObject({ leaseAware: true, jobsEnabled: true });
  });

  it('renewing keeps acquiredAt and pushes expiresAt forward', async () => {
    const first = await lock();
    await wait(20);
    expect(await heartbeat()).toBe(true);
    const second = await lock();
    expect(second?.acquiredAt).toEqual(first?.acquiredAt);
    expect(second!.expiresAt.getTime()).toBeGreaterThan(first!.expiresAt.getTime());
  });

  it('while another live production instance holds the lease this one is on standby, and says who owns the jobs', async () => {
    const error = quiet();
    await JobLock.collection.updateOne(
      { _id: JOB_LOCK_ID } as any,
      { $set: { owner: 'old-server:1', ownerEnv: 'production', ownerTimeZone: 'Asia/Dhaka', expiresAt: new Date(Date.now() + LEASE_MS) } },
    );
    __setIdentityForTests({ env: 'production' });

    expect(await heartbeat()).toBe(false);
    expect(ownsBackgroundJobs()).toBe(false);
    expect((await lock())?.owner).toBe('old-server:1');
    const printed = error.mock.calls.flat().join('\n');
    expect(printed).toMatch(/STANDBY/);
    expect(printed).toMatch(/Owner: old-server:1 \(production, TIME_ZONE Asia\/Dhaka\)/);
  });

  it('a dead owner: once its lease has run out, the next heartbeat takes over', async () => {
    quiet();
    await JobLock.collection.updateOne({ _id: JOB_LOCK_ID } as any, { $set: { expiresAt: new Date(Date.now() - 1) } });
    expect(await heartbeat()).toBe(true);
    expect((await lock())?.owner).toBe(INSTANCE_ID);
  });

  it('a production instance takes the lease from a development owner at once; not the other way round', async () => {
    quiet();
    const future = new Date(Date.now() + LEASE_MS);
    await JobLock.collection.updateOne(
      { _id: JOB_LOCK_ID } as any,
      { $set: { owner: 'dev-laptop:9', ownerEnv: 'development', expiresAt: future } },
    );
    __setIdentityForTests({ env: 'production' });
    expect(await heartbeat()).toBe(true);

    await JobLock.collection.updateOne(
      { _id: JOB_LOCK_ID } as any,
      { $set: { owner: 'prod:1', ownerEnv: 'production', expiresAt: future } },
    );
    __setIdentityForTests({ env: 'development' });
    expect(await heartbeat()).toBe(false);
    expect((await lock())?.owner).toBe('prod:1');
  });

  it('the lease is not trusted locally after it has run out (MongoDB unreachable)', async () => {
    quiet();
    await JobLock.deleteMany({});
    __setIdentityForTests({ env: 'production' });
    expect(await heartbeat()).toBe(true);
    expect(ownsBackgroundJobs(Date.now() + LEASE_MS - 1000)).toBe(true);
    expect(ownsBackgroundJobs(Date.now() + LEASE_MS + 1000)).toBe(false);
  });

  it('stale instance records are ignored and carry a TTL index', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ServerInstance.collection.insertOne({ _id: 'dead-container:1', seenAt: new Date(Date.now() - 10 * 60_000), leaseAware: true } as any);
    await ServerInstance.collection.insertOne({ _id: 'live-other:1', seenAt: new Date(), leaseAware: true, env: 'production' } as any);
    __setIdentityForTests({ env: 'production' });
    await JobLock.deleteMany({});
    await heartbeat();

    const printed = warn.mock.calls.flat().join('\n');
    expect(printed).toMatch(/1 other live instance\(s\).*live-other:1/);
    expect(printed).not.toContain('dead-container:1');
    const ttl = (await ServerInstance.collection.indexes()).find((i) => i.name === 'seenAt_1');
    expect(ttl?.expireAfterSeconds).toBe(120);
  });

  it('an instance running an older build (always runs jobs) is called out', async () => {
    const error = quiet();
    await ServerInstance.collection.insertOne({ _id: 'legacy:1', seenAt: new Date(), timeZone: 'Asia/Dhaka' } as any);
    __setIdentityForTests({ env: 'production' });
    await heartbeat();
    expect(error.mock.calls.flat().join('\n')).toMatch(/older build that always runs the jobs.*legacy:1/);
  });

  it('a clean shutdown releases the lease and removes the instance record', async () => {
    quiet();
    __setIdentityForTests({ env: 'production' });
    await JobLock.deleteMany({});
    expect(await heartbeat()).toBe(true);
    await stopInstanceHeartbeat();
    expect(ownsBackgroundJobs()).toBe(false);
    expect(await lock()).toBeNull();
    expect(await ServerInstance.findById(INSTANCE_ID).lean()).toBeNull();
    vi.restoreAllMocks();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('ride:state snapshot', () => {
  it('a rider with a pending request gets one ride:state on connect', async () => {
    const rider = await makeUser('user');
    const r = await makeRide(rider.id);
    const c = await connect(rider);
    const state = await c.waitFor('ride:state');

    expect(state).toMatchObject({
      rideId: r.rideId, role: 'rider', reason: 'connect', status: 'pending',
      passengerId: r.passengerId, passengerStatus: 'pending',
    });
    expect(String(state.ride._id)).toBe(r.rideId);
    expect(state.ride.passengers).toHaveLength(1);
    expect(Number.isNaN(Date.parse(state.serverTime))).toBe(false);
    await wait(300);
    expect(c.named('ride:state')).toHaveLength(1);
  });

  it('after a drop, driver and rider both get the CURRENT state on reconnect (events missed while offline)', async () => {
    const driver = await makeUser('provider');
    const rider = await makeUser('user');
    const r = await makeRide(rider.id);

    const r1 = await connect(rider);
    expect((await r1.waitFor('ride:state')).status).toBe('pending');
    r1.terminate(); // network drop, no close frame

    // While the rider is offline the ride moves on: accepted, then driver arrived.
    await Ride.updateOne({ _id: r.rideId }, { $set: { status: 'accepted', driverId: driver.id, arrivedAt: new Date() } });
    await Passenger.updateOne({ _id: r.passengerId }, { $set: { status: 'driver_arrived' } });

    const r2 = await connect(rider);
    const riderState = await r2.waitFor('ride:state');
    expect(riderState).toMatchObject({ rideId: r.rideId, role: 'rider', status: 'accepted', passengerStatus: 'driver_arrived' });
    expect(String(riderState.ride.driverId?._id ?? riderState.ride.driverId)).toBe(driver.id);

    const d1 = await connect(driver);
    const driverState = await d1.waitFor('ride:state');
    expect(driverState).toMatchObject({ rideId: r.rideId, role: 'driver', status: 'accepted' });
    expect(driverState.passengerId).toBeUndefined();
    expect(driverState.ride.passengers[0].status).toBe('driver_arrived');

    // Both are back in the ride room as well.
    const members = (await getIO().in(`ride:${r.rideId}`).fetchSockets()).length;
    expect(members).toBe(2);
  });

  it('a user without an active ride gets no ride:state; ride:get-state answers null', async () => {
    const rider = await makeUser('user');
    const c = await connect(rider);
    await wait(400);
    expect(c.named('ride:state')).toEqual([]);
    expect(await c.request('ride:get-state', {})).toMatchObject({ success: true, data: null });
  });

  it('ride:get-state returns the same snapshot on demand', async () => {
    const rider = await makeUser('user');
    const r = await makeRide(rider.id);
    const c = await connect(rider);
    await c.waitFor('ride:state');
    const ack = await c.request('ride:get-state', {});
    expect(ack.success).toBe(true);
    expect(ack.data).toMatchObject({ rideId: r.rideId, role: 'rider', reason: 'request', status: 'pending' });
  });

  it('a completed ride is not an active ride any more', async () => {
    const rider = await makeUser('user');
    const r = await makeRide(rider.id);
    await Ride.updateOne({ _id: r.rideId }, { $set: { status: 'completed' } });
    await Passenger.updateOne({ _id: r.passengerId }, { $set: { status: 'completed' } });
    const c = await connect(rider);
    await wait(400);
    expect(c.named('ride:state')).toEqual([]);
  });
});
