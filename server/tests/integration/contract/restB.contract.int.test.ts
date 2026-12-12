/**
 * REST contract, group B: ride, passenger, booking, payment, card, stripe, refund,
 * review, withdraw, chat, messages, location history.
 *
 * Each test records { method, path, role, status, body shape } of one call. The
 * snapshots record the CURRENT behaviour (bugs included); a refactor must keep them.
 * Only Stripe and Twilio are faked here (Firebase, Maps and logs in setup.ts).
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fakeStripe = vi.hoisted(() => ({
  paymentIntents: { retrieve: vi.fn(), create: vi.fn(), cancel: vi.fn(), capture: vi.fn() },
  customers: { create: vi.fn(), retrieve: vi.fn(), update: vi.fn() },
  ephemeralKeys: { create: vi.fn() },
  paymentMethods: { retrieve: vi.fn(), attach: vi.fn(), list: vi.fn(), detach: vi.fn() },
  refunds: { create: vi.fn() },
  accounts: { create: vi.fn(), retrieve: vi.fn() },
  accountLinks: { create: vi.fn() },
  oauth: { token: vi.fn() },
  balance: { retrieve: vi.fn() },
  transfers: { create: vi.fn() },
  checkout: { sessions: { create: vi.fn(), retrieve: vi.fn() } },
  webhooks: { constructEvent: vi.fn() },
}));
vi.mock('stripe', () => ({
  default: class {
    constructor() {
      return fakeStripe;
    }
  },
}));
// AWS S3 (network): deletes succeed.
vi.mock('../../../src/app/utils/s3', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteFromS3: async () => undefined,
}));
vi.mock('twilio', () => ({
  default: () => ({ messages: { create: async () => ({ sid: 'SM_test' }) } }),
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
import { Refund } from '../../../src/app/modules/refund/refund.model';
import { Withdraw } from '../../../src/app/modules/withdraw/withdraw.model';
import { Chat } from '../../../src/app/modules/chat/chat.models';
import { Message } from '../../../src/app/modules/messages/messages.model';
import { LocationHistory } from '../../../src/app/modules/locationHistory/locationHistory.model';
import { getRideStartOtpKey } from '../../../src/app/utils/rideStartOtp.utils';
import { localParts, wait } from '../helpers';
import { restContract, startServer } from './contractKit';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
const oid = (id: string) => new mongoose.Types.ObjectId(id);
const tomorrow = localParts(new Date(Date.now() + 26 * 3600_000)).date;

type Role = 'user' | 'provider' | 'admin';
type TUser = { id: string; token: string };

let srv: Awaited<ReturnType<typeof startServer>>;
const debugRows: string[] = [];

let seq = 0;
const makeUser = async (role: Role, extra: Record<string, unknown> = {}): Promise<TUser> => {
  seq += 1;
  const email = `ctb-${role}-${seq}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, language: 'en',
    name: `CtB ${role} ${seq}`, email, phone: `+3579700${String(seq).padStart(4, '0')}`, role, wallet: 0,
    ...extra,
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

/** Ride + passenger + booking (+ optional payment row). */
const makeTrip = async (opts: {
  rider: TUser;
  driver?: TUser;
  rideStatus?: string;
  passengerStatus?: string;
  bookingStatus?: string;
  bookingPaymentStatus?: string;
  payment?: Record<string, any>;
}) => {
  const ride = await Ride.create({
    type: 'private', rideCreatedBy: opts.rider.id, pickup: point(PICKUP, 'Nicosia'),
    destination: point(DEST, 'Limassol'), departureDate: tomorrow, departureTime: '10:00',
    totalSeats: 4, status: opts.rideStatus ?? (opts.driver ? 'accepted' : 'pending'),
    ...(opts.driver ? { driverId: opts.driver.id } : {}),
  } as any);
  const passenger = await Passenger.create({
    userId: opts.rider.id, rideId: ride._id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
    departureDate: tomorrow, departureTime: '10:00', requestedSeats: 1, fareType: 'day', estimatedFare: 20,
    status: opts.passengerStatus ?? (opts.driver ? 'confirmed' : 'pending'), paymentStatus: 'pending',
  } as any);
  const booking = await Booking.create({
    passengerId: passenger._id, userId: opts.rider.id, rideId: ride._id,
    ...(opts.driver ? { driverId: opts.driver.id } : {}),
    totalFare: 20, amountPaid: 0,
    bookingStatus: opts.bookingStatus ?? 'pending', paymentStatus: opts.bookingPaymentStatus ?? 'pending',
  } as any);
  let paymentId = '';
  if (opts.payment) {
    const res = await Payment.collection.insertOne({
      id: `PAY-${new mongoose.Types.ObjectId()}`,
      user: oid(opts.rider.id),
      provider: opts.driver ? oid(opts.driver.id) : null,
      booking: booking._id,
      method: 'card',
      transactionId: `tx-${new mongoose.Types.ObjectId()}`,
      amount: 20,
      platformCommission: 2,
      providerEarning: 18,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...opts.payment,
    });
    paymentId = String(res.insertedId);
  }
  return { rideId: String(ride._id), passengerId: String(passenger._id), bookingId: String(booking._id), paymentId };
};

