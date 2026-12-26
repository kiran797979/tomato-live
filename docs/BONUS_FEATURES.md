# Tomato Live — Bonus Features (Phase 10)

All three bonus features are independently configurable via environment variables and enabled by default:

```env
ENABLE_ROUTE_BATCHING=true
ENABLE_SURGE_AWARE_DISPATCH=true
ENABLE_RATE_LIMITING=true
```

---

## Bonus 1: Route-Compatible Order Batching (`src/modules/dispatch/batching.ts`)
- **Algorithm**: Evaluates all feasible pickup-before-delivery stop permutations (`generateFeasibleSequences`) for up to `BATCH_MAX_SIZE=2` orders using Haversine distance from the rider's current Redis location.
- **Policy Bounds**:
  - `BATCH_MAX_SIZE=2`
  - `BATCH_MAX_DETOUR_PERCENT=20`
  - `BATCH_MAX_EXTRA_METERS=1500`
  - Orders already in `PICKED_UP` status require only their `DELIVERY` stop.
- **Correctness**: Never overrides PostgreSQL `capacity` constraints or lock ordering (`orders -> dispatch_offers -> riders -> dispatch_jobs`). Compatible batches record a `ROUTE_BATCH_CREATED` audit event.
- **Endpoint**: `GET /api/riders/:id/route` (Rider JWT own ID or Admin). Does not modify `GET /api/riders/:id/offers`.

## Bonus 2: Surge-Aware Assignment (`src/modules/dispatch/surge.ts`)
- **Zone Model**: Lightweight latitude/longitude grid (`zone_<latBucket>_<lngBucket>`, default `SURGE_ZONE_PRECISION_DEG=0.02` ≈ 2.2 km).
- **Metrics**: `surge_ratio = waiting_orders / max(available_slots, 1)`. Levels: `NORMAL` (< 1.0), `ELEVATED` (1.0–1.5), `HIGH` (>= `SURGE_HIGH_RATIO_THRESHOLD=1.5`).
- **Caching**: Cached in Redis (`ops:surge:zones`, TTL `5s`). Zero PostgreSQL writes added to rider location pings.
- **Adaptive Search Radius**: When the base `DISPATCH_RADIUS_METERS` contains no eligible riders, `DispatchWorker` expands up to `SURGE_MAX_RADIUS_METERS=10000` and logs a `SURGE_DISPATCH_APPLIED` audit event. Order pricing is never modified.
- **Endpoint**: `GET /api/ops/surge` (Authenticated `admin`, `restaurant`, or `rider`).

## Bonus 3: Distributed Actor-Aware Rate Limiting (`src/shared/rate_limit.ts`)
- **Mechanism**: Atomic Redis Lua fixed-window counter (`INCR` + `PEXPIRE` on first hit + `PTTL`). Safe across multiple API instances.
- **Keying**: Authenticated routes are keyed by `rl:<bucket>:actor:<subId>` (not IP) so single-IP simulators do not starve distinct riders/customers.
- **Response**: HTTP `429` with `Retry-After` header and standard envelope `{ error: { code: "RATE_LIMITED", ... } }`.
- **Fail-Open Behavior**: If Redis is temporarily unreachable, rate limiting fails open so core traffic is not blocked. Outgoing SSE events are never rate-limited.
- **Configured Limits (per `60s` window)**:
  - `POST /api/orders`: `300` (`RATE_LIMIT_ORDERS_MAX`)
  - `POST /api/riders/:id/location`: `120` (`RATE_LIMIT_LOCATIONS_MAX`)
  - `GET/POST /api/riders/:id/offers*`: `600` (`RATE_LIMIT_OFFERS_MAX`)
  - `POST /api/support/ask`: `20` (`RATE_LIMIT_SUPPORT_MAX`)
  - `POST /api/payments/webhook`: `1000` (`RATE_LIMIT_WEBHOOK_MAX`)
  - `POST /api/eval/actors`: `60` (`RATE_LIMIT_EVAL_MAX`)

---

## Verified Phase 10 Simulator Comparison (`300` orders / `120s`, `100` riders, `100` SSE)

| Metric | Phase 9 Baseline | Phase 10 (All 3 Bonuses Enabled) |
|--------|------------------|----------------------------------|
| API Requests Succeeded | `4413/4413` (`100.00%`) | `3949/3949` (`100.00%`) |
| Unexpected HTTP `429`s | `0` | `0` |
| Orders Delivered | `300/300` | `300/300` |
| Unprocessed Orders | `0` | `0` |
| Duplicate Assignments | `0` | `0` |
| Capacity Violations / Leaks | `0` / `0` | `0` / `0` |
| Peak Queue Depth | `1` | `2` |
| `READY -> first offer` p50 | `64.44 ms` | `91.92 ms` |
| `READY -> first offer` p95 | `158.32 ms` | `233.24 ms` |
| `READY -> first offer` p99 | `199.47 ms` | `285.37 ms` |
| `READY -> first offer` max | `267.14 ms` | `352.40 ms` |
| Peak RSS Memory | `319.82 MB` | `334.64 MB` |
| `ROUTE_BATCH_CREATED` | N/A | `2` (`avg_detour_pct: 0.00%`) |
| `SURGE_DISPATCH_APPLIED` | N/A | `0` (all 100 riders stayed inside 5 km base radius) |

## Known Limitations
- Batching uses straight-line Haversine distance × circuity factor rather than road-network turn-by-turn routing.
- Rate limiting uses a fixed-window Lua counter; a brief boundary burst of up to 2× is theoretically possible across window rollovers.
