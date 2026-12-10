# Socket.IO failure: implementation and testing plan

Source: `docs/SOCKET_INVESTIGATION_REPORT.md` (findings C1–C4, H1).
Scope: the backend in this repo (`server/`). The mobile apps, the production nginx proxy and MongoDB Atlas are not in this repo. Changes to them are listed as **blocked (needs approval / owner)** and are not made here.

Rules for this work:

- No production infrastructure or production data is touched. Tests use throwaway Docker containers (`splitride-it-mongo` :27099, `splitride-it-redis` :6399) and in-process servers.
- No wire-format change that existing app builds could misread. Additive events only.
- A step counts as done only after its tests pass. A phase starts only after the previous one is green.
- The uncommitted `liveLogs.monitor` / `liveLogs.system` work already in the tree belongs to someone else. It is kept as is.

Status legend: ☐ not started · ◐ in progress · ☑ done and tested · ⛔ blocked (reason given)

---

## Phase 0: Baseline (before any change)

| # | Step | Status | Result |
|---|---|---|---|
| 0.1 | `npx tsc --noEmit` | ☑ | clean |
| 0.2 | `npm test` (unit) | ☑ | 55 files, 1,303 / 1,303 passed |
| 0.3 | `npm run test:integration` (real Mongo 7 replica set + Redis 7 in Docker) | ☑ | 162 / 163 passed. 1 failure **before any change**: `round3Issues › ISSUE 30 › a ride that is under way blocks deletion even if it is past departure` (expected 400, got 200). Account deletion, not sockets. Recorded as pre-existing and out of scope. |
| 0.4 | New suite `tests/integration/socketReliability.int.test.ts` (4.1), run on the **unchanged** code | ☑ | 11 tests: 4 pass, 7 fail as expected (they reproduce the bugs below). |

Baseline results of the new suite (unchanged code, real Mongo/Redis/Socket.IO):

| Test | Baseline | Meaning |
|---|---|---|
| Setup latency, 150 ms per query | **ride-room join 1,015 ms**, `driver:status` 1,015 ms, handshake 349 ms. Fails the < 600 ms target. | C3 confirmed: about 6.8 query delays between connect and room join. |
| Driver + rider drop and reconnect, rejoin room, receive broadcast | pass | Rejoin works; it is just slow (row above). |
| 10 rapid drop/reconnect cycles | pass | One live socket left, driver stays online. |
| P1.1 multi-device, both rider sockets in ride room after accept | **fail**: 1 of 2 sockets joined | Confirmed. |
| P1.2 closing the newer of 2 rider sockets | **fail**: rider removed from `users:online` while still connected | Confirmed. |
| Closing the last socket marks the rider offline | pass | Must stay passing. |
| Concurrent rides isolation | pass | No cross-delivery. |
| Full lifecycle (accept → start → arrived → send OTP → verify OTP → pickup → drop-off → complete) | **fail**: rider gets `ride:start-otp` **twice** | P2.2 confirmed. All other steps succeed and their events arrive once. |
| Diagnostics: disconnect lifetime/hashed key, auth-rejected warn, failed-ack warn | fail ×3 | These features don't exist yet. |

Corrections to my own first draft of the suite (test bugs, not server bugs):

- `makeUser` raced on a shared counter under `Promise.all` (duplicate vehicle plate).
- `ride:trip-started` arrives twice **by design**: a legacy copy at "start" (`phase: driver_en_route`) and the real one at pickup (`docs/APP_INTEGRATION_ROUND4.md`). The test now checks one of each.
- On arrival the OTP goes out by push/SMS/email only (`inApp: false`). The in-app `ride:start-otp` comes from `driver:send-start-otp`, which the test now calls.

Observed, **not changed** (not a socket failure; app contract unknown): after a successful `verify-start-otp` the code is consumed. A `driver:pickup-ride` that sends the same OTP again is refused with "expired or was not requested". Pickup without the OTP succeeds. The app team should confirm their app doesn't resend the code on pickup after verifying.

---

## Phase P0: Critical

### P0.1 Diagnose the driver reconnect loop (C1, H1): server-side diagnostics ☑

Problem: the dashboard shows only `Socket disconnected (provider): transport close`. Without connection lifetime, transport and a stable (non-identifying) user key, the app team can't tell one looping device from many, or match server records to app logs.

