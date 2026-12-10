/* End-to-end socket test against the REAL server process (docs/socket_failer_plan.md 4.3).
 *
 * Run from tests/load/runtime (its .env decides which Mongo/JWT secret is used):
 *   node ../../../node_modules/ts-node/dist/bin.js --transpile-only -P ../../../tsconfig.json \
 *     ../sockets/e2eLifecycle.ts <label> [--soak-drivers 200] [--soak-riders 200] [--rides 20] [--duration-s 180]
 *
 * Soak: drivers go online and send a location every 4 s; riders stay connected and
 * search for nearby drivers now and then. Meanwhile N private rides run the whole
 * lifecycle concurrently, each with two forced network drops (rider after accept,
 * driver after start), and every expected event is counted.
 * Refuses to run unless MONGODB_URL is local.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import mongoose, { Types } from 'mongoose';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';

const url = process.env.MONGODB_URL || '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  console.error('REFUSING: MONGODB_URL is not local');
  process.exit(2);
}
const args = process.argv.slice(2);
const label = args[0] || 'e2e';
const opt = (n: string, d: number) => {
  const i = args.indexOf(`--${n}`);
  return i > -1 ? Number(args[i + 1]) : d;
};
const PORT = Number(process.env.PORT || 8090);
const SOAK_D = opt('soak-drivers', 200);
const SOAK_R = opt('soak-riders', 200);
const RIDES = opt('rides', 20);
const DURATION = opt('duration-s', 180) * 1000;
const reportDir = path.join(__dirname, '..', 'reports', label);
fs.mkdirSync(reportDir, { recursive: true });
const tokens = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'tokens.json'), 'utf8'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (a: number[], p: number) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]);
};
const stat = (a: number[]) => ({ n: a.length, p50: pct(a, 0.5), p95: pct(a, 0.95), p99: pct(a, 0.99), max: a.length ? Math.round(Math.max(...a)) : null });

const counters = {
  connectOk: 0, connectFail: 0, unexpectedClose: 0, ackTimeout: 0, ackFail: {} as Record<string, number>,
  pings: 0,
};
const lat: Record<string, number[]> = { connect: [] };
const recordLat = (k: string, v: number) => (lat[k] ||= []).push(v);

type Client = Awaited<ReturnType<typeof connect>>;
/** Raw Engine.IO v4 / Socket.IO v5 client over ws (same protocol as the apps). */
function connect(token: string, tag: string) {
  const t0 = Date.now();
  return new Promise<{
    events: Array<[string, any, number]>;
    request: (e: string, d: unknown, timeoutMs?: number) => Promise<any>;
    waitFor: (e: string, timeoutMs?: number, after?: number) => Promise<any>;
    count: (e: string) => number;
    terminate: () => void;
    close: () => void;
    intentional: boolean;
  }>((resolve, reject) => {
    const events: Array<[string, any, number]> = [];
    const acks = new Map<number, (d: any) => void>();
    let nextAck = 1;
    let intentional = false;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/socket.io/?EIO=4&transport=websocket`);
    const fail = (e: Error) => {
      counters.connectFail++;
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error(`connect timeout ${tag}`)), 20000);
    ws.on('error', (e) => fail(e as Error));
    ws.on('close', () => {
      if (!client.intentional) counters.unexpectedClose++;
    });
    const client = {
      events,
      intentional,
      request(e: string, d: unknown, timeoutMs = 15000) {
        const id = nextAck++;
        const started = Date.now();
        return new Promise<any>((res) => {
          const to = setTimeout(() => {
            counters.ackTimeout++;
            acks.delete(id);
            res({ success: false, code: 'CLIENT_ACK_TIMEOUT' });
          }, timeoutMs);
          acks.set(id, (data) => {
            clearTimeout(to);
            recordLat(`ack:${e}`, Date.now() - started);
            if (data?.success === false) counters.ackFail[e] = (counters.ackFail[e] || 0) + 1;
            res(data);
          });
          ws.send(`42${id}${JSON.stringify([e, d])}`);
        });
      },
      async waitFor(e: string, timeoutMs = 10000, after = 0) {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
          const hit = events.find(([n, , t]) => n === e && t >= after);
          if (hit) return hit[1];
          await sleep(20);
        }
        throw new Error(`${tag}: event ${e} not received`);
      },
      count: (e: string) => events.filter(([n]) => n === e).length,
      terminate() {
        client.intentional = true;
        ws.terminate();
      },
      close() {
        client.intentional = true;
        ws.close();
      },
    };
    ws.on('message', (raw) => {
      const msg = raw.toString();
      if (msg.startsWith('0{')) ws.send(`40${JSON.stringify({ token })}`);
      else if (msg === '2') {
        counters.pings++;
        ws.send('3');
      } else if (msg.startsWith('40')) {
        clearTimeout(timer);
        counters.connectOk++;
        recordLat('connect', Date.now() - t0);
        resolve(client);
      } else if (msg.startsWith('44')) fail(new Error(`${tag}: connect_error ${msg.slice(2)}`));
      else if (msg.startsWith('43')) {
        const m = /^43(\d+)([\s\S]*)$/.exec(msg);
        if (m) acks.get(Number(m[1]))?.(JSON.parse(m[2])[0]);
      } else if (msg.startsWith('42')) {
        const [event, data] = JSON.parse(msg.slice(2));
        events.push([event, data, Date.now()]);
      }
    });
  });
}

const tomorrow = (() => {
  const d = new Date(Date.now() + 26 * 3600_000);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Nicosia', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}`;
})();

async function main() {
  await mongoose.connect(url);
  const { Ride } = await import('../../../src/app/modules/ride/ride.model');
  const { Passenger } = await import('../../../src/app/modules/passenger/passenger.model');
  const { Booking } = await import('../../../src/app/modules/booking/booking.model');
  const { Setting } = await import('../../../src/app/modules/settings/settings.model');
  await Setting.updateOne(
    { key: 'tripStartEarlyWindowMinutes' },
    { $set: { key: 'tripStartEarlyWindowMinutes', value: 3 * 24 * 60 } },
    { upsert: true },
  );

  // Lifecycle users come from the end of the seeded lists, soak users from the start.
  const lcDrivers = tokens.drivers.slice(-RIDES);
  const lcRiders = tokens.riders.slice(-RIDES);
  const soakDrivers = tokens.drivers.slice(0, Math.min(SOAK_D, tokens.drivers.length - RIDES));
  const soakRiders = tokens.riders.slice(0, Math.min(SOAK_R, tokens.riders.length - RIDES));

  // ── Soak ───────────────────────────────────────────────────────────────────
  let stop = false;
  const soakClients: Client[] = [];
  const soak = async () => {
    const ramp = 20_000;
    await Promise.all([
      ...soakDrivers.map(async (d: any, i: number) => {
        await sleep((ramp * i) / soakDrivers.length);
        const c = await connect(d.token, `soak-d${i}`).catch(() => null);
        if (!c) return;
        soakClients.push(c);
        await c.request('driver:go-online', { lat: d.lat, lng: d.lng });
        let pos = { lat: d.lat, lng: d.lng };
        await sleep(Math.random() * 4000);
        while (!stop) {
          pos = { lat: pos.lat + (Math.random() - 0.5) * 0.002, lng: pos.lng + (Math.random() - 0.5) * 0.002 };
          const t = Date.now();
          await c.request('driver:location-update', { ...pos, speed: 8, heading: 90 });
          recordLat('soak:location-update', Date.now() - t);
          await sleep(4000);
        }
      }),
      ...soakRiders.map(async (r: any, i: number) => {
        await sleep((ramp * i) / soakRiders.length);
        const c = await connect(r.token, `soak-r${i}`).catch(() => null);
        if (!c) return;
        soakClients.push(c);
        await sleep(Math.random() * 60_000);
        while (!stop) {
          const a = { lat: tokens.center.lat + (Math.random() - 0.5) * 0.1, lng: tokens.center.lng + (Math.random() - 0.5) * 0.1 };
          const b = { lat: tokens.center.lat + (Math.random() - 0.5) * 0.1, lng: tokens.center.lng + (Math.random() - 0.5) * 0.1 };
          await c.request('ride:get-nearby-drivers', {
            pickup: a, destination: b, rideType: 'private', passengers: 1, departureDate: tomorrow, departureTime: '10:00',
          });
          await sleep(90_000 + Math.random() * 60_000);
        }
      }),
    ]);
  };
  const soakDone = soak();

  // ── Concurrent lifecycles with forced drops ────────────────────────────────
  await sleep(25_000); // soak fully ramped
  const lifecycle = async (i: number) => {
    const drv = lcDrivers[i];
    const rdr = lcRiders[i];
    const res: Record<string, any> = { i, ok: false, steps: {} as Record<string, boolean>, errors: [] as string[] };
    const step = (name: string, ack: any) => {
      res.steps[name] = ack?.success === true;
      if (ack?.success !== true) res.errors.push(`${name}: ${ack?.code || ''} ${ack?.message || ''}`.trim());
    };
    try {
      const d1 = await connect(drv.token, `lc-d${i}`);
      step('go-online', await d1.request('driver:go-online', { lat: drv.lat, lng: drv.lng }));
      const r1 = await connect(rdr.token, `lc-r${i}`);
      const ride = await Ride.create({
        type: 'private', rideCreatedBy: rdr.id,
        pickup: { address: 'Nicosia', coordinates: [drv.lng, drv.lat] },
        destination: { address: 'Limassol', coordinates: [33.0413, 34.6786] },
        departureDate: tomorrow, departureTime: '10:00', totalSeats: 0, status: 'pending',
      } as any);
      const pax = await Passenger.create({
        userId: rdr.id, rideId: ride._id, pickup: { address: 'Nicosia', coordinates: [drv.lng, drv.lat] },
        destination: { address: 'Limassol', coordinates: [33.0413, 34.6786] }, departureDate: tomorrow, departureTime: '10:00',
        requestedSeats: 1, fareType: 'day', estimatedFare: 20, status: 'pending', paymentStatus: 'authorized',
      } as any);
      await Booking.create({
        passengerId: pax._id, userId: rdr.id, rideId: ride._id, totalFare: 20, amountPaid: 0, paymentStatus: 'authorized',
      } as any);
      const rideId = String(ride._id);
      const passengerId = String(pax._id);

      let t = Date.now();
      step('accept', await d1.request('driver:accept-ride', { rideId, passengerId }));
      await r1.waitFor('ride:driver-accepted', 10000, t);
      recordLat('deliver:driver-accepted', Date.now() - t);

      // Drop 1: the rider's network goes away (no close frame) and comes back.
      r1.terminate();
      await sleep(300);
      const r2 = await connect(rdr.token, `lc-r${i}b`);

      t = Date.now();
      step('start', await d1.request('driver:start-trip', { rideId }));
      await r2.waitFor('ride:driver-en-route', 10000, t);
      recordLat('deliver:driver-en-route', Date.now() - t);

      // Drop 2: the driver's network goes away and comes back mid-ride.
      d1.terminate();
      await sleep(300);
      const d2 = await connect(drv.token, `lc-d${i}b`);
      await d2.waitFor('driver:status', 10000);

      t = Date.now();
      step('arrived', await d2.request('driver:arrived-pickup', { rideId, lat: drv.lat, lng: drv.lng }));
      await r2.waitFor('ride:driver-arrived', 10000, t);
      recordLat('deliver:driver-arrived', Date.now() - t);
      await sleep(400);

      t = Date.now();
      step('send-otp', await d2.request('driver:send-start-otp', { rideId, passengerId }));
      const otpEvent = await r2.waitFor('ride:start-otp', 10000, t);
      recordLat('deliver:start-otp', Date.now() - t);

      t = Date.now();
      step('verify-otp', await d2.request('driver:verify-start-otp', { rideId, passengerId, otp: otpEvent.otp }));
      await r2.waitFor('ride:start-otp-verified', 10000, t);
      recordLat('deliver:start-otp-verified', Date.now() - t);

      t = Date.now();
      step('pickup', await d2.request('driver:pickup-ride', { rideId, passengerId }));
      await r2.waitFor('ride:passenger-picked-up', 10000, t);
      recordLat('deliver:passenger-picked-up', Date.now() - t);

      step('drop-off', await d2.request('driver:drop-off-passenger', { rideId }));
      t = Date.now();
      step('complete', await d2.request('driver:complete-trip', { rideId }));
      await r2.waitFor('ride:trip-completed', 10000, t - 5000);
      recordLat('deliver:trip-completed', Date.now() - t);

      t = Date.now();
      step('rate', await r2.request('ride:submit-rating', { rideId, rating: 5, feedback: 'ok' }));
      await d2.waitFor('ride:rating-received', 10000, t);
      await sleep(1500); // let any duplicate arrive

      res.counts = {
        'ride:driver-arrived': r2.count('ride:driver-arrived'),
        'ride:start-otp': r2.count('ride:start-otp'),
        'ride:start-otp-verified(rider)': r2.count('ride:start-otp-verified'),
        'ride:start-otp-verified(driver)': d2.count('ride:start-otp-verified'),
        'ride:passenger-picked-up': r2.count('ride:passenger-picked-up'),
        'ride:trip-completed': r2.count('ride:trip-completed'),
        'ride:rating-received': d2.count('ride:rating-received'),
      };
      res.finalStatus = (await Ride.findById(rideId).lean())?.status;
      res.ok =
        Object.values(res.steps).every(Boolean) &&
        Object.values(res.counts).every((n) => n === 1) &&
        res.finalStatus === 'completed';
      d2.close();
      r2.close();
    } catch (e: any) {
      res.errors.push(String(e?.message || e));
    }
    return res;
  };
  const lifecycleResults = await Promise.all(Array.from({ length: RIDES }, (_, i) => lifecycle(i)));

  const remaining = DURATION - 25_000;
  if (remaining > 0) await sleep(remaining);
  stop = true;
  await sleep(5000);
  soakClients.forEach((c) => c.close());
  await Promise.race([soakDone, sleep(10_000)]);

  const summary = {
    label,
    config: { soakDrivers: soakDrivers.length, soakRiders: soakRiders.length, rides: RIDES, durationS: DURATION / 1000 },
    lifecycles: {
      ok: lifecycleResults.filter((r) => r.ok).length,
      failed: lifecycleResults.filter((r) => !r.ok).map((r) => ({ i: r.i, errors: r.errors, counts: r.counts, finalStatus: r.finalStatus })),
    },
    counters,
    latencyMs: Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, stat(v)])),
  };
  fs.writeFileSync(path.join(reportDir, 'e2e-summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  await mongoose.disconnect();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
