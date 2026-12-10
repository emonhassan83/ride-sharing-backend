/**
 * Chat delivery, end to end against REAL MongoDB + Redis, the real Express app and the
 * real Socket.io server. Chat events to a user go to both of that user's rooms (the
 * plain id and `user:<id>`) in one emit, so each socket gets every event exactly once,
 * and per-user events (`chat-list::<id>`) reach only that user.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../../src/app';
import initializeSocketIO, { getIO } from '../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../src/app/config/redis.config';
import { getChatPushQueue, initChatPushWorker } from '../../src/app/queues/chatPush.queue';
import { createToken } from '../../src/app/modules/auth/auth.utils';
import { User } from '../../src/app/modules/user/user.model';
import { Booking } from '../../src/app/modules/booking/booking.model';
import { Chat } from '../../src/app/modules/chat/chat.models';
import { Message } from '../../src/app/modules/messages/messages.model';
import { apiFor, connectClient, wait, type RawClient } from './helpers';

const SECRET = 'it-access-secret';

let server: http.Server;
let port: number;
const api = apiFor(() => port);
const opened: RawClient[] = [];

type TUser = { id: string; token: string };
let seq = 0;
const makeUser = async (role: 'user' | 'provider'): Promise<TUser> => {
  seq += 1;
  const n = seq;
  const email = `deliv-${role}-${n}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `Deliv ${role} ${n}`, email, phone: `+3579800${String(n).padStart(4, '0')}`, role, wallet: 0,
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

const makeChat = async (rider: TUser, driver: TUser) => {
  const booking = await Booking.create({
    passengerId: new mongoose.Types.ObjectId(), userId: rider.id, rideId: new mongoose.Types.ObjectId(),
    driverId: driver.id, totalFare: 20, amountPaid: 0, bookingStatus: 'accepted', paymentStatus: 'paid',
  } as any);
  const chat = await Chat.create({ booking: booking._id, participants: [rider.id, driver.id], status: 'accepted' } as any);
  return String(chat._id);
};

const connect = async (u: TUser) => {
  const c = await connectClient(port, u.token);
  opened.push(c);
  return c;
};

/** Rider + driver (both connected) and their chat. */
const setup = async () => {
  const rider = await makeUser('user');
  const driver = await makeUser('provider');
  const chatId = await makeChat(rider, driver);
  const riderSock = await connect(rider);
  const driverSock = await connect(driver);
  await wait(150); // let the connection setup finish
  return { rider, driver, chatId, riderSock, driverSock };
};

const count = (c: RawClient, event: string) => c.named(event).length;

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.syncIndexes(), Booking.syncIndexes(), Chat.syncIndexes(), Message.syncIndexes()]);
  await connectRedis();
  await getRedisClient().flushdb();
  server = http.createServer(app);
  initializeSocketIO(server);
  initChatPushWorker();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  opened.forEach((c) => c.close());
  await wait(300);
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  await new Promise<void>((r) => server.close(() => r()));
  await initChatPushWorker().close();
  await getChatPushQueue().close();
  await getRedisClient().quit();
  await mongoose.disconnect();
});

describe('send-message reaches the receiver live', () => {
  it('a receiver NOT on the chat screen gets new-message and chat-list exactly once', async () => {
    const { chatId, riderSock, driverSock } = await setup();

    const ack = await riderSock.request('send-message', { chatId, text: 'hello driver' });
    expect(ack.success).toBe(true);
    await wait(400);

    expect(count(driverSock, 'new-message')).toBe(1);
    expect(driverSock.named('new-message')[0].text).toBe('hello driver');
    expect(count(driverSock, 'chat-list')).toBe(1);
    expect(count(driverSock, 'new-notifications')).toBe(1);
    expect(count(driverSock, `new-message::${chatId}`)).toBe(0); // not in chat:<id>
    // The sender gets its own echo once.
    expect(count(riderSock, 'new-message')).toBe(1);
    expect(count(riderSock, 'chat-list')).toBe(1);
  });

  it('a receiver on the chat screen gets each event once (no second copy of either)', async () => {
    const { chatId, riderSock, driverSock } = await setup();
    expect((await driverSock.request('join-chat', { chatId })).success).toBe(true);

    await riderSock.request('send-message', { chatId, text: 'on screen' });
    await wait(400);

    expect(count(driverSock, 'new-message')).toBe(1);
    expect(count(driverSock, `new-message::${chatId}`)).toBe(1);
    expect(count(driverSock, 'chat-list')).toBe(1);
  });

  it('still reaches a socket that is only in user:<id>', async () => {
    const { driver, chatId, riderSock, driverSock } = await setup();
    getIO().in(driver.id).socketsLeave(driver.id);

    await riderSock.request('send-message', { chatId, text: 'via user room' });
    await wait(400);

    expect(count(driverSock, 'new-message')).toBe(1);
    expect(count(driverSock, 'chat-list')).toBe(1);
  });

  it('the REST send-messages endpoint delivers new-message and chat-list::<id> once', async () => {
    const { rider, driver, riderSock, driverSock } = await setup();

    const res: any = await (
      await api('/message/send-messages', {
        method: 'POST', token: rider.token, body: JSON.stringify({ receiver: driver.id, text: 'over REST' }),
      })
    ).json();
    expect(res.code).toBe(200);
    await wait(400);

    expect(count(driverSock, 'new-message')).toBe(1);
    expect(count(driverSock, `chat-list::${driver.id}`)).toBe(1);
    expect(count(riderSock, `chat-list::${rider.id}`)).toBe(1);
    expect(count(riderSock, `chat-list::${driver.id}`)).toBe(0);
  });
});

describe('seen updates both participants once', () => {
  it('socket seen: the other participant and the caller’s other device get chat-list once', async () => {
    const { rider, chatId, riderSock, driverSock } = await setup();
    const riderPhone2 = await connect(rider);
    await wait(150);

    await riderSock.request('send-message', { chatId, text: 'please read' });
    await wait(300);
    const before = { driver: count(driverSock, 'chat-list'), phone2: count(riderPhone2, 'chat-list') };

    expect((await driverSock.request('seen', { chatId })).success).toBe(true);
    await wait(300);

    expect(count(riderSock, 'chat-list')).toBe(2); // its own send, then the seen
    expect(count(riderPhone2, 'chat-list') - before.phone2).toBe(1);
    expect(count(driverSock, 'chat-list') - before.driver).toBe(0); // the caller's own socket is skipped
  });

  it('REST seen: both participants get chat-list::<own id> once, nobody else gets it', async () => {
    const { rider, driver, chatId, riderSock, driverSock } = await setup();
    const outsider = await makeUser('user');
    const outsiderSock = await connect(outsider);
    await wait(150);

    await riderSock.request('send-message', { chatId, text: 'read me' });
    await wait(300);

    const res: any = await (await api(`/message/seen/${chatId}`, { method: 'PATCH', token: driver.token })).json();
    expect(res.code).toBe(200);
    await wait(300);

    expect(count(riderSock, `chat-list::${rider.id}`)).toBe(1);
    expect(count(driverSock, `chat-list::${driver.id}`)).toBe(1);
    expect(count(riderSock, `chat-list::${driver.id}`)).toBe(0);
    expect(count(driverSock, `chat-list::${rider.id}`)).toBe(0);
    expect(outsiderSock.socketEvents.filter(([e]) => e.startsWith('chat-list'))).toHaveLength(0);
  });
});