Change (`socket/socket.init.ts`, new `socket/utils/socketDiagnostics.ts`):

1. On connect, log at `info`: role, transport (`polling` / `websocket`), a short **hashed** user key (HMAC-SHA256 of the user id with the JWT secret, first 10 hex chars; not reversible, stable per user), and `recovered=false`.
2. On disconnect, log role, reason, **lifetime in ms**, transport, hashed key and whether another socket of the same user is still connected. Disconnects after less than 10 s log at `warn` (`Short-lived socket`).
3. In `socket.auth.ts`, log rejected handshakes at `warn` with the reason code (`NO_TOKEN`, `INVALID_TOKEN`, `USER_NOT_FOUND`, `BLOCKED`, `TOKEN_REVOKED`, `AUTH_ERROR`), without the token. A login loop caused by a bad token would otherwise be invisible.

Tests:

- Unit: hashing is stable and does not contain the raw id. The reason, lifetime and level are right for a short-lived socket.
- Integration: connect, then terminate a socket; the `logs:live:recent` entry has reason `transport close`, a lifetime and a hashed key, and no raw user id. An invalid token produces a `warn` auth-rejected entry.

### P0.2 Make socket setup fast enough to survive short connections (C3) ☑

Problem: about 7–8 sequential Mongo round-trips run before the driver is back in `ride:<id>`. At about 300 ms each (C2), the room join lands 2–2.5 s after connect.

Change:

1. `socket.auth.ts`: for tokens whose role is `provider`, look up the default vehicle in parallel with the user. The role is checked against the DB user before the vehicle is used. That saves 1 round-trip for drivers.
2. `socket.init.ts`: start the active-ride lookup (`Passenger.findOne` / `Ride.findOne`) **at the same time** as the driver lookup, and join `ride:<id>` as soon as it resolves. The join no longer waits for the Redis restore and the pending-request replay. Behaviour is otherwise unchanged: same rooms, same events, same order of `driver:status` → `ride:pending-requests`.

Expected: the ride room is joined about 2 round-trips after the handshake starts (auth, then lookup), instead of about 6–7.

Tests:

- Unit (`tests/unit/socket/socket.init.test.ts`): existing 5 tests keep passing. New test: with 200 ms per query, a reconnecting driver with an active ride is in `ride:<id>` before `driver:status` is sent, and within about 1 query delay of connect.
- Integration with injected latency (4.1): time from connect to ride-room join, before vs after.

### P0.3 Co-locate MongoDB and the API (C2): ⛔ blocked, needs approval / infra owner

Production infrastructure change. Not done here. Steps for the owner:

1. Atlas: note the cluster region and tier. Note the API host's region.
2. If the regions differ, move the cluster (Atlas "Edit configuration → region") or move the API host. If the tier is shared (M0/M2/M5), move to a dedicated tier.
3. Verify: `GET /api/v1/setting/generals` server-side duration drops from about 320 ms to under 20 ms in the live log.

### P0.4 Fix the reconnect loop in the driver app (C1, H1): ⛔ blocked, app team (code not in this repo)

The app team needs to:

1. Log client-side disconnect reasons and `connect_error` messages on a driver device.
2. Create exactly one socket per login session. Never recreate it on a widget rebuild, a token refresh or a connectivity change. Use the built-in reconnection.
3. Remove any readiness timeout under about 10 s.

The server-side diagnostics from P0.1 let them match their logs to the server's.

---

## Phase P1: High

### P1.1 Rider joins the ride room on accept, on every device (lifecycle finding) ☑

Problem: `ensureRiderInRoom` uses the in-memory `onlineUsers` map (one socket per user). A rider whose newest socket is not the one in the map, or who has two devices, misses `ride:<id>` events until a reconnect.

Change: `io.in('user:<riderId>').socketsJoin('ride:<rideId>')`. This joins every socket of the rider and needs no `onlineUsers` entry.

Tests:

- Unit (accept handler): `socketsJoin` is called for the rider's room.
- Integration: a rider with 2 sockets gets the `ride:<id>` broadcast on both after the driver accepts.

### P1.2 Correct online state when one of several sockets disconnects (lifecycle finding) ☑

Problem (`disconnect.handler.ts`): if the **newer** socket of a user disconnects while an older one is still connected, the handler deletes `onlineUsers[userId]`, removes riders from `users:online` and sets `isOnline: false`, though the user is still connected.

