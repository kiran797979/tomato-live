import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/infrastructure/db.js';
import { createRedisClient } from '../src/infrastructure/redis.js';
import { runMigrations } from '../src/infrastructure/migrate.js';
import { buildApp } from '../src/app.js';
import { DispatchWorker } from '../src/modules/dispatch/worker.js';
import { computeWebhookSignature } from '../src/modules/payments/signature.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function httpJson<T>(
  baseUrl: string,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: string | Record<string, unknown> } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let bodyStr: string | undefined;

  if (typeof opts.body === 'string') {
    bodyStr = opts.body;
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  } else if (opts.body !== undefined) {
    bodyStr = JSON.stringify(opts.body);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: bodyStr,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function main(): Promise<void> {
  const totalOrders = Number(process.env.BENCH_ORDERS ?? '300');
  const arrivalWindowMs = Number(process.env.BENCH_DURATION_MS ?? '120000');

  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL:
      process.env.TEST_DATABASE_URL ||
      'postgres://tomato:tomato_dev_password@127.0.0.1:5432/tomato_live_test',
    REDIS_URL: process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/2',
    ENABLE_EVAL_ACTORS: 'true',
    DISPATCH_OFFER_TTL_SECONDS: '30',
    DISPATCH_RADIUS_METERS: '5000',
    DISPATCH_POLL_INTERVAL_MS: '100',
  });

  const db = createDatabase(env);
  const redis = createRedisClient(env);
  await runMigrations(db, MIGRATIONS_DIR);
  await redis.ping();
  await redis.client.flushdb();
  await db.query(`
    TRUNCATE TABLE
      audit_events, dispatch_jobs, order_assignments, dispatch_offers,
      payments, orders, riders, restaurants, actors
    RESTART IDENTITY CASCADE;
  `);

  const app = await buildApp({ env, db, redis });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to resolve listening port');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Start 2 continuous asynchronous dispatch workers
  const worker1 = new DispatchWorker(env, db, redis, {
    workerId: 'eval-w1',
    batchSize: 20,
    concurrency: 10,
    pollIntervalMs: 100,
  });
  const worker2 = new DispatchWorker(env, db, redis, {
    workerId: 'eval-w2',
    batchSize: 20,
    concurrency: 10,
    pollIntervalMs: 100,
  });
  worker1.start();
  worker2.start();

  let stopBackground = false;
  let peakQueueDepth = 0;

  try {
    // 1. Seed 100 riders (capacity=2), 5 restaurants, 50 customers
    const actorsRes = await httpJson<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>(baseUrl, 'POST', '/api/eval/actors', {
      body: {
        riders: 100,
        restaurants: 5,
        customers: 50,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });
    const actors = actorsRes.data;
    const riderTokens = new Map(actors.riders.map((r) => [r.id, r.token]));
    const restTokens = new Map(actors.restaurants.map((r) => [r.id, r.token]));

    // Initial pings for all 100 riders
    await Promise.all(
      actors.riders.map((r, idx) =>
        httpJson(baseUrl, 'POST', `/api/riders/${r.id}/location`, {
          headers: { authorization: `Bearer ${r.token}` },
          body: {
            lat: 17.385 + ((idx % 10) - 5) * 0.001,
            lng: 78.4867 + ((Math.floor(idx / 10) % 10) - 5) * 0.001,
          },
        }),
      ),
    );

    // 2. Background rider location ping loop: 100 riders pinging every 5s (~20 req/s)
    const pingLoop = (async () => {
      let tick = 0;
      while (!stopBackground) {
        const batchStart = (tick % 25) * 4;
        const batch = actors.riders.slice(batchStart, batchStart + 4);
        await Promise.all(
          batch.map((r, j) => {
            const idx = batchStart + j;
            return httpJson(baseUrl, 'POST', `/api/riders/${r.id}/location`, {
              headers: { authorization: `Bearer ${r.token}` },
              body: {
                lat: 17.385 + ((idx % 10) - 5) * 0.001,
                lng: 78.4867 + ((Math.floor(idx / 10) % 10) - 5) * 0.001,
              },
            }).catch(() => undefined);
          }),
        );
        tick++;
        await sleep(200);
      }
    })();

    // 3. Background queue depth sampler
    const queueSampler = (async () => {
      while (!stopBackground) {
        const res = await db
          .query<{ count: string }>(
            `SELECT COUNT(*) AS count FROM dispatch_jobs WHERE status IN ('PENDING', 'PROCESSING')`,
          )
          .catch(() => null);
        if (res) {
          const depth = Number(res.rows[0].count);
          if (depth > peakQueueDepth) peakQueueDepth = depth;
        }
        await sleep(200);
      }
    })();

    // 4. Background rider fulfillment loop: accept pending offers -> pickup -> deliver
    const inFlightDeliveries = new Set<Promise<void>>();
    const fulfillmentLoop = (async () => {
      while (!stopBackground) {
        const pending = await db
          .query<{ id: string; order_id: string; rider_id: string }>(
            `SELECT id, order_id, rider_id FROM dispatch_offers WHERE status = 'PENDING' LIMIT 25`,
          )
          .catch(() => ({ rows: [] }));

        for (const off of pending.rows) {
          const rToken = riderTokens.get(off.rider_id)!;
          const p = (async () => {
            const acc = await httpJson(
              baseUrl,
              'POST',
              `/api/riders/${off.rider_id}/offers/${off.id}/accept`,
              { headers: { authorization: `Bearer ${rToken}` } },
            );
            if (acc.status !== 200) return;

            await sleep(150);
            await httpJson(baseUrl, 'POST', `/api/orders/${off.order_id}/status`, {
              headers: { authorization: `Bearer ${rToken}` },
              body: { status: 'PICKED_UP' },
            });
            await sleep(150);
            await httpJson(baseUrl, 'POST', `/api/orders/${off.order_id}/status`, {
              headers: { authorization: `Bearer ${rToken}` },
              body: { status: 'DELIVERED' },
            });
          })().catch(() => undefined);

          inFlightDeliveries.add(p);
          void p.finally(() => inFlightDeliveries.delete(p));
        }

        await sleep(100);
      }
    })();

    // 5. Generate 300 orders over 120 seconds (paced at arrivalWindowMs / totalOrders)
    const workloadStart = performance.now();
    const intervalMs = arrivalWindowMs / totalOrders;
    let orderErrors = 0;

    const orderPromises: Array<Promise<void>> = [];
    for (let i = 0; i < totalOrders; i++) {
      const targetAt = workloadStart + i * intervalMs;
      const delay = targetAt - performance.now();
      if (delay > 0) {
        await sleep(delay);
      }

      const p = (async () => {
        const cust = actors.customers[i % actors.customers.length];
        const rest = actors.restaurants[i % actors.restaurants.length];
        const restToken = restTokens.get(rest.id)!;

        const createRes = await httpJson<{ id: string }>(baseUrl, 'POST', '/api/orders', {
          headers: {
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `eval-load-${i}`,
          },
          body: {
            restaurant_id: rest.id,
            items: [{ name: 'Biryani', quantity: 1, price: 100 }],
            total: 100,
            delivery_location: { lat: 17.39, lng: 78.49 },
          },
        });
        if (createRes.status !== 201) {
          orderErrors++;
          return;
        }
        const orderId = createRes.data.id;

        const ts = Math.floor(Date.now() / 1000);
        const rawBody = JSON.stringify({
          id: `evt_eval_${i}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: 100 },
        });
        const sig = `t=${ts},v1=${computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, rawBody)}`;

        const payRes = await httpJson(baseUrl, 'POST', '/api/payments/webhook', {
          headers: { 'x-signature': sig },
          body: rawBody,
        });
        if (payRes.status !== 200) {
          orderErrors++;
          return;
        }

        await httpJson(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
          headers: { authorization: `Bearer ${restToken}` },
          body: { status: 'ACCEPTED' },
        });
        await httpJson(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
          headers: { authorization: `Bearer ${restToken}` },
          body: { status: 'READY' },
        });
      })();

      orderPromises.push(p);
    }

    await Promise.all(orderPromises);

    // 6. Drain queue & deliveries (up to 30s timeout)
    const drainDeadline = Date.now() + 30_000;
    while (Date.now() < drainDeadline) {
      const rem = await db.query<{ pending_jobs: string; undelivered: string }>(
        `SELECT
           (SELECT COUNT(*) FROM dispatch_jobs WHERE status IN ('PENDING', 'PROCESSING')) AS pending_jobs,
           (SELECT COUNT(*) FROM orders WHERE status <> 'DELIVERED') AS undelivered`,
      );
      if (Number(rem.rows[0].pending_jobs) === 0 && Number(rem.rows[0].undelivered) === 0) {
        break;
      }
      await sleep(150);
    }

    const totalElapsedSec = ((performance.now() - workloadStart) / 1000).toFixed(2);
    stopBackground = true;
    await Promise.all([pingLoop, queueSampler, fulfillmentLoop, ...inFlightDeliveries]);

    // 7. Collect exact PostgreSQL metrics
    const stats = await db.query<{
      total_orders: string;
      confirmed_assignments: string;
      unprocessed_orders: string;
      duplicate_assignments: string;
      capacity_violations: string;
      capacity_leaks: string;
      expired_offers: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM orders) AS total_orders,
        (SELECT COUNT(*) FROM order_assignments) AS confirmed_assignments,
        (SELECT COUNT(*) FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')) AS unprocessed_orders,
        (SELECT COUNT(*) FROM (SELECT order_id FROM order_assignments GROUP BY order_id HAVING COUNT(*) > 1) t) AS duplicate_assignments,
        (SELECT COUNT(*) FROM riders WHERE reserved_capacity < 0 OR active_capacity < 0 OR reserved_capacity + active_capacity > capacity) AS capacity_violations,
        (SELECT COUNT(*) FROM riders WHERE reserved_capacity <> 0 OR active_capacity <> 0) AS capacity_leaks,
        (SELECT COUNT(*) FROM dispatch_offers WHERE status = 'EXPIRED') AS expired_offers
    `);

    const latencyRes = await db.query<{ latency_ms: number }>(`
      SELECT GREATEST(0, EXTRACT(EPOCH FROM (first_offer.created_at - o.ready_at)) * 1000)::double precision AS latency_ms
      FROM orders o
      JOIN LATERAL (
        SELECT created_at
        FROM dispatch_offers d
        WHERE d.order_id = o.id
        ORDER BY d.created_at ASC
        LIMIT 1
      ) first_offer ON TRUE
      WHERE o.ready_at IS NOT NULL
    `);

    const latencies = latencyRes.rows.map((r) => r.latency_ms).sort((a, b) => a - b);
    const s = stats.rows[0];

    console.log('=== Evaluation-Matched Dispatch Load Test (Real localhost HTTP, Postgres & Redis) ===');
    console.log(`Total orders created: ${s.total_orders} (HTTP errors: ${orderErrors})`);
    console.log(`Confirmed assignments: ${s.confirmed_assignments}`);
    console.log(`Unprocessed orders: ${s.unprocessed_orders}`);
    console.log(`Peak queue depth: ${peakQueueDepth}`);
    console.log(`Duplicate assignments: ${s.duplicate_assignments}`);
    console.log(`Capacity violations: ${s.capacity_violations}`);
    console.log(`Capacity leaks (non-zero after drain): ${s.capacity_leaks}`);
    console.log(`Expired offers: ${s.expired_offers}`);
    console.log(`READY -> initial offer p50: ${percentile(latencies, 50)} ms`);
    console.log(`READY -> initial offer p95: ${percentile(latencies, 95)} ms`);
    console.log(`READY -> initial offer p99: ${percentile(latencies, 99)} ms`);
    console.log(`READY -> initial offer max: ${latencies.length ? latencies[latencies.length - 1].toFixed(2) : 0} ms`);
    console.log(`Total workload completion time: ${totalElapsedSec} s`);
  } finally {
    stopBackground = true;
    await worker1.stop();
    await worker2.stop();
    await app.close();
    await redis.close();
    await db.close();
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
