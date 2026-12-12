/**
 * Socket contract: one full SPLIT ride, recorded as it works today.
 *
 * Two riders (A, B), the assigned driver (6-seat vehicle) and a second online driver.
 * A third rider (C) is used for ride:find-nearby-split-ride and for the split pending-match
 * job's Solo fallback. Every step records the ack shape plus the events each socket got.
 *
 * Only third parties are faked (Stripe here; Firebase, Maps and logger in setup.ts; Twilio
 * here as a guard). The split pending-match job is called directly: cron is never started.
 *
 * Local helpers (snapshotting a step, the stateful Stripe fake, payment) live in this file;
 * contractKit.ts is unchanged.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fakeStripe = vi.hoisted(() => {
  const intents = new Map<string, any>();
  let seq = 0;
  return {
    intents,
    paymentIntents: {
      create: vi.fn(async (params: any) => {
        seq += 1;
        const id = `pi_ct_split_${seq}`;
        const intent = {
          id,
          client_secret: `${id}_secret_x`,
          status: 'requires_payment_method',
          amount: params?.amount ?? 0,
          metadata: { ...(params?.metadata || {}) },
        };
        intents.set(id, intent);
        return { ...intent };
      }),
      retrieve: vi.fn(async (id: string) => ({ ...(intents.get(id) ?? { id, status: 'canceled', amount: 0, metadata: {} }) })),
      capture: vi.fn(async (id: string, opts: any) => {
        const intent = intents.get(id);
        if (intent) {
          intent.status = 'succeeded';
          intent.amount_received = opts?.amount_to_capture ?? intent.amount;
        }
        return { ...(intent ?? { id, status: 'succeeded' }), latest_charge: 'ch_ct' };
      }),
      cancel: vi.fn(async (id: string) => {
        const intent = intents.get(id);
        if (intent) intent.status = 'canceled';
        return { ...(intent ?? { id, status: 'canceled' }) };
      }),
    },
    customers: {
      create: vi.fn(async () => ({ id: 'cus_ct' })),
      retrieve: vi.fn(async () => ({ id: 'cus_ct', invoice_settings: { default_payment_method: null } })),
      update: vi.fn(async () => ({})),
    },
    ephemeralKeys: { create: vi.fn(async () => ({ secret: 'ek_ct' })) },
    paymentMethods: { retrieve: vi.fn(async () => ({ type: 'card', customer: 'cus_ct' })) },
    refunds: { create: vi.fn(async () => ({ id: 're_ct', status: 'succeeded' })) },
    transfers: { create: vi.fn(async () => ({ id: 'tr_ct' })) },
  };
});
vi.mock('stripe', () => ({
  default: class {
    constructor() {
      return fakeStripe;
    }
  },
}));
vi.mock('twilio', () => ({
  default: () => ({ messages: { create: vi.fn(async () => ({ sid: 'SM_ct' })) } }),
}));

import app from '../../../src/app';
import initializeSocketIO, { getIO } from '../../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../../src/app/config/redis.config';
import { getChatPushQueue, initChatPushWorker } from '../../../src/app/queues/chatPush.queue';
import { getEmailQueueInstance } from '../../../src/app/utils/queueHelper';
import { createToken } from '../../../src/app/modules/auth/auth.utils';
import { User } from '../../../src/app/modules/user/user.model';
import { Ride } from '../../../src/app/modules/ride/ride.model';
import { Passenger } from '../../../src/app/modules/passenger/passenger.model';
import { Booking } from '../../../src/app/modules/booking/booking.model';
import { Payment } from '../../../src/app/modules/payment/payment.model';
import { Vehicle } from '../../../src/app/modules/vehicle/vehicle.model';
import { checkSplitRidePendingMatches } from '../../../src/app/job/splitRidePendingMatch.job';
import { localParts, wait, type RawClient } from '../helpers';
import { restContract, settle, shapeOf, startServer, takeEvents, type EventRecord } from './contractKit';

const SECRET = 'it-access-secret';
const PICKUP = { lat: 35.1856, lng: 33.3823 };
const DEST = { lat: 34.6786, lng: 33.0413 };
const place = (p: { lat: number; lng: number }, address: string) => ({ ...p, address });

type TUser = { id: string; token: string };
let seq = 0;
const makeUser = async (role: 'user' | 'provider'): Promise<TUser> => {
  seq += 1;
  const email = `ct-split-${role}-${seq}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, language: 'en',
    name: `CT ${role} ${seq}`, email, phone: `+3579600${String(seq).padStart(4, '0')}`, role, wallet: 0,
    ...(role === 'provider' ? { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } } : {}),
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

let srv: Awaited<ReturnType<typeof startServer>>;
let riderA: TUser, riderB: TUser, riderC: TUser, driver: TUser, driver2: TUser;
let sA: RawClient, sB: RawClient, sC: RawClient, sD: RawClient, sD2: RawClient;

/** Events per socket since the last step. `sortNames` sorts a step whose order is not stable. */
const allEvents = (sortNames = false) => {
  const pick = (c: RawClient) => {
    // ride:state is sent only on (re)connect and arrives at a variable time; it is covered by connection.contract.
    const ev: EventRecord[] = takeEvents(c, ['ride:state']);
    return sortNames ? [...ev].sort((x, y) => x.event.localeCompare(y.event)) : ev;
  };
  const base = { riderA: pick(sA), riderB: pick(sB), riderC: pick(sC), driver: pick(sD), driver2: pick(sD2) };
  // Riders of the join-existing paths; empty (and absent) for the steps recorded before them.
  if (!Object.keys(extraClients).length) return base;
  return { ...base, ...Object.fromEntries(Object.entries(extraClients).map(([k, c]) => [k, pick(c)])) };
};
const extraClients: Record<string, RawClient> = {};

