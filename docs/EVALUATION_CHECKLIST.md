# Tomato Live — Official Evaluation Contract Checklist

| # | Requirement | Method & Path | Status | Verified By |
|---|-------------|---------------|--------|-------------|
| 1 | Eval actor provisioning (env-gated by `ENABLE_EVAL_ACTORS`) | `POST /api/eval/actors` | ✅ Verified | `tests/integration/eval_and_auth.test.ts` |
| 2 | Create order (Customer JWT + `Idempotency-Key` header) | `POST /api/orders` | ✅ Verified | `tests/integration/orders.test.ts`, `tests/concurrency/orders_concurrency.test.ts` |
| 3 | Transition order status (payment gate, role/ownership, atomic `READY` job) | `POST /api/orders/:id/status` | ✅ Verified | `tests/integration/orders.test.ts`, `tests/concurrency/orders_concurrency.test.ts` |
| 4 | Retrieve order (`id`, `status`, `total` always present) | `GET /api/orders/:id` | ✅ Verified | `tests/integration/orders.test.ts` |
| 5 | Rider location ping (Rider JWT, own ID, Redis GEO + Lua, no PG writes) | `POST /api/riders/:id/location` | ✅ Verified | `tests/integration/rider_location.test.ts` |
| 6 | List pending unexpired rider offers (`{ offers: [{ offer_id, order_id }] }`) | `GET /api/riders/:id/offers` | ✅ Verified | `tests/integration/dispatch.test.ts` |
| 7 | Accept dispatch offer (atomic DB-time expiry, capacity transfer) | `POST /api/riders/:id/offers/:offerId/accept` | ✅ Verified | `tests/integration/dispatch.test.ts`, `tests/concurrency/dispatch_concurrency.test.ts` |
| 8 | Realtime order tracking via SSE (JWT header, initial snapshot, heartbeats) | `GET /api/orders/:id/track` | ✅ Verified | `tests/integration/tracking_sse.test.ts`, `scripts/bench-sse.ts` |
| 9 | Signed payment webhook (`X-Signature: t=...,v1=...`, raw body HMAC-SHA256) | `POST /api/payments/webhook` | ✅ Verified | `tests/integration/payments.test.ts`, `tests/concurrency/payments_concurrency.test.ts` |
| 10 | Grounded AI customer support (OpenRouter free-tier tool calling + fallback) | `POST /api/support/ask` | ✅ Verified | `tests/integration/support.test.ts`, `scripts/smoke-support-live.ts` |
| 11 | Swagger/OpenAPI documentation | `GET /docs` | ✅ Verified | `tests/integration/health.test.ts` |
| 12 | Liveness & readiness probes | `GET /health`, `GET /ready` | ✅ Verified | `tests/integration/health.test.ts`, `tests/integration/real_infra.test.ts` |
| B1 | Bonus 1: Route-compatible batching (`GET /api/riders/:id/route`) | `GET /api/riders/:id/route` | ✅ Verified | `tests/unit/batching.test.ts`, `tests/integration/bonus_features.test.ts` |
| B2 | Bonus 2: Surge-aware zone monitoring & adaptive radius | `GET /api/ops/surge` | ✅ Verified | `tests/unit/batching.test.ts`, `tests/integration/bonus_features.test.ts` |
| B3 | Bonus 3: Distributed Redis actor-aware rate limiting (`429` + `Retry-After`) | All mutating/polling routes | ✅ Verified | `tests/integration/bonus_features.test.ts` |

## Contract Invariants Verified
- Every order JSON response contains `id`, `status`, and `total`.
- `POST /api/eval/actors` exact response: `{ riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }`.
- `GET /api/riders/:id/offers` exact response: `{ offers: [{ offer_id, order_id }] }`.
- `POST /api/payments/webhook` uses exact raw bytes for `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<timestamp>.<raw_body>")` with `crypto.timingSafeEqual`.
- `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` configured via environment variable.
- Consistent error envelope `{ error: { code, message, details?, requestId? } }` across all error handlers.
- `.gitignore` excludes `.env`, `.env.local`, `.env.*.local`, `node_modules/`, `dist/`, and logs.
