# Tomato Live — Failure Recovery & Lock-Ordering Audit

## Verified Failure & Chaos Scenarios

| Scenario | Mechanism | Automated Proof |
|----------|-----------|-----------------|
| Worker crash after claiming job | `dispatch_jobs` uses `SELECT ... FOR UPDATE SKIP LOCKED` with recoverable `locked_until` (`15s`) lease. Expired leases are reclaimed automatically by surviving workers. | `tests/concurrency/dispatch_concurrency.test.ts` |
| Stale worker wakes up after lease expiry | Every claim assigns a unique `locked_by` fencing token (`<workerId>:<uuid>`). `createDispatchOfferForOrder` checks `locked_by = $leaseToken` under row lock before creating an offer or marking the job `COMPLETED`. | `tests/concurrency/dispatch_concurrency.test.ts` |
| Rider becomes offline (> 60s silent) | `findNearbyOnlineRiders` batch-checks `ZMSCORE riders:last_seen` on every search. `TrackingHub.checkStaleRiders()` flips `online: false` and sets `eta_seconds: null`. | `tests/integration/rider_location.test.ts`, `tests/integration/tracking_sse.test.ts` |
| Late acceptance after 30s deadline | `acceptDispatchOffer` checks `expires_at <= clock_timestamp()` after acquiring row locks, returning `409 OFFER_EXPIRED` even before the timeout sweeper runs. | `tests/integration/dispatch.test.ts` |
| Expired offer redispatch | `expireOverdueOffers` atomically marks offer `EXPIRED`, decrements `reserved_capacity`, and enqueues `REDISPATCH_ORDER`, preferring riders who have not previously expired on that order. | `tests/integration/dispatch.test.ts` |
| Simultaneous accept vs. expire / cancel | Strict lock ordering (`orders` -> `dispatch_offers` -> `riders` -> `dispatch_jobs`) guarantees only one winner with zero leaked capacity. | `tests/concurrency/dispatch_concurrency.test.ts` |
| Duplicate payment webhooks | `payments.event_id` unique constraint + `orders` row lock prevent duplicate payment records or duplicate audit events across identical or distinct `event_id`s. | `tests/concurrency/payments_concurrency.test.ts` |
| Duplicate order requests | `UNIQUE (customer_id, idempotency_key)` + canonical SHA-256 `request_hash` ensures 100 concurrent identical requests create exactly 1 order. | `tests/concurrency/orders_concurrency.test.ts` |
| Transaction rollback | Database triggers in integration tests verify partial updates to `orders`, `payments`, and `audit_events` roll back cleanly, and no SSE event is published on rollback. | `tests/integration/orders.test.ts`, `tests/integration/payments.test.ts`, `tests/integration/tracking_sse.test.ts` |
| SSE disconnect & reconnect | Disconnected clients clear timers, listeners, and Redis Pub/Sub ref-counted subscriptions. Reconnecting clients immediately receive a fresh authoritative PostgreSQL + Redis snapshot. | `tests/integration/tracking_sse.test.ts` |
| OpenRouter unavailable / HTTP 429 | Bounded retry on 5xx (max 1), immediate failover to `openrouter/free` on 429/timeout/non-tool response, circuit breaker cooldown, and deterministic grounded fallback (`mode: "fallback"`). | `tests/integration/support.test.ts` |

## Lock-Ordering & `SKIP LOCKED` Candidate Selection Audit

- **Consistent Lock Order**: `orders` -> `dispatch_offers` -> `riders` -> `dispatch_jobs` across `transitionOrderStatus`, `createDispatchOfferForOrder`, `acceptDispatchOffer`, and `expireOverdueOffers`.
- **Effect of `FOR UPDATE OF r SKIP LOCKED` on Nearest-Rider Selection**:
  - In `createDispatchOfferForOrder`, candidates are ordered by ascending Redis distance (`UNNEST($1::text[]) WITH ORDINALITY`).
  - `SKIP LOCKED` skips a rider row only when another concurrent transaction is actively mutating that exact rider row at that microsecond, avoiding lock-queue pileups across workers.
  - If no unlocked candidate is found via `SKIP LOCKED`, the query falls back to a blocking `FOR UPDATE OF r` so eligible riders are never falsely reported as unavailable.
  - Trade-off: under extreme simultaneous contention, an order may occasionally select the 2nd-nearest free rider instead of waiting milliseconds for the 1st-nearest rider's lock to release.
