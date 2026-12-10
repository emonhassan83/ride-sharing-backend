/**
 * Plan P1.2: disconnect bookkeeping when a user has more than one socket.
 * The last-socket behaviour must stay exactly as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@src/app/socket/socket.init', () => ({ getIO: vi.fn() }));
vi.mock('@src/app/queues/chatPush.queue', () => ({ clearAllActiveChatsForUser: vi.fn(async () => undefined) }));
vi.mock('@src/app/modules/user/user.model', async () => {
  const { createModelMock } = await import('@tests/helpers/modelMock');
  return { User: createModelMock() };
});

import disconnectHandler from '@src/app/socket/handlers/disconnect.handler';
import onlineUsers from '@src/app/socket/utils/onlineUsers';
import { getIO } from '@src/app/socket/socket.init';
import { clearAllActiveChatsForUser } from '@src/app/queues/chatPush.queue';
import { User } from '@src/app/modules/user/user.model';
import { createMockIo, createMockSocket } from '@tests/helpers/socket';
import { fakeRedis } from '@tests/helpers/fakeRedis';
import { oidStr } from '@tests/helpers/mongoose';

let io: any;

/** Registers live sockets of a user in the mock io's `user:<id>` room. */
const putInUserRoom = (userId: string, sockets: Array<{ id: string; connected: boolean }>) => {
  io.sockets.adapter.rooms.set(`user:${userId}`, new Set(sockets.map((s) => s.id)));
  sockets.forEach((s) => io.sockets.sockets.set(s.id, s));
};

beforeEach(() => {
  io = createMockIo();
  vi.mocked(getIO).mockReturnValue(io);
  for (const k of Object.keys(onlineUsers)) delete onlineUsers[k];
});

describe('another socket of the same user is still connected', () => {
  it('rider: stays online, onlineUsers points at the remaining socket, nothing is reset', async () => {
    const userId = oidStr();
    const closing = createMockSocket({ userId, role: 'user' });
    const remaining = { id: 'older-socket', connected: true };
    onlineUsers[userId] = closing as any;
    putInUserRoom(userId, [remaining]);
    await fakeRedis.sadd('users:online', userId);

    await disconnectHandler(closing as any);

    expect(onlineUsers[userId]).toBe(remaining);
    expect(await fakeRedis.sismember('users:online', userId)).toBe(1);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(clearAllActiveChatsForUser).not.toHaveBeenCalled();
  });

  it('driver with an active ride: the ride is NOT told the driver lost connection', async () => {
    const userId = oidStr();
    const closing = createMockSocket({ userId, role: 'provider' });
    onlineUsers[userId] = closing as any;
    putInUserRoom(userId, [{ id: 'phone-2', connected: true }]);
    await fakeRedis.set(`driver:${userId}:activeRide`, 'ride-1');

    await disconnectHandler(closing as any);

    expect(io.emittedEvents('ride:driver-disconnected')).toHaveLength(0);
    expect(await fakeRedis.get(`driver:${userId}:reconnecting`)).toBeNull();
  });

  it('a room member that is no longer connected does not count', async () => {
    const userId = oidStr();
    const closing = createMockSocket({ userId, role: 'user' });
    onlineUsers[userId] = closing as any;
    putInUserRoom(userId, [{ id: 'dead', connected: false }]);
    await fakeRedis.sadd('users:online', userId);

    await disconnectHandler(closing as any);

    expect(await fakeRedis.sismember('users:online', userId)).toBe(0);
    expect(onlineUsers[userId]).toBeUndefined();
  });
});

describe('last socket (unchanged behaviour)', () => {
  it('rider: removed from users:online, marked offline, chat presence cleared', async () => {
    const userId = oidStr();
    const closing = createMockSocket({ userId, role: 'user' });
    onlineUsers[userId] = closing as any;
    await fakeRedis.sadd('users:online', userId);

    await disconnectHandler(closing as any);

    expect(onlineUsers[userId]).toBeUndefined();
    expect(await fakeRedis.sismember('users:online', userId)).toBe(0);
    expect(vi.mocked(User.findByIdAndUpdate).mock.calls[0]?.[1]).toMatchObject({ isOnline: false });
    expect(clearAllActiveChatsForUser).toHaveBeenCalledWith(userId);
  });

  it('driver with an active ride: ride room told, reconnect window opened, isOnline untouched', async () => {
    const userId = oidStr();
    const closing = createMockSocket({ userId, role: 'provider' });
    onlineUsers[userId] = closing as any;
    await fakeRedis.set(`driver:${userId}:activeRide`, 'ride-1');

    await disconnectHandler(closing as any);

    expect(io.emittedTo('ride:ride-1', 'ride:driver-disconnected')).toHaveLength(1);
    expect(await fakeRedis.get(`driver:${userId}:reconnecting`)).toBe('true');
    expect(vi.mocked(User.findByIdAndUpdate).mock.calls[0]?.[1]).not.toHaveProperty('isOnline');
  });
});

describe('stale disconnect', () => {
  it('a newer socket is registered: nothing happens', async () => {
    const userId = oidStr();
    const stale = createMockSocket({ userId, role: 'user' });
    const newer = createMockSocket({ userId, role: 'user' });
    (newer as any).id = 'newer-socket'; // the helper derives ids from the user id
    onlineUsers[userId] = newer as any;
    await fakeRedis.sadd('users:online', userId);

    await disconnectHandler(stale as any);

    expect(onlineUsers[userId]).toBe(newer);
    expect(await fakeRedis.sismember('users:online', userId)).toBe(1);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
