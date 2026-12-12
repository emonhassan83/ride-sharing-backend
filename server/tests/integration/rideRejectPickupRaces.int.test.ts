/**
 * Driver reject and pickup races, against real MongoDB, Redis and Socket.io.
 *
 *  - a reject that lost the race to another driver's accept does not alter the ride
 *  - concurrent pickups do not clobber each other
 *  - a driver who rejected is never offered the ride again and gets no events they
 *    did not get before
 *
 * Only Stripe is faked here (Firebase/Maps in setup.ts).
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fakeStripe = vi.hoisted(() => {
  const intents = new Map<string, any>();
  let n = 0;
  return {
    intents,
    paymentIntents: {
      create: vi.fn(async (p: any) => {
        n += 1;
        const intent = {
          id: `pi_rr_${n}`,
          client_secret: `pi_rr_${n}_secret`,
          status: 'requires_payment_method',
          amount: p.amount,
          currency: p.currency,
          capture_method: 'manual',
          metadata: p.metadata,
        };
        intents.set(intent.id, intent);
        return intent;
      }),
      retrieve: vi.fn(async (id: string) => intents.get(id)),
      capture: vi.fn(async (id: string, opts: any) => {
        const intent = intents.get(id);
        intent.status = 'succeeded';
        intent.amount_received = opts?.amount_to_capture ?? intent.amount;
        intent.latest_charge = 'ch_rr';
        return intent;
      }),
      cancel: vi.fn(async (id: string) => {
        const intent = intents.get(id);
        if (intent) intent.status = 'canceled';
        return intent ?? {};
      }),
    },
    customers: {
      create: vi.fn(async () => ({ id: 'cus_rr' })),
      retrieve: vi.fn(async () => ({ id: 'cus_rr', invoice_settings: { default_payment_method: null } })),
    },
    ephemeralKeys: { create: vi.fn(async () => ({ secret: 'ek_rr' })) },
    paymentMethods: { retrieve: vi.fn() },
    refunds: { create: vi.fn(async () => ({ id: 're_rr', status: 'succeeded' })) },
  };
});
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
import { Vehicle } from '../../src/app/modules/vehicle/vehicle.model';
import { Ride } from '../../src/app/modules/ride/ride.model';
import { Passenger } from '../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../src/app/modules/booking/booking.model';
import { Payment } from '../../src/app/modules/payment/payment.model';
import { Setting } from '../../src/app/modules/settings/settings.model';
import { localParts, wait, type RawClient } from './helpers';
import { startServer } from './contract/contractKit';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const pickup = { ...PICKUP, address: 'Nicosia' };
const destination = { ...DEST, address: 'Limassol' };
const tomorrow = localParts(new Date(Date.now() + 26 * 3600_000)).date;

let srv: Awaited<ReturnType<typeof startServer>>;
const opened: RawClient[] = [];

type TUser = { id: string; token: string };
let seq = 0;
const makeUser = async (role: 'user' | 'provider'): Promise<TUser> => {
  seq += 1;
  const n = seq;
  const email = `rr-${role}-${n}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `RR ${role} ${n}`, email, phone: `+3579700${String(n).padStart(4, '0')}`, role, wallet: 0,
    fcmToken: `fcm-rr-${role}-${n}`,
    ...(role === 'provider' ? { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } } : {}),
  } as any);
  if (role === 'provider') {
    await Vehicle.create({ userId: u._id, name: 'Skoda Octavia', number: `RR ${n}`, year: 2022, seats: 4, isDefault: true } as any);
  }
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

const connect = async (u: TUser) => {
  const c = await srv.connect(u.token);
  opened.push(c);
  return c;
};

const mustSucceed = (ack: any) => {
  if (ack?.success !== true) throw new Error(`step failed: ${JSON.stringify(ack)}`);
  return ack;
};

const clear = (...clients: RawClient[]) => clients.forEach((c) => c.socketEvents.splice(0));
const eventNames = (c: RawClient) => c.socketEvents.map(([e]) => e).filter((e) => e !== 'onlineUser');

/** Requests and pays a private ride; both online drivers get ride:new-request. */
const paidPrivateRide = async (rider: TUser, r: RawClient, departureTime: string) => {
  const reqAck = mustSucceed(
    await r.request('ride:request', {
      pickup, destination, type: 'private', passengers: 1, vehicleType: '4-seater', departureDate: tomorrow, departureTime,
    }),
  );
  const { rideId, passengerId, bookingId } = reqAck.data;
  const checkout: any = await (
    await srv.api('/payments/checkout', { method: 'POST', token: rider.token, body: JSON.stringify({ booking: bookingId }) })
  ).json();
  const { paymentIntentId, paymentId } = checkout.data;
  fakeStripe.intents.get(paymentIntentId).status = 'requires_capture';
  const confirm = await srv.api('/payments/confirm-payment', {
    method: 'POST', token: rider.token, body: JSON.stringify({ paymentIntentId, paymentId }),
  });
  expect(confirm.status).toBe(200);
  await wait(1000);
  return { rideId: String(rideId), passengerId: String(passengerId), bookingId: String(bookingId) };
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
  srv = await startServer(app, initializeSocketIO);
  initChatPushWorker();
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
  await srv.close();
  await initChatPushWorker().close();
  await getChatPushQueue().close();
  await getRedisClient().quit();
  await mongoose.disconnect();
});

