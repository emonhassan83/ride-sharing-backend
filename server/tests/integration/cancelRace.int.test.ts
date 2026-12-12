/**
 * Concurrent cancellations, against REAL MongoDB (replica set) + Redis, the real
 * Express app and the real Socket.io server. Stripe is faked.
 *
 * Two cancels of the same booking arriving at once used to both pass the
 * "is it still active?" read and both refund. Each cancel now claims the
 * passenger (or, for a whole split ride, the ride) atomically: exactly one
 * refund, one Refund document and one wallet credit; the loser gets the answer
 * a repeated cancel of a cancelled ride gets.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fakeStripe = vi.hoisted(() => ({
  paymentIntents: {
    retrieve: vi.fn(),
    create: vi.fn(),
    cancel: vi.fn(async () => ({})),
    capture: vi.fn(async () => ({ status: 'succeeded' })),
  },
  customers: { create: vi.fn(async () => ({ id: 'cus_test' })) },
  ephemeralKeys: { create: vi.fn(async () => ({ secret: 'ek' })) },
  paymentMethods: { retrieve: vi.fn() },
  refunds: { create: vi.fn(async () => ({ id: 're_test', status: 'succeeded' })) },
}));
vi.mock('stripe', () => ({
  default: class {
    constructor() {
      return fakeStripe;
    }
  },
}));

import app from '../../src/app';
import initializeSocketIO, { getIO } from '../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import { getChatPushQueue, initChatPushWorker } from '../../src/app/queues/chatPush.queue';
import { createToken } from '../../src/app/modules/auth/auth.utils';
import { User } from '../../src/app/modules/user/user.model';
import { Ride } from '../../src/app/modules/ride/ride.model';
import { Passenger } from '../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../src/app/modules/booking/booking.model';
import { Payment } from '../../src/app/modules/payment/payment.model';
import { Refund } from '../../src/app/modules/refund/refund.model';
import { connectClient, localParts, wait, type RawClient } from './helpers';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const oid = (id: string) => new mongoose.Types.ObjectId(id);
// Far outside any refund restriction window: a cancel refunds the whole fare.
const departure = localParts(new Date(Date.now() + 5 * 24 * 3600_000)).date;

let server: http.Server;
let port: number;
const clients: RawClient[] = [];

type TUser = { id: string; token: string };
let seq = 0;
const makeUser = async (role: 'user' | 'provider'): Promise<TUser> => {
  seq += 1;
  const email = `race-${role}-${seq}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, language: 'en',
    name: `Race ${role} ${seq}`, email, phone: `+3579600${String(seq).padStart(4, '0')}`, role, wallet: 0,
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

const connect = async (u: TUser) => {
  const c = await connectClient(port, u.token);
  clients.push(c);
  return c;
};

const makeRide = (rider: TUser, driver: TUser, type: 'private' | 'split') =>
  Ride.create({
    type, rideCreatedBy: rider.id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: departure, departureTime: '10:00', totalSeats: 4, bookedSeats: 0,
    status: 'accepted', driverId: driver.id,
  } as any);

/** A confirmed rider on `rideId` who paid `fare` (captured). */
const addPaidPassenger = async (rideId: any, rider: TUser, driver: TUser, fare = 20) => {
  const passenger = await Passenger.create({
    userId: rider.id, rideId, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: departure, departureTime: '10:00', requestedSeats: 1, fareType: 'day',
    estimatedFare: fare, status: 'confirmed', paymentStatus: 'paid',
  } as any);
  const booking = await Booking.create({
    passengerId: passenger._id, userId: rider.id, rideId, driverId: driver.id, totalFare: fare,
    amountPaid: fare, bookingStatus: 'accepted', paymentStatus: 'paid',
  } as any);
  await Payment.collection.insertOne({
    id: `PAY-${new mongoose.Types.ObjectId()}`,
    user: oid(rider.id),
    provider: oid(driver.id),
    booking: booking._id,
    method: 'card',
    transactionId: `tx-${new mongoose.Types.ObjectId()}`,
    paymentIntentId: `pi_${new mongoose.Types.ObjectId()}`,
    amount: fare,
    providerEarning: fare * 0.8,
    platformCommission: fare * 0.2,
    status: 'paid',
    isPaid: true,
    isDeleted: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await Ride.updateOne({ _id: rideId }, { $inc: { bookedSeats: 1 } });
  return { passengerId: String(passenger._id), bookingId: String(booking._id) };
};

const walletOf = async (u: TUser) => (await User.findById(u.id).lean())?.wallet ?? 0;
const refundsOf = (u: TUser, rideId: any) => Refund.countDocuments({ user: u.id, ride: rideId } as any);

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.syncIndexes(), Ride.syncIndexes(), Passenger.syncIndexes(), Booking.syncIndexes(),
    Payment.syncIndexes(), Refund.syncIndexes(),
  ]);
  await connectRedis();
  await getRedisClient().flushdb();
  server = http.createServer(app);
  initializeSocketIO(server);
  initChatPushWorker();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const c of clients) c.close();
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

