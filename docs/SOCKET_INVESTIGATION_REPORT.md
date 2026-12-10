# Split Ride Socket.IO failure investigation

2026-12-10

**Evidence used:** the live log stream (the last 1,000 events, 08:55–09:30 UTC on 10 Dec), `/api/internal/logs/stats` (counting since 3 Dec), read-only probes of `api.splitride.com.cy`, and the backend code in `backend/server`. **Not available:** host CPU, RAM and network metrics, MongoDB Atlas metrics, the production nginx config and the mobile app code. No code or configuration was changed.

## 1. Root causes of the socket failures

### Confirmed

**C1. Driver sockets are stuck in a reconnect loop.** In 34 minutes there were 234 driver (`provider`) connects and 233 disconnects, all with the reason `transport close`, at a steady 16 events per minute. Median connection life: **2.7 s** (p90 10 s). Median gap before the next connect: **4.8 s**. There were never more than 3 driver sockets open at once, so this is one device or a few.

- `transport close` means the client or a proxy dropped the TCP/WebSocket connection. The server closing it would log `server namespace disconnect`, and a heartbeat failure would log `ping timeout`. The server's heartbeat (25 s interval, 20 s timeout) cannot fire inside 2.7 s.
- **Impact:** the driver is connected only about 36% of the time. Server-to-client emits are fire-and-forget, so `ride:*` events sent during the gaps are lost. Only `ride:new-request` is protected, by the FCM push and the `ride:pending-requests` replay on reconnect. Accept, arrived, OTP, start, pickup, drop-off, complete and cancel updates are never replayed.

**C2. Each MongoDB round-trip from the API takes about 300 ms.** `GET /api/v1/setting/generals` (one `find` on a tiny collection) takes 319 ms on the server, against 0.4 ms for `GET /` (no database). Across the API, p50 is 543 ms and p95 is 1.7 s. `GET /ride/:id` takes 1.9 s, `/ride/driver-rides` 1.7 s and `/payments/confirm-payment` 8.3 s. Load is about 0.2 requests/s, so the cause is latency per query (distance to the database, or a shared/throttled Atlas tier), not pool exhaustion or CPU.

**C3. Socket setup is slow because of C2.** A driver connect runs about 7–8 sequential queries:

- in `socket.auth.ts`: `User`, then `Vehicle`
- in `socket.init.ts`: `User`, possibly `Vehicle`, `getDriverRideRequest` (`Ride.find` plus `Passenger.find` with populate), then `Ride.findOne`

At about 300 ms each, the socket is rejoined to `ride:<id>` only 2–2.5 s after connecting, because that join is the last step in `socket.init.ts`. Room events sent in that window miss the socket. With 2.7 s connections, the driver spends well under a second per cycle in its ride room.

**C4. Socket events cannot be verified from the logs.** Only connect/disconnect and socket errors with status ≥ 500 are recorded. These are not logged:

- event names
- failed acks (`success:false` with 4xx codes such as `DRIVER_BUSY` or `NOT_FOUND`)
- authentication rejections
- user or socket ids

The history is also limited to 1,000 events, and an external `GET /` probe every 5.0 s fills about 40% of it, so the history covers only about 35 minutes.

### Ruled out by evidence

- **Server crashes:** 0 server errors and 0 app errors since 3 Dec.
- **WebSocket proxying:** nginx returns `101 Switching Protocols`.
- **Load-balancer stickiness:** 12 of 12 polling sessions stayed on one node.

### Hypothesis to verify

**H1.** The driver app tears down and rebuilds its socket about 2.7 s after connecting. Possible triggers:

- a readiness timeout waiting for `driver:status` or an ack, which C3 makes slow
- the socket being recreated on a screen rebuild, a token refresh or a connectivity-checker event

The app-side disconnect reason will confirm it.

## 2. Ride lifecycle check (code)

- **Request** (`ride:request`): the rider joins the `ride:` and `passenger:` rooms. Drivers get `ride:new-request` on `driver:`/`user:` plus a push, replayed on reconnect. **OK.**
- **Accept** (`driver:accept-ride`): the driver joins the ride room. The rider is joined only if `onlineUsers[userId]` exists at that moment (`ensureRiderInRoom` in `driverAcceptRide.handler.ts`); otherwise only on the next reconnect. Most updates also go to `user:<id>`, which softens this.
- **Arrived → OTP → start → pickup → drop-off → complete:** emits go to the `user:`, `driver:` and `ride:` rooms, with no delivery confirmation and no replay. They are lost whenever C1 has the socket down.
- **OTP events** go to both the `user:` and `passenger:` rooms (`rideStartOtp.utils.ts`), so a rider in both rooms gets them twice. `passenger:` is never rejoined after a reconnect.
- **Send/verify-OTP handlers** (`socket.event.ts`) bypass `eventHandler`, so they run with no language context and no error logging.