/** One REST call; returns the contract record and the parsed body (for ids). */
const call = async (
  method: string,
  path: string,
  role: Role | 'none' | 'public',
  url: string,
  token?: string,
  body?: unknown,
) => {
  const res = await srv.api(url, {
    method,
    token,
    redirect: 'manual',
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.clone().text();
  let json: any = null;
  try {
    json = JSON.parse(raw);
  } catch {
    /* not JSON */
  }
  if (process.env.CT_DEBUG_OUT) debugRows.push(`${res.status} ${method} ${path} as ${role} :: ${json?.message ?? raw.slice(0, 120)}`);
  return { snap: { method, path, role, ...(await restContract(res)) }, json };
};

const intent = (id: string, status: string, paymentId: string) => ({
  id, status, amount: 2000, metadata: { paymentId }, client_secret: `${id}_secret`,
});

const resetStripe = () => {
  fakeStripe.paymentIntents.retrieve.mockReset();
  fakeStripe.paymentIntents.create.mockReset().mockImplementation(async () => intent('pi_new', 'requires_payment_method', ''));
  fakeStripe.paymentIntents.cancel.mockReset().mockResolvedValue({});
  fakeStripe.paymentIntents.capture.mockReset().mockResolvedValue({ status: 'succeeded' });
  fakeStripe.customers.create.mockReset().mockResolvedValue({ id: 'cus_test' });
  fakeStripe.customers.retrieve.mockReset().mockResolvedValue({
    id: 'cus_test', invoice_settings: { default_payment_method: 'pm_card_1' },
  });
  fakeStripe.customers.update.mockReset().mockResolvedValue({ id: 'cus_test' });
  fakeStripe.ephemeralKeys.create.mockReset().mockResolvedValue({ secret: 'ek_test' });
  fakeStripe.paymentMethods.retrieve.mockReset().mockResolvedValue({ id: 'pm_card_1', type: 'card', customer: 'cus_test' });
  fakeStripe.paymentMethods.attach.mockReset().mockResolvedValue({ id: 'pm_card_1' });
  fakeStripe.paymentMethods.detach.mockReset().mockResolvedValue({ id: 'pm_card_1' });
  fakeStripe.paymentMethods.list.mockReset().mockResolvedValue({
    data: [
      {
        id: 'pm_card_1', type: 'card',
        card: { brand: 'visa', display_brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030, funding: 'credit', country: 'CY' },
      },
    ],
  });
  fakeStripe.refunds.create.mockReset().mockResolvedValue({ id: 're_test', status: 'succeeded', amount: 2000 });
  fakeStripe.accounts.create.mockReset().mockResolvedValue({ id: 'acct_new' });
  fakeStripe.accounts.retrieve.mockReset().mockResolvedValue({
    id: 'acct_existing', charges_enabled: true, payouts_enabled: true, details_submitted: true,
  });
  fakeStripe.accountLinks.create.mockReset().mockResolvedValue({ url: 'https://connect.stripe.test/onboarding' });
  fakeStripe.oauth.token.mockReset().mockResolvedValue({ stripe_user_id: 'acct_oauth' });
};

// Shared world (read-mostly).
let rider: TUser;
let driver: TUser;
let admin: TUser;
let trip: Awaited<ReturnType<typeof makeTrip>>;

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all(
    [User, Ride, Passenger, Booking, Payment, Refund, Withdraw, Chat, Message, LocationHistory].map((m: any) => m.syncIndexes()),
  );
  await connectRedis();
  await getRedisClient().flushdb();
  srv = await startServer(app, initializeSocketIO);
  initChatPushWorker();

  rider = await makeUser('user', { wallet: 0 });
  driver = await makeUser('provider', { wallet: 0 });
  admin = await makeUser('admin');
  trip = await makeTrip({
    rider, driver, bookingStatus: 'accepted', bookingPaymentStatus: 'paid',
    payment: { status: 'paid', isPaid: true, paymentIntentId: 'pi_world' },
  });
  await LocationHistory.create({
    rideId: trip.rideId, driverId: driver.id, passengerIds: [rider.id],
    locations: [{ lat: PICKUP.lat, lng: PICKUP.lng, event: 'TRIP_STARTED' }],
    startTime: new Date(Date.now() - 3600_000), endTime: new Date(Date.now() - 1800_000),
    totalDistance: 10, totalDuration: 30, averageSpeed: 20, maxSpeed: 40,
  } as any);
});