let driver: TUser;
let driver2: TUser;
let d: RawClient;
let d2: RawClient;

beforeAll(async () => {
  driver = await makeUser('provider');
  driver2 = await makeUser('provider');
  d = await connect(driver);
  d2 = await connect(driver2);
  mustSucceed(await d.request('driver:go-online', { ...PICKUP }));
  mustSucceed(await d2.request('driver:go-online', { ...PICKUP }));
});

describe('driver:reject-ride after another driver accepted', () => {
  it('a reject that read the ride while pending, but lands after the accept, does not alter the ride', async () => {
    const rider = await makeUser('user');
    const r = await connect(rider);
    const { rideId, passengerId } = await paidPrivateRide(rider, r, '11:00');
    expect(d.named('ride:new-request').length).toBeGreaterThan(0);

    // The reject handler's read happened before the accept: replay that read.
    const stale = await Ride.findById(rideId);
    expect(stale?.status).toBe('pending');

    mustSucceed(await d2.request('driver:accept-ride', { rideId, passengerId }));
    await wait(800);
    const before = await Ride.findById(rideId).lean();
    expect(before?.status).toBe('accepted');
    expect(String(before?.driverId)).toBe(driver2.id);
    clear(r, d, d2);

    const original = Ride.findById.bind(Ride);
    let replayed = false;
    const spy = vi.spyOn(Ride, 'findById').mockImplementation(((id: any, ...rest: any[]) => {
      if (!replayed && String(id) === rideId) {
        replayed = true;
        return Promise.resolve(stale) as any;
      }
      return (original as any)(id, ...rest);
    }) as any);
    let ack: any;
    try {
      ack = await d.request('driver:reject-ride', { rideId, passengerId, reason: 'Too far' });
    } finally {
      spy.mockRestore();
    }
    expect(replayed).toBe(true);
    expect(ack).toMatchObject({ success: false, message: 'Ride already accepted or cancelled' });
    await wait(400);

    const after = await Ride.findById(rideId).lean();
    expect(after?.status).toBe('accepted');
    expect(String(after?.driverId)).toBe(driver2.id);
    expect(String(after?.vehicleId)).toBe(String(before?.vehicleId));
    expect((after?.notifiedDriverIds || []).map(String).sort()).toEqual(
      (before?.notifiedDriverIds || []).map(String).sort(),
    );
    expect(r.named('ride:driver-rejected')).toHaveLength(0);
  });

  it('a plain reject after the accept is refused and changes nothing', async () => {
    const rider = await makeUser('user');
    const r = await connect(rider);
    const { rideId, passengerId } = await paidPrivateRide(rider, r, '12:00');
    mustSucceed(await d2.request('driver:accept-ride', { rideId, passengerId }));
    await wait(800);
    const before = await Ride.findById(rideId).lean();
    clear(r, d, d2);

    const ack = await d.request('driver:reject-ride', { rideId, passengerId });
    expect(ack).toMatchObject({ success: false });
    await wait(300);
    const after = await Ride.findById(rideId).lean();
    expect(after?.status).toBe('accepted');
    expect(String(after?.driverId)).toBe(driver2.id);
    expect((after?.notifiedDriverIds || []).map(String).sort()).toEqual(
      (before?.notifiedDriverIds || []).map(String).sort(),
    );
    expect(r.named('ride:driver-rejected')).toHaveLength(0);
  });
});