/** A pending split ride (no driver yet) with N riders whose card holds are authorized. */
const makePaidSplitRide = async (riders: TUser[], when: { date: string; time: string }) => {
  const point = (p: { lat: number; lng: number }, address: string) => ({ address, coordinates: [p.lng, p.lat] });
  const ride = await Ride.create({
    type: 'split', rideCreatedBy: riders[0].id, pickup: point(PICKUP, 'Nicosia'),
    destination: point(DEST, 'Limassol'), departureDate: when.date, departureTime: when.time,
    totalSeats: 0, bookedSeats: riders.length, status: 'pending',
  } as any);
  for (const [i, r] of riders.entries()) {
    const p = await Passenger.create({
      userId: r.id, rideId: ride._id, pickup: point(PICKUP, 'Nicosia'), destination: point(DEST, 'Limassol'),
      departureDate: when.date, departureTime: when.time, requestedSeats: 1, fareType: 'day',
      estimatedDistanceKm: 1, estimatedFare: 20, totalFare: 20, status: 'pending', paymentStatus: 'authorized',
      matchedVia: 'auto_peer', originalRideIntent: 'split',
      createdAt: new Date(Date.now() - (riders.length - i) * 60_000),
    } as any);
    await Booking.create({
      passengerId: p._id, userId: r.id, rideId: ride._id, totalFare: 20, amountPaid: 0,
      bookingStatus: 'pending', paymentStatus: 'authorized',
    } as any);
  }
  return String(ride._id);
};

/** One socket step: ack shape (+ success/code values) and every socket's events. */
const socketStep = async (client: RawClient, event: string, data: unknown, sortNames = false) => {
  const ack = await client.request(event, data);
  await settle();
  return { ack, contract: { ack: shapeOf(ack), success: ack?.success ?? null, code: ack?.code ?? null, events: allEvents(sortNames) } };
};

/** Card payment as the app does it: checkout, the Stripe SDK authorizes, confirm-payment. */
const payByCard = async (rider: TUser, bookingId: string) => {
  const checkoutRes = await srv.api('/payments/checkout', { method: 'POST', token: rider.token, body: JSON.stringify({ booking: bookingId }) });
  const checkoutText = await checkoutRes.clone().json() as any;
  const checkout = await restContract(checkoutRes);
  const intentId = checkoutText?.data?.paymentIntentId;
  const intent = fakeStripe.intents.get(intentId);
  if (intent) intent.status = 'requires_capture';
  const confirmRes = await srv.api('/payments/confirm-payment', { method: 'POST', token: rider.token, body: JSON.stringify({ paymentIntentId: intentId }) });
  const confirm = await restContract(confirmRes);
  await settle();
  return { checkout, confirm };
};