Change: when the user still has another connected socket in `user:<id>`, point `onlineUsers` at it and skip the offline bookkeeping.

Tests:

- Unit: the other-socket case keeps the user online and repoints `onlineUsers`. The last-socket case behaves exactly as before.
- Integration: a rider with 2 sockets closes the newer one, stays in `users:online`, and still gets events on the older one.

### P1.3 Log socket event outcomes (C4) ☑

Problem: failed acks and lifecycle events are not visible anywhere.

Change (`socket.event.ts`): wrap the ack callback of the ride-lifecycle events. These are request, cancel-before/after-accept, accept, reject, cancel, arrived, send/verify start OTP, start, pickup, drop-off, complete and go-online/offline.

- Record `socket` / `warn` for `success:false` (event name, code, duration).
- Record `info` for success.
- Skip high-frequency events (location updates, typing, nearby searches) to protect the 1,000-entry buffer.
- When the client sends no ack callback, behaviour is unchanged.

Tests:

- Unit: the wrapper passes the response through unchanged, records `warn` for failures and `info` for success, and records nothing for excluded events.
- Integration: a rejected `driver:accept-ride` (unknown ride) yields a `warn` entry with the event name and code. The ack the client receives is identical to before.

### P1.4 Keep the uptime probe out of the log buffer (C4) ☑

Problem: an external `GET /` probe every 5 s fills about 40% of the 1,000-entry history.

Change (`middlewares/requestLogger.ts`): do not record `GET /` (exact path) responses below 400. Errors on `/` are still recorded. Every other route is unchanged.

Tests (unit): `GET /` with 201 is not recorded; `GET /` with 500 is; `GET /api/v1/x` is.

### P1.5 Replay missed events: ⛔ blocked, needs app-team confirmation

- **Socket.IO `connectionStateRecovery`:** appends an offset argument to every room broadcast. Dart `socket_io_client` handlers receiving more than one argument may get a list instead of the payload, which would break every listener in current app builds. Enable it only after the app team confirms their client version handles it, or alongside an app release.
- **`emitWithAck` for critical server events:** current apps do not acknowledge server events, so every emit would time out and be retried as duplicates. Needs a new app build first.
- **Proposed additive contract for the app team:** on reconnect the app calls REST `GET /api/v1/ride/:id` for its active ride and rebuilds the screen state. This needs no server change.

---

## Phase P2: Medium

### P2.1 Don't drop every socket on an unhandled promise rejection ☑

Change (`server.ts`): `unhandledRejection` logs and records an app error but no longer exits. `uncaughtException` still exits (the process state is unknown), after flushing the error log.

Tests (unit): emitting `unhandledRejection` records the error and does not call `process.exit`.

### P2.2 Deliver each start-OTP event once ☑

Problem: `ride:start-otp` and `ride:start-otp-verified` are emitted separately to `user:<uid>` and `passenger:<pid>`, so a rider socket in both rooms receives them twice.

Change: one emit to both rooms (`io.to([a, b])`). Socket.IO delivers once per socket.

Tests (integration): a rider joined to both rooms receives exactly one `ride:start-otp`.

### P2.3 Start-OTP socket handlers: language and logging ☑

Problem: `driver|passenger:send-start-otp` and `…verify-start-otp` bypass `eventHandler`, so ack messages are never translated and failures are not logged.

Change: run them inside `runWithLanguage(socket language)` and translate the ack message. Same response shape, no `socketError` emit added, so the app UX is unchanged.

Tests (unit): with `language: el`, the ack message is translated when a translation exists. The shape is unchanged on success and failure.

### P2.4 Proxy, CORS and host metrics: ⛔ blocked, needs approval / infra owner

- Commit the production nginx config to the repo. Check `proxy_http_version 1.1`, the `Upgrade`/`Connection` headers, `proxy_read_timeout` ≥ 60 s, and `proxy_buffering off` for `/api/internal/logs/stream`.
- Restrict Socket.IO CORS to the real web origins. The list of origins must come from the owner.
- Add host CPU/RAM/network monitoring and Atlas alerts.

---

## 4. Test plan (across phases)

### 4.1 New integration suite: `tests/integration/socketReliability.int.test.ts`

Real Express app, Socket.IO, MongoDB and Redis. Third-party services are faked as in the existing suites.