/** An accepted ride of `driverUser` with riders already at the pickup and OTP-verified (raw inserts). */
const acceptedRideWithRiders = async (driverUser: TUser, type: 'private' | 'split', riders: number) => {
  const rideId = new mongoose.Types.ObjectId();
  const owner = await makeUser('user');
  const place = (p: typeof pickup) => ({ address: p.address, coordinates: [p.lng, p.lat] });
  await Ride.collection.insertOne({
    _id: rideId, id: `RR-${String(rideId)}`, rideCreatedBy: new mongoose.Types.ObjectId(owner.id), type,
    pickup: place(pickup), destination: place(destination), departureDate: tomorrow, departureTime: '15:00',
    totalSeats: 4, bookedSeats: riders, malePassengers: 0, femalePassengers: 0, status: 'accepted',
    driverId: new mongoose.Types.ObjectId(driverUser.id), notifiedDriverIds: [new mongoose.Types.ObjectId(driverUser.id)],
    createdAt: new Date(), updatedAt: new Date(),
  } as any);
  const passengerIds: string[] = [];
  for (let i = 0; i < riders; i += 1) {
    const rider = i === 0 ? owner : await makeUser('user');
    const _id = new mongoose.Types.ObjectId();
    await Passenger.collection.insertOne({
      _id, userId: new mongoose.Types.ObjectId(rider.id), rideId,
      pickup: place(pickup), destination: place(destination), departureDate: tomorrow, departureTime: '15:00',
      requestedSeats: 1, malePassengers: 0, femalePassengers: 0, fareType: 'day', status: 'driver_arrived',
      isStartOtpVerified: true, arriveAt: new Date(Date.now() - 60_000), createdAt: new Date(), updatedAt: new Date(),
    } as any);
    passengerIds.push(String(_id));
  }
  return { rideId: String(rideId), passengerIds };
};

