# Live Logs (internal)

Two internal endpoints show real-time API, socket and worker activity. No `.env` changes, new
dependencies or deploy changes are needed: everything uses the existing Redis client and auth.

| Endpoint | Returns |
|---|---|
| `GET /api/internal/logs/stream` | Server-Sent Events (`event: log`). Supports `Last-Event-ID` replay. |
| `GET /api/internal/logs/stats` | JSON counters, rates and service health. |
| `GET /api/internal/logs/errors` | Recent warn/error entries. Filters: `level`, `service`, `statusCode`, `endpoint`, `requestId`, `limit`. |
| `GET /api/internal/logs/:traceId` | Every log entry for one request id (`X-Request-Id`) plus a summary. |

## Access

**Admin only.** Every route requires `Authorization: Bearer <admin access token>`. There is no
`?token=` fallback, so tokens never end up in URLs, proxy logs or browser history. Browser
`EventSource` cannot send that header, so the admin dashboard reads the stream with `fetch` and
reconnects with `Last-Event-ID`. Sanitization (below) stays active. Responses carry
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

## What is recorded

| Source | Where | Counters |
|---|---|---|
| Every HTTP request (except `OPTIONS` and `/api/internal/logs/*`) | `middlewares/requestLogger.ts`, on `res.finish` | `requests` + `success` (2xx/3xx) / `clientErrors` (4xx) / `serverErrors` + `appErrors` (5xx) |
| Error name/message of failed requests | `globalErrorHandler` sets `res.locals.liveLogError` | — |
| Socket connect/disconnect (role only, no user id) | `socket/socket.init.ts` | — |
| Socket handler errors with status ≥ 500 | `socket/utils/handleSocketError.ts` | `appErrors` |
| Server `unhandledRejection` / `uncaughtException` | `server.ts` | `appErrors` |
| BullMQ jobs completed / failed (email + notification queues) | `worker/src/app/utils/liveLog.utils.ts` | `workerCompleted` / `workerFailed` + `appErrors` |
| Worker process errors | `worker/src/index.ts` | `appErrors` |

Each entry: `id, ts, level (info|warn|error), service (api|socket|worker), message, method,
endpoint, statusCode, durationMs, requestId, error{name,message}`. The request id is the incoming
`X-Request-Id` (if safe) or a new UUID, and is echoed back as the `X-Request-Id` response header.

**Sanitization.** Endpoints are logged as the path only (no query string). Paths and error text are
scrubbed of bearer tokens, JWTs, Stripe keys/client secrets, emails, `password|otp|token|secret|pin|cvc|iban=…`
values, phone/card numbers and any 4+ digit number (OTPs). Request/response bodies and headers are
never logged. Text is capped at 300 characters.

## Storage (Redis)

| Key | Type | Purpose |
|---|---|---|
| `logs:live:seq` | string | Monotonic event id (SSE `id:`) |
| `logs:live:recent` | list | Last 1000 events, newest first |
| `logs:live:stats` | hash | Cumulative counters + `since` |
| `logs:live:channel` | pub/sub | Live fan-out only |
| `logs:live:heartbeat:api` / `:worker` | string, 60 s TTL | Liveness, refreshed every 20 s |

One Lua script per event does INCR → LPUSH/LTRIM → HINCRBY → PUBLISH atomically, so history and
counters persist even though Pub/Sub does not. Writes are fire-and-forget, never awaited by
business code, and skipped while Redis is not `ready`. The key names and the script are duplicated
in the worker; keep both sides in sync. To reset counters: `DEL logs:live:stats`.

## Stream behaviour

- On connect: all stored events (up to 1000), then live events. On reconnect, `Last-Event-ID` (sent
  automatically by `EventSource`) replays exactly the missed events from the 1000-entry list.
- `retry: 3000` and a `: ping` comment every 15 s keep proxies from closing idle streams.
- One Redis subscriber per server process is shared by all viewers; it is closed when the last
  viewer disconnects. Max 20 concurrent viewers per process (503 beyond that).
- `X-Accel-Buffering: no` and `Cache-Control: no-transform` stop nginx buffering and Caddy's
  `encode gzip` from holding the stream.

## Stats fields

- `successRate` = success / totalRequests, `errorRate` = (4xx + 5xx) / totalRequests.
- `totalErrors` = application errors (5xx, socket 5xx, process errors, failed worker jobs).
- `healthRatio` = (operations − totalErrors) / operations, where operations = requests + worker
  jobs. Client errors (4xx) do not lower health.
- `services.api`: `degraded` when > 20% of the last 200 events' HTTP responses were 5xx (min 10).
- `services.worker`: `down` without a heartbeat, `degraded` when > 20% of recent jobs failed (min 5).