const in20 = localParts(new Date(Date.now() + 20 * 60_000));
const in10 = localParts(new Date(Date.now() + 10 * 60_000));
const joinPayload = (when: { date: string; time: string }) => ({
  pickup: place(PICKUP, 'Nicosia'),
  destination: place(DEST, 'Limassol'),
  passengers: 1,
  departureDate: when.date,
  departureTime: when.time,
});

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.syncIndexes(), Ride.syncIndexes(), Passenger.syncIndexes(), Booking.syncIndexes(), Payment.syncIndexes(), Vehicle.syncIndexes()]);
  await connectRedis();
  await getRedisClient().flushdb();
  srv = await startServer(app, initializeSocketIO);
  initChatPushWorker();

  riderA = await makeUser('user');
  riderB = await makeUser('user');
  riderC = await makeUser('user');
  driver = await makeUser('provider');
  driver2 = await makeUser('provider');
  await Vehicle.create({ userId: driver.id, name: 'VW Caravelle', number: 'KCT 600', year: 2022, seats: 6, isDefault: true } as any);
  await Vehicle.create({ userId: driver2.id, name: 'Toyota Corolla', number: 'KCT 400', year: 2021, seats: 4, isDefault: true } as any);

  sA = await srv.connect(riderA.token);
  sB = await srv.connect(riderB.token);
  sC = await srv.connect(riderC.token);
  sD = await srv.connect(driver.token);
  sD2 = await srv.connect(driver2.token);
  await settle();
  allEvents();
});

afterAll(async () => {
  for (const s of [sA, sB, sC, sD, sD2]) s?.close();
  await wait(200);
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  await srv.close();
  await initChatPushWorker().close();
  await getChatPushQueue().close();
  await (await getEmailQueueInstance()).close();
  await getRedisClient().quit();
  await mongoose.disconnect();
});