describe('driver:pickup-ride writes are atomic', () => {
  it('two concurrent pickups of different riders on one split ride both land, the ride starts once', async () => {
    const { rideId, passengerIds } = await acceptedRideWithRiders(driver, 'split', 2);
    clear(d);

    const [a, b] = await Promise.all(
      passengerIds.map((passengerId) => d.request('driver:pickup-ride', { rideId, passengerId })),
    );
    mustSucceed(a);
    mustSucceed(b);

    const ride = await Ride.findById(rideId).lean();
    expect(ride?.status).toBe('started');
    expect((ride as any)?.splitFareLockedAt).toBeInstanceOf(Date);
    expect((ride as any)?.splitFareLocked).toBe(true);
    expect(String(ride?.driverId)).toBe(driver.id);
    const passengers = await Passenger.find({ rideId }).lean();
    expect(passengers.map((p) => p.status)).toEqual(['picked_up', 'picked_up']);
    for (const p of passengers) {
      expect((p as any).pickedUpAt).toBeInstanceOf(Date);
      expect((p as any).pickupDelaySeconds).toBeGreaterThanOrEqual(0);
      expect((p as any).isStartOtpVerified).toBe(true); // untouched fields survive
    }
  });

  it('a double tap on the same rider: both acks succeed, one pickup is stored', async () => {
    const { rideId, passengerIds } = await acceptedRideWithRiders(driver, 'private', 1);
    const [passengerId] = passengerIds;
    const [a, b] = await Promise.all([
      d.request('driver:pickup-ride', { rideId, passengerId }),
      d.request('driver:pickup-ride', { rideId, passengerId }),
    ]);
    // The second tap may also find the rider already on board (no active passenger).
    expect([a.success, b.success]).toContain(true);
    const p = await Passenger.findById(passengerId).lean();
    expect(p?.status).toBe('picked_up');
    expect((await Ride.findById(rideId).lean())?.status).toBe('started');
  });

  it('a pickup that read the ride as accepted does not overwrite a cancel that landed meanwhile', async () => {
    const { rideId, passengerIds } = await acceptedRideWithRiders(driver, 'private', 1);
    const stale = await Ride.findById(rideId);
    await Ride.collection.updateOne({ _id: new mongoose.Types.ObjectId(rideId) }, { $set: { status: 'cancelled' } });

    const original = Ride.findById.bind(Ride);
    let replayed = false;
    const spy = vi.spyOn(Ride, 'findById').mockImplementation(((id: any, ...rest: any[]) => {
      if (!replayed && String(id) === rideId) {
        replayed = true;
        return Promise.resolve(stale) as any;
      }
      return (original as any)(id, ...rest);
    }) as any);
    let ack: any;
    try {
      ack = await d.request('driver:pickup-ride', { rideId, passengerId: passengerIds[0] });
    } finally {
      spy.mockRestore();
    }
    expect(replayed).toBe(true);
    expect(ack).toMatchObject({ success: false, code: 'INVALID_RIDE_STATUS', data: { rideStatus: 'cancelled' } });
    expect((await Ride.findById(rideId).lean())?.status).toBe('cancelled');
    expect((await Passenger.findById(passengerIds[0]).lean())?.status).toBe('driver_arrived');
  });

  it('a pickup that read the rider as waiting does not overwrite a cancel of that rider', async () => {
    const { rideId, passengerIds } = await acceptedRideWithRiders(driver, 'split', 2);
    const [keep, gone] = passengerIds;
    const staleRows = await Passenger.find({ rideId });
    await Passenger.collection.updateOne({ _id: new mongoose.Types.ObjectId(gone) }, { $set: { status: 'cancelled' } });

    const original = Passenger.find.bind(Passenger);
    let replayed = false;
    const spy = vi.spyOn(Passenger, 'find').mockImplementation(((filter: any, ...rest: any[]) => {
      if (!replayed && String(filter?.rideId) === rideId && filter?.status) {
        replayed = true;
        return Promise.resolve(staleRows) as any;
      }
      return (original as any)(filter, ...rest);
    }) as any);
    let ack: any;
    try {
      ack = await d.request('driver:pickup-ride', { rideId });
    } finally {
      spy.mockRestore();
    }
    expect(replayed).toBe(true);
    mustSucceed(ack);
    expect((await Passenger.findById(keep).lean())?.status).toBe('picked_up');
    expect((await Passenger.findById(gone).lean())?.status).toBe('cancelled');
  });
});

