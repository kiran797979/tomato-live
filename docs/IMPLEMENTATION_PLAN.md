# Tomato Live — Implementation Plan

## Status

- **Phase 1: Project foundation and database schema** — Completed & Verified.
- **Phase 2: Authentication and evaluation hooks** — Completed & Verified.
- **Phase 3: Orders and idempotency** — Completed & Verified.
- **Phase 4: Signed payment webhooks** — Completed & Verified.
- **Phase 5: Redis location engine** — Completed & Verified.
- **Phase 6: Concurrent dispatch worker** — Completed & Verified.
- **Phase 7: SSE tracking and ETA** — Completed & Verified.
- **Phase 8: OpenRouter AI support** — Completed & Verified.
- **Phase 9: Integration and concurrency testing** — Completed & Verified.
- **Phase 10: Bonus features** — Completed & Verified.
- **Phase 11: Deployment and final verification** — Deployment preparation complete (ready for Neon, Redis, and Render setup).

---

## Remaining Phases

### Phase 2: Authentication and Evaluation Hooks
- Implement JWT signing/verification (`jsonwebtoken` or `jose`) with `customer`, `restaurant`, `rider`, and `admin` roles.
- Implement Fastify auth preHandler and role/resource-ownership guards.
- Implement `POST /api/eval/actors` gated by `ENABLE_EVAL_ACTORS=true`:
  - Creates `riders`, `restaurants`, and `customers` in PostgreSQL inside a single transaction.
  - Places restaurants/riders near the provided `{ lat, lng }` coordinates and seeds initial rider capacity (`rider_capacity`).
  - Returns exact evaluation response shape with `id`, `token`, and `capacity` (for riders).

### Phase 3: Orders and Idempotency
- `POST /api/orders` requiring `Idempotency-Key` header:
  - Canonicalize and SHA-256 hash the request payload (`request_hash`).
  - Insert into `orders` with `UNIQUE (customer_id, idempotency_key)`.
  - On conflict: return existing order (`200`/`201`) if `request_hash` matches, or `409 Conflict` if payload differs.
- `GET /api/orders/:id` with role-aware ownership checks.
- `POST /api/orders/:id/status`:
  - Enforce legal transitions: `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` and legal cancellations (`PLACED -> CANCELLED`, `ACCEPTED -> CANCELLED` by authorized roles).
  - Block `PLACED -> ACCEPTED` unless `payment_status = 'SUCCEEDED'`.
  - On transition to `READY`: atomically update order status and insert a `DISPATCH_ORDER` row into `dispatch_jobs` in the same PostgreSQL transaction.

### Phase 4: Signed Payment Webhooks
- `POST /api/payments/webhook`:
  - Capture exact raw request body (`addContentTypeParser` or `fastify-raw-body` / custom parser).
  - Parse `X-Signature: t=<unix_seconds>,v1=<hex_signature>`.
  - Verify timestamp freshness (`PAYMENT_WEBHOOK_TOLERANCE_SECONDS`).
  - Verify `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<timestamp>.<raw_body>")` using `crypto.timingSafeEqual`.
  - Enforce `UNIQUE (event_id)` in `payments` for replay protection.
  - Validate `data.amount` equals `orders.total`.
  - Update `orders.payment_status = 'SUCCEEDED'` and record `audit_events`.

### Phase 5: Redis Location Engine
- `POST /api/riders/:id/location`:
  - Verify rider ownership.
  - Execute `GEOADD riders:geo <lng> <lat> <riderId>` and `SET riders:presence:<riderId> <timestamp> EX <RIDER_STALE_AFTER_SECONDS>`.
  - Avoid PostgreSQL writes on every 5-second ping (batch/throttle or rely on Redis for real-time eligibility).
  - Helper for `GEOSEARCH` within `DISPATCH_RADIUS_METERS` filtered by active presence key.

