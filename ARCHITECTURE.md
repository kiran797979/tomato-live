# Tomato Live — Architecture

> API-first order dispatch and real-time tracking backend, version 0.1.0.
> [Live API](https://tomato-live-4lu8.onrender.com/) · [OpenAPI](https://tomato-live-4lu8.onrender.com/docs) · [README](README.md)

## System overview

![Tomato Live system architecture](docs/images/architecture.png)

Fastify and TypeScript implement a modular monolith; a durable asynchronous worker handles dispatch outside the HTTP request. In production one Render process runs both API and embedded worker to avoid a separate paid worker. The standalone worker entry point allows independent scaling. PostgreSQL is authoritative for the order lifecycle, payments, jobs, assignments and capacity. Redis stores high-frequency location and presence, rate limit counters, zone metrics and ephemeral tracking notifications.

| Component | Responsibility | Code |
| --- | --- | --- |
| Fastify + Zod | Routes, validation, consistent errors, Swagger | `src/app.ts`, `src/shared/errors.ts` |
| JWT authorization | Role and ownership checks | `src/modules/auth/` |
| PostgreSQL + pg | Durable transactions, constraints, migrations | `src/infrastructure/db.ts`, `migrations/001_initial_schema.sql` |
| Dispatch worker | Claim, reserve, offer, expiry and retry | `src/modules/dispatch/` |
| Redis + ioredis | GEO index, presence and Pub/Sub | `src/modules/riders/location_service.ts` |
| SSE tracking | Authorized snapshots, live events and ETA | `src/modules/tracking/` |
| OpenRouter | Authorized read-only tool selection; deterministic answer | `src/modules/support/` |

## Data model

![PostgreSQL data model and constraints](docs/images/data-model.png)

The diagram is a simplified dependency view; the authoritative data model is [the SQL migration](migrations/001_initial_schema.sql).

| Table | Key design decisions |
| --- | --- |
| actors | Text primary key; constrained customer, restaurant, rider or admin role |
| restaurants | Actor FK, pickup coordinates |
| riders | Actor FK; positive capacity; nonnegative reservations and active capacity; sum must not exceed capacity |
| orders | Customer and restaurant FKs, legal status, payment status, money stored as NUMERIC, request hash; unique customer + idempotency key |
| dispatch_offers | Order/rider FKs; deadline and status; partial unique pending offer per order |
| order_assignments | Unique order_id and offer_id; confirmed rider FK |
| dispatch_jobs | Partial unique active job per order; claimable index for run_at and locked_until; lease fencing token |
| payments | Unique event_id; amount and signed mock payment record |
| audit_events | Entity, event type, actor and payload; audit history indexed by entity |

## Order lifecycle and dispatch

![Order lifecycle and asynchronous dispatch](docs/images/dispatch-flow.png)

An order starts PLACED with payment PENDING. A valid signed payment marks payment SUCCEEDED; only then may the restaurant ACCEPT it. READY atomically writes the order state, dispatch job and audit event in one transaction. The HTTP request does not assign a rider.

1. Claim eligible jobs with `FOR UPDATE SKIP LOCKED` in a short transaction; lease defaults to 15 seconds and includes a unique fencing token.
2. GEOSEARCH around the restaurant, sorted by ascending distance. Exclude stale riders with batched ZMSCORE checks. The base radius is 5 km.
3. Lock the order, pending offer, candidate rider and job in the documented order. Check the lease token, READY status, existing assignment and free capacity. Select the nearest available unlocked candidate; when all eligible candidates are locked, the query can fall back to a blocking lock.
4. Reserve a slot and write one pending offer with a 30-second expiry. A rider polls its own offers; accepting checks the database clock after locking, transfers reserved to active capacity, records the assignment and updates confirmed_rider_id atomically.
5. Expiry marks offer EXPIRED, releases the reservation and creates a redispatch job, preferring riders who have not timed out on the order. Cancel before pickup releases reservations/active load and stops jobs. Delivery releases active capacity.

`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`; cancellation permitted before pickup; DELIVERED and CANCELLED are terminal.

### Concurrency and recovery

| Risk | Enforcement |
| --- | --- |
| Duplicate order create | Customer-scoped unique idempotency key + canonical payload hash; conflicting payload returns 409 |
| Two pending offers or confirmed riders | Order row lock, partial unique pending offer index and unique assignment order_id |
| Overbooking | Rider row lock, reserved + active <= capacity PostgreSQL CHECK |
| Late acceptance | Database-clock deadline under lock, 409 OFFER_EXPIRED even before cleanup |
| Accept/expire/cancel race | Consistent order -> offer -> rider -> job lock order; atomic counter change |
| Worker crash | Expired processing lease can be claimed again; stale fencing token cannot finalize newer work |
| Rollback | Related mutations and audit event commit together; status events published after commit |

Evidence: [failure recovery](docs/FAILURE_RECOVERY.md), `tests/concurrency/dispatch_concurrency.test.ts`, `orders_concurrency.test.ts`, `payments_concurrency.test.ts`.

## Location, tracking and ETA

The rider's own JWT authorizes `POST /api/riders/:id/location`. Redis coordinates use longitude before latitude. A Lua script atomically writes `riders:geo`, `riders:last_seen` and `rider:{id}:location` (latest coordinates and timestamp with TTL). Every search checks the server receipt time against the 60-second presence window. A bounded atomic cleanup cannot remove a rider that has just pinged. Ordinary pings make no PostgreSQL writes. First ping is required for eval riders to become online.

The SSE route `GET /api/orders/:id/track` checks order ownership, returns a PostgreSQL + Redis snapshot, and subscribes to order/rider Pub/Sub channels. Heartbeats and disconnect cleanup protect stream resources; reconnect receives a new snapshot rather than replaying a durable event history. ETA = Haversine distance in km × 1.3 / 25 km/h × 3600. Before pickup, use rider-to-restaurant + restaurant-to-destination; after pickup, rider-to-destination. Delivered = 0; unassigned/offline/cancelled = null. This is not road routing or live traffic prediction.

## Security, payment and grounded AI

Role and ownership guards are independent of validation. The webhook verifies HMAC-SHA256 over timestamp and exact raw body bytes, checks 300-second tolerance and timing-safe signature equality, compares amount in minor units, locks the order and rejects duplicate events or already-paid orders. The public evaluation secret is intentionally specified by the brief; real deployments need a different secret.

Support first authorizes the caller against the requested order. OpenRouter selects one or more of five read-only tools: `get_order_status`, `get_dispatch_status`, `get_rider_location`, `get_order_eta`, `classify_delay_reason`. Tool arguments are bound to the authorized ID. Deterministic rendering uses actual PostgreSQL and Redis facts, not unverified model prose. Invalid calls, free-model quota exhaustion, timeouts or absent API key trigger factual fallback. PII pattern redaction reduces common exposure but cannot guarantee detection of all user-entered sensitive text.

## Bonus design

- Route batching evaluates feasible pickup-before-delivery permutations for up to two orders. Default maximum detour is 20% and 1,500 m; it never overrides SQL capacity constraints.
- Surge-aware dispatch estimates waiting demand/free capacity in 0.02-degree cells and can expand the 5 km search up to 10 km if no eligible rider is found. It does not change prices.
- Distributed fixed-window rate limiting uses an atomic Redis Lua increment/expiry counter, actor-scoped for authenticated routes; HTTP 429 includes Retry-After. It fails open on Redis outage, a deliberate availability trade-off.

## Deployment and trade-offs

Render runs `npm run start:combined`, Neon PostgreSQL and Upstash Redis use TLS, and migrations serialize under an advisory lock. `/ready` checks both datastores. Free hosting can sleep; cold starts, external provider quotas and network latency must be considered. OpenRouter free-model availability is not guaranteed.

The worker can scale horizontally with PostgreSQL fencing/row locks; nearest selection may use the next eligible rider under contention. PostgreSQL remains the durable consistency boundary rather than splitting it between data stores. Redis GEO avoids writing rider pings to SQL, but large dense regions may need bounded geo searches, partitioning and measured tuning. SSE is a lightweight one-way stream, not a durable broker. ETA uses a coarse circuity/speed model. Rate-limit fixed windows allow boundary bursts. Test-only evaluation actors must be disabled outside the hackathon.

50,000 daily orders averages about 0.58 orders/s; design for peaks and validate real production traffic before declaring capacity. Next steps: scale API/worker independently; tune connection pools, queue wakeups and indexes; measure realistic peak demand; introduce road routing and resilient event/outbox delivery if necessary.

![Measured local and cloud benchmark results](docs/images/benchmark-results.png)

The 300-order local workload with all bonuses had zero duplicate assignments and capacity violations; the cloud smoke test completed 20 orders, with all 686 counted requests succeeding and 5 SSE connections. The remote simulator does not independently audit database invariants. Refer to [benchmark details](docs/PERFORMANCE_REPORT.md) and [bonus tests](docs/BONUS_FEATURES.md).
