# Tomato Live

**Concurrency-safe food delivery dispatch, real-time order tracking and grounded AI support.**

[Live API](https://tomato-live-4lu8.onrender.com/) · [Swagger / OpenAPI](https://tomato-live-4lu8.onrender.com/docs) · [System architecture](ARCHITECTURE.md) · [Readiness](https://tomato-live-4lu8.onrender.com/ready)

Tomato Live addresses the backend brief for 50,000 daily orders in one city. The implemented system treats PostgreSQL as the source of truth and uses a durable asynchronous dispatch queue, Redis geospatial discovery and event streaming. The 50,000-order figure is the design target, not a measured production-scale guarantee.

![System architecture](docs/images/architecture.png)

## Verified results

![Local stress test and cloud smoke test results](docs/images/benchmark-results.png)

| Metric | Local, all bonuses enabled | Remote cloud smoke |
| --- | --- | --- |
| Workload | 300 orders, 100 riders, 120 s | 20 orders, 10 riders, 15 s |
| Delivered / unprocessed | 300/300 / 0 | 20/20 / 0 |
| API success | 3949/3949 (historical counter) | 686/686 |
| Duplicate assignments / capacity violations | 0 / 0 (SQL audit) | Not independently audited |
| SSE | 100 subscribers configured; baseline 100/100 | 5/5, 31 events |
| Latency | READY → first offer p50 91.92 ms, p95 233.24 ms, p99 285.37 ms, max 352.40 ms | HTTP round trip p50 122.61 ms, p95 362.93 ms, p99 538.85 ms, max 700.53 ms |

Latest reported automated run: **69/69 tests passed across 18 files**. Local and remote results measure different operations and environments. The remote run (e1fbe145, 16.16 seconds elapsed) uses only public API requests and verifies final order status with GET; it does not connect to a database. Cloud simulator SSE delta p95 was 3899.41 ms; status events can inflate this ping-relative metric. Local isolated location-ping → SSE delivery p95 was 60.19 ms. Evidence: [performance](docs/PERFORMANCE_REPORT.md), [bonuses](docs/BONUS_FEATURES.md), [test history](docs/TEST_RESULTS.md).

## Evaluator quick start / test logins

Evaluation actors are enabled on the hackathon deployment. No fixed shared username/password is required. Obtain fresh synthetic actor IDs and JWTs using the official test hook.

```http
POST https://tomato-live-4lu8.onrender.com/api/eval/actors
Content-Type: application/json

{"riders":2,"restaurants":1,"customers":1,
 "near":{"lat":17.385,"lng":78.4867},"rider_capacity":2}
```

Response shape: `{"riders":[{"id":"...","token":"...","capacity":2}],"restaurants":[{"id":"...","token":"..."}],"customers":[{"id":"...","token":"..."}]}`. Use the appropriate token in Swagger's Authorize dialog or send `Authorization: Bearer <token>`. Never publish real token values. Rider locations are not seeded; ping first and continue every 5 seconds. The admin role is supported by JWT authorization, but the eval endpoint returns only the three actor types required by the brief.

| Step | Request | Auth |
| --- | --- | --- |
| 1 | GET /ready | None |
| 2 | POST /api/eval/actors | Eval flag; no JWT |
| 3 | POST /api/riders/:id/location | Owning rider |
| 4 | POST /api/orders + Idempotency-Key | Customer |
| 5 | POST /api/payments/webhook + X-Signature | Mock provider test HMAC |
| 6 | POST /api/orders/:id/status (ACCEPTED, then READY) | Owning restaurant |
| 7 | GET /api/riders/:id/offers | Owning rider |
| 8 | POST /api/riders/:id/offers/:offerId/accept | Owning rider |
| 9 | GET /api/orders/:id/track | Owning customer (or authorized actor) |
| 10 | POST /api/orders/:id/status (PICKED_UP, then DELIVERED) | Assigned rider |
| 11 | GET /api/orders/:id; POST /api/support/ask | Owning customer |

Use a unique idempotency key and payment event ID per test run. The evaluator-required webhook secret is `whsec_aiopen_r2_test`, intentionally public for mock payments only. Sign timestamp + "." + exact raw JSON body; see the payment example below. Unknown routes return a consistent error envelope.

## Requirement status

| Requirement | Status | Implementation and evidence |
| --- | --- | --- |
| M1 JWT / roles | Implemented | Auth guards, schemas, eval_and_auth.test.ts |
| M2 Idempotency / order states | Implemented | Order service, unique key, order concurrency tests |
| M3 Location / offline detection | Implemented | Redis GEO + Lua, 60-second freshness, rider_location.test.ts |
| M4 Async dispatch / capacity | Implemented | Durable queue, SQL locks/constraints, dispatch_concurrency.test.ts |
| M5 SSE and ETA | Implemented | Tracking hub, tracking_sse.test.ts, live SSE updates |
| M6 Signed payments | Implemented | HMAC verification and replay rejection, payments_concurrency.test.ts |
| M7 Grounded AI support | Implemented | Authorized read-only tools and fallback, support.test.ts; live mode=ai |
| G1 Race integration tests | Implemented | tests/concurrency/ |
| G2 Simulator | Implemented | scripts/simulator.ts (local and remote) |
| Bonus route batching | Implemented | Two-order feasible route evaluation; batch audit events |
| Bonus surge-aware dispatch | Implemented | Zone metrics and adaptive radius; integration test |
| Bonus rate limiting | Implemented | Actor-aware Redis counters; 429 and Retry-After |

See [evaluation checklist](docs/EVALUATION_CHECKLIST.md), [architecture](ARCHITECTURE.md) and [failure recovery](docs/FAILURE_RECOVERY.md).

## Architecture summary

![Data model](docs/images/data-model.png)

- **Modular Monolith + Separate Async Dispatch Worker**
- **PostgreSQL (`pg`)**: Authoritative source of truth for orders, state transitions, payments, dispatch offers, rider capacities, confirmed assignments, idempotency keys, durable dispatch jobs (`SELECT FOR UPDATE SKIP LOCKED`), and audit events.
- **Redis (`ioredis`)**: High-frequency rider location pings (`GEOADD` / `GEOSEARCH`), presence/staleness TTLs, and real-time pub/sub event distribution.

## Zero-Cost Local Setup (Windows 11 + WSL2 Ubuntu, No Docker)

### 1. Install PostgreSQL and Redis inside WSL2 Ubuntu

Open a WSL2 Ubuntu terminal (`wsl -d Ubuntu`) and install PostgreSQL and Redis natively:

```bash
sudo apt-get update
sudo apt-get install -y postgresql postgresql-contrib redis-server
```

Start both services:

```bash
sudo service postgresql start
sudo service redis-server start
```

Verify they are running:

```bash
pg_isready
redis-cli ping
```

### 2. Create Database User and Database

Inside WSL2 Ubuntu:

```bash
sudo -u postgres psql -c "CREATE USER tomato WITH PASSWORD 'tomato_dev_password';"
sudo -u postgres psql -c "CREATE DATABASE tomato_live OWNER tomato;"
sudo -u postgres psql -c "CREATE DATABASE tomato_live_test OWNER tomato;"
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE tomato_live TO tomato;"
```

### 3. Configure Environment

Copy [`.env.example`](.env.example) to `.env` and adjust database URLs, generate a strong JWT secret, set the mock webhook secret, optionally add OpenRouter credentials, and enable `ENABLE_EVAL_ACTORS=true` only for evaluation. Keep .env ignored. For tests, provision an isolated `tomato_live_test` database owned by the local tomato user and a separate Redis test database. Test helpers use TEST_DATABASE_URL and TEST_REDIS_URL.

```bash
cp .env.example .env
# PowerShell: Copy-Item .env.example .env
```

### 4. Install Dependencies, Migrate, Build, and Test

```bash
npm ci --include=dev
npm run migrate
npm run build
npm test
```

### 5. Run the Server

```bash
npm run start:combined
```

Set `START_EMBEDDED_WORKER=true` in .env for combined startup. For development, use `npm run dev` and `npm run worker:dispatch` in separate terminals.

- Health check: `GET http://localhost:3000/health`
- Readiness check: `GET http://localhost:3000/ready`
- Swagger/OpenAPI docs: `GET http://localhost:3000/docs`

## Order API

### `POST /api/orders` (Customer JWT + `Idempotency-Key` header)
```json
{
  "restaurant_id": "rest_...",
  "items": [
    { "name": "Margherita Pizza", "quantity": 2, "price": 150 }
  ],
  "total": 300,
  "delivery_location": { "lat": 17.39, "lng": 78.49 }
}
```
Response (`201 Created` on first request, `200 OK` on identical retry, `409 Conflict` on different payload with same key):
```json
{
  "id": "ord_...",
  "status": "PLACED",
  "total": 300,
  "payment_status": "PENDING",
  "customer_id": "cust_...",
  "restaurant_id": "rest_...",
  "items": [
    { "name": "Margherita Pizza", "quantity": 2, "price": 150 }
  ],
  "delivery_location": { "lat": 17.39, "lng": 78.49 },
  "confirmed_rider_id": null,
  "created_at": "2026-12-25T05:30:00.000Z",
  "updated_at": "2026-12-25T05:30:00.000Z"
}
```

### `GET /api/orders/:id`
Returns the order JSON for the owning customer, owning restaurant, assigned rider, or admin.

### `POST /api/orders/:id/status`
```json
{
  "status": "ACCEPTED",
  "reason": "Optional cancellation reason"
}
```
Legal transitions: `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, and `(PLACED | ACCEPTED | READY) -> CANCELLED`. `ACCEPTED` requires `payment_status === 'SUCCEEDED'`. Transitioning to `READY` atomically enqueues a `DISPATCH_ORDER` job in `dispatch_jobs`.

## Signed Payment Webhooks

### `POST /api/payments/webhook`
Requires `X-Signature: t=<unix_seconds>,v1=<hex_signature>` computed as `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<timestamp>.<raw_body>")` over the exact raw request bytes.

Generate a signed test payload using:
```bash
npx tsx scripts/sign-webhook.ts ord_123 300 evt_test_1
```
Example payload:
```json
{
  "id": "evt_test_1",
  "type": "payment.succeeded",
  "data": {
    "order_id": "ord_123",
    "amount": 300
  }
}
```

## Redis Rider Location Engine

### `POST /api/riders/:id/location` (Rider JWT, own ID only)
```json
{
  "lat": 17.385,
  "lng": 78.4867
}
```
- **Coordinate bounds**: `lat` in `[-85.05112878, 85.05112878]`, `lng` in `[-180, 180]` (Redis GEO Web Mercator bounds).
- **Redis Keys**:
  - `riders:geo`: Redis GEO sorted set (`GEOADD` / `GEOSEARCH` always pass `lng` before `lat`).
  - `riders:last_seen`: Sorted set mapping `rider_id -> server_receipt_timestamp_ms`.
  - `rider:{id}:location`: Hash storing latest `lat`, `lng`, `updated_at_ms` with bounded TTL.
- **Presence & Offline Detection**:
  - Riders with no ping for `60` seconds (`RIDER_STALE_AFTER_SECONDS`) are excluded during `findNearbyOnlineRiders` via batched `ZMSCORE` filtering, and removed in bounded batches by an atomic Lua `cleanupOfflineRiders` script.
  - A fresh ping atomically brings an offline rider back online.
  - Zero PostgreSQL writes occur on ordinary location pings.
- **Evaluation Actors**: `POST /api/eval/actors` creates rider records in PostgreSQL; riders acquire live Redis locations upon their first `POST /api/riders/:id/location` ping.

## Concurrent Dispatch Worker

![Dispatch flow](docs/images/dispatch-flow.png)

### Running the Worker
```bash
npm run worker:dispatch
# Or after npm run build:
npm run worker:dispatch:prod
```

### Endpoints
- `GET /api/riders/:id/offers`: Returns `{ "offers": [{ "offer_id": "...", "order_id": "..." }] }` for pending, unexpired offers belonging to the authenticated rider.
- `POST /api/riders/:id/offers/:offerId/accept`: Atomically accepts a pending offer, transfers `reserved_capacity -> active_capacity`, inserts `order_assignments`, and sets `orders.confirmed_rider_id`. Rejects expired offers with `409 OFFER_EXPIRED`.

### Dispatch Architecture & Invariants
1. **Queue Claim & Fencing**: Workers claim `dispatch_jobs` using `SELECT ... FOR UPDATE SKIP LOCKED` with a `15s` recoverable lease (`locked_until`) and unique `locked_by` fencing token. Stale workers whose lease expired cannot overwrite newer results.
2. **Candidate Discovery**: Redis `findNearbyOnlineRiders` (`GEOSEARCH` + `ZMSCORE`) discovers online candidates in ascending distance order from restaurant coordinates. PostgreSQL makes the final capacity and assignment decision.
3. **Consistent Lock Ordering**: All transactions (`transitionOrderStatus`, `createDispatchOfferForOrder`, `acceptDispatchOffer`, `expireOverdueOffers`) acquire row locks in the strict order: `orders` -> `dispatch_offers` -> `riders` -> `dispatch_jobs`.
4. **Expiration & Redispatch**: Offers expire after `30s` (`clock_timestamp() + 30s`). The timeout sweeper atomically marks overdue offers `EXPIRED`, releases `reserved_capacity`, and enqueues `REDISPATCH_ORDER`, preferring riders who have not previously expired on that order.
5. **Crash Recovery**: Unfinished `PROCESSING` jobs with `locked_until <= clock_timestamp()` are automatically reclaimed by surviving workers.

## Realtime Tracking & ETA

### `GET /api/orders/:id/track` (SSE)
- **Authorization**: Requires `Authorization: Bearer <jwt>` (never pass JWTs in URL query parameters). Accessible to the owning customer, owning restaurant, assigned rider, or admin.
- **Headers**: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`.
- **Reconnection**: On connect or reconnect, the server immediately sends an authoritative PostgreSQL + Redis snapshot so missed Pub/Sub events are automatically resynchronized.

#### Event Schema (`event: tracking`)
```json
{
  "order_id": "ord_...",
  "status": "PICKED_UP",
  "rider": {
    "id": "rider_...",
    "lat": 17.385,
    "lng": 78.4867,
    "online": true
  },
  "eta_seconds": 420,
  "timestamp": "2026-12-25T05:55:00.000Z"
}
```
- `rider` is `null` before assignment. `eta_seconds` is `0` on `DELIVERED`, and `null` when no rider is assigned, the rider is offline, or the order is `CANCELLED`.

#### ETA Formula & Limitations
- Uses great-circle **Haversine distance** multiplied by a `1.3` route-circuity factor divided by `25 km/h` average speed (configurable via `ETA_AVERAGE_SPEED_KMH` and `ETA_CIRCUITY_FACTOR`).
- Before pickup: `rider -> restaurant -> delivery`. After pickup: `rider -> delivery`.
- **Limitation**: This is an estimated straight-line-based travel model, not actual road-network navigation or live traffic routing.

#### Example `curl` Client
```bash
curl -N -H "Authorization: Bearer <JWT>" http://localhost:3000/api/orders/<ORDER_ID>/track
```

#### Example JavaScript `fetch` Client
```js
const res = await fetch('http://localhost:3000/api/orders/<ORDER_ID>/track', {
  headers: { Authorization: 'Bearer <JWT>' },
});
const reader = res.body.getReader();
const decoder = new TextDecoder();
while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  console.log(decoder.decode(value, { stream: true }));
}
```

## Grounded AI Customer Support

### `POST /api/support/ask` (Authenticated JWT)
```json
{
  "order_id": "ord_...",
  "question": "Why is my order late?"
}
```
Response:
```json
{
  "answer": "Your order is ready and waiting for a rider to accept the delivery offer.",
  "order_id": "ord_...",
  "status": "READY",
  "delay_reason": "WAITING_FOR_RIDER",
  "eta_seconds": null,
  "sources": ["order_status", "delay_classifier", "dispatch_status"],
  "mode": "ai"
}
```

### Architecture, Tools & Hallucination Prevention
- **OpenRouter Integration**: Uses OpenRouter (`https://openrouter.ai/api/v1`) with free-only models (`AI_MODEL=~z-ai/glm-latest:free`, `AI_FALLBACK_MODEL=openrouter/free`). Paid models are never automatically selected.
- **Read-Only Authorized Tools**: `get_order_status`, `get_dispatch_status`, `get_rider_location`, `get_order_eta`, `classify_delay_reason`. Ownership is enforced before any tool or LLM call; tool arguments are validated and bound to the authorized `order_id`.
- **Hallucination Prevention**: The LLM is used strictly for intent/tool selection. Final `answer`, `status`, `delay_reason`, and `eta_seconds` are rendered deterministically from verified PostgreSQL and Redis facts—unverified LLM prose is never returned.
- **Delay Categories**: `PAYMENT_PENDING`, `RESTAURANT_PREPARATION`, `WAITING_FOR_RIDER`, `NO_RIDER_AVAILABLE`, `OFFER_TIMEOUT`, `RIDER_OFFLINE`, `DELIVERY_IN_PROGRESS`, `DELIVERED`, `CANCELLED`, `UNKNOWN`.
- **Free-Tier Resilience & Fallback**: Enforces `AI_TIMEOUT_MS`, bounded 5xx retries (max 1), immediate 429/timeout failover to `AI_FALLBACK_MODEL`, circuit-breaker cooldown, and automatic deterministic fallback (`"mode": "fallback"`) when `OPENROUTER_API_KEY` is unset or the provider is unavailable.

