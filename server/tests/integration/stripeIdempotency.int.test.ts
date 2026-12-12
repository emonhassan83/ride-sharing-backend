/**
 * Every Stripe capture and refund carries an idempotency key, against REAL MongoDB
 * (replica set) + Redis. Stripe is faked so the keys can be read.
 *
 * A key names the payment, the operation and the amount: a retry of the same
 * operation reuses it (Stripe then returns the first result instead of moving
 * money again), while two different partial refunds never share one.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fakeStripe = vi.hoisted(() => ({
  paymentIntents: {
    retrieve: vi.fn(),
    create: vi.fn(),
    cancel: vi.fn(async () => ({})),
    capture: vi.fn(async () => ({ id: 'pi_x', status: 'succeeded', amount_received: 0 })),
  },
  customers: { create: vi.fn(async () => ({ id: 'cus_test' })) },
  ephemeralKeys: { create: vi.fn(async () => ({ secret: 'ek' })) },
  paymentMethods: { retrieve: vi.fn() },
  refunds: { create: vi.fn(async () => ({ id: 're_test', status: 'succeeded' })) },
  balance: { retrieve: vi.fn() },
}));
vi.mock('stripe', () => ({
  default: class {
    constructor() {
      return fakeStripe;
    }
  },
}));

import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import StripeService from '../../src/app/config/stripe.config';
import { User } from '../../src/app/modules/user/user.model';
import { Ride } from '../../src/app/modules/ride/ride.model';
import { Passenger } from '../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../src/app/modules/booking/booking.model';
import { Payment } from '../../src/app/modules/payment/payment.model';
import { PaymentService } from '../../src/app/modules/payment/payment.service';
import { captureCancellationFeeFromHold } from '../../src/app/utils/cancellationFee.utils';
import { localParts } from './helpers';

const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const oid = (id: string) => new mongoose.Types.ObjectId(id);
const departure = localParts(new Date(Date.now() + 5 * 24 * 3600_000)).date;

let seq = 0;
const makeUser = async (role: 'user' | 'provider') => {
  seq += 1;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, language: 'en',
    name: `Idem ${role} ${seq}`, email: `idem-${role}-${seq}@example.com`,
    phone: `+3579500${String(seq).padStart(4, '0')}`, role, wallet: 0,
  } as any);
  return String(u._id);
};

/** A booking with one payment; returns ids. */
const makeBooking = async (payment: Record<string, any>, bookingStatus = 'accepted') => {
  const rider = await makeUser('user');
  const driver = await makeUser('provider');
  const ride = await Ride.create({
    type: 'private', rideCreatedBy: rider, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: departure, departureTime: '10:00', totalSeats: 4, status: 'accepted', driverId: driver,
  } as any);
  const passenger = await Passenger.create({
    userId: rider, rideId: ride._id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: departure, departureTime: '10:00', requestedSeats: 1, fareType: 'day', estimatedFare: 20,
    status: 'confirmed', paymentStatus: 'authorized',
  } as any);
  const booking = await Booking.create({
    passengerId: passenger._id, userId: rider, rideId: ride._id, driverId: driver, totalFare: 20, amountPaid: 0,
    bookingStatus, paymentStatus: 'authorized',
  } as any);
  const res = await Payment.collection.insertOne({
    id: `PAY-${new mongoose.Types.ObjectId()}`,
    user: oid(rider),
    provider: oid(driver),
    booking: booking._id,
    method: 'card',
    transactionId: `tx-${new mongoose.Types.ObjectId()}`,
    amount: 20,
    isDeleted: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...payment,
  });
  return { driver, bookingId: String(booking._id), paymentId: String(res.insertedId) };
};

const keysOf = (fn: { mock: { calls: any[][] } }) => fn.mock.calls.map((c) => c[c.length - 1]?.idempotencyKey);

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.syncIndexes(), Ride.syncIndexes(), Passenger.syncIndexes(), Booking.syncIndexes(), Payment.syncIndexes()]);
  await connectRedis();
  await getRedisClient().flushdb();
});

