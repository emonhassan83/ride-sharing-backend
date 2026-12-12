/**
 * REST contract, group A: auth, user, otp, accountDeletion, savedPlaces, settings, faq,
 * support, upload, notification, meta, vehicle, provider, liveLogs (serverInstance has no
 * routes). One valid call per role that may use each route, plus one unauthenticated call
 * per module. Snapshots record { method, path template, role, status, body shape } as-is.
 * Real MongoDB / Redis / app code; only Twilio, S3 and Stripe are faked.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('twilio', () => ({
  default: () => ({ messages: { create: async () => ({ sid: 'SMfake' }) } }),
}));

vi.mock('../../../src/app/utils/s3', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  uploadToS3: vi.fn(async () => 'https://s3.test.local/images/123456.png'),
  uploadManyToS3: vi.fn(async (tasks: any[]) =>
    tasks.map((t) => ({ url: `https://s3.test.local/${t.path}/${t.key}` })),
  ),
  deleteFromS3: vi.fn(async () => undefined),
  deleteManyFromS3: vi.fn(async () => undefined),
}));

const fakeStripeFn = vi.hoisted(() => {
  const make: any = () =>
    new Proxy(async () => ({ id: 'fake', data: [] }), {
      get: (_t, p) => (p === 'then' ? undefined : make()),
      apply: async () => ({ id: 'fake', data: [] }),
    });
  return make;
});
vi.mock('stripe', () => ({
  default: class {
    constructor() {
      return fakeStripeFn();
    }
  },
}));

import app from '../../../src/app';
import initializeSocketIO, { getIO } from '../../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../../src/app/config/redis.config';
import { MONGO_OPTIONS } from '../../../src/app/config/database.config';
import { createToken } from '../../../src/app/modules/auth/auth.utils';
import { User } from '../../../src/app/modules/user/user.model';
import { Provider } from '../../../src/app/modules/provider/provider.model';
import { Vehicle } from '../../../src/app/modules/vehicle/vehicle.model';
import { UserLocation } from '../../../src/app/modules/savedPlaces/savedPlaces.model';
import { Support } from '../../../src/app/modules/support/support.model';
import { Faq } from '../../../src/app/modules/faq/faq.model';
import { Notification } from '../../../src/app/modules/notification/notification.model';
import { AccountDeletion } from '../../../src/app/modules/accountDeletion/accountDeletion.model';
import { getEmailQueueInstance } from '../../../src/app/utils/queueHelper';
import { restContract, startServer } from './contractKit';

const ACCESS = 'it-access-secret';
const REFRESH = 'it-refresh-secret';
const PASSWORD = 'Passw0rd!x';
const OID = () => new mongoose.Types.ObjectId().toString();

let srv: Awaited<ReturnType<typeof startServer>>;
let seq = 0;

type Role = 'user' | 'provider' | 'admin';
type TUser = { id: string; token: string; email: string; phone: string; role: Role };

const mk = async (role: Role, extra: Record<string, unknown> = {}): Promise<TUser> => {
  seq += 1;
  const email = `rest-a-${role}-${seq}@example.com`;
  const phone = `+3579700${String(seq).padStart(4, '0')}`;
  const u = await User.create({
    status: 'active',
    isKycVerified: true,
    isDeleted: false,
    isSignUpOtpVerified: true,
    language: 'en',
    name: `Rest ${role} ${seq}`,
    email,
    phone,
    countryCode: '+357',
    password: PASSWORD,
    role,
    ...extra,
  } as any);
  const token = createToken({ userId: u._id, email, role }, ACCESS, '1h');
  return { id: String(u._id), token, email, phone, role };
};

const ROLES: Role[] = ['user', 'provider', 'admin'];

/** One snapshot entry named `<METHOD> <path template> as <role>`. */
const rec = (
  method: string,
  tpl: string,
  role: string,
  call: () => Promise<Response>,
  prefix = '',
) =>
  it(`${method} ${prefix}${tpl} as ${role}`, async () => {
    const res = await call();
    expect({ method, path: `${prefix}${tpl}`, role, ...(await restContract(res)) }).toMatchSnapshot();
  });

