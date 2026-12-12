/**
 * P1-E: ownership check on GET /location-histories/ride/:rideId.
 * Real MongoDB / Redis / app code; only Stripe and Twilio are faked here.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('stripe', () => ({
  default: class {
    constructor() {
      return {};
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
import { Ride } from '../../src/app/modules/ride/ride.model';
import { Passenger } from '../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../src/app/modules/booking/booking.model';
import { LocationHistory } from '../../src/app/modules/locationHistory/locationHistory.model';
import { getEmailQueueInstance } from '../../src/app/utils/queueHelper';
import { localParts, wait } from './helpers';
import { startServer } from './contract/contractKit';

const ACCESS = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const tomorrow = localParts(new Date(Date.now() + 26 * 3600_000)).date;

let srv: Awaited<ReturnType<typeof startServer>>;
let seq = 0;

type Role = 'user' | 'provider' | 'admin';
type TUser = { id: string; token: string };

const mk = async (role: Role): Promise<TUser> => {
  seq += 1;
  const email = `p1e-${role}-${seq}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `P1E ${role} ${seq}`, email, phone: `+3579600${String(seq).padStart(4, '0')}`, countryCode: '+357',
    password: 'Passw0rd!x', role,
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, ACCESS, '1h') };
};

const makeRide = async (rider: TUser, opts: { driver?: TUser; status: string; notified?: TUser[] }) => {
  const ride = await Ride.create({
    type: 'private', rideCreatedBy: rider.id, pickup: point(PICKUP, 'Nicosia'),
    destination: point(DEST, 'Limassol'), departureDate: tomorrow, departureTime: '10:00',
    totalSeats: 4, status: opts.status,
    ...(opts.driver ? { driverId: opts.driver.id } : {}),
    ...(opts.notified ? { notifiedDriverIds: opts.notified.map((d) => d.id) } : {}),
  } as any);
  const passenger = await Passenger.create({
    userId: rider.id, rideId: ride._id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: tomorrow, departureTime: '10:00', requestedSeats: 1, fareType: 'day', estimatedFare: 20,
    status: opts.driver ? 'confirmed' : 'pending', paymentStatus: 'pending',
  } as any);
  await Booking.create({
    passengerId: passenger._id, userId: rider.id, rideId: ride._id,
    ...(opts.driver ? { driverId: opts.driver.id } : {}),
    totalFare: 20, amountPaid: 0, bookingStatus: opts.driver ? 'accepted' : 'pending',
    paymentStatus: opts.driver ? 'paid' : 'authorized',
  } as any);
  return String(ride._id);
};

const get = (path: string, token: string) => srv.api(path, { token, signal: AbortSignal.timeout(8000) });

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string, MONGO_OPTIONS);
  await mongoose.connection.dropDatabase();
  await connectRedis();
  await getRedisClient().flushdb();
  srv = await startServer(app, initializeSocketIO);
});

afterAll(async () => {
  await wait(300);
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  srv.server.closeAllConnections();
  await srv.close();
  try {
    await (await getEmailQueueInstance()).close();
  } catch {
    /* ignore */
  }
  await mongoose.disconnect();
});

describe('GET /location-histories/ride/:rideId ownership', () => {
  let rider: TUser;
  let driver: TUser;
  let otherRider: TUser;
  let otherDriver: TUser;
  let admin: TUser;
  let rideId: string;

  beforeAll(async () => {
    [rider, driver, otherRider, otherDriver, admin] = await Promise.all([
      mk('user'), mk('provider'), mk('user'), mk('provider'), mk('admin'),
    ]);
    rideId = await makeRide(rider, { driver, status: 'accepted' });
    await LocationHistory.create({
      rideId, driverId: driver.id, passengerIds: [rider.id],
      locations: [{ lat: PICKUP.lat, lng: PICKUP.lng, event: 'TRIP_STARTED' }],
      startTime: new Date(Date.now() - 3600_000), endTime: new Date(Date.now() - 1800_000),
      totalDistance: 10, totalDuration: 30, averageSpeed: 20, maxSpeed: 40,
    } as any);
  });

  const expectAllowed = async (u: TUser) => {
    const res = await get(`/location-histories/ride/${rideId}`, u.token);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(String(body.data.rideId)).toBe(rideId);
    expect(body.data.driverId._id).toBe(driver.id);
  };
  const expectForbidden = async (u: TUser) => {
    const res = await get(`/location-histories/ride/${rideId}`, u.token);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toBe('You do not have access to this ride');
    expect(body.data).toBeUndefined();
  };

  it('allows the ride driver', () => expectAllowed(driver));
  it('allows a rider on the ride', () => expectAllowed(rider));
  it('allows an admin', () => expectAllowed(admin));
  it('forbids a rider who is not on the ride', () => expectForbidden(otherRider));
  it('forbids a driver who is not the ride driver', () => expectForbidden(otherDriver));
});
