/**
 * Contract: a full PRIVATE ride over Socket.io + REST, recorded as shapes (see contractKit.ts).
 *
 * Flows:
 *  1. no-driver-found: a paid private ride whose pickup time has passed with no driver,
 *     swept by calling checkNoDriverFound() directly (cron is never started).
 *  2. full lifecycle with a rider, the accepting driver and a second online driver that is
 *     also notified: request -> checkout -> confirm-payment -> new-request -> accept
 *     (already-taken) -> arrived -> start OTP -> start-trip -> location -> pickup ->
 *     drop-off -> complete -> ratings, plus get-state / cancel-quote / fare-breakdown /
 *     get-nearby-drivers.
 *  3. a second private ride rejected by one driver (driver:reject-ride).
 *
 * Only third parties are faked: Stripe here (stateful intents), Firebase/Maps in setup.ts.
 * Never run with `-u` to make a refactor pass: a changed snapshot is a changed contract.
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
          id: `pi_ct_${n}`,
          client_secret: `pi_ct_${n}_secret`,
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
        intent.latest_charge = 'ch_ct';
        return intent;
      }),
      cancel: vi.fn(async (id: string) => {
        const intent = intents.get(id);
        if (intent) intent.status = 'canceled';
        return intent ?? {};
      }),
    },
    customers: {
      create: vi.fn(async () => ({ id: 'cus_ct' })),
      retrieve: vi.fn(async () => ({ id: 'cus_ct', invoice_settings: { default_payment_method: null } })),
    },
    ephemeralKeys: { create: vi.fn(async () => ({ secret: 'ek_ct' })) },
    paymentMethods: { retrieve: vi.fn() },
    refunds: { create: vi.fn(async () => ({ id: 're_ct', status: 'succeeded' })) },
  };
});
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
import { Vehicle } from '../../../src/app/modules/vehicle/vehicle.model';
import { Ride } from '../../../src/app/modules/ride/ride.model';
import { Passenger } from '../../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../../src/app/modules/booking/booking.model';
import { Payment } from '../../../src/app/modules/payment/payment.model';
import { Setting } from '../../../src/app/modules/settings/settings.model';
import { getRideStartOtpKey } from '../../../src/app/utils/rideStartOtp.utils';
import { checkNoDriverFound } from '../../../src/app/job/noDriverFound.job';
import { localParts, wait, type RawClient } from '../helpers';
import { restContract, settle, shapeOf, startServer, takeEvents, type EventRecord } from './contractKit';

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
  const email = `ct-priv-${role}-${n}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `CT ${role} ${n}`, email, phone: `+3579600${String(n).padStart(4, '0')}`, role, wallet: 0,
    fcmToken: `fcm-ct-${role}-${n}`,
    ...(role === 'provider' ? { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } } : {}),
  } as any);
  if (role === 'provider') {
    await Vehicle.create({ userId: u._id, name: 'Skoda Octavia', number: `CT ${n}`, year: 2022, seats: 4, isDefault: true } as any);
  }
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

const connect = async (u: TUser) => {
  const c = await srv.connect(u.token);
  opened.push(c);
  return c;
};

/** Local helper (not in contractKit): events of several clients for one step. */
const eventsOf = (clients: Record<string, RawClient>, sortByName = false) => {
  const out: Record<string, EventRecord[]> = {};
  for (const [name, c] of Object.entries(clients)) {
    // ride:state is sent only on (re)connect and arrives at a variable time; it is covered by connection.contract.
    const evs = takeEvents(c, ['ride:state']);
    out[name] = sortByName ? [...evs].sort((a, b) => a.event.localeCompare(b.event)) : evs;
  }
  return out;
};

/** Local helper: ack shape + every client's events, after async emits have landed. */
const stepContract = async (ack: unknown, clients: Record<string, RawClient>, ms = 800) => {
  await settle(ms);
  return { ack: shapeOf(ack), events: eventsOf(clients) };
};

/** Local helper: fails with the full ack when a step that must work does not. */
const mustSucceed = (ack: any) => {
  if (ack?.success !== true) throw new Error(`step failed: ${JSON.stringify(ack)}`);
};

/** Local helper: the REST payment steps the app runs after ride:request. */
const payForBooking = async (rider: TUser, bookingId: string) => {
  const checkoutRes = await srv.api('/payments/checkout', {
    method: 'POST', token: rider.token, body: JSON.stringify({ booking: bookingId }),
  });
  const checkoutJson: any = await checkoutRes.clone().json();
  const checkout = await restContract(checkoutRes);
  const { paymentIntentId, paymentId } = checkoutJson.data;
  // The app's Stripe SDK confirms the card: the manual-capture intent is now authorized.
  fakeStripe.intents.get(paymentIntentId).status = 'requires_capture';
  const confirm = await restContract(
    await srv.api('/payments/confirm-payment', {
      method: 'POST', token: rider.token, body: JSON.stringify({ paymentIntentId, paymentId }),
    }),
  );
  return { checkout, confirm, paymentIntentId, paymentId: String(paymentId) };
};