describe('rider cancel-after-accept, twice at once', () => {
  it('private ride: one refund, one Refund doc, one wallet credit; the loser gets the cancelled-ride answer', async () => {
    const rider = await makeUser('user');
    const driver = await makeUser('provider');
    const ride = await makeRide(rider, driver, 'private');
    const p = await addPaidPassenger(ride._id, rider, driver);
    const a = await connect(rider);
    const b = await connect(rider);

    const acks = await Promise.all([
      a.request('ride:cancel-after-accept', { rideId: String(ride._id) }),
      b.request('ride:cancel-after-accept', { rideId: String(ride._id) }),
    ]);

    const won = acks.filter((x) => x?.success === true);
    const lost = acks.filter((x) => x?.success === false);
    expect(won).toHaveLength(1);
    expect(lost).toEqual([{ success: false, message: 'Cannot cancel at this stage' }]);
    expect(won[0].data.refundAmount).toBe(20);

    expect(await walletOf(rider)).toBe(20);
    expect(await refundsOf(rider, ride._id)).toBe(1);
    expect((await Passenger.findById(p.passengerId).lean())?.status).toBe('cancelled');
    expect((await Booking.findById(p.bookingId).lean())?.paymentStatus).toBe('refunded');
    expect((await Ride.findById(ride._id).lean())?.status).toBe('cancelled');

    // A later, sequential cancel answers the same way the loser did.
    expect(await a.request('ride:cancel-after-accept', { rideId: String(ride._id) })).toEqual({
      success: false,
      message: 'Cannot cancel at this stage',
    });
  });

  it('split ride (one of three riders leaves): refunded once; the loser gets "No active booking found"', async () => {
    const rider = await makeUser('user');
    const other1 = await makeUser('user');
    const other2 = await makeUser('user');
    const driver = await makeUser('provider');
    const ride = await makeRide(other1, driver, 'split');
    const p = await addPaidPassenger(ride._id, rider, driver);
    await addPaidPassenger(ride._id, other1, driver);
    await addPaidPassenger(ride._id, other2, driver);
    const a = await connect(rider);
    const b = await connect(rider);

    const payload = { rideId: String(ride._id), passengerId: p.passengerId };
    const acks = await Promise.all([
      a.request('ride:cancel-after-accept', payload),
      b.request('ride:cancel-after-accept', payload),
    ]);

    const won = acks.filter((x) => x?.success === true);
    const lost = acks.filter((x) => x?.success === false);
    expect(won).toHaveLength(1);
    expect(lost).toEqual([{ success: false, message: 'No active booking found' }]);

    const refunded = won[0].data.refundAmount;
    expect(refunded).toBeGreaterThan(0);
    expect(await walletOf(rider)).toBe(refunded);
    expect(await refundsOf(rider, ride._id)).toBe(1);
    expect((await Ride.findById(ride._id).lean())?.status).toBe('accepted');
  });
});

describe('driver cancel, twice at once', () => {
  it('private ride: one refund, one Refund doc, one wallet credit; the loser gets "Cannot cancel now"', async () => {
    const rider = await makeUser('user');
    const driver = await makeUser('provider');
    const ride = await makeRide(rider, driver, 'private');
    const p = await addPaidPassenger(ride._id, rider, driver);
    const a = await connect(driver);
    const b = await connect(driver);

    const acks = await Promise.all([
      a.request('driver:cancel-ride', { rideId: String(ride._id) }),
      b.request('driver:cancel-ride', { rideId: String(ride._id) }),
    ]);

    const won = acks.filter((x) => x?.success === true);
    const lost = acks.filter((x) => x?.success === false);
    expect(won).toHaveLength(1);
    expect(lost).toEqual([{ success: false, message: 'Cannot cancel now' }]);
    expect(won[0].data.refundAmount).toBe(20);

    expect(await walletOf(rider)).toBe(20);
    expect(await refundsOf(rider, ride._id)).toBe(1);
    expect((await Passenger.findById(p.passengerId).lean())?.status).toBe('cancelled');
    expect((await Ride.findById(ride._id).lean())?.status).toBe('cancelled');

    expect(await a.request('driver:cancel-ride', { rideId: String(ride._id) })).toEqual({
      success: false,
      message: 'Cannot cancel now',
    });
  });

  it('whole split ride: every rider refunded once; the loser gets "Cannot cancel now"', async () => {
    const r1 = await makeUser('user');
    const r2 = await makeUser('user');
    const driver = await makeUser('provider');
    const ride = await makeRide(r1, driver, 'split');
    await addPaidPassenger(ride._id, r1, driver);
    await addPaidPassenger(ride._id, r2, driver);
    const a = await connect(driver);
    const b = await connect(driver);

    const acks = await Promise.all([
      a.request('driver:cancel-ride', { rideId: String(ride._id) }),
      b.request('driver:cancel-ride', { rideId: String(ride._id) }),
    ]);

    const won = acks.filter((x) => x?.success === true);
    const lost = acks.filter((x) => x?.success === false);
    expect(won).toHaveLength(1);
    expect(lost).toEqual([{ success: false, message: 'Cannot cancel now' }]);
    expect(won[0].data).toMatchObject({ rideCancelled: true, cancelledPassengerCount: 2, totalRefunded: 40 });

    for (const r of [r1, r2]) {
      expect(await walletOf(r)).toBe(20);
      expect(await refundsOf(r, ride._id)).toBe(1);
    }
    expect((await Ride.findById(ride._id).lean())?.status).toBe('cancelled');
  });

  it('rider and driver cancel the same private ride at once: refunded exactly once', async () => {
    const rider = await makeUser('user');
    const driver = await makeUser('provider');
    const ride = await makeRide(rider, driver, 'private');
    await addPaidPassenger(ride._id, rider, driver);
    const rc = await connect(rider);
    const dc = await connect(driver);

    const [riderAck, driverAck] = await Promise.all([
      rc.request('ride:cancel-after-accept', { rideId: String(ride._id) }),
      dc.request('driver:cancel-ride', { rideId: String(ride._id) }),
    ]);

    expect([riderAck.success, driverAck.success].filter(Boolean)).toHaveLength(1);
    expect(await walletOf(rider)).toBe(20);
    expect(await refundsOf(rider, ride._id)).toBe(1);
  });
});