afterAll(async () => {
  await getRedisClient().quit();
  await mongoose.disconnect();
});

beforeEach(() => {
  fakeStripe.paymentIntents.capture.mockClear();
  fakeStripe.refunds.create.mockClear();
  fakeStripe.paymentIntents.retrieve.mockReset();
});

describe('Stripe idempotency keys', () => {
  it('ride capture: capture:payment:<paymentId>:amount:<cents>, the same on a retry', async () => {
    const b = await makeBooking({
      status: 'authorized', isPaid: false, paymentIntentId: 'pi_ride', amountToCapture: 18.5, authorizedAmount: 20,
    });
    fakeStripe.paymentIntents.retrieve.mockResolvedValue({ id: 'pi_ride', status: 'requires_capture' });

    const capture = () =>
      PaymentService.captureAuthorizedBookingPayment(b.bookingId, b.driver, {
        incrementRideSeats: false, createChat: false, recalculateSplit: false,
      }).catch(() => undefined); // only the Stripe call matters here
    await capture();
    // Simulate a retry before the first attempt was recorded.
    await Payment.updateOne({ _id: b.paymentId }, { $set: { status: 'authorized', isPaid: false } });
    await capture();

    const expected = `capture:payment:${b.paymentId}:amount:1850`;
    expect(fakeStripe.paymentIntents.capture).toHaveBeenCalledWith(
      'pi_ride',
      { amount_to_capture: 1850 },
      { idempotencyKey: expected },
    );
    expect(keysOf(fakeStripe.paymentIntents.capture)).toEqual([expected, expected]);
  });

  it('cancellation fee capture: capture:payment:<paymentId>:cancellation-fee:amount:<cents>', async () => {
    const b = await makeBooking({ status: 'authorized', isPaid: false, paymentIntentId: 'pi_fee' });
    fakeStripe.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_fee', status: 'requires_capture', amount_capturable: 2000,
    });

    const fee = await captureCancellationFeeFromHold({ bookingId: b.bookingId, driverId: b.driver, feeAmount: 4.25 });

    expect(fee).toBe(4.25);
    expect(fakeStripe.paymentIntents.capture).toHaveBeenCalledWith(
      'pi_fee',
      { amount_to_capture: 425 },
      { idempotencyKey: `capture:payment:${b.paymentId}:cancellation-fee:amount:425` },
    );
  });

  it('admin refund: refund:payment:<paymentId>:admin:amount:<cents|full>; different amounts never share a key', async () => {
    const partial = await makeBooking({ status: 'paid', isPaid: true, paymentIntentId: 'pi_partial' }, 'cancelled');
    const full = await makeBooking({ status: 'paid', isPaid: true, paymentIntentId: 'pi_full' }, 'cancelled');

    await PaymentService.refundPayment({ intendId: 'pi_partial', amount: 5 });
    await PaymentService.refundPayment({ intendId: 'pi_full', amount: 0 });

    expect(keysOf(fakeStripe.refunds.create)).toEqual([
      `refund:payment:${partial.paymentId}:admin:amount:500`,
      `refund:payment:${full.paymentId}:admin:amount:full`,
    ]);
  });

  it('refund wrapper: same intent + amount reuses the key, another amount does not, a caller key wins', async () => {
    await StripeService.refund('pi_w', 500);
    await StripeService.refund('pi_w', 500);
    await StripeService.refund('pi_w', 700);
    await StripeService.refund('pi_w', 500, 'refund:booking:b1:cancel:amount:500');

    expect(keysOf(fakeStripe.refunds.create)).toEqual([
      'refund:pi:pi_w:amount:500',
      'refund:pi:pi_w:amount:500',
      'refund:pi:pi_w:amount:700',
      'refund:booking:b1:cancel:amount:500',
    ]);
  });
});