## 3. Database and server health

- **MongoDB:** the Atlas cluster (`cluster0` in the local `.env`; the production value is unconfirmed) uses the default pool (`maxPoolSize` 100, no options in `server.ts`). At about 0.2 requests/s the pool is not a constraint; per-query latency (C2) is. Atlas metrics are needed: region against the server's region, tier, Performance Advisor and the slow-query log.
- **Load:** at most about 3 driver sockets plus a few riders at once. 130,337 requests over 7 days, most of them the 5 s `GET /` probe. At 0.4 ms for `GET /`, the event loop is not saturated. CPU, RAM and network metrics were not accessible and should be collected.
- **Proxy drift:** production runs **nginx/1.28.0**, but the repo ships Caddy (`deploy/Caddyfile`, `docker-compose.prod.yml`). The nginx config is not in version control.
- **Socket.IO 4.8 configuration:** defaults (ping 25 s / 20 s, maxPayload 1 MB), CORS origin `*`, no adapter, no `connectionStateRecovery`. `onlineUsers` is an in-memory map that holds one socket per user.
- **Risk:** any `unhandledRejection` calls `process.exit(1)` (`server.ts`) and drops every socket. None has been logged since 3 Dec.

## 4. Is clustering or more infrastructure needed?

**No.** One instance easily handles the current load. Adding instances now would break delivery, because `onlineUsers` and room membership are per process. A Redis adapter and sticky sessions would be prerequisites. The performance problem is latency (C2), not capacity. Revisit clustering at sustained concurrency in the thousands, or when high availability becomes a goal.

## 5. Recommended fixes, by severity

**P0 (critical)**

1. **Stop the driver reconnect loop (app team).** Log client-side disconnect reasons. Keep exactly one socket instance per session. Never recreate it on a rebuild or connectivity change. Do not use readiness timeouts shorter than about 10 s.
2. **Put MongoDB and the API in the same region,** or move off a shared tier. Target a round-trip under 5 ms. Check: `/setting/generals` should drop from about 320 ms to under 20 ms.

**P1 (high)**

3. Enable Socket.IO `connectionStateRecovery` (about 2 minutes) so events missed during short drops are replayed. Also send a full `ride:state` snapshot on every reconnect so clients can resync.
4. Join rooms before any database work: read the active ride from Redis (`driver:<id>:activeRide` already exists) and join synchronously. Run the remaining connect queries in parallel, and cache the auth user and vehicle in Redis.
5. For critical events (accepted, arrived, trip-started, completed, cancelled), use `emitWithAck` with a timeout, and retry or fall back to a push.
6. Log socket activity: event name, ack success and code, duration, a hashed user id on connect/disconnect, and 4xx acks as `warn`. Exclude the `GET /` probe from the log buffer, or raise its size.

**P2 (medium)**

7. On `unhandledRejection`, log and alert instead of exiting. Keep a graceful drain on `uncaughtException`.
8. Commit the production nginx config. Check `proxy_read_timeout` (≥ 60 s), the `Upgrade`/`Connection` headers, and `proxy_buffering off` for the log stream.
9. Remove the duplicate OTP emits to `passenger:`.
10. Restrict Socket.IO CORS. Add host metrics and Atlas alerts.

## 6. Action plan

1. **Days 1–2:** the app team captures disconnect reasons on a driver device (fix 1). Ops pulls the Atlas region, tier and slow-query log, plus host CPU and RAM (fix 2).
2. **Week 1:** fix the reconnect loop, co-locate the database, add socket event logging (fixes 1, 2 and 6).
3. **Week 2:** state recovery and the reconnect snapshot, room-join reordering, acked critical events (fixes 3–5).
4. **Week 3:** hardening (fixes 7–10), then repeat the end-to-end ride test with logging on.

**Success criteria:** median driver socket life over 30 minutes, zero missed lifecycle events across test rides, API p50 under 100 ms.