## Bonus Features
All three bonus features are enabled by default and independently toggleable via `.env`:
- `ENABLE_ROUTE_BATCHING=true` — Route-compatible batching up to 2 orders (`BATCH_MAX_DETOUR_PERCENT=20`, `BATCH_MAX_EXTRA_METERS=1500`). Inspect active plans via `GET /api/riders/:id/route`.
- `ENABLE_SURGE_AWARE_DISPATCH=true` — Grid-based zone demand/supply monitoring (`SURGE_ZONE_PRECISION_DEG=0.02`, `SURGE_MAX_RADIUS_METERS=10000`). Inspect live metrics via `GET /api/ops/surge`.
- `ENABLE_RATE_LIMITING=true` — Atomic Redis Lua actor-aware rate limiting returning `429` with `Retry-After` and the standard error envelope. Outgoing SSE events are not rate-limited. Fails open if Redis is temporarily unavailable.

See [docs/BONUS_FEATURES.md](docs/BONUS_FEATURES.md) for full architecture, algorithms, and test evidence.


## Testing and simulation

```bash
npm run build
npm test
npm run simulator -- --orders 200 --riders 100 --duration 15
npm run simulator -- --orders 300 --riders 100 --duration 120 --sse 100
npm run simulator -- --base-url https://tomato-live-4lu8.onrender.com --orders 20 --riders 10 --duration 15 --sse 5
```

