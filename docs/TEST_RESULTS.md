# Tomato Live — Automated Test Results (Phase 9)

**Build Command**: `npm run build` (`tsc -p tsconfig.json`) — Exited with code `0` (strict TypeScript, zero errors).

**Test Command**: `npm test` (`vitest run`) — **16 test files passed (60/60 tests passed, 0 failed, 0 skipped)** in 34.18s.

## Suite Breakdown

| Test File | Tests | Status | Focus |
|-----------|-------|--------|-------|
| `tests/unit/env.test.ts` | 3 | ✅ Pass | Env validation, `ENABLE_EVAL_ACTORS`, `~z-ai/glm-latest:free` default |
| `tests/unit/errors.test.ts` | 2 | ✅ Pass | Standard error envelope and `AppError` |
| `tests/unit/auth.test.ts` | 7 | ✅ Pass | JWT signing/verification, role guard, ownership/admin override |
| `tests/unit/support_security.test.ts` | 2 | ✅ Pass | Free-model guard (`~z-ai/glm-latest:free`), PII redaction helper |
| `tests/integration/health.test.ts` | 5 | ✅ Pass | `/health`, `/ready` (200 & 503), `/docs`, `/docs/json`, 404 |
| `tests/integration/real_infra.test.ts` | 2 | ✅ Pass | Real PostgreSQL & Redis readiness, `chk_rider_capacity_bounds` |
| `tests/integration/eval_and_auth.test.ts` | 4 | ✅ Pass | `POST /api/eval/actors` exact contract, flag gate, validation, 401s |
| `tests/integration/orders.test.ts` | 5 | ✅ Pass | Idempotency, ownership, payment gate, lifecycle, capacity release, rollback |
| `tests/integration/payments.test.ts` | 4 | ✅ Pass | Raw-body whitespace HMAC, forged/expired/replayed/cancelled, rollback |
| `tests/integration/rider_location.test.ts` | 4 | ✅ Pass | Bounds, auth, GEO ordering, 60s staleness, cleanup race, 0 PG writes |
| `tests/integration/dispatch.test.ts` | 5 | ✅ Pass | Nearest/offline/full fallback, retry, accept, 30s expiry, cancel cleanup |
| `tests/integration/tracking_sse.test.ts` | 3 | ✅ Pass | Real HTTP SSE auth, snapshot, assignment, ETA updates, offline, reconnect, rollback |
| `tests/integration/support.test.ts` | 5 | ✅ Pass | Grounded tools, delay classifier, prompt injection, 429 failover, no paid models |
| `tests/concurrency/orders_concurrency.test.ts` | 2 | ✅ Pass | 100 concurrent identical idempotency keys; 20 concurrent `READY` |
| `tests/concurrency/payments_concurrency.test.ts` | 2 | ✅ Pass | 50 concurrent identical webhooks; 10 concurrent distinct event IDs |
| `tests/concurrency/dispatch_concurrency.test.ts` | 5 | ✅ Pass | 50x dispatch race, 20 orders vs cap-2 rider, 50x accept, accept vs expire/cancel, lease recovery & stale fencing |

## Live End-to-End AI Support Smoke Test
- Executed via `npx tsx scripts/smoke-support-live.ts` against real PostgreSQL, Redis, Fastify HTTP, and live OpenRouter (`OPENROUTER_API_KEY` configured in `.env`, never logged).
- Configured primary model: `~z-ai/glm-latest:free`; fallback model: `openrouter/free`.
- Result: `HTTP 200`, `"mode": "ai"`, `"status": "PLACED"`, `"delay_reason": "PAYMENT_PENDING"`, `"eta_seconds": null`, matching the real database order record.
