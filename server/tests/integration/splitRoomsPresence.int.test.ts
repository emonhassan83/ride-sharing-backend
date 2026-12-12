/**
 * Split ride delivery and driver presence, against REAL MongoDB + Redis + Socket.io:
 *
 *  4. A rider attached to an existing split ride later is put in the `ride:<id>` room.
 *  5. A driver whose last socket dropped leaves users:online and the GEO set after a grace
 *     period (shortened here through DRIVER_OFFLINE_GRACE_MS); a reconnect within it keeps them.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../../src/app';
import initializeSocketIO, { getIO } from '../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import { getChatPushQueue, initChatPushWorker } from '../../src/app/queues/chatPush.queue';
import { createToken } from '../../src/app/modules/auth/auth.utils';
import { User } from '../../src/app/modules/user/user.model';
import { Ride } from '../../src/app/modules/ride/ride.model';
import { Passenger } from '../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../src/app/modules/booking/booking.model';
import { Vehicle } from '../../src/app/modules/vehicle/vehicle.model';
import { checkSplitRidePendingMatches } from '../../src/app/job/splitRidePendingMatch.job';
import { connectClient, localParts, wait, type RawClient } from './helpers';

process.env.DRIVER_OFFLINE_GRACE_MS = '800';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const tomorrow = localParts(new Date(Date.now() + 26 * 3600_000)).date;

let server: http.Server;
let port: number;

type TUser = { id: string; token: string };
let seq = 0;
const makeUser = async (role: 'user' | 'provider'): Promise<TUser> => {
  seq += 1;
  const email = `srp-${role}-${seq}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, language: 'en',
    name: `SRP ${role} ${seq}`, email, phone: `+3579800${String(seq).padStart(4, '0')}`, role, wallet: 0,
    ...(role === 'provider' ? { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } } : {}),
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

/** A pending split ride with N riders (oldest first), each with an authorized booking. */
const makeSplitRide = async (
  riders: TUser[],
  notified: string[],
  when: { date: string; time: string } = { date: tomorrow, time: '10:00' },
) => {
  const ride = await Ride.create({
    type: 'split', rideCreatedBy: riders[0].id, pickup: point(PICKUP, 'Nicosia'),
    destination: point(DEST, 'Limassol'), departureDate: when.date, departureTime: when.time,
    totalSeats: 0, bookedSeats: riders.length, status: 'pending', notifiedDriverIds: notified,
  } as any);
  const passengers: string[] = [];
  for (const [i, r] of riders.entries()) {
    const p = await Passenger.create({
      userId: r.id, rideId: ride._id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
      departureDate: when.date, departureTime: when.time, requestedSeats: 1, fareType: 'day',
      estimatedDistanceKm: 70, estimatedFare: 20, status: 'pending', paymentStatus: 'authorized',
      createdAt: new Date(Date.now() - (riders.length - i) * 60_000),
    } as any);
    await Booking.create({
      passengerId: p._id, userId: r.id, rideId: ride._id, totalFare: 20, amountPaid: 0,
      bookingStatus: 'pending', paymentStatus: 'authorized',
    } as any);
    passengers.push(String(p._id));
  }
  return { rideId: String(ride._id), passengers };
};

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.syncIndexes(), Ride.syncIndexes(), Passenger.syncIndexes(), Booking.syncIndexes(), Vehicle.syncIndexes()]);
  await connectRedis();
  await getRedisClient().flushdb();
  server = http.createServer(app);
  initializeSocketIO(server);
  initChatPushWorker();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await wait(200);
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

describe('4. a late split rider joins the ride room', () => {
  it('the pending-match job attaches the rider to an existing ride and their sockets get ride:<id> emits', async () => {
    const when = localParts(new Date(Date.now() + 3 * 3600_000));
    const e1 = await makeUser('user');
    const e2 = await makeUser('user');
    const late = await makeUser('user');
    const r = await makeSplitRide([e1, e2], [], when);

    const p = await Passenger.create({
      userId: late.id, rideId: null, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
      departureDate: when.date, departureTime: when.time, requestedSeats: 1, fareType: 'day',
      estimatedDistanceKm: 70, estimatedFare: 20, status: 'split_matching', paymentStatus: 'authorized',
      originalRideIntent: 'split',
    } as any);
    await Booking.create({
      passengerId: p._id, userId: late.id, rideId: null, totalFare: 20, amountPaid: 0,
      bookingStatus: 'pending', paymentStatus: 'authorized',
    } as any);

    const s1 = await connectClient(port, late.token);
    const s2 = await connectClient(port, late.token); // a second device
    await wait(150);

    await checkSplitRidePendingMatches();
    await wait(300);
    const attached = await Passenger.findById(p._id).lean();
    expect(String(attached?.rideId)).toBe(r.rideId);
    expect(attached?.matchedVia).toBe('auto_existing');

    getIO().to(`ride:${r.rideId}`).emit('it:ride-room-probe', { rideId: r.rideId });
    await wait(200);
    expect(s1.named('it:ride-room-probe')).toEqual([{ rideId: r.rideId }]);
    expect(s2.named('it:ride-room-probe')).toEqual([{ rideId: r.rideId }]);

    s1.close();
    s2.close();
  });
});

describe('5. driver offline grace after the last socket drops', () => {
  const presence = async (driverId: string) => {
    const redis = getRedisClient();
    return {
      online: await redis.sismember('users:online', driverId),
      geo: (await redis.geopos('drivers:location', driverId))[0] !== null,
    };
  };

  it('no reconnect: removed from users:online and drivers:location once the grace ends', async () => {
    const driver = await makeUser('provider');
    await Vehicle.create({ userId: driver.id, name: 'Corolla', number: 'KSR 401', year: 2021, seats: 4, isDefault: true } as any);
    const d = await connectClient(port, driver.token);
    expect((await d.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);
    expect(await presence(driver.id)).toEqual({ online: 1, geo: true });

    d.close();
    await wait(300);
    expect(await presence(driver.id)).toEqual({ online: 1, geo: true }); // still inside the grace
    await wait(1200);
    expect(await presence(driver.id)).toEqual({ online: 0, geo: false });
    expect((await User.findById(driver.id).lean())?.isOnline).toBe(true); // saved flag untouched
  });

  it('reconnect within the grace: stays in users:online and drivers:location', async () => {
    const driver = await makeUser('provider');
    await Vehicle.create({ userId: driver.id, name: 'Corolla', number: 'KSR 402', year: 2021, seats: 4, isDefault: true } as any);
    const d = await connectClient(port, driver.token);
    expect((await d.request('driver:go-online', { ...PICKUP }))?.success).toBe(true);

    d.close();
    await wait(200);
    const again = await connectClient(port, driver.token);
    await wait(1500);
    expect(await presence(driver.id)).toEqual({ online: 1, geo: true });
    again.close();
  });
});
