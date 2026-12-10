/**
 * Plan P0.1 / P0.2: socket handshake auth.
 *  - A driver token reads the user and the default vehicle in parallel (one DB
 *    round trip instead of two); the DB role, not the token, decides what is used.
 *  - Every rejected handshake is logged with a reason code, never the token.
 */
import { describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';

vi.mock('@src/app/modules/user/user.model', async () => {
  const { createModelMock } = await import('@tests/helpers/modelMock');
  return { User: createModelMock() };
});
vi.mock('@src/app/modules/vehicle/vehicle.model', async () => {
  const { createModelMock } = await import('@tests/helpers/modelMock');
  return { Vehicle: createModelMock() };
});
vi.mock('@src/app/socket/utils/socketDiagnostics', () => ({ logSocketAuthRejected: vi.fn() }));

import { socketAuth } from '@src/app/socket/utils/socket.auth';
import { User } from '@src/app/modules/user/user.model';
import { Vehicle } from '@src/app/modules/vehicle/vehicle.model';
import { logSocketAuthRejected } from '@src/app/socket/utils/socketDiagnostics';
import { mockQuery, oidStr } from '@tests/helpers/mongoose';

const SECRET = 'test-access-secret'; // vitest.config.mts JWT_ACCESS_SECRET
const tokenFor = (userId: string, role: string) => jwt.sign({ userId, email: 'x@example.com', role }, SECRET);

const fakeSocket = (token?: string) =>
  ({ handshake: { auth: token ? { token } : {}, headers: {} } }) as any;

const run = async (socket: any) => {
  const next = vi.fn();
  await socketAuth(socket, next);
  return next;
};

/** A query whose result is released by the test, to observe call order. */
const deferredQuery = (doc: unknown) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const q: any = {
    select: () => q,
    lean: () => q,
    then: (res: any, rej: any) => gate.then(() => doc).then(res, rej),
  };
  return { q, release };
};

const userDoc = (id: string, role: string, extra: Record<string, unknown> = {}) => ({
  _id: id, email: 'x@example.com', role, name: 'N', phone: '+35799000000', status: 'active', language: 'en', ...extra,
});
const vehicleDoc = { name: 'Skoda Octavia', number: 'KYZ 777', year: 2022, seats: 4 };

describe('driver token: user and vehicle read in parallel', () => {
  it('starts the vehicle query before the user query has resolved', async () => {
    const id = oidStr();
    const user = deferredQuery(userDoc(id, 'provider'));
    vi.mocked(User.findById).mockReturnValue(user.q);
    vi.mocked(Vehicle.findOne).mockReturnValue(mockQuery(vehicleDoc) as any);
    const socket = fakeSocket(tokenFor(id, 'provider'));

    const pending = run(socket);
    await new Promise((r) => setTimeout(r, 10));
    expect(Vehicle.findOne).toHaveBeenCalledTimes(1); // user still unresolved
    user.release();
    const next = await pending;

    expect(next).toHaveBeenCalledWith();
    expect(socket.auth).toMatchObject({ _id: id, role: 'provider', vehicle: { model: 'Skoda Octavia', number: 'KYZ 777', year: 2022, seats: 4 } });
    expect(Vehicle.findOne).toHaveBeenCalledTimes(1);
  });

  it('a provider token for a user whose DB role is rider gets no vehicle', async () => {
    const id = oidStr();
    vi.mocked(User.findById).mockReturnValue(mockQuery(userDoc(id, 'user')) as any);
    vi.mocked(Vehicle.findOne).mockReturnValue(mockQuery(vehicleDoc) as any);
    const socket = fakeSocket(tokenFor(id, 'provider'));

    await run(socket);
    expect(socket.auth.role).toBe('user');
    expect(socket.auth.vehicle).toBeNull();
  });

  it('a rider token for a user whose DB role is driver still loads the vehicle (after the user)', async () => {
    const id = oidStr();
    vi.mocked(User.findById).mockReturnValue(mockQuery(userDoc(id, 'provider')) as any);
    vi.mocked(Vehicle.findOne).mockReturnValue(mockQuery(vehicleDoc) as any);
    const socket = fakeSocket(tokenFor(id, 'user'));

    await run(socket);
    expect(socket.auth.vehicle).toMatchObject({ model: 'Skoda Octavia' });
    expect(Vehicle.findOne).toHaveBeenCalledTimes(1);
  });

  it('a rider token never queries vehicles', async () => {
    const id = oidStr();
    vi.mocked(User.findById).mockReturnValue(mockQuery(userDoc(id, 'user')) as any);
    const socket = fakeSocket(tokenFor(id, 'user'));

    const next = await run(socket);
    expect(next).toHaveBeenCalledWith();
    expect(Vehicle.findOne).not.toHaveBeenCalled();
  });
});

describe('rejected handshakes are logged with a reason code', () => {
  it('no token', async () => {
    const next = await run(fakeSocket());
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(logSocketAuthRejected).toHaveBeenCalledWith('NO_TOKEN');
  });

  it('invalid token (and the token text is not passed to the logger)', async () => {
    const next = await run(fakeSocket('not-a-jwt'));
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(vi.mocked(logSocketAuthRejected).mock.calls).toEqual([['INVALID_TOKEN']]);
  });

  it('user not found', async () => {
    const id = oidStr();
    vi.mocked(User.findById).mockReturnValue(mockQuery(null) as any);
    await run(fakeSocket(tokenFor(id, 'user')));
    expect(logSocketAuthRejected).toHaveBeenCalledWith('USER_NOT_FOUND', id);
  });

  it('blocked user', async () => {
    const id = oidStr();
    vi.mocked(User.findById).mockReturnValue(mockQuery(userDoc(id, 'user', { status: 'blocked' })) as any);
    const next = await run(fakeSocket(tokenFor(id, 'user')));
    expect(next.mock.calls[0][0]?.message).toBe('Your account has been blocked. Please contact support.');
    expect(logSocketAuthRejected).toHaveBeenCalledWith('BLOCKED', id);
  });

  it('token issued before the last logout', async () => {
    const id = oidStr();
    vi.mocked(User.findById).mockReturnValue(
      mockQuery(userDoc(id, 'user', { tokensValidAfter: new Date(Date.now() + 60_000) })) as any,
    );
    await run(fakeSocket(tokenFor(id, 'user')));
    expect(logSocketAuthRejected).toHaveBeenCalledWith('TOKEN_REVOKED', id);
  });

  it('a database failure is an AUTH_ERROR', async () => {
    const id = oidStr();
    vi.mocked(User.findById).mockReturnValue(mockQuery(null, { error: new Error('db down') } as any) as any);
    const next = await run(fakeSocket(tokenFor(id, 'user')));
    expect(next.mock.calls[0][0]?.message).toBe('Authentication failed');
    expect(logSocketAuthRejected).toHaveBeenCalledWith('AUTH_ERROR');
  });
});
