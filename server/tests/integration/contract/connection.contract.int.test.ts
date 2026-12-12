/**
 * Socket CONNECTION contract (P0-7). Records the CURRENT behaviour of the handshake and of
 * what each socket receives right after connect. Do not update snapshots to make a refactor pass.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../../../src/app';
import initializeSocketIO, { getIO } from '../../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../../src/app/config/redis.config';
import { closeChatPush, initChatPushWorker } from '../../../src/app/queues/chatPush.queue';
import { createToken } from '../../../src/app/modules/auth/auth.utils';
import { User } from '../../../src/app/modules/user/user.model';
import { Vehicle } from '../../../src/app/modules/vehicle/vehicle.model';
import { Ride } from '../../../src/app/modules/ride/ride.model';
import { Passenger } from '../../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../../src/app/modules/booking/booking.model';
import { Payment } from '../../../src/app/modules/payment/payment.model';
import type { RawClient } from '../helpers';
import { wait } from '../helpers';
import { settle, shapeOf, startServer, takeEvents } from './contractKit';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });

type TUser = { id: string; token: string };
let boot: Awaited<ReturnType<typeof startServer>>;
const opened: RawClient[] = [];
let seq = 0;

const makeUser = async (role: 'user' | 'provider', extra: Record<string, unknown> = {}): Promise<TUser> => {
  seq += 1;
  const n = seq;
  const email = `connct-${role}-${n}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `Conn ${role} ${n}`, email, phone: `+3579710${String(n).padStart(4, '0')}`, role, wallet: 0,
    ...(role === 'provider' ? { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } } : {}),
    ...extra,
  } as any);
  if (role === 'provider') {
    await Vehicle.create({ userId: u._id, name: 'Skoda Octavia', number: `CON ${n}`, year: 2022, seats: 4, isDefault: true } as any);
  }
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

const connect = async (u: TUser) => {
  const c = await boot.connect(u.token);
  opened.push(c);
  return c;
};

/** Connect result of a handshake that may be rejected. */
const tryConnect = async (token: string) => {
  try {
    const c = await boot.connect(token);
    opened.push(c);
    await settle();
    return { connected: true, error: null as string | null, events: takeEvents(c) };
  } catch (e: any) {
    return { connected: false, error: String(e?.message), events: [] };
  }
};

const makeActiveRide = async (riderId: string, driverId: string) => {
  const ride = await Ride.create({
    type: 'private', rideCreatedBy: riderId, driverId, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: '2099-01-01', departureTime: '10:00', totalSeats: 0, status: 'accepted',
  } as any);
  const passenger = await Passenger.create({
    userId: riderId, rideId: ride._id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: '2099-01-01', departureTime: '10:00', requestedSeats: 1, fareType: 'day', estimatedFare: 20,
    status: 'confirmed', paymentStatus: 'paid',
  } as any);
  await Booking.create({
    passengerId: passenger._id, userId: riderId, rideId: ride._id, totalFare: 20, amountPaid: 20, paymentStatus: 'paid',
  } as any);
  return String(ride._id);
};

const membersOf = async (room: string) => (await getIO().in(room).fetchSockets()).length;

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.syncIndexes(), Ride.syncIndexes(), Passenger.syncIndexes(), Booking.syncIndexes(),
    Vehicle.syncIndexes(), Payment.syncIndexes(),
  ]);
  await connectRedis();
  await getRedisClient().flushdb();
  boot = await startServer(app as any, (s) => initializeSocketIO(s));
  initChatPushWorker();
});

afterAll(async () => {
  opened.forEach((c) => c.close());
  await wait(300);
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  await boot.close();
  await closeChatPush();
  await getRedisClient().quit();
  await mongoose.disconnect();
});