Local simulator resets its isolated test tables and Redis test DB; never point it at cloud or shared stores. Remote mode only uses HTTP, fresh event IDs and per-run keys; final statuses are fetched through the API.

## Deployment and limitations

The [deployment guide](docs/DEPLOYMENT.md) covers Render (free Node web service), Neon PostgreSQL and Upstash Redis. Render runs `npm ci --include=dev && npm run build`, then `npm run start:combined` with `RUN_MIGRATIONS_ON_STARTUP=true`, `START_EMBEDDED_WORKER=true` and `ENABLE_EVAL_ACTORS=true`. Set `/ready` as health check. Keep cloud credentials in environment variables, not source. PostgreSQL migration locking prevents concurrent startup migrations. Render free instances can sleep and may require a retry after a cold start. The hosted system has no always-on SLA; dependencies have free usage limits. Full 300-order concurrent cloud SQL audit is not claimed.

## AI usage log

AI-assisted development was used openly during this hackathon. The following log summarizes the actual roles of the tools used (not a claim of exact prompt transcripts).

| Tool | Development usage | Verification / responsibility |
| --- | --- | --- |
| ChatGPT | Architecture planning, phase prompts, review of Antigravity reports, local source checks, cloud API smoke test, troubleshooting deployment and simulator reporting, submission documentation and diagrams | Reviewed observed outcomes, distinguished benchmarks from claims, manually directed deployment and verification |
| Google Antigravity | Assisted code implementation across backend modules, tests, simulator, deployment preparation and verification | Build and Vitest results were reported by the agent; developer reviewed phase reports, ran commands and committed/pushed changes |
| OpenRouter (runtime, distinct from development assistance) | Free-model tool selection for order support; authorized read-only tools and deterministic grounding | Live provider smoke tests observed mode=ai; automatic factual fallback on failure |

The developer owns the submission, deployment choices, review and operation. No private keys, passwords or real JWTs are included in the documentation.

## Further reading

[Architecture](ARCHITECTURE.md) · [Failure recovery](docs/FAILURE_RECOVERY.md) · [Deployment](docs/DEPLOYMENT.md) · [Performance](docs/PERFORMANCE_REPORT.md) · [Tests](docs/TEST_RESULTS.md) · [Bonus features](docs/BONUS_FEATURES.md)