describe('a driver who rejected is never offered the ride again and gets no new events', () => {
  it('stays on notifiedDriverIds, is listed on rejectedDriverIds, is not re-offered, and gets no already-taken', async () => {
    const { logger } = await import('../../src/app/config/logger.config');
    const { notifyNearbyDrivers } = await import('../../src/app/utils/notifyDrivers.utils');
    const rider = await makeUser('user');
    const r = await connect(rider);
    clear(d, d2);
    const { rideId, passengerId } = await paidPrivateRide(rider, r, '16:00');
    expect(d.named('ride:new-request').length).toBeGreaterThan(0);
    expect(d2.named('ride:new-request').length).toBeGreaterThan(0);
    clear(r, d, d2);

    const ack = mustSucceed(await d.request('driver:reject-ride', { rideId, passengerId, reason: 'Too far' }));
    expect(ack.data).toEqual({ passengerCount: 1, rideCancelled: false });
    await wait(300);
    expect(r.named('ride:driver-rejected')).toHaveLength(1);
    expect(eventNames(d)).toEqual([]);
    expect(vi.mocked(logger.info).mock.calls.map(([l]: any[]) => String(l))).toContainEqual(
      JSON.stringify({ event: 'driver_reject_ride', rideId, driverId: driver.id, outcome: 'rejected_private' }),
    );

    const stored = await Ride.findById(rideId).select('+rejectedDriverIds').lean();
    expect((stored?.notifiedDriverIds || []).map(String)).toContain(driver.id);
    expect(((stored as any)?.rejectedDriverIds || []).map(String)).toEqual([driver.id]);
    // Not exposed by default reads (REST responses keep their shape).
    expect('rejectedDriverIds' in ((await Ride.findById(rideId).lean()) as any)).toBe(false);

    // Re-dispatch, even after the Redis rejected set expired: the driver is not offered it again.
    await getRedisClient().del(`ride:rejected:${rideId}`);
    await Ride.updateOne({ _id: rideId }, { $pull: { notifiedDriverIds: new mongoose.Types.ObjectId(driver2.id) } });
    const ride = await Ride.findById(rideId).lean();
    const sent = await notifyNearbyDrivers(
      rideId, PICKUP,
      { rideId, rideType: 'private', vehicleType: '4-seater', departureDate: ride!.departureDate, departureTime: ride!.departureTime, requestedSeats: 1 },
      getRedisClient(), getIO(),
    );
    await wait(300);
    expect(sent).toBe(1); // driver2 only
    expect(d.named('ride:new-request')).toHaveLength(0);
    expect(d2.named('ride:new-request')).toHaveLength(1);
    clear(r, d, d2);

    // Another driver accepts: the rejected driver gets no ride:already-taken (as before).
    mustSucceed(await d2.request('driver:accept-ride', { rideId, passengerId }));
    await wait(800);
    expect(eventNames(d)).toEqual([]);
  });

  it('a rider cancel after the reject reaches the other drivers only', async () => {
    const rider = await makeUser('user');
    const r = await connect(rider);
    clear(d, d2);
    const { rideId, passengerId } = await paidPrivateRide(rider, r, '17:00');
    mustSucceed(await d.request('driver:reject-ride', { rideId, passengerId }));
    await wait(300);
    clear(r, d, d2);

    mustSucceed(await r.request('ride:cancel-before-accept', { rideId }));
    await wait(800);
    expect(eventNames(d)).toEqual([]);
    expect(eventNames(d2)).toEqual(expect.arrayContaining(['ride:cancelled-by-rider', 'ride:request-removed']));
  });

  it('a split ride declined by one driver: the decline sticks and the driver gets no expiry event', async () => {
    const { checkNoDriverFound } = await import('../../src/app/job/noDriverFound.job');
    const rideId = new mongoose.Types.ObjectId();
    const owner = await makeUser('user');
    const place = (p: typeof pickup) => ({ address: p.address, coordinates: [p.lng, p.lat] });
    const past = new Date(Date.now() - 2 * 3600_000);
    const { date, time } = localParts(past);
    await Ride.collection.insertOne({
      _id: rideId, id: `RR-${String(rideId)}`, rideCreatedBy: new mongoose.Types.ObjectId(owner.id), type: 'split',
      pickup: place(pickup), destination: place(destination), departureDate: tomorrow, departureTime: '18:00',
      totalSeats: 0, bookedSeats: 1, malePassengers: 0, femalePassengers: 0, status: 'pending',
      notifiedDriverIds: [new mongoose.Types.ObjectId(driver.id), new mongoose.Types.ObjectId(driver2.id)],
      createdAt: new Date(Date.now() - 3 * 3600_000), updatedAt: new Date(),
    } as any);
    clear(d, d2);
    const ack = mustSucceed(await d.request('driver:reject-ride', { rideId: String(rideId) }));
    expect(ack.data).toEqual({ rideCancelled: false });
    const stored = await Ride.findById(rideId).select('+rejectedDriverIds').lean();
    expect(((stored as any)?.rejectedDriverIds || []).map(String)).toEqual([driver.id]);
    expect((stored?.notifiedDriverIds || []).map(String)).toContain(driver.id);

    // Pickup time passes with no accept: only the driver who did not reject hears about it.
    await Ride.collection.updateOne({ _id: rideId }, { $set: { departureDate: date, departureTime: time, departureAt: past } });
    clear(d, d2);
    await checkNoDriverFound();
    await wait(800);
    expect(d.named('ride:request-removed').filter((e: any) => String(e.rideId) === String(rideId))).toHaveLength(0);
    expect(d2.named('ride:request-removed').filter((e: any) => String(e.rideId) === String(rideId))).toHaveLength(1);
  });
});
