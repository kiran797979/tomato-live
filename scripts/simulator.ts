import { performance } from 'node:perf_hooks';
import os from 'node:os';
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

interface CliOptions {
  orders: number;
  riders: number;
  durationSec: number;
  baseUrl?: string;
  sseSubscribers: number;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    orders: 200,
    riders: 100,
    durationSec: 20,
    sseSubscribers: 0,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--orders' && next) {
      opts.orders = Number(next);
      i++;
    } else if (arg === '--riders' && next) {
      opts.riders = Number(next);
      i++;
    } else if (arg === '--duration' && next) {
      opts.durationSec = Number(next);
      i++;
    } else if (arg === '--base-url' && next) {
      opts.baseUrl = next.replace(/\/+$/, '');
      i++;
    } else if (arg === '--sse' && next) {
      opts.sseSubscribers = Number(next);
      i++;
    }
  }

  return opts;
}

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

  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: bodyStr });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const useSelfHosted = !opts.baseUrl;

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
    SSE_HEARTBEAT_INTERVAL_MS: '15000',
  });

  const db = createDatabase(env);
  const redis = createRedisClient(env);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let worker1: DispatchWorker | undefined;
  let worker2: DispatchWorker | undefined;
  let baseUrl = opts.baseUrl ?? '';
  let stopBackground = false;
  const sseControllers: AbortController[] = [];

  try {
    if (useSelfHosted) {
      await runMigrations(db, MIGRATIONS_DIR);
      await redis.ping();
      await redis.client.flushdb();
      await db.query(`
        TRUNCATE TABLE
          audit_events, dispatch_jobs, order_assignments, dispatch_offers,
          payments, orders, riders, restaurants, actors
        RESTART IDENTITY CASCADE;
      `);

      app = await buildApp({ env, db, redis });
      await app.listen({ port: 0, host: '127.0.0.1' });
      const addr = app.server.address();
      if (!addr || typeof addr === 'string') throw new Error('Invalid server address');
      baseUrl = `http://127.0.0.1:${addr.port}`;

      worker1 = new DispatchWorker(env, db, redis, {
        workerId: 'sim-w1',
        batchSize: 20,
        concurrency: 10,
        pollIntervalMs: 100,
      });
      worker2 = new DispatchWorker(env, db, redis, {
        workerId: 'sim-w2',
        batchSize: 20,
        concurrency: 10,
        pollIntervalMs: 100,
      });
      worker1.start();
      worker2.start();
    }

    // 1. Create evaluation actors via real HTTP
    const customerCount = Math.max(50, Math.min(opts.orders, 200));
    const actorsRes = await httpJson<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>(baseUrl, 'POST', '/api/eval/actors', {
      body: {
        riders: opts.riders,
        restaurants: 5,
        customers: customerCount,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });
    if (actorsRes.status !== 200) {
      throw new Error(`POST /api/eval/actors failed with status ${actorsRes.status}`);
    }
    const actors = actorsRes.data;
    const riderTokens = new Map(actors.riders.map((r) => [r.id, r.token]));
    const restTokens = new Map(actors.restaurants.map((r) => [r.id, r.token]));

    let apiOk = 1;
    let apiFail = 0;
    let locationPingsSent = 0;
    let peakQueueDepth = 0;
    let sseConnected = 0;
    let sseEventsReceived = 0;
    const sseLatenciesMs: number[] = [];
    const pingSentTimes = new Map<string, number>();

    const trackApi = (ok: boolean): void => {
      if (ok) apiOk++;
      else apiFail++;
    };

    // 2. Initial pings for all riders
    await Promise.all(
      actors.riders.map(async (r, idx) => {
        const res = await httpJson(baseUrl, 'POST', `/api/riders/${r.id}/location`, {
          headers: { authorization: `Bearer ${r.token}` },
          body: {
            lat: 17.385 + ((idx % 10) - 5) * 0.001,
            lng: 78.4867 + ((Math.floor(idx / 10) % 10) - 5) * 0.001,
          },
        });
        trackApi(res.status === 200);
        if (res.status === 200) locationPingsSent++;
      }),
    );

    // 3. Background moving-rider location loop (~riders/5 req/s so every rider pings every ~5s)
    const batchSize = Math.max(1, Math.ceil(opts.riders / 25));
    const pingLoop = (async () => {
      let cursor = 0;
      while (!stopBackground) {
        const slice: typeof actors.riders = [];
        for (let j = 0; j < batchSize; j++) {
          slice.push(actors.riders[(cursor + j) % actors.riders.length]);
        }
        cursor = (cursor + batchSize) % actors.riders.length;

        await Promise.all(
          slice.map(async (r) => {
            pingSentTimes.set(r.id, performance.now());
            const res = await httpJson(baseUrl, 'POST', `/api/riders/${r.id}/location`, {
              headers: { authorization: `Bearer ${r.token}` },
              body: {
                lat: 17.385 + (Math.random() - 0.5) * 0.01,
                lng: 78.4867 + (Math.random() - 0.5) * 0.01,
              },
            }).catch(() => ({ status: 0, data: null }));
            trackApi(res.status === 200);
            if (res.status === 200) locationPingsSent++;
          }),
        );
        await sleep(200);
      }
    })();

    // 4. Queue depth sampler
    const queueSampler = (async () => {
      while (!stopBackground) {
        const q = await db
          .query<{ count: string }>(
            `SELECT COUNT(*) AS count FROM dispatch_jobs WHERE status IN ('PENDING', 'PROCESSING')`,
          )
          .catch(() => null);
        if (q) {
          const depth = Number(q.rows[0].count);
          if (depth > peakQueueDepth) peakQueueDepth = depth;
        }
        await sleep(150);
      }
    })();

    // 5. Rider offer polling + acceptance + pickup + delivery loop (strictly via HTTP APIs)
    const inFlightDeliveries = new Set<Promise<void>>();
    const activeAccepting = new Set<string>();
    const sseTasks: Array<Promise<void>> = [];

    const openOrderSse = (orderId: string, customerToken: string): void => {
      if (sseControllers.length >= opts.sseSubscribers) return;
      const ctrl = new AbortController();
      sseControllers.push(ctrl);

      const task = (async () => {
        try {
          const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
            headers: { authorization: `Bearer ${customerToken}` },
            signal: ctrl.signal,
          });
          if (res.status !== 200 || !res.body) return;
          sseConnected++;

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let sep: number;
            while ((sep = buf.indexOf('\n\n')) !== -1) {
              const frame = buf.slice(0, sep);
              buf = buf.slice(sep + 2);
              const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
              if (dataLine) {
                sseEventsReceived++;
                const parsed = JSON.parse(dataLine.slice(6)) as { rider: { id: string } | null };
                if (parsed.rider) {
                  const sent = pingSentTimes.get(parsed.rider.id);
                  if (sent !== undefined) {
                    const delta = performance.now() - sent;
                    if (delta >= 0 && delta < 5000) {
                      sseLatenciesMs.push(delta);
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Closed
        }
      })();
      sseTasks.push(task);
    };

    const riderPollLoop = (async () => {
      while (!stopBackground) {
        await Promise.all(
          actors.riders.map(async (r) => {
            const offersRes = await httpJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
              baseUrl,
              'GET',
              `/api/riders/${r.id}/offers`,
              { headers: { authorization: `Bearer ${r.token}` } },
            ).catch(() => null);
            if (!offersRes || offersRes.status !== 200) return;

            for (const off of offersRes.data.offers) {
              if (activeAccepting.has(off.offer_id)) continue;
              activeAccepting.add(off.offer_id);

              const p = (async () => {
                const rToken = riderTokens.get(r.id)!;
                const acc = await httpJson(
                  baseUrl,
                  'POST',
                  `/api/riders/${r.id}/offers/${off.offer_id}/accept`,
                  { headers: { authorization: `Bearer ${rToken}` } },
                );
                trackApi(acc.status === 200);
                if (acc.status !== 200) return;

                await sleep(100);
                const pick = await httpJson(baseUrl, 'POST', `/api/orders/${off.order_id}/status`, {
                  headers: { authorization: `Bearer ${rToken}` },
                  body: { status: 'PICKED_UP' },
                });
                trackApi(pick.status === 200);

                await sleep(100);
                const deliv = await httpJson(baseUrl, 'POST', `/api/orders/${off.order_id}/status`, {
                  headers: { authorization: `Bearer ${rToken}` },
                  body: { status: 'DELIVERED' },
                });
                trackApi(deliv.status === 200);
              })().catch(() => undefined);

              inFlightDeliveries.add(p);
              void p.finally(() => inFlightDeliveries.delete(p));
            }
          }),
        );
        await sleep(120);
      }
    })();

    // 6. Generate orders paced over --duration seconds
    const workloadStart = performance.now();
    const intervalMs = opts.durationSec > 0 ? (opts.durationSec * 1000) / opts.orders : 0;
    const orderTasks: Array<Promise<void>> = [];

    for (let i = 0; i < opts.orders; i++) {
      if (intervalMs > 0) {
        const targetAt = workloadStart + i * intervalMs;
        const delay = targetAt - performance.now();
        if (delay > 0) await sleep(delay);
      }

      const task = (async () => {
        const cust = actors.customers[i % actors.customers.length];
        const rest = actors.restaurants[i % actors.restaurants.length];
        const restToken = restTokens.get(rest.id)!;

        const createRes = await httpJson<{ id: string }>(baseUrl, 'POST', '/api/orders', {
          headers: {
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `sim-order-${i}`,
          },
          body: {
            restaurant_id: rest.id,
            items: [{ name: 'Simulator Meal', quantity: 1, price: 100 }],
            total: 100,
            delivery_location: { lat: 17.392, lng: 78.492 },
          },
        });
        trackApi(createRes.status === 201);
        if (createRes.status !== 201) return;
        const orderId = createRes.data.id;

        if (opts.sseSubscribers > 0 && sseControllers.length < opts.sseSubscribers) {
          openOrderSse(orderId, cust.token);
        }

        const ts = Math.floor(Date.now() / 1000);
        const rawBody = JSON.stringify({
          id: `evt_sim_${i}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: 100 },
        });
        const sig = `t=${ts},v1=${computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, rawBody)}`;

        const payRes = await httpJson(baseUrl, 'POST', '/api/payments/webhook', {
          headers: { 'x-signature': sig },
          body: rawBody,
        });
        trackApi(payRes.status === 200);
        if (payRes.status !== 200) return;

        const accRes = await httpJson(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
          headers: { authorization: `Bearer ${restToken}` },
          body: { status: 'ACCEPTED' },
        });
        trackApi(accRes.status === 200);

        const readyRes = await httpJson(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
          headers: { authorization: `Bearer ${restToken}` },
          body: { status: 'READY' },
        });
        trackApi(readyRes.status === 200);
      })();

      orderTasks.push(task);
    }

    await Promise.all(orderTasks);

    // 7. Bounded drain period (30s)
    const drainDeadline = Date.now() + 30_000;
    while (Date.now() < drainDeadline) {
      const rem = await db.query<{ pending_jobs: string; undelivered: string }>(
        `SELECT
           (SELECT COUNT(*) FROM dispatch_jobs WHERE status IN ('PENDING', 'PROCESSING')) AS pending_jobs,
           (SELECT COUNT(*) FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')) AS undelivered`,
      );
      if (Number(rem.rows[0].pending_jobs) === 0 && Number(rem.rows[0].undelivered) === 0) {
        break;
      }
      await sleep(150);
    }

    const totalElapsedSec = (performance.now() - workloadStart) / 1000;
    stopBackground = true;
    for (const c of sseControllers) c.abort();
    await Promise.all([pingLoop, queueSampler, riderPollLoop, ...inFlightDeliveries, ...sseTasks]);

    // 8. Database invariant audit
    const stats = await db.query<{
      total_orders: string;
      delivered_orders: string;
      unprocessed_orders: string;
      confirmed_assignments: string;
      dup_assignments: string;
      dup_pending_offers: string;
      cap_violations: string;
      neg_counters: string;
      cap_leaks: string;
      reserved_mismatch: string;
      active_mismatch: string;
      dup_payments: string;
      expired_offers: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM orders) AS total_orders,
        (SELECT COUNT(*) FROM orders WHERE status = 'DELIVERED') AS delivered_orders,
        (SELECT COUNT(*) FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')) AS unprocessed_orders,
        (SELECT COUNT(*) FROM order_assignments) AS confirmed_assignments,
        (SELECT COUNT(*) FROM (SELECT order_id FROM order_assignments GROUP BY order_id HAVING COUNT(*) > 1) t) AS dup_assignments,
        (SELECT COUNT(*) FROM (SELECT order_id FROM dispatch_offers WHERE status = 'PENDING' GROUP BY order_id HAVING COUNT(*) > 1) t) AS dup_pending_offers,
        (SELECT COUNT(*) FROM riders WHERE reserved_capacity < 0 OR active_capacity < 0 OR reserved_capacity + active_capacity > capacity) AS cap_violations,
        (SELECT COUNT(*) FROM riders WHERE reserved_capacity < 0 OR active_capacity < 0) AS neg_counters,
        (SELECT COUNT(*) FROM riders WHERE reserved_capacity <> 0 OR active_capacity <> 0) AS cap_leaks,
        (SELECT COUNT(*) FROM riders r WHERE r.reserved_capacity <> (SELECT COUNT(*) FROM dispatch_offers o WHERE o.rider_id = r.id AND o.status = 'PENDING')) AS reserved_mismatch,
        (SELECT COUNT(*) FROM riders r WHERE r.active_capacity <> (SELECT COUNT(*) FROM orders o WHERE o.confirmed_rider_id = r.id AND o.status NOT IN ('DELIVERED', 'CANCELLED'))) AS active_mismatch,
        (SELECT COUNT(*) FROM (SELECT order_id FROM payments WHERE status = 'SUCCEEDED' GROUP BY order_id HAVING COUNT(*) > 1) t) AS dup_payments,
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

    const dispLat = latencyRes.rows.map((r) => r.latency_ms).sort((a, b) => a - b);
    sseLatenciesMs.sort((a, b) => a - b);
    const s = stats.rows[0];
    const totalApi = apiOk + apiFail;
    const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(2);

    console.log(`=== Tomato Live Simulator Report ===`);
    console.log(`Environment: Node ${process.version}, ${os.platform()} ${os.arch()}, ${os.cpus().length} CPUs`);
    console.log(`Scenario: orders=${opts.orders}, riders=${opts.riders}, duration=${opts.durationSec}s, sse=${opts.sseSubscribers}`);
    console.log(`Total elapsed: ${totalElapsedSec.toFixed(2)} s`);
    console.log(`API requests: ${apiOk}/${totalApi} succeeded (${((apiOk / Math.max(1, totalApi)) * 100).toFixed(2)}%)`);
    console.log(`Order throughput: ${(Number(s.delivered_orders) / Math.max(0.1, totalElapsedSec)).toFixed(2)} orders/s`);
    console.log(`Location throughput: ${(locationPingsSent / Math.max(0.1, totalElapsedSec)).toFixed(2)} pings/s (${locationPingsSent} total)`);
    console.log(`Orders: total=${s.total_orders}, delivered=${s.delivered_orders}, unprocessed=${s.unprocessed_orders}`);
    console.log(`Assignments: confirmed=${s.confirmed_assignments}, duplicates=${s.dup_assignments}, expired_offers=${s.expired_offers}`);
    console.log(`Invariants: dup_pending=${s.dup_pending_offers}, cap_violations=${s.cap_violations}, neg_counters=${s.neg_counters}, cap_leaks=${s.cap_leaks}, reserved_mismatch=${s.reserved_mismatch}, active_mismatch=${s.active_mismatch}, dup_payments=${s.dup_payments}`);
    console.log(`Peak queue depth: ${peakQueueDepth}`);
    console.log(`READY -> first offer latency: p50=${percentile(dispLat, 50)}ms p95=${percentile(dispLat, 95)}ms p99=${percentile(dispLat, 99)}ms max=${dispLat.length ? dispLat[dispLat.length - 1].toFixed(2) : 0}ms`);
    if (opts.sseSubscribers > 0) {
      console.log(`SSE tracking: connected=${sseConnected}/${opts.sseSubscribers}, events=${sseEventsReceived}, p50=${percentile(sseLatenciesMs, 50)}ms p95=${percentile(sseLatenciesMs, 95)}ms p99=${percentile(sseLatenciesMs, 99)}ms`);
    }
    console.log(`Peak RSS memory: ${rssMb} MB`);
  } finally {
    stopBackground = true;
    for (const c of sseControllers) c.abort();
    await worker1?.stop();
    await worker2?.stop();
    await app?.close();
    await redis.close();
    await db.close();
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
