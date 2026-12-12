/**
 * Chat socket contract (P0-4). Records the CURRENT shape of every chat ack and every
 * event each connected socket receives. Do not update snapshots to make a refactor pass.
 *
 * Participants: rider (1 socket), driver (2 sockets, only driver1 joins the chat room),
 * plus one non-participant. Helpers below are local to this file.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../../../src/app';
import initializeSocketIO, { getIO } from '../../../src/app/socket/socket.init';
import { connectRedis, getRedisClient } from '../../../src/app/config/redis.config';
import { closeChatPush, initChatPushWorker } from '../../../src/app/queues/chatPush.queue';
import { createToken } from '../../../src/app/modules/auth/auth.utils';
import { User } from '../../../src/app/modules/user/user.model';
import { Booking } from '../../../src/app/modules/booking/booking.model';
import { Chat } from '../../../src/app/modules/chat/chat.models';
import { Message } from '../../../src/app/modules/messages/messages.model';
import { messaging } from '../../../src/app/config/firebase.config';
import type { RawClient } from '../helpers';
import { wait } from '../helpers';
import { settle, shapeOf, startServer, takeEvents } from './contractKit';

const SECRET = 'it-access-secret';

type TUser = { id: string; token: string };
let boot: Awaited<ReturnType<typeof startServer>>;
const opened: RawClient[] = [];
let seq = 0;

const makeUser = async (role: 'user' | 'provider', extra: Record<string, unknown> = {}): Promise<TUser> => {
  seq += 1;
  const email = `chatct-${role}-${seq}@example.com`;
  const u = await User.create({
    status: 'active', isKycVerified: true, isDeleted: false, isSignUpOtpVerified: true, language: 'en',
    name: `Chat ${role} ${seq}`, email, phone: `+3579700${String(seq).padStart(4, '0')}`, role, wallet: 0,
    ...extra,
  } as any);
  return { id: String(u._id), token: createToken({ userId: u._id, email, role }, SECRET, '1h') };
};

const connect = async (u: TUser) => {
  const c = await boot.connect(u.token);
  opened.push(c);
  return c;
};

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URL as string);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.syncIndexes(), Booking.syncIndexes(), Chat.syncIndexes(), Message.syncIndexes()]);
  await connectRedis();
  await getRedisClient().flushdb();
  boot = await startServer(app as any, (s) => initializeSocketIO(s));
  initChatPushWorker();
});

afterAll(async () => {
  opened.forEach((c) => c.close());
  await wait(300);
  try {
    getIO().close();
  } catch {
    /* ignore */
  }
  await boot.close();
  await closeChatPush();
  await getRedisClient().quit();
  await mongoose.disconnect();
});

describe('chat socket contract', () => {
  it('records every chat step', async () => {
    const rider = await makeUser('user');
    const driver = await makeUser('provider', { fcmToken: 'fcm-token-driver' });
    const outsider = await makeUser('user');
    const booking = await Booking.create({
      passengerId: new mongoose.Types.ObjectId(), userId: rider.id, rideId: new mongoose.Types.ObjectId(),
      driverId: driver.id, totalFare: 20, amountPaid: 0, bookingStatus: 'accepted', paymentStatus: 'paid',
    } as any);
    const chat = await Chat.create({ booking: booking._id, participants: [rider.id, driver.id], status: 'accepted' } as any);
    const chatId = String(chat._id);

    const riderSock = await connect(rider);
    const driver1 = await connect(driver);
    const driver2 = await connect(driver);
    const outsiderSock = await connect(outsider);
    await settle();
    const clients = { rider: riderSock, driver1, driver2, outsider: outsiderSock };
    const norm = (evs: ReturnType<typeof takeEvents>) =>
      evs.map((e) => ({ ...e, event: e.event.replace(/::[a-f0-9]{24}$/i, '::<id>') }));
    const drain = () => Object.values(clients).forEach((c) => takeEvents(c));
    drain();

    /** Records one step: the ack shape and, per socket, the events received after settling. */
    const step = async (name: string, send: () => Promise<any>, wait2 = 600) => {
      const ack = await send();
      await settle(wait2);
      const events = Object.fromEntries(Object.entries(clients).map(([k, c]) => [k, norm(takeEvents(c))]));
      expect({ ack: shapeOf(ack), events }).toMatchSnapshot(name);
      return ack;
    };

    // join-chat (driver1 only), then a non-participant
    await step('join-chat driver1', () => driver1.request('join-chat', { chatId }));
    await step('join-chat non-participant', () => outsiderSock.request('join-chat', { chatId }));

    // send-message text and image (receiver is on the chat screen via driver1: no push)
    const textAck = await step('send-message text', () => riderSock.request('send-message', { chatId, text: 'hello driver' }));
    const imageAck = await step('send-message image', () =>
      riderSock.request('send-message', { chatId, imageUrl: ['https://example.com/a.png'] }),
    );
    await step('send-message non-participant', () => outsiderSock.request('send-message', { chatId, text: 'intruder' }));
    await step('send-message empty', () => riderSock.request('send-message', { chatId, text: '  ' }));
    expect(
      (messaging.sendEach as any).mock.calls.length,
      'no push while the receiver is on the chat screen',
    ).toBe(0);

    const textId = String(textAck.populated._id);
    const imageId = String(imageAck.populated._id);

    // typing / stop-typing
    await step('typing rider', () => riderSock.request('typing', { chatId }));
    await step('stop-typing rider', () => riderSock.request('stop-typing', { chatId }));
    await step('typing non-participant', () => outsiderSock.request('typing', { chatId }));

    // seen (driver1 calls; the caller's own socket is skipped, driver2 gets the update)
    await step('seen driver', () => driver1.request('seen', { chatId }));

    // edit-message (sender, then a non-sender)
    await step('edit-message sender', () =>
      riderSock.request('edit-message', { messageId: textId, payload: { text: 'hello driver (edited)' } }),
    );
    await step('edit-message non-sender', () =>
      driver1.request('edit-message', { messageId: textId, payload: { text: 'hijack' } }),
    );

    // delete-message (non-sender, then sender)
    await step('delete-message non-sender', () => driver1.request('delete-message', { messageId: imageId }));
    await step('delete-message sender', () => riderSock.request('delete-message', { messageId: imageId }));

    // my-chat-list
    await step('my-chat-list driver', () => driver1.request('my-chat-list', {}));

    // leave-chat (driver1), then the push path: receiver is no longer active in the chat
    await step('leave-chat driver1', () => driver1.request('leave-chat', { chatId }));

    (messaging.sendEach as any).mockClear();
    await step('send-message text after leave (buffered for push)', () =>
      riderSock.request('send-message', { chatId, text: 'are you there?' }),
    );
    await step('send-message image after leave (buffered for push)', () =>
      riderSock.request('send-message', { chatId, imageUrl: ['https://example.com/b.png'] }),
    );
    // BullMQ debounce is 2.5s; wait for the worker to flush the batch.
    await settle(4500);
    const pushes = (messaging.sendEach as any).mock.calls.map((c: any[]) => c[0]);
    const pushEvents = Object.fromEntries(Object.entries(clients).map(([k, c]) => [k, norm(takeEvents(c))]));
    expect({ calls: pushes.length, messages: shapeOf(pushes), events: pushEvents }).toMatchSnapshot('chat push (buffer -> worker)');
  }, 60000);
});
