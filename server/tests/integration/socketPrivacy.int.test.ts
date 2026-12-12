/**
 * Socket privacy: in-app notifications reach only their receiver, and a deleted account
 * can neither open a socket nor keep one open.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../../src/app';
import initializeSocketIO, { getIO } from '../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import { createToken } from '../../src/app/modules/auth/auth.utils';
import { User } from '../../src/app/modules/user/user.model';
import { Notification } from '../../src/app/modules/notification/notification.model';
import { NotificationService } from '../../src/app/modules/notification/notification.services';
import { UserService } from '../../src/app/modules/user/user.service';
import { AccountDeletion } from '../../src/app/modules/accountDeletion/accountDeletion.model';
import type { RawClient } from './helpers';
import { wait } from './helpers';
import { startServer } from './contract/contractKit';

const SECRET = 'it-access-secret';
type TUser = { id: string; token: string };
let boot: Awaited<ReturnType<typeof startServer>>;
const opened: RawClient[] = [];
let seq = 0;

const makeUser = async (extra: Record<string, unknown> = {}): Promise<TUser> => {
  seq += 1;
  const email = `privacy-${seq}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `Privacy ${seq}`, email, phone: `+3579720${String(seq).padStart(4, '0')}`, role: 'user', wallet: 0,
    ...extra,
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role: 'user' }, SECRET, '1h') };
};

const connect = async (u: TUser) => {
  const c = await boot.connect(u.token);
  opened.push(c);
  return c;
};

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.syncIndexes(), Notification.syncIndexes(), AccountDeletion.syncIndexes()]);
  await connectRedis();
  await getRedisClient().flushdb();
  boot = await startServer(app as any, (s) => initializeSocketIO(s));
  (global as any).socketio = getIO();
});

afterAll(async () => {
  opened.forEach((c) => c.close());
  await wait(300);
  delete (global as any).socketio;
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  await boot.close();
  await getRedisClient().quit();
  await mongoose.disconnect();
});

describe('notification socket emit', () => {
  it('reaches only the receiver, once per socket', async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const ownerA = await connect(owner);
    const ownerB = await connect(owner); // second device
    const otherC = await connect(other);
    await wait(300);

    await NotificationService.createNotificationIntoDB({ receiver: owner.id, message: 'Ride accepted' } as any);
    await wait(400);

    const event = `notification::${owner.id}`;
    expect(ownerA.named(event)).toHaveLength(1);
    expect(ownerB.named(event)).toHaveLength(1);
    expect(ownerA.named(event)[0]).toMatchObject({ receiver: owner.id, message: 'Ride accepted' });
    expect(otherC.socketEvents.filter(([e]) => e.startsWith('notification::'))).toHaveLength(0);
  });

  it('is delivered through the user:<id> room alone', async () => {
    const owner = await makeUser();
    const c = await connect(owner);
    await wait(300);
    const socketsInPlain = await getIO().in(owner.id).fetchSockets();
    socketsInPlain.forEach((s) => s.leave(owner.id));

    await NotificationService.createNotificationIntoDB({ receiver: owner.id, message: 'Ride accepted' } as any);
    await wait(400);
    expect(c.named(`notification::${owner.id}`)).toHaveLength(1);
  });

  it('is delivered through the plain-id room alone', async () => {
    const owner = await makeUser();
    const c = await connect(owner);
    await wait(300);
    const socketsInUser = await getIO().in(`user:${owner.id}`).fetchSockets();
    socketsInUser.forEach((s) => s.leave(`user:${owner.id}`));

    await NotificationService.createNotificationIntoDB({ receiver: owner.id, message: 'Ride accepted' } as any);
    await wait(400);
    expect(c.named(`notification::${owner.id}`)).toHaveLength(1);
  });
});

describe('deleted accounts and sockets', () => {
  it('rejects the handshake of a deleted user', async () => {
    const deleted = await makeUser({ isDeleted: true });
    await expect(boot.connect(deleted.token)).rejects.toThrow('Your account has been deleted');
    expect(await getIO().in(deleted.id).fetchSockets()).toHaveLength(0);
  });

  it('disconnects the live sockets of a user who deletes the account', async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const a = await connect(owner);
    const b = await connect(owner);
    const o = await connect(other);
    await wait(300);
    expect(await getIO().in(owner.id).fetchSockets()).toHaveLength(2);

    await UserService.deleteUserProfile(owner.id, { userId: owner.id, role: 'user' }, { reason: 'test' });
    await wait(400);

    expect(await getIO().in(owner.id).fetchSockets()).toHaveLength(0);
    expect(await getIO().in(`user:${owner.id}`).fetchSockets()).toHaveLength(0);
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(true);
    expect(o.closed).toBe(false);
    expect(await getIO().in(other.id).fetchSockets()).toHaveLength(1);
  });
});
