/**
 * Contract: every CANCEL flow over Socket.io (P0-3), against REAL MongoDB + Redis + Socket.io.
 *
 * Records, per case, the ack shape and the events EVERY party receives: the rider(s), the
 * assigned (or first notified) driver and one other notified driver. The snapshots record the
 * CURRENT behaviour as-is (including anything that looks wrong); a refactor must not change them.
 *
 * Ride state is built directly with model factories. Only Stripe is faked here (Firebase,
 * Maps and the logger are faked in setup.ts). The no-show case calls the exported job
 * function directly; cron is never started.
 *
 * Local helpers only (contractKit.ts is unchanged).
 */
import http from 'node:http';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fakeStripe = vi.hoisted(() => ({
  paymentIntents: {
    retrieve: vi.fn(async (id: string) => ({ id, status: 'requires_capture' })),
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

import app from '../../../src/app';
import initializeSocketIO, { getIO } from '../../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../../src/app/config/redis.config';
import { getChatPushQueue, initChatPushWorker } from '../../../src/app/queues/chatPush.queue';
import { createToken } from '../../../src/app/modules/auth/auth.utils';
import { User } from '../../../src/app/modules/user/user.model';
import { Ride } from '../../../src/app/modules/ride/ride.model';
import { Passenger } from '../../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../../src/app/modules/booking/booking.model';
import { Payment } from '../../../src/app/modules/payment/payment.model';
import { checkNoShowPassengers } from '../../../src/app/job/noShowPassengers.job';
import { localParts, type RawClient } from '../helpers';
import { settle, shapeOf, startServer, takeEvents } from './contractKit';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const oid = (id: string) => new mongoose.Types.ObjectId(id);
// A week ahead: the after-accept refund policy depends on hours before departure; keep it
// well outside any restriction window so the recorded shape does not depend on the clock.
const DEPARTURE_DATE = localParts(new Date(Date.now() + 7 * 24 * 3600_000)).date;

let srv: Awaited<ReturnType<typeof startServer>>;

type TUser = { id: string; token: string };
let seq = 0;
const makeUser = async (role: 'user' | 'provider'): Promise<TUser> => {
  seq += 1;
  const email = `cc-${role}-${seq}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, language: 'en',
    name: `CC ${role} ${seq}`, email, phone: `+3579600${String(seq).padStart(4, '0')}`, role, wallet: 0,
    ...(role === 'provider' ? { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } } : {}),
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

type TRiderSpec = {
  user: TUser;
  passengerStatus: string;
  /** 'authorized' = card hold only; 'paid' = captured (amountPaid 20). */
  pay: 'authorized' | 'paid';
  arriveAt?: Date;
};

/** A ride with one passenger + booking + payment per rider (oldest rider first = creator). */
const makeRide = async (opts: {
  type: 'private' | 'split';
  status: 'pending' | 'accepted' | 'started';
  driver?: TUser;
  notified: string[];
  riders: TRiderSpec[];
}) => {
  const ride = await Ride.create({
    type: opts.type, rideCreatedBy: opts.riders[0].user.id, pickup: point(PICKUP, 'Nicosia'),
    destination: point(DEST, 'Limassol'), departureDate: DEPARTURE_DATE, departureTime: '10:00',
    totalSeats: opts.status !== 'pending' ? 4 : opts.type === 'split' ? 0 : 4,
    bookedSeats: opts.riders.length, status: opts.status, notifiedDriverIds: opts.notified,
    ...(opts.driver ? { driverId: opts.driver.id } : {}),
  } as any);
  const passengers: string[] = [];
  for (const [i, r] of opts.riders.entries()) {
    const paid = r.pay === 'paid';
    const p = await Passenger.create({
      userId: r.user.id, rideId: ride._id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
      departureDate: DEPARTURE_DATE, departureTime: '10:00', requestedSeats: 1, fareType: 'day',
      estimatedDistanceKm: 70, estimatedFare: 20, status: r.passengerStatus,
      paymentStatus: paid ? 'paid' : 'authorized',
      ...(r.arriveAt ? { arriveAt: r.arriveAt } : {}),
      createdAt: new Date(Date.now() - (opts.riders.length - i) * 60_000),
    } as any);
    const booking = await Booking.create({
      passengerId: p._id, userId: r.user.id, rideId: ride._id,
      ...(opts.driver ? { driverId: opts.driver.id } : {}),
      totalFare: 20, amountPaid: paid ? 20 : 0,
      bookingStatus: opts.status !== 'pending' ? 'accepted' : 'pending',
      paymentStatus: paid ? 'paid' : 'authorized',
    } as any);
    await Payment.collection.insertOne({
      id: `PAY-${new mongoose.Types.ObjectId()}`,
      user: oid(r.user.id),
      provider: opts.driver ? oid(opts.driver.id) : null,
      booking: booking._id,
      method: 'card',
      transactionId: `tx-${new mongoose.Types.ObjectId()}`,
      paymentIntentId: `pi_${new mongoose.Types.ObjectId()}`,
      amount: 20,
      authorizedAmount: 20,
      amountToCapture: 20,
      status: paid ? 'paid' : 'authorized',
      isPaid: paid,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    passengers.push(String(p._id));
  }
  return { rideId: String(ride._id), passengers };
};

/** Connects every party and drops whatever arrives on connect (not part of the flow). */
const connectAll = async (parties: Record<string, TUser>) => {
  const clients: Record<string, RawClient> = {};
  for (const [name, u] of Object.entries(parties)) clients[name] = await srv.connect(u.token);
  await settle(300);
  for (const c of Object.values(clients)) takeEvents(c);
  return clients;
};

/**
 * `ride:state` is only ever sent on (re)connect (socket.init -> emitRideState, async), so it is
 * not part of any cancel flow. It sometimes lands after the connect settle, so it is left out
 * of the flow events here (it is covered by the reconnect contract, not this one).
 */
const CONNECT_ONLY_EVENTS = ['ride:state'];

/** After settle(): events per party, keyed by party name. */
const eventsOf = (clients: Record<string, RawClient>) =>
  Object.fromEntries(Object.entries(clients).map(([name, c]) => [name, takeEvents(c, CONNECT_ONLY_EVENTS)]));

const ackContract = (ack: any) => ({ success: ack?.success, shape: shapeOf(ack) });

const closeAll = (clients: Record<string, RawClient>) => Object.values(clients).forEach((c) => c.close());

/** Fresh users per case: rider(s), the assigned/first driver, one other notified driver. */
const cast = async (riderCount: number) => {
  const riders: TUser[] = [];
  for (let i = 0; i < riderCount; i += 1) riders.push(await makeUser('user'));
  const driver = await makeUser('provider');
  const otherDriver = await makeUser('provider');
  return { riders, driver, otherDriver };
};

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.syncIndexes(), Ride.syncIndexes(), Passenger.syncIndexes(), Booking.syncIndexes(), Payment.syncIndexes()]);
  await connectRedis();
  await getRedisClient().flushdb();
  srv = await startServer(app as unknown as http.RequestListener, initializeSocketIO);
  initChatPushWorker();
});

afterAll(async () => {
  await settle(200);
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

describe('ride:cancel-before-accept', () => {
  it('private', async () => {
    const { riders, driver, otherDriver } = await cast(1);
    const r = await makeRide({
      type: 'private', status: 'pending', notified: [driver.id, otherDriver.id],
      riders: [{ user: riders[0], passengerStatus: 'pending', pay: 'authorized' }],
    });
    const c = await connectAll({ rider: riders[0], driver, otherDriver });
    const ack = await c.rider.request('ride:cancel-before-accept', { rideId: r.rideId });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('before-accept private');
    closeAll(c);
  });

  it('split, 2 riders, one (not the creator) leaves', async () => {
    const { riders, driver, otherDriver } = await cast(2);
    const r = await makeRide({
      type: 'split', status: 'pending', notified: [driver.id, otherDriver.id],
      riders: riders.map((user) => ({ user, passengerStatus: 'pending', pay: 'authorized' as const })),
    });
    const c = await connectAll({ stayingRider: riders[0], leavingRider: riders[1], driver, otherDriver });
    const ack = await c.leavingRider.request('ride:cancel-before-accept', { rideId: r.rideId });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('before-accept split one of two');
    closeAll(c);
  });

  it('split, last rider leaves', async () => {
    const { riders, driver, otherDriver } = await cast(1);
    const r = await makeRide({
      type: 'split', status: 'pending', notified: [driver.id, otherDriver.id],
      riders: [{ user: riders[0], passengerStatus: 'pending', pay: 'authorized' }],
    });
    const c = await connectAll({ rider: riders[0], driver, otherDriver });
    const ack = await c.rider.request('ride:cancel-before-accept', { rideId: r.rideId });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('before-accept split last rider');
    closeAll(c);
  });
});

describe('ride:cancel-after-accept', () => {
  it('private (fare captured at accept)', async () => {
    const { riders, driver, otherDriver } = await cast(1);
    const r = await makeRide({
      type: 'private', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: [{ user: riders[0], passengerStatus: 'confirmed', pay: 'paid' }],
    });
    const c = await connectAll({ rider: riders[0], driver, otherDriver });
    const ack = await c.rider.request('ride:cancel-after-accept', { rideId: r.rideId });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('after-accept private');
    closeAll(c);
  });

  it('split, one rider (not the creator) of two leaves', async () => {
    const { riders, driver, otherDriver } = await cast(2);
    const r = await makeRide({
      type: 'split', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: riders.map((user) => ({ user, passengerStatus: 'confirmed', pay: 'authorized' as const })),
    });
    const c = await connectAll({ stayingRider: riders[0], leavingRider: riders[1], driver, otherDriver });
    const ack = await c.leavingRider.request('ride:cancel-after-accept', {
      rideId: r.rideId, passengerId: r.passengers[1],
    });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('after-accept split one of two');
    closeAll(c);
  });

  it('split, last rider leaves', async () => {
    const { riders, driver, otherDriver } = await cast(1);
    const r = await makeRide({
      type: 'split', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: [{ user: riders[0], passengerStatus: 'confirmed', pay: 'authorized' }],
    });
    const c = await connectAll({ rider: riders[0], driver, otherDriver });
    const ack = await c.rider.request('ride:cancel-after-accept', {
      rideId: r.rideId, passengerId: r.passengers[0],
    });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('after-accept split last rider');
    closeAll(c);
  });

  it('split, trip started, one rider (not the creator, not yet picked up) of two leaves (late fee)', async () => {
    const { riders, driver, otherDriver } = await cast(2);
    const r = await makeRide({
      type: 'split', status: 'started', driver, notified: [driver.id, otherDriver.id],
      riders: [
        { user: riders[0], passengerStatus: 'picked_up', pay: 'authorized' },
        { user: riders[1], passengerStatus: 'confirmed', pay: 'authorized' },
      ],
    });
    const c = await connectAll({ stayingRider: riders[0], leavingRider: riders[1], driver, otherDriver });
    const ack = await c.leavingRider.request('ride:cancel-after-accept', {
      rideId: r.rideId, passengerId: r.passengers[1],
    });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('after-accept split late one of two');
    closeAll(c);
  });
});

describe('driver:cancel-ride', () => {
  it('private (fare captured at accept)', async () => {
    const { riders, driver, otherDriver } = await cast(1);
    const r = await makeRide({
      type: 'private', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: [{ user: riders[0], passengerStatus: 'confirmed', pay: 'paid' }],
    });
    const c = await connectAll({ rider: riders[0], driver, otherDriver });
    const ack = await c.driver.request('driver:cancel-ride', { rideId: r.rideId, reason: 'Car trouble' });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('driver-cancel private');
    closeAll(c);
  });

  it('split, one passenger of three (ride goes on)', async () => {
    const { riders, driver, otherDriver } = await cast(3);
    const r = await makeRide({
      type: 'split', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: riders.map((user) => ({ user, passengerStatus: 'confirmed', pay: 'authorized' as const })),
    });
    const c = await connectAll({
      rider1: riders[0], rider2: riders[1], removedRider: riders[2], driver, otherDriver,
    });
    const ack = await c.driver.request('driver:cancel-ride', {
      rideId: r.rideId, passengerId: r.passengers[2], reason: 'Car trouble',
    });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('driver-cancel split one of three');
    closeAll(c);
  });

  it('split, one passenger of two (one left: whole ride cancelled)', async () => {
    const { riders, driver, otherDriver } = await cast(2);
    const r = await makeRide({
      type: 'split', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: riders.map((user) => ({ user, passengerStatus: 'confirmed', pay: 'authorized' as const })),
    });
    const c = await connectAll({ stayingRider: riders[0], removedRider: riders[1], driver, otherDriver });
    const ack = await c.driver.request('driver:cancel-ride', {
      rideId: r.rideId, passengerId: r.passengers[1], reason: 'Car trouble',
    });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('driver-cancel split one of two');
    closeAll(c);
  });

  it('split, whole ride (no passengerId)', async () => {
    const { riders, driver, otherDriver } = await cast(2);
    const r = await makeRide({
      type: 'split', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: riders.map((user) => ({ user, passengerStatus: 'confirmed', pay: 'authorized' as const })),
    });
    const c = await connectAll({ rider1: riders[0], rider2: riders[1], driver, otherDriver });
    const ack = await c.driver.request('driver:cancel-ride', { rideId: r.rideId, reason: 'Car trouble' });
    await settle();
    expect({ ack: ackContract(ack), events: eventsOf(c) }).toMatchSnapshot('driver-cancel split whole ride');
    closeAll(c);
  });
});

describe('no-show (checkNoShowPassengers called directly)', () => {
  const longAgo = () => new Date(Date.now() - 2 * 3600_000); // past the default 60 min wait

  it('private: the only rider is a no-show (ride cancelled)', async () => {
    const { riders, driver, otherDriver } = await cast(1);
    await makeRide({
      type: 'private', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: [{ user: riders[0], passengerStatus: 'driver_arrived', pay: 'paid', arriveAt: longAgo() }],
    });
    const c = await connectAll({ rider: riders[0], driver, otherDriver });
    await checkNoShowPassengers();
    await settle();
    expect({ events: eventsOf(c) }).toMatchSnapshot('no-show private');
    closeAll(c);
  });

  it('split: one of two riders is a no-show (ride goes on)', async () => {
    const { riders, driver, otherDriver } = await cast(2);
    await makeRide({
      type: 'split', status: 'accepted', driver, notified: [driver.id, otherDriver.id],
      riders: [
        { user: riders[0], passengerStatus: 'confirmed', pay: 'authorized' },
        { user: riders[1], passengerStatus: 'driver_arrived', pay: 'authorized', arriveAt: longAgo() },
      ],
    });
    const c = await connectAll({ stayingRider: riders[0], noShowRider: riders[1], driver, otherDriver });
    await checkNoShowPassengers();
    await settle();
    expect({ events: eventsOf(c) }).toMatchSnapshot('no-show split one of two');
    closeAll(c);
  });
});
