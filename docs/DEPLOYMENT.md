# Tomato Live — Free-Tier Cloud Deployment Guide (Neon + Redis + Render)

This repository is prepared to run as a single free-tier **Render Web Service** running both the Fastify API and the asynchronous `DispatchWorker` (`npm run start:combined`).

> Never commit `.env` or paste real secrets into `render.yaml` or Git. Configure all secrets in the Render dashboard environment variables.

## 1. Provision Neon PostgreSQL (Free Tier)
1. Create a free project on [Neon](https://neon.tech/).
2. Copy the **pooled** or **direct** PostgreSQL connection string (`postgres://...?sslmode=require`).
3. Set it in Render as `DATABASE_URL`.
   - `src/infrastructure/db.ts` automatically enables TLS with strict certificate verification (`rejectUnauthorized: true`) when `sslmode=require`/`verify-full`/`verify-ca` or when connecting to any non-localhost host, while keeping local PostgreSQL (`localhost`/`127.0.0.1` or `sslmode=disable`) compatible without TLS.

## 2. Provision Redis (Free Tier)
1. Create a free Redis database on [Upstash](https://upstash.com/) or Render Key Value.
2. Copy the Redis connection URL (`rediss://...` for TLS or `redis://...`).
3. Set it in Render as `REDIS_URL`.
   - `src/config/env.ts` accepts both `redis://` and `rediss://`.
   - `src/infrastructure/redis.ts` automatically enables TLS for `rediss://`.

## 3. Configure Render Web Service
1. In [Render](https://render.com/), choose **New -> Blueprint** (uses `render.yaml`) or **New -> Web Service** connected to:
   `https://github.com/kiran797979/tomato-live` (branch: `main`).
2. Verify settings:
   - **Build Command**: `npm ci --include=dev && npm run build`
   - **Start Command**: `npm run start:combined`
   - **Health Check Path**: `/ready`
3. Set required secret environment variables in Render Dashboard:
   - `DATABASE_URL`: Neon PostgreSQL connection string
   - `REDIS_URL`: Upstash/Render Redis connection string (`rediss://...` recommended)
   - `JWT_SECRET`: Auto-generated strong random secret (at least 32 chars)
   - `PAYMENT_WEBHOOK_SECRET`: `whsec_aiopen_r2_test`
   - `OPENROUTER_API_KEY`: Your OpenRouter API key (optional; deterministic fallback works without it)
   - `ENABLE_EVAL_ACTORS`: `true` (for hackathon evaluation; disable in non-eval production)
   - `RUN_MIGRATIONS_ON_STARTUP`: `true` (applies `migrations/001_initial_schema.sql` under a PostgreSQL advisory transaction lock so concurrent startups cannot race)
   - `START_EMBEDDED_WORKER`: `true` (starts the embedded `DispatchWorker` in the same process; set to `false` if running a separate worker service)

## 4. Post-Deploy Verification
Once Render finishes deploying (`https://<your-service>.onrender.com`):
1. `GET /health` -> `200 { "status": "ok", ... }`
2. `GET /ready` -> `200 { "status": "ready", "checks": { "postgres": "ok", "redis": "ok" } }`
3. `GET /docs` -> Swagger/OpenAPI UI loads
4. Run the official simulator against your live URL (note: free-tier cold starts and remote network latency differ from localhost):
   ```bash
   npm run simulator -- --base-url https://<your-service>.onrender.com --orders 20 --riders 10 --duration 15
   ```

## Scaling Separately (Optional)
If deploying API and Worker as separate services later:
- **API service start command**: `npm start`
- **Worker service start command**: `npm run worker:dispatch:prod`