afterAll(async () => {
  if (process.env.CT_DEBUG_OUT) {
    const fs = await import('node:fs');
    fs.writeFileSync(process.env.CT_DEBUG_OUT, debugRows.join('\n'));
  }
  await wait(300);
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  srv.server.closeAllConnections();
  await srv.close();
  await initChatPushWorker().close();
  await getChatPushQueue().close();
  await getRedisClient().quit();
  await mongoose.disconnect();
});

beforeEach(() => {
  resetStripe();
});

// ─────────────────────────────────────────────────────────────────────────────
describe('ride', () => {
  it('GET /ride/driver-rides as provider', async () => {
    expect((await call('GET', '/ride/driver-rides', 'provider', '/ride/driver-rides', driver.token)).snap).toMatchSnapshot();
  });

  it('GET /ride/rider-rides as user', async () => {
    expect((await call('GET', '/ride/rider-rides', 'user', '/ride/rider-rides', rider.token)).snap).toMatchSnapshot();
  });

  it('GET /ride/:id/cancellation-quote as user', async () => {
    const r = await call('GET', '/ride/:id/cancellation-quote', 'user', `/ride/${trip.rideId}/cancellation-quote`, rider.token);
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /ride/driver-invoice as provider', async () => {
    const r = await call('GET', '/ride/driver-invoice', 'provider', '/ride/driver-invoice?year=2025&month=1', driver.token);
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /ride/driver-invoice as admin', async () => {
    const r = await call('GET', '/ride/driver-invoice', 'admin', `/ride/driver-invoice?year=2025&month=1&driverId=${driver.id}`, admin.token);
    expect(r.snap).toMatchSnapshot();
  });

  for (const role of ['provider', 'user', 'admin'] as const) {
    it(`POST /ride/send-start-otp as ${role}`, async () => {
      const token = { provider: driver, user: rider, admin }[role].token;
      const r = await call('POST', '/ride/send-start-otp', role, '/ride/send-start-otp', token, {
        rideId: trip.rideId, passengerId: trip.passengerId,
      });
      expect(r.snap).toMatchSnapshot();
    });
  }

  for (const role of ['provider', 'user', 'admin'] as const) {
    it(`POST /ride/verify-start-otp as ${role}`, async () => {
      await getRedisClient().setex(getRideStartOtpKey(trip.rideId, trip.passengerId), 300, '123456');
      const token = { provider: driver, user: rider, admin }[role].token;
      const r = await call('POST', '/ride/verify-start-otp', role, '/ride/verify-start-otp', token, {
        rideId: trip.rideId, passengerId: trip.passengerId, otp: '123456',
      });
      expect(r.snap).toMatchSnapshot();
    });
  }

  it('GET /ride as admin', async () => {
    expect((await call('GET', '/ride', 'admin', '/ride', admin.token)).snap).toMatchSnapshot();
  });

  for (const role of ['admin', 'provider', 'user'] as const) {
    it(`GET /ride/:id as ${role}`, async () => {
      const token = { provider: driver, user: rider, admin }[role].token;
      expect((await call('GET', '/ride/:id', role, `/ride/${trip.rideId}`, token)).snap).toMatchSnapshot();
    });
  }

  it('DELETE /ride/:id as admin', async () => {
    const done = await makeTrip({ rider, driver, rideStatus: 'completed', passengerStatus: 'completed', bookingStatus: 'completed' });
    expect((await call('DELETE', '/ride/:id', 'admin', `/ride/${done.rideId}`, admin.token)).snap).toMatchSnapshot();
  });

  it('GET /ride/rider-rides as none [unauthenticated]', async () => {
    expect((await call('GET', '/ride/rider-rides', 'none', '/ride/rider-rides')).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('passenger', () => {
  it('GET /passenger/ride-requests as provider', async () => {
    expect((await call('GET', '/passenger/ride-requests', 'provider', '/passenger/ride-requests', driver.token)).snap).toMatchSnapshot();
  });

  for (const role of ['user', 'provider'] as const) {
    it(`GET /passenger/ride/:rideId as ${role}`, async () => {
      const token = role === 'user' ? rider.token : driver.token;
      expect((await call('GET', '/passenger/ride/:rideId', role, `/passenger/ride/${trip.rideId}`, token)).snap).toMatchSnapshot();
    });

    it(`GET /passenger/:id as ${role}`, async () => {
      const token = role === 'user' ? rider.token : driver.token;
      expect((await call('GET', '/passenger/:id', role, `/passenger/${trip.passengerId}`, token)).snap).toMatchSnapshot();
    });
  }

  it('GET /passenger/ride-requests as none [unauthenticated]', async () => {
    expect((await call('GET', '/passenger/ride-requests', 'none', '/passenger/ride-requests')).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('booking', () => {
  it('GET /bookings as admin', async () => {
    expect((await call('GET', '/bookings', 'admin', '/bookings', admin.token)).snap).toMatchSnapshot();
  });

  for (const role of ['user', 'provider'] as const) {
    it(`GET /bookings/my-bookings as ${role}`, async () => {
      const token = role === 'user' ? rider.token : driver.token;
      expect((await call('GET', '/bookings/my-bookings', role, '/bookings/my-bookings', token)).snap).toMatchSnapshot();
    });
  }

  for (const role of ['user', 'admin', 'provider'] as const) {
    it(`GET /bookings/:id as ${role}`, async () => {
      const token = { provider: driver, user: rider, admin }[role].token;
      expect((await call('GET', '/bookings/:id', role, `/bookings/${trip.bookingId}`, token)).snap).toMatchSnapshot();
    });
  }

  for (const role of ['admin', 'provider'] as const) {
    it(`PATCH /bookings/status/:id as ${role}`, async () => {
      const t = await makeTrip({ rider, driver });
      const token = role === 'admin' ? admin.token : driver.token;
      const r = await call('PATCH', '/bookings/status/:id', role, `/bookings/status/${t.bookingId}`, token, { bookingStatus: 'accepted' });
      expect(r.snap).toMatchSnapshot();
    });
  }

  it('GET /bookings/my-bookings as none [unauthenticated]', async () => {
    expect((await call('GET', '/bookings/my-bookings', 'none', '/bookings/my-bookings')).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('payment', () => {
  it('POST /payments/checkout as user [requires_payment_method]', async () => {
    const payer = await makeUser('user');
    const t = await makeTrip({ rider: payer });
    fakeStripe.paymentIntents.create.mockResolvedValue(intent('pi_rpm', 'requires_payment_method', ''));
    const r = await call('POST', '/payments/checkout', 'user', '/payments/checkout', payer.token, { booking: t.bookingId });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/checkout as user [requires_capture]', async () => {
    const payer = await makeUser('user');
    const t = await makeTrip({ rider: payer });
    fakeStripe.paymentIntents.create.mockResolvedValue(intent('pi_rc', 'requires_capture', ''));
    const r = await call('POST', '/payments/checkout', 'user', '/payments/checkout', payer.token, {
      booking: t.bookingId, paymentMethodId: 'pm_card_1',
    });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/checkout as user [requires_action]', async () => {
    const payer = await makeUser('user');
    const t = await makeTrip({ rider: payer });
    fakeStripe.paymentIntents.create.mockResolvedValue(intent('pi_ra', 'requires_action', ''));
    const r = await call('POST', '/payments/checkout', 'user', '/payments/checkout', payer.token, {
      booking: t.bookingId, paymentMethodId: 'pm_card_1',
    });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/pay-with-wallet as user [wallet, driver assigned]', async () => {
    const payer = await makeUser('user', { wallet: 100 });
    const t = await makeTrip({ rider: payer, driver });
    const r = await call('POST', '/payments/pay-with-wallet', 'user', '/payments/pay-with-wallet', payer.token, { booking: t.bookingId });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/pay-with-wallet as user [wallet, matching]', async () => {
    const payer = await makeUser('user', { wallet: 100 });
    const t = await makeTrip({ rider: payer });
    const r = await call('POST', '/payments/pay-with-wallet', 'user', '/payments/pay-with-wallet', payer.token, { booking: t.bookingId });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/pay-with-wallet as user [wallet, insufficient]', async () => {
    const payer = await makeUser('user', { wallet: 0 });
    const t = await makeTrip({ rider: payer, driver });
    const r = await call('POST', '/payments/pay-with-wallet', 'user', '/payments/pay-with-wallet', payer.token, { booking: t.bookingId });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/confirm-payment as user [requires_capture]', async () => {
    const payer = await makeUser('user');
    const t = await makeTrip({ rider: payer, payment: { status: 'unpaid', isPaid: false, paymentIntentId: 'pi_c1' } });
    fakeStripe.paymentIntents.retrieve.mockResolvedValue(intent('pi_c1', 'requires_capture', t.paymentId));
    const r = await call('POST', '/payments/confirm-payment', 'user', '/payments/confirm-payment', payer.token, {
      paymentIntentId: 'pi_c1', paymentId: t.paymentId,
    });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/confirm-payment as user [succeeded]', async () => {
    const payer = await makeUser('user');
    const t = await makeTrip({ rider: payer, driver, payment: { status: 'unpaid', isPaid: false, paymentIntentId: 'pi_c2' } });
    fakeStripe.paymentIntents.retrieve.mockResolvedValue(intent('pi_c2', 'succeeded', t.paymentId));
    const r = await call('POST', '/payments/confirm-payment', 'user', '/payments/confirm-payment', payer.token, {
      paymentIntentId: 'pi_c2', paymentId: t.paymentId,
    });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/confirm-payment as user [requires_payment_method]', async () => {
    const payer = await makeUser('user');
    const t = await makeTrip({ rider: payer, payment: { status: 'unpaid', isPaid: false, paymentIntentId: 'pi_c3' } });
    fakeStripe.paymentIntents.retrieve.mockResolvedValue(intent('pi_c3', 'requires_payment_method', t.paymentId));
    const r = await call('POST', '/payments/confirm-payment', 'user', '/payments/confirm-payment', payer.token, {
      paymentIntentId: 'pi_c3', paymentId: t.paymentId,
    });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/confirm-payment as admin [requires_capture]', async () => {
    const payer = await makeUser('user');
    const t = await makeTrip({ rider: payer, payment: { status: 'unpaid', isPaid: false, paymentIntentId: 'pi_c4' } });
    fakeStripe.paymentIntents.retrieve.mockResolvedValue(intent('pi_c4', 'requires_capture', t.paymentId));
    const r = await call('POST', '/payments/confirm-payment', 'admin', '/payments/confirm-payment', admin.token, {
      paymentIntentId: 'pi_c4', paymentId: t.paymentId,
    });
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /payments as admin', async () => {
    expect((await call('GET', '/payments', 'admin', '/payments', admin.token)).snap).toMatchSnapshot();
  });

  // The handler is empty and never responds: the contract is "no response".
  it('GET /payments/dashboard-data as admin [never responds]', async () => {
    let snap: unknown;
    try {
      const res = await srv.api('/payments/dashboard-data', { token: admin.token, signal: AbortSignal.timeout(1500) });
      snap = { method: 'GET', path: '/payments/dashboard-data', role: 'admin', ...(await restContract(res)) };
    } catch (err: any) {
      snap = { method: 'GET', path: '/payments/dashboard-data', role: 'admin', status: 'no response', body: err?.name };
    }
    expect(snap).toMatchSnapshot();
  });

  for (const role of ['admin', 'provider', 'user'] as const) {
    it(`GET /payments/booking/:bookingId as ${role}`, async () => {
      const token = { provider: driver, user: rider, admin }[role].token;
      const r = await call('GET', '/payments/booking/:bookingId', role, `/payments/booking/${trip.bookingId}`, token);
      expect(r.snap).toMatchSnapshot();
    });

    it(`GET /payments/:id as ${role}`, async () => {
      const token = { provider: driver, user: rider, admin }[role].token;
      expect((await call('GET', '/payments/:id', role, `/payments/${trip.paymentId}`, token)).snap).toMatchSnapshot();
    });
  }

  it('PATCH /payments/refund-payment as admin [captured, booking cancelled]', async () => {
    const payer = await makeUser('user');
    await makeTrip({
      rider: payer, driver, rideStatus: 'cancelled', passengerStatus: 'cancelled', bookingStatus: 'cancelled', bookingPaymentStatus: 'paid',
      payment: { status: 'paid', isPaid: true, paymentIntentId: 'pi_refund_ok' },
    });
    const r = await call('PATCH', '/payments/refund-payment', 'admin', '/payments/refund-payment', admin.token, { intendId: 'pi_refund_ok' });
    expect(r.snap).toMatchSnapshot();
  });

  it('PATCH /payments/refund-payment as admin [no payment]', async () => {
    const r = await call('PATCH', '/payments/refund-payment', 'admin', '/payments/refund-payment', admin.token, { intendId: 'pi_missing' });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /payments/checkout as none [unauthenticated]', async () => {
    const r = await call('POST', '/payments/checkout', 'none', '/payments/checkout', undefined, { booking: trip.bookingId });
    expect(r.snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('card', () => {
  let cardUser: TUser;
  beforeAll(async () => {
    cardUser = await makeUser('user', { customerId: 'cus_test' });
  });

  it('POST /cards as user', async () => {
    const r = await call('POST', '/cards', 'user', '/cards', cardUser.token, { paymentMethodId: 'pm_card_1' });
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /cards/list as user', async () => {
    expect((await call('GET', '/cards/list', 'user', '/cards/list', cardUser.token)).snap).toMatchSnapshot();
  });

  it('POST /cards/set-default as user', async () => {
    const r = await call('POST', '/cards/set-default', 'user', '/cards/set-default', cardUser.token, { paymentMethodId: 'pm_card_1' });
    expect(r.snap).toMatchSnapshot();
  });

  it('DELETE /cards/:cardId as user', async () => {
    expect((await call('DELETE', '/cards/:cardId', 'user', '/cards/pm_card_1', cardUser.token)).snap).toMatchSnapshot();
  });

  it('GET /cards/list as none [unauthenticated]', async () => {
    expect((await call('GET', '/cards/list', 'none', '/cards/list')).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('stripe', () => {
  let stripeDriver: TUser;
  beforeAll(async () => {
    stripeDriver = await makeUser('provider');
  });

  it('POST /stripe/connect-existing as provider', async () => {
    const r = await call('POST', '/stripe/connect-existing', 'provider', '/stripe/connect-existing', stripeDriver.token, {
      stripeAccountId: 'acct_existing',
    });
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /stripe/check-connection as provider', async () => {
    const r = await call('GET', '/stripe/check-connection', 'provider', '/stripe/check-connection', stripeDriver.token);
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /stripe/account-status as provider', async () => {
    const r = await call('GET', '/stripe/account-status', 'provider', '/stripe/account-status', stripeDriver.token);
    expect(r.snap).toMatchSnapshot();
  });

  it('DELETE /stripe/disconnect as provider', async () => {
    const r = await call('DELETE', '/stripe/disconnect', 'provider', '/stripe/disconnect', stripeDriver.token);
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /stripe/connect as provider', async () => {
    expect((await call('POST', '/stripe/connect', 'provider', '/stripe/connect', stripeDriver.token)).snap).toMatchSnapshot();
  });

  it('GET /stripe/return as public', async () => {
    const r = await call('GET', '/stripe/return', 'public', `/stripe/return?userId=${stripeDriver.id}&stripeAccountId=acct_new&success=true`);
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /stripe/refresh/:id as public', async () => {
    const r = await call('GET', '/stripe/refresh/:id', 'public', `/stripe/refresh/acct_new?userId=${stripeDriver.id}`);
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /stripe/oauth/callback as public [no code]', async () => {
    expect((await call('GET', '/stripe/oauth/callback', 'public', '/stripe/oauth/callback')).snap).toMatchSnapshot();
  });

  it('GET /stripe/oauth/callback as public [code]', async () => {
    const r = await call('GET', '/stripe/oauth/callback', 'public', '/stripe/oauth/callback?code=ac_test');
    expect(r.snap).toMatchSnapshot();
  });

  // There is no webhook endpoint (nothing calls stripe.webhooks.constructEvent), so a
  // signed delivery can not be verified; this records the error contract instead.
  it('POST /stripe/webhook as public [no endpoint]', async () => {
    const res = await srv.api('/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 't=1,v1=fake' },
      body: JSON.stringify({ id: 'evt_test', type: 'payment_intent.succeeded' }),
    });
    expect({ method: 'POST', path: '/stripe/webhook', role: 'public', ...(await restContract(res)) }).toMatchSnapshot();
  });

  it('GET /stripe/check-connection as none [unauthenticated]', async () => {
    expect((await call('GET', '/stripe/check-connection', 'none', '/stripe/check-connection')).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('refund', () => {
  const makeRefund = async () =>
    String(
      (
        await Refund.create({
          user: rider.id, ride: trip.rideId, type: 'cancel_ride', amount: 5, reason: 'Ride cancelled', note: 'test',
        } as any)
      )._id,
    );
  let refundId = '';
  beforeAll(async () => {
    refundId = await makeRefund();
  });

  it('PATCH /refunds/status/:id as admin', async () => {
    const id = await makeRefund();
    const r = await call('PATCH', '/refunds/status/:id', 'admin', `/refunds/status/${id}`, admin.token, { status: 'confirmed' });
    expect(r.snap).toMatchSnapshot();
  });

  it('DELETE /refunds/:id as admin', async () => {
    const id = await makeRefund();
    expect((await call('DELETE', '/refunds/:id', 'admin', `/refunds/${id}`, admin.token)).snap).toMatchSnapshot();
  });

  it('GET /refunds/my-refund as user', async () => {
    expect((await call('GET', '/refunds/my-refund', 'user', '/refunds/my-refund', rider.token)).snap).toMatchSnapshot();
  });

  it('GET /refunds as admin', async () => {
    expect((await call('GET', '/refunds', 'admin', '/refunds', admin.token)).snap).toMatchSnapshot();
  });

  it('GET /refunds/:id as admin', async () => {
    expect((await call('GET', '/refunds/:id', 'admin', `/refunds/${refundId}`, admin.token)).snap).toMatchSnapshot();
  });

  it('GET /refunds/my-refund as none [unauthenticated]', async () => {
    expect((await call('GET', '/refunds/my-refund', 'none', '/refunds/my-refund')).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('review', () => {
  it('POST /review as user', async () => {
    const r = await call('POST', '/review', 'user', '/review', rider.token, { user: driver.id, comment: 'Great', rating: 5 });
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /review as provider', async () => {
    const r = await call('POST', '/review', 'provider', '/review', driver.token, { user: rider.id, comment: 'Nice', rating: 4 });
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /review/:userId as provider', async () => {
    expect((await call('GET', '/review/:userId', 'provider', `/review/${driver.id}`, driver.token)).snap).toMatchSnapshot();
  });

  it('GET /review/:userId as user', async () => {
    expect((await call('GET', '/review/:userId', 'user', `/review/${driver.id}`, rider.token)).snap).toMatchSnapshot();
  });

  it('GET /review/:userId as none [unauthenticated]', async () => {
    expect((await call('GET', '/review/:userId', 'none', `/review/${driver.id}`)).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('withdraw', () => {
  let wdDriver: TUser;
  let withdrawId = '';
  beforeAll(async () => {
    wdDriver = await makeUser('provider', { wallet: 100 });
  });

  it('POST /withdraw as provider', async () => {
    const r = await call('POST', '/withdraw', 'provider', '/withdraw', wdDriver.token, { amount: 10 });
    withdrawId = String(r.json?.data?._id ?? '');
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /withdraw/my-withdraws as provider', async () => {
    expect((await call('GET', '/withdraw/my-withdraws', 'provider', '/withdraw/my-withdraws', wdDriver.token)).snap).toMatchSnapshot();
  });

  it('GET /withdraw/my-requests as provider', async () => {
    expect((await call('GET', '/withdraw/my-requests', 'provider', '/withdraw/my-requests', wdDriver.token)).snap).toMatchSnapshot();
  });

  it('GET /withdraw as admin', async () => {
    expect((await call('GET', '/withdraw', 'admin', '/withdraw', admin.token)).snap).toMatchSnapshot();
  });

  it('GET /withdraw/:id as admin', async () => {
    expect((await call('GET', '/withdraw/:id', 'admin', `/withdraw/${withdrawId}`, admin.token)).snap).toMatchSnapshot();
  });

  it('PATCH /withdraw/:id as admin [completed]', async () => {
    const r = await call('PATCH', '/withdraw/:id', 'admin', `/withdraw/${withdrawId}`, admin.token, { status: 'completed' });
    expect(r.snap).toMatchSnapshot();
  });

  it('PATCH /withdraw/:id as admin [cancelled]', async () => {
    const w = await Withdraw.create({ user: wdDriver.id, amount: 5, status: 'pending' } as any);
    const r = await call('PATCH', '/withdraw/:id', 'admin', `/withdraw/${w._id}`, admin.token, { status: 'cancelled', note: 'no' });
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /withdraw/my-withdraws as none [unauthenticated]', async () => {
    expect((await call('GET', '/withdraw/my-withdraws', 'none', '/withdraw/my-withdraws')).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('chat', () => {
  let chatRider: TUser;
  let chatDriver: TUser;
  let chatId = '';
  let chatBookingId = '';
  beforeAll(async () => {
    chatRider = await makeUser('user');
    chatDriver = await makeUser('provider');
  });

  it('POST /chats as user', async () => {
    const t = await makeTrip({ rider: chatRider, driver: chatDriver });
    chatBookingId = t.bookingId;
    const r = await call('POST', '/chats', 'user', '/chats', chatRider.token, {
      booking: t.bookingId, participants: [chatRider.id, chatDriver.id],
    });
    chatId = String(r.json?.data?._id ?? '');
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /chats as provider', async () => {
    const t = await makeTrip({ rider: chatRider, driver: chatDriver });
    const r = await call('POST', '/chats', 'provider', '/chats', chatDriver.token, {
      booking: t.bookingId, participants: [chatRider.id, chatDriver.id],
    });
    expect(r.snap).toMatchSnapshot();
  });

  for (const role of ['user', 'provider'] as const) {
    it(`PUT /chats/:id as ${role}`, async () => {
      const token = role === 'user' ? chatRider.token : chatDriver.token;
      const r = await call('PUT', '/chats/:id', role, `/chats/${chatId}`, token, { name: `chat by ${role}` });
      expect(r.snap).toMatchSnapshot();
    });
  }

  for (const role of ['user', 'provider'] as const) {
    it(`GET /chats/my-chat-list as ${role}`, async () => {
      const token = role === 'user' ? chatRider.token : chatDriver.token;
      expect((await call('GET', '/chats/my-chat-list', role, '/chats/my-chat-list', token)).snap).toMatchSnapshot();
    });

    it(`GET /chats/:id as ${role}`, async () => {
      const token = role === 'user' ? chatRider.token : chatDriver.token;
      expect((await call('GET', '/chats/:id', role, `/chats/${chatId}`, token)).snap).toMatchSnapshot();
    });

    it(`GET /chats/booking/:bookingId as ${role}`, async () => {
      const token = role === 'user' ? chatRider.token : chatDriver.token;
      const r = await call('GET', '/chats/booking/:bookingId', role, `/chats/booking/${chatBookingId}`, token);
      expect(r.snap).toMatchSnapshot();
    });
  }

  for (const role of ['user', 'provider'] as const) {
    it(`DELETE /chats/:id as ${role}`, async () => {
      const t = await makeTrip({ rider: chatRider, driver: chatDriver });
      const c = await Chat.create({ booking: t.bookingId, participants: [chatRider.id, chatDriver.id] } as any);
      const token = role === 'user' ? chatRider.token : chatDriver.token;
      expect((await call('DELETE', '/chats/:id', role, `/chats/${c._id}`, token)).snap).toMatchSnapshot();
    });
  }

  it('GET /chats/my-chat-list as none [unauthenticated]', async () => {
    expect((await call('GET', '/chats/my-chat-list', 'none', '/chats/my-chat-list')).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('messages', () => {
  let mRider: TUser;
  let mDriver: TUser;
  let chatId = '';
  const msgIds: Record<'user' | 'provider', string> = { user: '', provider: '' };
  const tokenOf = (role: 'user' | 'provider') => (role === 'user' ? mRider.token : mDriver.token);
  beforeAll(async () => {
    mRider = await makeUser('user');
    mDriver = await makeUser('provider');
  });

  it('POST /message/send-messages as user', async () => {
    const r = await call('POST', '/message/send-messages', 'user', '/message/send-messages', mRider.token, {
      receiver: mDriver.id, text: 'Hello driver',
    });
    chatId = String(r.json?.data?.chat ?? '');
    msgIds.user = String(r.json?.data?._id ?? '');
    expect(r.snap).toMatchSnapshot();
  });

  it('POST /message/send-messages as provider', async () => {
    const r = await call('POST', '/message/send-messages', 'provider', '/message/send-messages', mDriver.token, {
      receiver: mRider.id, text: 'Hello rider',
    });
    msgIds.provider = String(r.json?.data?._id ?? '');
    expect(r.snap).toMatchSnapshot();
  });

  for (const role of ['user', 'provider'] as const) {
    it(`PATCH /message/seen/:chatId as ${role}`, async () => {
      const r = await call('PATCH', '/message/seen/:chatId', role, `/message/seen/${chatId}`, tokenOf(role));
      expect(r.snap).toMatchSnapshot();
    });
  }

  for (const role of ['user', 'provider'] as const) {
    it(`PUT /message/:id as ${role}`, async () => {
      const r = await call('PUT', '/message/:id', role, `/message/${msgIds[role]}`, tokenOf(role), { text: `edited by ${role}` });
      expect(r.snap).toMatchSnapshot();
    });
  }

  for (const role of ['provider', 'user', 'admin'] as const) {
    it(`GET /message/my-messages/:chatId as ${role}`, async () => {
      const token = role === 'admin' ? admin.token : tokenOf(role);
      expect((await call('GET', '/message/my-messages/:chatId', role, `/message/my-messages/${chatId}`, token)).snap).toMatchSnapshot();
    });
  }

  for (const role of ['user', 'provider'] as const) {
    it(`GET /message/:id as ${role}`, async () => {
      expect((await call('GET', '/message/:id', role, `/message/${msgIds[role]}`, tokenOf(role))).snap).toMatchSnapshot();
    });
  }

  for (const role of ['user', 'provider'] as const) {
    it(`DELETE /message/:id as ${role}`, async () => {
      expect((await call('DELETE', '/message/:id', role, `/message/${msgIds[role]}`, tokenOf(role))).snap).toMatchSnapshot();
    });
  }

  for (const role of ['user', 'provider'] as const) {
    it(`DELETE /message/chat/:chatId as ${role}`, async () => {
      await Message.create({ chat: chatId, sender: mRider.id, receiver: mDriver.id, text: 'to delete' } as any);
      expect((await call('DELETE', '/message/chat/:chatId', role, `/message/chat/${chatId}`, tokenOf(role))).snap).toMatchSnapshot();
    });
  }

  it('GET /message/my-messages/:chatId as none [unauthenticated]', async () => {
    expect((await call('GET', '/message/my-messages/:chatId', 'none', `/message/my-messages/${chatId}`)).snap).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('locationHistory', () => {
  for (const role of ['admin', 'provider', 'user'] as const) {
    it(`GET /location-histories/ride/:rideId as ${role}`, async () => {
      const token = { provider: driver, user: rider, admin }[role].token;
      const r = await call('GET', '/location-histories/ride/:rideId', role, `/location-histories/ride/${trip.rideId}`, token);
      expect(r.snap).toMatchSnapshot();
    });
  }

  it('GET /location-histories/driver/:driverId as provider', async () => {
    const from = new Date(Date.now() - 86400_000).toISOString();
    const to = new Date(Date.now() + 86400_000).toISOString();
    const r = await call(
      'GET', '/location-histories/driver/:driverId', 'provider',
      `/location-histories/driver/${driver.id}?startDate=${encodeURIComponent(from)}&endDate=${encodeURIComponent(to)}`,
      driver.token,
    );
    expect(r.snap).toMatchSnapshot();
  });

  it('GET /location-histories/ride/:rideId as none [unauthenticated]', async () => {
    const r = await call('GET', '/location-histories/ride/:rideId', 'none', `/location-histories/ride/${trip.rideId}`);
    expect(r.snap).toMatchSnapshot();
  });
});