describe('split ride contract', () => {
  const ctx: Record<string, string> = {};

  it('drivers go online', async () => {
    const d1 = await socketStep(sD, 'driver:go-online', { ...PICKUP });
    expect(d1.contract).toMatchSnapshot('driver:go-online (assigned driver)');
    const d2 = await socketStep(sD2, 'driver:go-online', { ...PICKUP });
    expect(d2.contract).toMatchSnapshot('driver:go-online (second driver)');
  });

  it('rider A: ride:join-split-ride with no ride to match, then pays (stays in split matching)', async () => {
    const join = await socketStep(sA, 'ride:join-split-ride', joinPayload(in20));
    expect(join.ack?.success).toBe(true);
    ctx.aPassenger = join.ack.data.passengerId;
    ctx.aBooking = join.ack.data.bookingId;
    expect(join.contract).toMatchSnapshot('rider A ride:join-split-ride (no match)');

    const pay = await payByCard(riderA, ctx.aBooking);
    expect({ ...pay, events: allEvents() }).toMatchSnapshot('rider A payment (checkout + confirm-payment)');
    expect((await Passenger.findById(ctx.aPassenger).lean())?.status).toBe('split_matching');
  });

  it('rider B: ride:find-nearby-split-ride before any ride exists', async () => {
    const find = await socketStep(sB, 'ride:find-nearby-split-ride', joinPayload(in20));
    expect(find.contract).toMatchSnapshot('rider B ride:find-nearby-split-ride (no ride yet)');
  });

  it('rider B: ride:join-split-ride (A has no ride yet, so no match) and pays', async () => {
    const join = await socketStep(sB, 'ride:join-split-ride', joinPayload(in20));
    expect(join.ack?.success).toBe(true);
    ctx.bPassenger = join.ack.data.passengerId;
    ctx.bBooking = join.ack.data.bookingId;
    expect(join.contract).toMatchSnapshot('rider B ride:join-split-ride');

    const pay = await payByCard(riderB, ctx.bBooking);
    expect({ ...pay, events: allEvents() }).toMatchSnapshot('rider B payment (checkout + confirm-payment)');
  });

  it('split pending-match job pairs A and B: split-ride:matched / ride:drivers-notified / ride:new-request', async () => {
    await checkSplitRidePendingMatches();
    await settle();
    expect({ events: allEvents() }).toMatchSnapshot('split pending-match job (peer match)');
    const a = await Passenger.findById(ctx.aPassenger).lean();
    expect(a?.status).toBe('pending');
    ctx.rideId = String(a?.rideId);
    expect(String((await Passenger.findById(ctx.bPassenger).lean())?.rideId)).toBe(ctx.rideId);
  });

  it('rider C: ride:find-nearby-split-ride finds the matched ride', async () => {
    const find = await socketStep(sC, 'ride:find-nearby-split-ride', joinPayload(in20));
    expect(find.contract).toMatchSnapshot('rider C ride:find-nearby-split-ride (matched ride exists)');
  });

  it('driver:accept-ride (whole ride)', async () => {
    const step = await socketStep(sD, 'driver:accept-ride', { rideId: ctx.rideId });
    expect(step.ack?.success).toBe(true);
    expect(step.contract).toMatchSnapshot('driver:accept-ride (whole ride)');
  });

  it('driver:arrived-pickup for each rider', async () => {
    const a = await socketStep(sD, 'driver:arrived-pickup', { rideId: ctx.rideId, passengerId: ctx.aPassenger, ...PICKUP });
    expect(a.contract).toMatchSnapshot('driver:arrived-pickup rider A');
    const b = await socketStep(sD, 'driver:arrived-pickup', { rideId: ctx.rideId, passengerId: ctx.bPassenger, ...PICKUP });
    expect(b.contract).toMatchSnapshot('driver:arrived-pickup rider B');
  });

  it('start OTP: driver:send-start-otp + driver:verify-start-otp for each rider', async () => {
    for (const [label, pid] of [['A', ctx.aPassenger], ['B', ctx.bPassenger]] as const) {
      const send = await socketStep(sD, 'driver:send-start-otp', { rideId: ctx.rideId, passengerId: pid });
      expect(send.contract).toMatchSnapshot(`driver:send-start-otp rider ${label}`);
      const otp = await getRedisClient().get(`ride:start:otp:${ctx.rideId}:${pid}`);
      const verify = await socketStep(sD, 'driver:verify-start-otp', { rideId: ctx.rideId, passengerId: pid, otp });
      expect(verify.ack?.success).toBe(true);
      expect(verify.contract).toMatchSnapshot(`driver:verify-start-otp rider ${label}`);
    }
  });

  it('driver:start-trip', async () => {
    const step = await socketStep(sD, 'driver:start-trip', { rideId: ctx.rideId });
    expect(step.ack?.success).toBe(true);
    expect(step.contract).toMatchSnapshot('driver:start-trip');
  });

  it('driver:pickup-ride for each rider', async () => {
    const a = await socketStep(sD, 'driver:pickup-ride', { rideId: ctx.rideId, passengerId: ctx.aPassenger });
    expect(a.contract).toMatchSnapshot('driver:pickup-ride rider A');
    const b = await socketStep(sD, 'driver:pickup-ride', { rideId: ctx.rideId, passengerId: ctx.bPassenger });
    expect(b.contract).toMatchSnapshot('driver:pickup-ride rider B');
  });

  it('driver:drop-off-passenger for each rider', async () => {
    const a = await socketStep(sD, 'driver:drop-off-passenger', { rideId: ctx.rideId, passengerId: ctx.aPassenger });
    expect(a.contract).toMatchSnapshot('driver:drop-off-passenger rider A');
    const b = await socketStep(sD, 'driver:drop-off-passenger', { rideId: ctx.rideId, passengerId: ctx.bPassenger });
    expect(b.contract).toMatchSnapshot('driver:drop-off-passenger rider B');
  });

  it('driver:complete-trip', async () => {
    const step = await socketStep(sD, 'driver:complete-trip', { rideId: ctx.rideId });
    expect(step.contract).toMatchSnapshot('driver:complete-trip');
  });

  it('ratings both ways', async () => {
    const ra = await socketStep(sA, 'ride:submit-rating', { rideId: ctx.rideId, rating: 5, feedback: 'Great driver' });
    expect(ra.contract).toMatchSnapshot('rider A ride:submit-rating');
    const rb = await socketStep(sB, 'ride:submit-rating', { rideId: ctx.rideId, rating: 4, feedback: 'Good' });
    expect(rb.contract).toMatchSnapshot('rider B ride:submit-rating');
    const pa = await socketStep(sD, 'driver:rate-passenger', { rideId: ctx.rideId, passengerId: ctx.aPassenger, rating: 5, comment: 'Polite' });
    expect(pa.contract).toMatchSnapshot('driver:rate-passenger rider A');
    const pb = await socketStep(sD, 'driver:rate-passenger', { rideId: ctx.rideId, passengerId: ctx.bPassenger, rating: 5, comment: 'On time' });
    expect(pb.contract).toMatchSnapshot('driver:rate-passenger rider B');
  });

  it('split pending-match job: lone rider C converted to Solo (last call)', async () => {
    const join = await socketStep(sC, 'ride:join-split-ride', joinPayload(in10));
    expect(join.ack?.success).toBe(true);
    const cPassenger = join.ack.data.passengerId;
    expect(join.contract).toMatchSnapshot('rider C ride:join-split-ride (for Solo fallback)');

    const pay = await payByCard(riderC, join.ack.data.bookingId);
    expect({ ...pay, events: allEvents() }).toMatchSnapshot('rider C payment (checkout + confirm-payment)');

    await checkSplitRidePendingMatches();
    await settle();
    expect({ events: allEvents() }).toMatchSnapshot('split pending-match job (Solo fallback)');
    const c = await Passenger.findById(cPassenger).lean();
    expect(c?.matchedVia).toBe('solo_fallback');
    expect((await Ride.findById(c?.rideId).lean())?.type).toBe('private');
  });

  // Runs after the flows above: the A/B ride is completed and C's ride is private, so the
  // only joinable split ride is the one each test creates.
  const joinExisting = async (label: string, matchedVia: 'auto_existing' | 'manual_join') => {
    const e1 = await makeUser('user');
    const e2 = await makeUser('user');
    const joiner = await makeUser('user');
    const rideId = await makePaidSplitRide([e1, e2], in20);
    for (const k of Object.keys(extraClients)) {
      extraClients[k].close();
      delete extraClients[k];
    }
    extraClients.existing1 = await srv.connect(e1.token);
    extraClients.existing2 = await srv.connect(e2.token);
    extraClients.joiner = await srv.connect(joiner.token);
    await settle();
    allEvents();

    const payload = matchedVia === 'manual_join' ? { ...joinPayload(in20), rideId } : joinPayload(in20);
    const join = await socketStep(extraClients.joiner, 'ride:join-split-ride', payload);
    expect(join.ack?.success).toBe(true);
    expect(join.ack.data.intendedRideId).toBe(rideId);
    expect(join.ack.data.matchedVia).toBe(matchedVia);
    expect(join.contract).toMatchSnapshot(`${label} ride:join-split-ride`);

    const pay = await payByCard(joiner, join.ack.data.bookingId);
    expect({ ...pay, events: allEvents() }).toMatchSnapshot(`${label} payment (checkout + confirm-payment)`);
    const p = await Passenger.findById(join.ack.data.passengerId).lean();
    expect(String(p?.rideId)).toBe(rideId);
    expect(p?.matchedVia).toBe(matchedVia);
  };

  it('auto_existing: ride:join-split-ride auto-matches an existing paid split ride, pays, drivers get the request', async () => {
    await joinExisting('auto_existing', 'auto_existing');
  });

  it('manual_join: ride:join-split-ride with rideId joins that split ride, pays, drivers get the request', async () => {
    await joinExisting('manual_join', 'manual_join');
    for (const k of Object.keys(extraClients)) extraClients[k].close();
  });
});