describe('connection contract', () => {
  it('rider and driver connect with no active ride', async () => {
    const rider = await makeUser('user');
    const driver = await makeUser('provider');
    const rc = await connect(rider);
    const dc = await connect(driver);
    await settle();
    expect({ rider: takeEvents(rc), driver: takeEvents(dc) }).toMatchSnapshot('connect-no-ride');
    expect(await membersOf(`user:${rider.id}`)).toBe(1);
    expect(await membersOf(`driver:${driver.id}`)).toBe(1);
  });

  it('driver go-online / go-offline acks and events', async () => {
    const driver = await makeUser('provider');
    const dc = await connect(driver);
    await settle();
    takeEvents(dc);
    const online = await dc.request('driver:go-online', { ...PICKUP });
    await settle();
    const onlineEvents = takeEvents(dc);
    const offline = await dc.request('driver:go-offline', {});
    await settle();
    const offlineEvents = takeEvents(dc);
    expect({
      online: { ack: shapeOf(online), events: onlineEvents },
      offline: { ack: shapeOf(offline), events: offlineEvents },
    }).toMatchSnapshot('go-online-offline');
  });

  it('connect with an active ride: ride:state and ride room rejoin (rider and driver)', async () => {
    const rider = await makeUser('user');
    const driver = await makeUser('provider');
    const rideId = await makeActiveRide(rider.id, driver.id);
    const rc = await connect(rider);
    const dc = await connect(driver);
    // Setup is async and slows under load: wait for the expected events, then settle.
    await Promise.all([rc.waitFor('ride:state', 15000), dc.waitFor('ride:state', 15000), dc.waitFor('driver:status', 15000)]);
    await settle();
    const byEvent = (a: { event: string }[]) => [...a].sort((x, y) => x.event.localeCompare(y.event));
    const riderEvents = byEvent(takeEvents(rc));
    const driverEvents = byEvent(takeEvents(dc));
    getIO().to(`ride:${rideId}`).emit('probe:ride', { ping: 1 });
    await settle(300);
    const riderProbe = takeEvents(rc);
    const driverProbe = takeEvents(dc);
    expect({
      rider: { onConnect: riderEvents, afterRoomEmit: riderProbe },
      driver: { onConnect: driverEvents, afterRoomEmit: driverProbe },
    }).toMatchSnapshot('connect-active-ride');
  });

  it('second device: both get user-room emit; after one disconnects the other still does', async () => {
    const rider = await makeUser('user');
    const a = await connect(rider);
    const b = await connect(rider);
    await settle();
    takeEvents(a);
    takeEvents(b);
    getIO().to(`user:${rider.id}`).emit('probe:user', { n: 1 });
    await settle(300);
    const both = { a: takeEvents(a), b: takeEvents(b) };
    a.close();
    await settle();
    getIO().to(`user:${rider.id}`).emit('probe:user', { n: 2 });
    await settle(300);
    const after = { a: takeEvents(a), b: takeEvents(b), aClosed: a.closed };
    expect({ bothConnected: both, afterOneDisconnects: after }).toMatchSnapshot('second-device');
  });

  it('driver disconnects mid-ride: what the rider receives', async () => {
    const rider = await makeUser('user');
    const driver = await makeUser('provider');
    const rideId = await makeActiveRide(rider.id, driver.id);
    const rc = await connect(rider);
    const dc = await connect(driver);
    await settle();
    takeEvents(rc);
    takeEvents(dc);
    await getRedisClient().set(`driver:${driver.id}:activeRide`, rideId);
    dc.close();
    await settle(1000);
    const riderEvents = takeEvents(rc);
    const reconnecting = await getRedisClient().get(`driver:${driver.id}:reconnecting`);
    expect({ rider: riderEvents, reconnectingFlagSet: reconnecting === 'true' }).toMatchSnapshot('driver-disconnect-mid-ride');
  });

  it('rejected handshakes', async () => {
    const noToken = await tryConnect('');
    const badToken = await tryConnect('not-a-jwt');

    const blocked = await makeUser('user', { status: 'blocked' });
    const blockedRes = await tryConnect(blocked.token);

    const revoked = await makeUser('user');
    await wait(20);
    await User.updateOne({ _id: revoked.id }, { $set: { tokensValidAfter: new Date(Date.now() + 60_000) } });
    const revokedRes = await tryConnect(revoked.token);

    const deleted = await makeUser('user', { isDeleted: true });
    const deletedRes = await tryConnect(deleted.token);

    expect({
      noToken, badToken, blocked: blockedRes, tokenBeforeTokensValidAfter: revokedRes, deletedUser: deletedRes,
    }).toMatchSnapshot('rejected-handshakes');
  });
});