| Case | What it proves |
|---|---|
| Setup latency | With an injected 150 ms per Mongo query, measure connect → `ride:<id>` join for a driver with an accepted ride. Run before and after P0.2. |
| Reconnect with an active ride | Driver and rider terminate their sockets (no close frame, like a network drop) and reconnect. Both rejoin `ride:<id>`, and a broadcast after the rejoin reaches both. |
| Repeated network drops | 10 rapid connect/terminate cycles of one driver. The server ends with 1 live socket, `onlineUsers` points at it, the driver stays online, no errors. |
| Multi-device | P1.1 and P1.2 as described above. |
| Concurrent rides | 2 drivers and 2 riders on 2 rides at once. Each ride's events reach only its own participants. |
| Full private-ride lifecycle | accept → arrived → send/verify OTP → start → pickup → drop-off → complete over sockets. Each step's ack succeeds, the counterpart gets its event once, DB statuses end `completed`. |
| Diagnostics | P0.1 and P1.3 log entries are present, with no raw ids. |

### 4.2 Regression

- `npx tsc --noEmit`, `npm run test:types`
- `npm test` (all unit)
- `npm run test:integration` (all suites; the only failure allowed is the pre-existing ISSUE 30 one)

### 4.3 End-to-end, socket stability and server health (local, isolated)

- Start the server as a real process against the throwaway containers, using the existing load harness (`tests/load/`, stubs for Stripe, Maps, Twilio and FCM).
- Socket stability: N drivers + N riders connected for several minutes with location pings and nearby searches. Count connect errors, unexpected disconnects, ack timeouts and latency percentiles, plus server CPU, RSS and event-loop delay from the harness monitor.
- MongoDB: `explain()` on the connect-path queries (`Passenger.findOne` by user + status, `Ride.findOne` by driver + status, the pending-request query) must use an index (IXSCAN, not COLLSCAN).
- Production: read-only probes only. Before and after numbers in production depend on deployment, and on P0.3/P0.4, which are not done here.

---

## 5. Progress log

### P0 (done; gate green)

Files changed:

- `server/src/app/socket/utils/socketDiagnostics.ts` (new): keyed letters-only user hash, connect/disconnect/auth-reject log entries.
- `server/src/app/socket/utils/socket.auth.ts`: a reason code is logged on every rejection path. A driver token reads user + vehicle in parallel, and the DB role decides.
- `server/src/app/socket/socket.init.ts`: the active-ride lookup starts at connect and joins `ride:<id>` as soon as it resolves. Connect/disconnect diagnostics added. Setup failures are recorded as app errors (the socket is still disconnected, as before).

Tests added:

- `tests/unit/socket/socketDiagnostics.test.ts` (8)
- `tests/unit/socket/socket.auth.test.ts` (10)
- 3 new cases in `tests/unit/socket/socket.init.test.ts` (8 total)

Measured with 150 ms injected per Mongo query (`socketReliability` › setup latency):

| | Before | After P0 |
|---|---|---|
| Handshake (auth) | 349 ms | **179 ms** |
| Connect → `ride:<id>` rejoined | 1,015 ms | **351 ms** |
| Connect → `driver:status` | 1,015 ms | **387 ms** |

Extrapolated to the production database (~300 ms per query; not measured): about 2 s → about 0.7 s for the rejoin.

Gate results:

- `tsc` clean, `test:types` clean.
- Unit: 57 files, 1,324 / 1,324.
- Integration: 169 / 174. The 5 failures are the pre-existing ISSUE 30 failure and 4 new-suite cases that target P1.1, P1.2, P1.3 and P2.2, not yet implemented.
- New-suite diagnostics cases (dropped-socket entry, auth-rejected entry) pass.

### P1 (done; gate green)

Files changed:

