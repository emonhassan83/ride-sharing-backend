/**
 * P1b-6: notifyNearbyDrivers writes one structured JSON log line per dispatch,
 * with every skipped driver and the reason. Real MongoDB + Redis; Firebase and
 * the logger are faked in setup.ts. No socket server: drivers are offline in
 * Mongo, so the new-request push is the only delivery path.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import { logger } from '../../src/app/config/logger.config';
import { User } from '../../src/app/modules/user/user.model';
import { Vehicle } from '../../src/app/modules/vehicle/vehicle.model';
import { Ride } from '../../src/app/modules/ride/ride.model';
import { notifyNearbyDrivers } from '../../src/app/utils/notifyDrivers.utils';
import { localParts } from './helpers';

const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const io = {
  to() {
    return this;
  },
  emit() {},
  sockets: { adapter: { rooms: new Map() } },
};

const date = localParts(new Date(Date.now() + 26 * 3600_000)).date;
const ids: Record<'ok' | 'offline' | 'rejected' | 'busy', string> = {} as any;
let riderId: string;

const makeDriver = async (key: keyof typeof ids) => {
  const u = await User.create({
    name: `Driver ${key}`,
    email: `dispatch-${key}@example.com`,
    role: 'provider',
    status: 'active',
    isKycVerified: true,
    isDeleted: false,
    isOnline: false,
    language: 'en',
    fcmToken: `fcm-${key}`,
  } as any);
  await Vehicle.create({ userId: u._id, name: 'Skoda', number: `KYZ ${key}`, year: 2022, seats: 4, isDefault: true } as any);
  ids[key] = String(u._id);
  return ids[key];
};

const makeRide = (time: string, extra: Record<string, unknown> = {}) =>
  Ride.create({
    type: 'private',
    rideCreatedBy: riderId,
    pickup: point(PICKUP, 'Nicosia'),
    destination: point(DEST, 'Limassol'),
    departureDate: date,
    departureTime: time,
    totalSeats: 0,
    status: 'pending',
    ...extra,
  } as any);

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await connectRedis();
  await getRedisClient().flushdb();

  const rider = await User.create({ name: 'Rider', email: 'dispatch-rider@example.com', role: 'user', status: 'active' } as any);
  riderId = String(rider._id);
  for (const key of ['ok', 'offline', 'rejected', 'busy'] as const) await makeDriver(key);
});

afterAll(async () => {
  await getRedisClient().quit();
  await mongoose.disconnect();
});

describe('P1b-6: dispatch log line', () => {
  it('lists candidates, skip reasons (offline, rejected, busy), notified ids and push counts', async () => {
    const redis = getRedisClient();
    const live = JSON.stringify({ lat: PICKUP.lat, lng: PICKUP.lng });
    for (const key of ['ok', 'rejected', 'busy'] as const) {
      await redis.set(`driver:${ids[key]}:current`, live);
      await redis.sadd('users:online', ids[key]);
    }
    // Offline: still listed as online, but no live point and a 3-hour-old ping.
    await redis.sadd('users:online', ids.offline);
    await redis.hset(`driver:${ids.offline}:details`, {
      lastLat: String(PICKUP.lat),
      lastLng: String(PICKUP.lng),
      lastUpdate: String(Date.now() - 3 * 3600_000),
    });

    const ride = await makeRide('10:00');
    const rideId = String(ride._id);
    await redis.sadd(`ride:rejected:${rideId}`, ids.rejected);
    // Busy: an accepted private ride at the same time.
    await makeRide('10:00', { driverId: ids.busy, status: 'accepted' });

    vi.mocked(logger.info).mockClear();
    const count = await notifyNearbyDrivers(
      rideId,
      PICKUP,
      { rideType: 'private', vehicleType: '4-seater', departureDate: date, departureTime: '10:00', requestedSeats: 1 },
      redis,
      io,
    );
    expect(count).toBe(1);

    const lines = vi
      .mocked(logger.info)
      .mock.calls.map((call: unknown[]) => String(call[0]))
      .filter((l: string) => l.includes('"event":"ride_dispatch"'));
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]);

    expect(entry.rideId).toBe(rideId);
    expect([...entry.candidates].sort()).toEqual([ids.ok, ids.offline, ids.rejected, ids.busy].sort());
    expect(entry.notified).toEqual([ids.ok]);
    expect(entry.push).toEqual({ pushed: 1 });
    const reasons = Object.fromEntries(entry.skipped.map((s: any) => [s.driverId, s.reason]));
    expect(reasons).toEqual({ [ids.offline]: 'not_live', [ids.rejected]: 'rejected', [ids.busy]: 'busy' });
    // Ids only: no tokens, emails or coordinates.
    expect(lines[0]).not.toMatch(/fcm-|@example\.com|35\.18/);
  });
});