const requestPrivateRide = (client: RawClient, departureTime: string) =>
  client.request('ride:request', {
    pickup, destination, type: 'private', passengers: 1, vehicleType: '4-seater', departureDate: tomorrow, departureTime,
  });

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
  // Open the trip-start window so start-trip works for tomorrow's rides.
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

describe('private ride contract', () => {
  beforeAll(async () => {
    driver = await makeUser('provider');
    driver2 = await makeUser('provider');
    d = await connect(driver);
    d2 = await connect(driver2);
  });

  it('1. no driver found: a paid ride past its pickup time is cancelled by the no-driver job', async () => {
    const rider = await makeUser('user');
    const r = await connect(rider);
    await settle(400);
    takeEvents(r);
    takeEvents(d);
    takeEvents(d2);
    const all = { rider: r, driver: d, driver2: d2 };

    const reqAck = await requestPrivateRide(r, '09:00');
    mustSucceed(reqAck);
    expect(await stepContract(reqAck, all)).toMatchSnapshot('no-driver ride:request');
    const { rideId, passengerId, bookingId } = reqAck.data;

    const pay = await payForBooking(rider, bookingId);
    expect(pay.confirm.status).toBe(200);
    await settle();
    expect({ checkout: pay.checkout, confirm: pay.confirm, events: eventsOf(all) }).toMatchSnapshot(
      'no-driver payment',
    );

    // Move the pickup 2 hours into the past (raw collection writes: createdAt is immutable).
    const past = new Date(Date.now() - 2 * 3600_000);
    const { date, time } = localParts(past);
    const fields = { departureDate: date, departureTime: time, departureAt: past };
    await Ride.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(rideId) },
      { $set: { ...fields, createdAt: new Date(Date.now() - 3 * 3600_000) } },
    );
    await Passenger.collection.updateOne({ _id: new mongoose.Types.ObjectId(passengerId) }, { $set: fields });
    fakeStripe.paymentIntents.cancel.mockClear();
    fakeStripe.refunds.create.mockClear();

    await checkNoDriverFound();
    await settle(1000);
    const ride = await Ride.findById(rideId).lean();
    const passenger = await Passenger.findById(passengerId).lean();
    const booking = await Booking.findById(bookingId).lean();
    const payment = await Payment.findById(pay.paymentId).lean();
    expect({
      events: eventsOf(all),
      state: {
        ride: ride?.status,
        passenger: passenger?.status,
        passengerPayment: (passenger as any)?.paymentStatus,
        booking: booking?.bookingStatus,
        bookingPayment: booking?.paymentStatus,
        payment: payment?.status,
      },
      stripe: {
        cancel: fakeStripe.paymentIntents.cancel.mock.calls.length,
        refund: fakeStripe.refunds.create.mock.calls.length,
      },
    }).toMatchSnapshot('no-driver checkNoDriverFound');
  });

  it('2. full private ride: request -> pay -> accept -> arrive -> OTP -> trip -> complete -> ratings', async () => {
    const rider = await makeUser('user');
    const r = await connect(rider);
    const all = { rider: r, driver: d, driver2: d2 };

    expect(await stepContract(await d.request('driver:go-online', { ...PICKUP }), all)).toMatchSnapshot(
      'driver:go-online',
    );
    expect(await stepContract(await d2.request('driver:go-online', { ...PICKUP }), all)).toMatchSnapshot(
      'driver2 driver:go-online',
    );

    const nearby = await r.request('ride:get-nearby-drivers', {
      pickup, destination, rideType: 'private', passengers: 1, departureDate: tomorrow, departureTime: '10:00',
    });
    expect(await stepContract(nearby, all)).toMatchSnapshot('ride:get-nearby-drivers');

    const fare = await r.request('ride:fare-breakdown', {
      pickup, destination, type: 'private', passengers: 1, vehicleType: '4-seater', departureDate: tomorrow, departureTime: '10:00',
    });
    expect(await stepContract(fare, all)).toMatchSnapshot('ride:fare-breakdown');

    const reqAck = await requestPrivateRide(r, '10:00');
    mustSucceed(reqAck);
    expect(await stepContract(reqAck, all)).toMatchSnapshot('ride:request');
    const { rideId, passengerId, bookingId } = reqAck.data;

    const stateBeforePay = await r.request('ride:get-state', {});
    expect(await stepContract(stateBeforePay, all)).toMatchSnapshot('rider ride:get-state (awaiting payment)');

    // confirm-payment starts matching: both drivers get ride:new-request.
    const pay = await payForBooking(rider, bookingId);
    expect(pay.confirm.status).toBe(200);
    await settle(1000);
    expect({ checkout: pay.checkout, confirm: pay.confirm, events: eventsOf(all) }).toMatchSnapshot(
      'payment (checkout + confirm-payment) -> ride:new-request',
    );

    const accept = await d.request('driver:accept-ride', { rideId, passengerId });
    mustSucceed(accept);
    expect(await stepContract(accept, all, 1200)).toMatchSnapshot('driver:accept-ride');

    expect(await stepContract(await r.request('ride:get-state', {}), all)).toMatchSnapshot(
      'rider ride:get-state (accepted)',
    );
    expect(await stepContract(await d.request('ride:get-state', {}), all)).toMatchSnapshot(
      'driver ride:get-state (accepted)',
    );
    expect(await stepContract(await r.request('ride:cancel-quote', { rideId, passengerId }), all)).toMatchSnapshot(
      'ride:cancel-quote (accepted)',
    );

    const arrived = await d.request('driver:arrived-pickup', { rideId, ...PICKUP });
    mustSucceed(arrived);
    expect(await stepContract(arrived, all, 1000)).toMatchSnapshot('driver:arrived-pickup');

    const sendOtp = await d.request('driver:send-start-otp', { rideId, passengerId });
    mustSucceed(sendOtp);
    expect(await stepContract(sendOtp, all)).toMatchSnapshot('driver:send-start-otp');

    const otp = await getRedisClient().get(getRideStartOtpKey(rideId, passengerId));
    expect(otp).toMatch(/^\d{6}$/);
    const verify = await d.request('driver:verify-start-otp', { rideId, passengerId, otp });
    mustSucceed(verify);
    expect(await stepContract(verify, all)).toMatchSnapshot('driver:verify-start-otp');

    const start = await d.request('driver:start-trip', { rideId });
    mustSucceed(start);
    expect(await stepContract(start, all)).toMatchSnapshot('driver:start-trip');

    const loc = await d.request('driver:location-update', { lat: 35.1, lng: 33.35, speed: 40, heading: 180 });
    mustSucceed(loc);
    expect(await stepContract(loc, all)).toMatchSnapshot('driver:location-update (during trip)');

    const pickupAck = await d.request('driver:pickup-ride', { rideId, passengerId });
    mustSucceed(pickupAck);
    expect(await stepContract(pickupAck, all)).toMatchSnapshot('driver:pickup-ride');

    expect(await stepContract(await d.request('ride:get-state', {}), all)).toMatchSnapshot(
      'driver ride:get-state (on board)',
    );

    const drop = await d.request('driver:drop-off-passenger', { rideId, passengerId });
    mustSucceed(drop);
    expect(await stepContract(drop, all)).toMatchSnapshot('driver:drop-off-passenger');

    const complete = await d.request('driver:complete-trip', { rideId });
    mustSucceed(complete);
    expect(await stepContract(complete, all, 1200)).toMatchSnapshot('driver:complete-trip');

    expect(await stepContract(await r.request('ride:get-state', {}), all)).toMatchSnapshot(
      'rider ride:get-state (completed)',
    );

    const rate = await r.request('ride:submit-rating', { rideId, rating: 5, feedback: 'Great' });
    mustSucceed(rate);
    expect(await stepContract(rate, all)).toMatchSnapshot('ride:submit-rating');

    const ratePassenger = await d.request('driver:rate-passenger', { rideId, passengerId, rating: 5, comment: 'Polite' });
    mustSucceed(ratePassenger);
    expect(await stepContract(ratePassenger, all)).toMatchSnapshot('driver:rate-passenger');
  });

  it('3. a second private ride is rejected by one driver (driver:reject-ride)', async () => {
    const rider = await makeUser('user');
    const r = await connect(rider);
    await settle(400);
    takeEvents(r);
    takeEvents(d);
    takeEvents(d2);
    const all = { rider: r, driver: d, driver2: d2 };

    const reqAck = await requestPrivateRide(r, '14:00');
    mustSucceed(reqAck);
    expect(await stepContract(reqAck, all)).toMatchSnapshot('reject ride:request');
    const { rideId, passengerId, bookingId } = reqAck.data;

    const pay = await payForBooking(rider, bookingId);
    expect(pay.confirm.status).toBe(200);
    await settle(1000);
    expect({ checkout: pay.checkout, confirm: pay.confirm, events: eventsOf(all) }).toMatchSnapshot(
      'reject payment -> ride:new-request',
    );

    const reject = await d.request('driver:reject-ride', { rideId, passengerId, reason: 'Too far' });
    mustSucceed(reject);
    expect(await stepContract(reject, all)).toMatchSnapshot('driver:reject-ride');
  });
});