### Phase 6: Concurrent Dispatch Worker
- Standalone worker process (`src/workers/dispatch-worker.ts`) + `GET /api/riders/:id/offers` + `POST /api/riders/:id/offers/:offerId/accept`:
  - Worker claims `dispatch_jobs` via `SELECT ... FOR UPDATE SKIP LOCKED` with recoverable `locked_until` leases.
  - Sweeps expired `PENDING` offers (`expires_at <= NOW()`), atomically marks them `EXPIRED`, decrements `riders.reserved_capacity`, and enqueues `REDISPATCH_ORDER`.
  - Queries Redis `GEOSEARCH` for nearest eligible riders, then locks candidate rider row in PostgreSQL (`SELECT ... FOR UPDATE`), checks `reserved_capacity + active_capacity < capacity`, increments `reserved_capacity`, and inserts `PENDING` offer (`30s` TTL).
  - On `POST /api/riders/:id/offers/:offerId/accept`: single transaction locks order & rider in consistent lock order (`orders` then `riders` or `riders` then `orders` — strictly documented and uniform), verifies offer ownership, `status = 'PENDING'`, `expires_at > NOW()`, converts `reserved_capacity -= 1` and `active_capacity += 1`, inserts `order_assignments`, and sets `orders.confirmed_rider_id`.

### Phase 7: SSE Tracking and ETA
- `GET /api/orders/:id/track`:
  - Authorized SSE stream with initial order snapshot.
  - Subscribe to Redis Pub/Sub channel `order:track:<orderId>` for status & rider location updates.
  - Compute dynamic ETA from rider/restaurant/delivery coordinates.
  - Periodic heartbeats and clean disconnect/cleanup handling.

### Phase 8: OpenRouter AI Support
- `POST /api/support/ask`:
  - Uses OpenRouter (`https://openrouter.ai/api/v1`) with `AI_MODEL` (`z-ai/glm-latest:free`) and `AI_FALLBACK_MODEL` (`openrouter/free`).
  - Tool-calling verification, strict argument validation, and ownership enforcement (customers can only query their own orders).
  - Strips unnecessary customer PII before sending context to OpenRouter.
  - Deterministic DB-grounded fallback if OpenRouter times out, fails, or lacks tool-calling support.

### Phase 9: Integration, Concurrency Testing & Simulator
- Full concurrency test suite (idempotency races, double dispatch, capacity-2 rider contention, offer accept vs expire, late accept, forged/replayed webhooks, worker crash recovery).
- Load simulator for 200 orders / 100 moving riders and 300 orders in 120 seconds.

### Phase 10 & 11: Bonus Features & Final Verification
- Route-compatible batching, surge-aware assignment, role-aware rate limiting (only after all mandatory tests pass).
- Full end-to-end verification and deployment readiness check.

---

## Unresolved Contract Assumptions (To Confirm Before/During Phase 2–4)

1. **`POST /api/orders` request body fields**: The official contract specifies `Idempotency-Key` header and that every order JSON contains `id`, `status`, `total`. Assumed request fields: `restaurant_id`, `items` (array of `{ name, quantity, price }` or `{ item_id, quantity, price }`), `total` (optional if computed, or required/validated against items), and `delivery_location: { lat, lng }` (or `delivery_lat`, `delivery_lng`).
2. **`POST /api/orders/:id/status` request body**: Assumed `{ status: "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED", reason?: string }`.
3. **`POST /api/riders/:id/location` request body**: Assumed `{ lat: number, lng: number, timestamp?: number }`.
4. **`POST /api/support/ask` request/response body**: Assumed `{ order_id?: string, question: string }` returning `{ answer: string, category?: string, order_id?: string, source: "ai" | "deterministic_fallback" }`.
5. **Payment webhook `orders.total` units**: Example shows `"amount": 100`. Schema uses `NUMERIC(12, 2)` so both integer and decimal amounts match exactly (`amount = total`).
6. **Eval actors coordinates**: `POST /api/eval/actors` receives `near: { lat, lng }`. We will scatter riders and restaurants within a small radius (~1–2 km) of `near` so initial dispatch tests find nearby riders immediately.
