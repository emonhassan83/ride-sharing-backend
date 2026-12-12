/**
 * Contract kit: turns REST bodies and socket events into their SHAPE (field names, types,
 * nesting) so a snapshot records what the mobile app depends on, without volatile values
 * (ids, timestamps, amounts, text).
 *
 * The snapshots under __snapshots__/ ARE the contract. They are recorded once from the
 * current code; after that a refactor must leave them unchanged. Never run these tests
 * with `-u` to make a refactor pass: a changed snapshot is a changed contract.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import mongoose from 'mongoose';

import { apiFor, connectClient, wait, type RawClient } from '../helpers';

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * The shape of a JSON value. Strings are typed (objectId / isoDate / string) but their text
 * is dropped. Object keys are sorted. Array elements are merged into the distinct shapes
 * they take, so the number of rows never matters.
 */
export function shapeOf(value: unknown): unknown {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (value instanceof Date) return 'isoDate';
  if (value instanceof mongoose.Types.ObjectId) return 'objectId';
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const distinct = new Map<string, unknown>();
    for (const item of value) {
      const s = shapeOf(item);
      distinct.set(JSON.stringify(s), s);
    }
    return [...distinct.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, s]) => s);
  }
  switch (typeof value) {
    case 'string':
      if (OBJECT_ID.test(value)) return 'objectId';
      if (ISO_DATE.test(value)) return 'isoDate';
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as object).sort()) {
        out[key] = shapeOf((value as Record<string, unknown>)[key]);
      }
      return out;
    }
    default:
      return typeof value;
  }
}

/** Events that are not part of any flow (global, timing-based). */
const IGNORED_EVENTS = new Set(['onlineUser']);

export type EventRecord = { event: string; shape: unknown };

/**
 * Removes and returns the events this client received so far, in arrival order, as
 * { event, shape }. Call it once per flow step so each step's events are recorded on their own.
 */
export function takeEvents(client: RawClient, ignore: string[] = []): EventRecord[] {
  const taken = client.socketEvents.splice(0, client.socketEvents.length);
  return taken
    .filter(([event]) => !IGNORED_EVENTS.has(event) && !ignore.includes(event))
    .map(([event, data]) => ({ event, shape: shapeOf(data) }));
}

/** Waits for async emits (pushes, chat-list rebuilds, background work) to land. */
export const settle = (ms = 600) => wait(ms);

/** The contract of one REST call: status code + body shape. */
export async function restContract(res: Response): Promise<{ status: number; body: unknown }> {
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-JSON body: keep it as text */
  }
  return { status: res.status, body: shapeOf(body) };
}

/** Starts the real app + Socket.io on a random port. */
export async function startServer(app: http.RequestListener, initSocket: (s: http.Server) => unknown) {
  const server = http.createServer(app);
  initSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    api: apiFor(() => port),
    connect: (token: string, headers: Record<string, string> = {}) => connectClient(port, token, headers),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