const json = (body: unknown) => ({ body: JSON.stringify(body) });
const req = (method: string, path: string, token?: string, body?: unknown) =>
  srv.api(path, { method, token, ...(body === undefined ? {} : json(body)) });

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string, MONGO_OPTIONS);
  await mongoose.connection.dropDatabase();
  await connectRedis();
  await getRedisClient().flushdb();
  srv = await startServer(app, initializeSocketIO);
});

afterAll(async () => {
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  await srv.close();
  try {
    await (await getEmailQueueInstance()).close();
  } catch {
    /* ignore */
  }
  await getRedisClient().quit();
  await mongoose.disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
describe('auth', () => {
  rec('POST', '/auth/register', 'public', async () =>
    req('POST', '/auth/register', undefined, {
      name: 'New Rider',
      email: 'rest-a-new@example.com',
      phone: '+35797990001',
      countryCode: '+357',
      role: 'user',
    }),
  );
  rec('POST', '/auth/google', 'public', async () =>
    req('POST', '/auth/google', undefined, {
      name: 'Goo User',
      email: 'rest-a-google@example.com',
      role: 'user',
      token: 'google-token',
    }),
  );
  rec('POST', '/auth/apple', 'public', async () =>
    req('POST', '/auth/apple', undefined, {
      name: 'App User',
      email: 'rest-a-apple@example.com',
      role: 'user',
      token: 'apple-token',
    }),
  );
  rec('POST', '/auth/login-with-email', 'public', async () => {
    const u = await mk('user');
    return req('POST', '/auth/login-with-email', undefined, { email: u.email, password: PASSWORD, role: 'user' });
  });
  rec('POST', '/auth/login-with-phone', 'public', async () => {
    const u = await mk('user');
    return req('POST', '/auth/login-with-phone', undefined, { phone: u.phone, countryCode: '+357', role: 'user' });
  });
  rec('POST', '/auth/forgot-password', 'public', async () => {
    const u = await mk('user');
    return req('POST', '/auth/forgot-password', undefined, { email: u.email });
  });
  rec('POST', '/auth/refresh-auth', 'public', async () => {
    const u = await mk('user');
    const refreshToken = createToken({ userId: u.id as any, email: u.email, role: 'user' }, REFRESH, '7d');
    return req('POST', '/auth/refresh-auth', undefined, { refreshToken });
  });

  for (const role of ROLES) {
    rec('POST', '/auth/reset-password', role, async () => {
      const u = await mk(role, { isResetPasswordVerified: true });
      return req('POST', '/auth/reset-password', u.token, { password: 'NewPassw0rd!', confirmPassword: 'NewPassw0rd!' });
    });
    rec('POST', '/auth/change-password', role, async () => {
      const u = await mk(role);
      return req('POST', '/auth/change-password', u.token, {
        currentPassword: PASSWORD,
        password: 'NewPassw0rd!',
        confirmPassword: 'NewPassw0rd!',
      });
    });
    rec('POST', '/auth/select-role', role, async () => {
      const u = await mk(role);
      return req('POST', '/auth/select-role', u.token, { role: 'provider' });
    });
    rec('PUT', '/auth/select-role', role, async () => {
      const u = await mk(role);
      return req('PUT', '/auth/select-role', u.token, { role: 'user' });
    });
    rec('PATCH', '/auth/fcm-token', role, async () => {
      const u = await mk(role);
      return req('PATCH', '/auth/fcm-token', u.token, { fcmToken: `fcm-token-${role}-0123456789` });
    });
    rec('POST', '/auth/logout', role, async () => {
      const u = await mk(role);
      return req('POST', '/auth/logout', u.token);
    });
  }
  rec('POST', '/auth/logout', 'anon', async () => req('POST', '/auth/logout'));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('user', () => {
  rec('GET', '/user', 'admin', async () => {
    const a = await mk('admin');
    return req('GET', '/user', a.token);
  });
  rec('GET', '/user', 'anon', async () => req('GET', '/user'));

  for (const role of ROLES) {
    rec('PUT', '/user/change-email', role, async () => {
      const u = await mk(role, { isChangeEmailOtpVerified: true });
      return req('PUT', '/user/change-email', u.token, { email: `changed-${role}-${seq}@example.com` });
    });
    rec('PUT', '/user/location', role, async () => {
      const u = await mk(role);
      return req('PUT', '/user/location', u.token, { latitude: 35.17, longitude: 33.36, address: 'Nicosia, Cyprus' });
    });
    rec('GET', '/user/:userId', role, async () => {
      const u = await mk(role);
      return req('GET', `/user/${u.id}`, u.token);
    });
    rec('PUT', '/user/:userId', role, async () => {
      const u = await mk(role);
      return req('PUT', `/user/${u.id}`, u.token, { name: 'Updated Name', gender: 'male', language: 'en' });
    });
    rec('DELETE', '/user/:userId', role, async () => {
      const u = await mk(role);
      return req('DELETE', `/user/${u.id}`, u.token, { reason: 'No longer needed' });
    });
  }
  rec('PATCH', '/user/:userId', 'admin', async () => {
    const a = await mk('admin');
    const t = await mk('user');
    return req('PATCH', `/user/${t.id}`, a.token, { status: 'blocked' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('otp', () => {
  rec('POST', '/otp/send-otp-via-direct-phone', 'public', async () => {
    const u = await mk('user');
    return req('POST', '/otp/send-otp-via-direct-phone', undefined, { countryCode: '+357', phone: u.phone });
  });
  rec('POST', '/otp/verify', 'public', async () => {
    const u = await mk('user');
    const sent = await (await req('POST', '/otp/send-otp-via-direct-phone', undefined, { countryCode: '+357', phone: u.phone })).json();
    const { otp, verificationToken } = sent.data;
    return srv.api('/otp/verify?type=forgot', {
      method: 'POST',
      headers: { authorization: `Bearer ${verificationToken}` },
      ...json({ otp }),
    });
  });
  for (const role of ROLES) {
    rec('POST', '/otp/send-otp-in-email', role, async () => {
      const u = await mk(role);
      return req('POST', '/otp/send-otp-in-email', u.token, { email: u.email });
    });
    rec('POST', '/otp/send-otp-via-token-in-phone', role, async () => {
      const u = await mk(role);
      return req('POST', '/otp/send-otp-via-token-in-phone', u.token, { phone: u.phone });
    });
  }
  rec('POST', '/otp/send-otp-in-email', 'anon', async () => req('POST', '/otp/send-otp-in-email', undefined, { email: 'x@example.com' }));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('accountDeletion', () => {
  const seedDeletion = async () => {
    const u = await mk('user');
    const d = await AccountDeletion.create({ user: u.id, reason: 'Not needed', otherReason: 'n/a' } as any);
    return String(d._id);
  };
  rec('GET', '/account-deletion', 'admin', async () => {
    const a = await mk('admin');
    await seedDeletion();
    return req('GET', '/account-deletion', a.token);
  });
  rec('GET', '/account-deletion/:id', 'admin', async () => {
    const a = await mk('admin');
    return req('GET', `/account-deletion/${await seedDeletion()}`, a.token);
  });
  rec('DELETE', '/account-deletion/:id', 'admin', async () => {
    const a = await mk('admin');
    return req('DELETE', `/account-deletion/${await seedDeletion()}`, a.token);
  });
  rec('GET', '/account-deletion', 'anon', async () => req('GET', '/account-deletion'));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('savedPlaces', () => {
  const place = {
    label: 'Home',
    streetName: 'Makarios',
    streetNumber: '12',
    district: 'Strovolos',
    municipality: 'Nicosia',
    zip: 2000,
    location: { type: 'Point', coordinates: [33.36, 35.17] },
  };
  const seed = async (userId: string) => String((await UserLocation.create({ ...place, user: userId } as any))._id);

  rec('POST', '/save-places', 'user', async () => {
    const u = await mk('user');
    return req('POST', '/save-places', u.token, place);
  });
  rec('GET', '/save-places', 'user', async () => {
    const u = await mk('user');
    await seed(u.id);
    return req('GET', '/save-places', u.token);
  });
  rec('PATCH', '/save-places/pinned/:id', 'user', async () => {
    const u = await mk('user');
    return req('PATCH', `/save-places/pinned/${await seed(u.id)}`, u.token);
  });
  rec('PUT', '/save-places/:id', 'user', async () => {
    const u = await mk('user');
    return req('PUT', `/save-places/${await seed(u.id)}`, u.token, { label: 'Work' });
  });
  rec('DELETE', '/save-places/:id', 'user', async () => {
    const u = await mk('user');
    return req('DELETE', `/save-places/${await seed(u.id)}`, u.token);
  });
  rec('GET', '/save-places', 'anon', async () => req('GET', '/save-places'));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('settings', () => {
  rec('GET', '/setting/platform-seller', 'admin', async () => req('GET', '/setting/platform-seller', (await mk('admin')).token));
  rec('POST', '/setting/platform-seller', 'admin', async () =>
    req('POST', '/setting/platform-seller', (await mk('admin')).token, { companyName: 'Split Ride Ltd' }),
  );
  rec('GET', '/setting/generals', 'public', async () => req('GET', '/setting/generals'));
  rec('POST', '/setting/generals', 'admin', async () =>
    req('POST', '/setting/generals', (await mk('admin')).token, { baseFare: 21 }),
  );
  rec('GET', '/setting', 'public', async () => {
    await req('POST', '/setting/providerTramsAndCondition', (await mk('admin')).token, { value: 'Provider terms' });
    return req('GET', '/setting?key=providerTramsAndCondition');
  });
  rec('GET', '/setting', 'public without key', async () => req('GET', '/setting'));
  rec('POST', '/setting/:key', 'admin', async () =>
    req('POST', '/setting/userTramsAndCondition', (await mk('admin')).token, { value: 'Terms text' }),
  );
  rec('POST', '/setting/generals', 'anon', async () => req('POST', '/setting/generals', undefined, { baseFare: 22 }));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('faq', () => {
  const faqBody = { audience: 'user', question: 'How does it work?', answer: 'Like this.' };
  rec('POST', '/faq', 'admin', async () => req('POST', '/faq', (await mk('admin')).token, faqBody));
  rec('PUT', '/faq/:id', 'admin', async () => {
    const f = await Faq.create(faqBody as any);
    return req('PUT', `/faq/${f._id}`, (await mk('admin')).token, { answer: 'Changed.' });
  });
  rec('DELETE', '/faq/:id', 'admin', async () => {
    const f = await Faq.create(faqBody as any);
    return req('DELETE', `/faq/${f._id}`, (await mk('admin')).token);
  });
  rec('GET', '/faq', 'public', async () => {
    await Faq.create(faqBody as any);
    return req('GET', '/faq');
  });
  rec('POST', '/faq', 'anon', async () => req('POST', '/faq', undefined, faqBody));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('support', () => {
  const body = { name: 'Help Me', phone: '+35799111222', reason: 'I need help with my ride please' };
  const seed = async () => {
    const u = await mk('user');
    const s = await Support.create({ user: u.id, name: 'Help Me', phone: '+35799111222', email: u.email, reason: 'I need help with my ride please' } as any);
    return String(s._id);
  };
  for (const role of ['user', 'provider'] as const) {
    rec('POST', '/supports', role, async () => req('POST', '/supports', (await mk(role)).token, body));
  }
  rec('POST', '/supports/sent-message/:id', 'admin', async () =>
    req('POST', `/supports/sent-message/${await seed()}`, (await mk('admin')).token, {
      subject: 'Re: help',
      messages: 'We are on it',
      status: 'replied',
      contractBy: 'email',
    }),
  );
  rec('PATCH', '/supports/:id', 'admin', async () =>
    req('PATCH', `/supports/${await seed()}`, (await mk('admin')).token, { status: 'resolved' }),
  );
  rec('GET', '/supports', 'admin', async () => {
    await seed();
    return req('GET', '/supports', (await mk('admin')).token);
  });
  rec('DELETE', '/supports/:id', 'admin', async () =>
    req('DELETE', `/supports/${await seed()}`, (await mk('admin')).token),
  );
  rec('GET', '/supports', 'anon', async () => req('GET', '/supports'));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('upload', () => {
  const png = () => new Blob([Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
  const raw = (path: string, form: FormData) =>
    fetch(`http://127.0.0.1:${srv.port}/api/v1${path}`, { method: 'POST', body: form });

  rec('POST', '/upload', 'public', async () => {
    const f = new FormData();
    f.append('file', png(), 'a.png');
    return raw('/upload', f);
  });
  rec('POST', '/upload', 'public without file', async () => raw('/upload', new FormData()));
  rec('POST', '/upload/multiple', 'public', async () => {
    const f = new FormData();
    f.append('files', png(), 'a.png');
    f.append('files', png(), 'b.png');
    return raw('/upload/multiple', f);
  });
  rec('POST', '/upload/multiple', 'public without files', async () => raw('/upload/multiple', new FormData()));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('notification', () => {
  const seed = async (receiver: string) =>
    String((await Notification.create({ receiver, message: 'Hello', description: 'World' } as any))._id);

  rec('POST', '/notification', 'admin', async () => {
    const a = await mk('admin');
    const u = await mk('user');
    return req('POST', '/notification', a.token, { receiver: u.id, message: 'Hi there' });
  });
  for (const role of ROLES) {
    rec('GET', '/notification', role, async () => {
      const u = await mk(role);
      await seed(u.id);
      return req('GET', '/notification', u.token);
    });
    rec('GET', '/notification/:id', role, async () => {
      const u = await mk(role);
      return req('GET', `/notification/${await seed(u.id)}`, u.token);
    });
    rec('PATCH', '/notification', role, async () => {
      const u = await mk(role);
      await seed(u.id);
      return req('PATCH', '/notification', u.token);
    });
    rec('PATCH', '/notification/:id', role, async () => {
      const u = await mk(role);
      return req('PATCH', `/notification/${await seed(u.id)}`, u.token);
    });
    rec('DELETE', '/notification/:id', role, async () => {
      const u = await mk(role);
      return req('DELETE', `/notification/${await seed(u.id)}`, u.token);
    });
    rec('DELETE', '/notification/my-notifications', role, async () => {
      const u = await mk(role);
      await seed(u.id);
      return req('DELETE', '/notification/my-notifications', u.token);
    });
  }
  rec('GET', '/notification', 'anon', async () => req('GET', '/notification'));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('meta', () => {
  rec('GET', '/meta', 'admin', async () => req('GET', '/meta', (await mk('admin')).token));
  rec('GET', '/meta', 'anon', async () => req('GET', '/meta'));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('vehicle', () => {
  const car = (n: string) => ({ name: 'Skoda Octavia', number: `CT ${n}`, year: 2022, seats: 4 });
  const seed = async (userId: string, n: string) =>
    String((await Vehicle.create({ userId, ...car(n), isDefault: false } as any))._id);

  rec('POST', '/vehicles/multiple', 'provider', async () =>
    req('POST', '/vehicles/multiple', (await mk('provider')).token, [car('M1'), car('M2')]),
  );
  rec('POST', '/vehicles', 'provider', async () => req('POST', '/vehicles', (await mk('provider')).token, car('S1')));
  rec('PATCH', '/vehicles/:id', 'provider', async () => {
    const p = await mk('provider');
    return req('PATCH', `/vehicles/${await seed(p.id, 'P1')}`, p.token);
  });
  rec('PUT', '/vehicles/:id', 'provider', async () => {
    const p = await mk('provider');
    return req('PUT', `/vehicles/${await seed(p.id, 'U1')}`, p.token, car('U2'));
  });
  rec('DELETE', '/vehicles/:id', 'provider', async () => {
    const p = await mk('provider');
    return req('DELETE', `/vehicles/${await seed(p.id, 'D1')}`, p.token);
  });
  rec('GET', '/vehicles', 'provider', async () => {
    const p = await mk('provider');
    await seed(p.id, 'G1');
    return req('GET', '/vehicles', p.token);
  });
  rec('GET', '/vehicles', 'anon', async () => req('GET', '/vehicles'));
});

// ─────────────────────────────────────────────────────────────────────────────
describe('provider', () => {
  const doc = 'https://s3.test.local/doc.png';
  const kyc = {
    type: 'self-employed',
    vatNumber: 'CY12345678X',
    ibanNumber: 'CY17002001280000001200527600',
    cnicFront: doc,
    cnicBack: doc,
    licenseFront: doc,
    licenseBack: doc,
  };
  const seed = async (userId: string) => String((await Provider.create({ userId, ...kyc } as any))._id);

  rec('POST', '/provider', 'provider', async () => {
    const p = await mk('provider', { isKycVerified: false });
    return req('POST', '/provider', p.token, kyc);
  });
  rec('PATCH', '/provider/:id', 'admin', async () => {
    const p = await mk('provider');
    return req('PATCH', `/provider/${await seed(p.id)}`, (await mk('admin')).token, { status: 'verified' });
  });
  for (const role of ROLES) {
    rec('GET', '/provider/user/:userId', role, async () => {
      const p = await mk('provider');
      await seed(p.id);
      const caller = role === 'provider' ? p : await mk(role);
      return req('GET', `/provider/user/${p.id}`, caller.token);
    });
  }
  rec('GET', '/provider/:id', 'admin', async () => {
    const p = await mk('provider');
    return req('GET', `/provider/${await seed(p.id)}`, (await mk('admin')).token);
  });
  rec('GET', '/provider', 'admin', async () => {
    const p = await mk('provider');
    await seed(p.id);
    return req('GET', '/provider', (await mk('admin')).token);
  });
  rec('GET', '/provider', 'anon', async () => req('GET', '/provider'));
});

// ─────────────────────────────────────────────────────────────────────────────
// liveLogs is mounted at /api/internal/logs (not /api/v1). serverInstance has no routes.
describe('liveLogs', () => {
  const P = '/api/internal/logs';
  const get = (path: string, token?: string) =>
    fetch(`http://127.0.0.1:${srv.port}${P}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  const recLog = (tpl: string, path: string, role: string, token: () => Promise<string | undefined>) =>
    rec('GET', tpl, role, async () => get(path, await token()), P);

  const admin = async () => (await mk('admin')).token;
  recLog('/stats', '/stats', 'admin', admin);
  recLog('/system', '/system', 'admin', admin);
  recLog('/system/history', '/system/history', 'admin', admin);
  recLog('/errors', '/errors', 'admin', admin);
  recLog('/:traceId', '/does-not-exist-1', 'admin', admin);
  recLog('/stats', '/stats', 'anon', async () => undefined);

  it(`GET ${P}/stream as admin`, async () => {
    const ctl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${srv.port}${P}/stream`, {
      headers: { authorization: `Bearer ${await admin()}` },
      signal: ctl.signal,
    });
    const record = {
      method: 'GET',
      path: `${P}/stream`,
      role: 'admin',
      status: res.status,
      contentType: res.headers.get('content-type'),
    };
    ctl.abort();
    await res.body?.cancel().catch(() => undefined);
    expect(record).toMatchSnapshot();
  });
});