- `socket/handlers/ride/driverAcceptRide.handler.ts`: `ensureRiderInRoom` uses `io.in('user:<rider>').socketsJoin('ride:<id>')`. The unused `onlineUsers` import was removed.
- `socket/handlers/disconnect.handler.ts`: if the user still has another connected socket in `user:<id>`, `onlineUsers` is pointed at it and the handler returns before any offline bookkeeping. The check runs before the first `await`. The last-socket path is unchanged.
- `socket/utils/socketDiagnostics.ts` + `socket/socket.event.ts`: `withAckLog` wraps the ack of 20 lifecycle events (only when the client sent an ack). The client still receives the same response object. The log gets the message as sent to the client (already translated for `eventHandler` events), the code, the duration and the hashed user.
- `middlewares/requestLogger.ts`: successful `GET /` is not recorded in the live log. It is still passed to the (uncommitted, someone else's) `recordRequestMetric`.
- `tests/helpers/socket.ts`: the mock io gains `in(...).socketsJoin` (recorded in `io.joined`). Additive.

Tests added:

- `tests/unit/socket/handlers/disconnect.handler.test.ts` (6)
- 1 case in `acceptAndTripNotifications.test.ts`
- 6 `withAckLog` cases in `socketDiagnostics.test.ts` (14 total)
- `tests/unit/middlewares/requestLogger.test.ts` (4)

Integration (new suite), before → after P1:

| Case | Before | After |
|---|---|---|
| P1.1 multi-device rider in ride room after accept | 1 of 2 sockets | **2 of 2** |
| P1.2 close the newer of 2 sockets | rider dropped from `users:online` | **stays online, `onlineUsers` repointed, broadcast reaches the older socket** |
| Close the last socket | offline | offline (unchanged) |
| Failed `driver:accept-ride` logged | no entry | **`warn` entry with event, code and duration** |

Gate results:

- `tsc` clean, `test:types` clean.
- Unit: 59 files, 1,341 / 1,341.
- Integration: 172 / 174. Remaining failures: the pre-existing ISSUE 30 failure, and the lifecycle case targeting P2.2.

Behaviour change to note for admins: the `totalRequests` / `successRate` counters no longer include the `GET /` uptime probe, which was most of the 130k "requests".

### P2 (done; gate green)

**P2.1**

- `src/app/utils/processErrorHandlers.ts` (new), wired in `server.ts`: `unhandledRejection` logs, writes the error log and records an app error. It no longer exits. `uncaughtException` is unchanged (still exits).
- Tests: `tests/unit/utils/processErrorHandlers.test.ts` (2).
- Real-process check with a throwaway script (deleted afterwards): a real `Promise.reject` was logged, the process printed `STILL_RUNNING_AFTER_REJECTION` 500 ms later and exited 0.

**P2.2: one emit per event, to the union of rooms (`io.to([a, b])`)**

Changed:

- `utils/rideStartOtp.utils.ts`: `ride:start-otp` (`user:` + `passenger:`), and `ride:start-otp-verified` for the rider (`user:` + `passenger:`) and the driver (`driver:` + `user:`).
- A code scan for the same event emitted to overlapping rooms within 4 lines found one more case, now fixed the same way: `ride:rating-received` (`driver:` + `user:`) in `modules/review/review.service.ts` and `socket/handlers/ride/submitRating.handler.ts`.

Not changed, on purpose:

- Events sent to the rider's `user:` room **and** the driver's rooms are different recipients.
- `ride:trip-started` at start and at pickup is the documented contract.

Proof, in the integration lifecycle case:

| Event | Before | After |
|---|---|---|
| Rider `ride:start-otp` | 2 | **1** |
| Rider / driver `ride:start-otp-verified` | — | **1 each** |
| Driver `ride:rating-received` | 2 (checked by temporarily restoring the old two-emit code, then restoring the fix) | **1** |

**P2.3**

- `socket/socket.event.ts`: send/verify start-OTP acks are translated to the socket language (the strings already exist in all 5 locales). The work itself runs exactly as before.
- Internal (non-ApiError or 5xx) failures return the existing fallback text (`Failed to send|verify ride start OTP`) instead of raw error text, and are recorded as app errors.
- Those two fallback strings have no translations in any locale, before or after. They fall back to English; adding them needs translations from a native speaker.
- Tests: `tests/unit/socket/startOtpHandlers.test.ts` (6; Greek and Russian acks, internal-error masking, no-callback client).

**P2.4:** ⛔ not done (infrastructure; needs approval), as planned.

**Gate results**

- `tsc` clean, `test:types` clean.
- Unit: 61 files, 1,349 / 1,349.
- Integration: 173 / 174. The only failure is the pre-existing ISSUE 30 one.
- New suite: 11 / 11 on 4 consecutive runs. Rejoin under 150 ms/query: 346–351 ms.

