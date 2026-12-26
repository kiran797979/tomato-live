import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/infrastructure/db.js';
import { createRedisClient } from '../src/infrastructure/redis.js';
import { runMigrations } from '../src/infrastructure/migrate.js';
import { buildApp } from '../src/app.js';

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

async function main(): Promise<void> {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL:
      process.env.TEST_DATABASE_URL ||
      'postgres://tomato:tomato_dev_password@127.0.0.1:5432/tomato_live_test',
    REDIS_URL: process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/2',
    ENABLE_EVAL_ACTORS: 'true',
    SSE_HEARTBEAT_INTERVAL_MS: '15000',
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
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('Invalid address');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const controllers: AbortController[] = [];

  try {
    // 1. Seed 100 riders, 5 restaurants, 100 customers
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 100,
        restaurants: 5,
        customers: 100,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      }),
    });
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    // 2. Create 100 orders, 1 assigned to each rider
    const orderIds: string[] = [];
    await Promise.all(
      actors.customers.map(async (cust, i) => {
        const rest = actors.restaurants[i % actors.restaurants.length];
        const rider = actors.riders[i];
        const res = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `sse-bench-${i}`,
          },
          body: JSON.stringify({
            restaurant_id: rest.id,
            items: [{ name: 'Meal', quantity: 1, price: 100 }],
            total: 100,
            delivery_location: { lat: 17.395, lng: 78.495 },
          }),
        });
        const ord = (await res.json()) as { id: string };
        orderIds[i] = ord.id;

        await db.query(
          `UPDATE orders SET payment_status = 'SUCCEEDED', status = 'PICKED_UP', confirmed_rider_id = $1 WHERE id = $2`,
          [rider.id, ord.id],
        );
      }),
    );

    // 3. Open 100 concurrent SSE connections
    let connectedCount = 0;
    let receivedEvents = 0;
    const deliveryLatenciesMs: number[] = [];
    const pingSentTimes = new Map<string, number>();

    const streamTasks = orderIds.map(async (orderId, i) => {
      const cust = actors.customers[i];
      const rider = actors.riders[i];
      const ctrl = new AbortController();
      controllers.push(ctrl);

      try {
        const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
          headers: { authorization: `Bearer ${cust.token}` },
          signal: ctrl.signal,
        });
        if (res.status !== 200 || !res.body) return;
        connectedCount++;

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
              receivedEvents++;
              const parsed = JSON.parse(dataLine.slice(6)) as { rider: { id: string } | null };
              if (parsed.rider) {
                const sentAt = pingSentTimes.get(rider.id);
                if (sentAt !== undefined) {
                  deliveryLatenciesMs.push(performance.now() - sentAt);
                }
              }
            }
          }
        }
      } catch {
        // Closed
      }
    });

    // Wait for all 100 SSE connections to receive initial snapshot
    await sleep(600);

    // 4. Send 100 rider location pings (20 req/s over 5s = 100 pings)
    let failedPings = 0;
    for (let batchStart = 0; batchStart < 100; batchStart += 20) {
      await Promise.all(
        actors.riders.slice(batchStart, batchStart + 20).map(async (r, j) => {
          const idx = batchStart + j;
          pingSentTimes.set(r.id, performance.now());
          const res = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${r.token}`,
            },
            body: JSON.stringify({
              lat: 17.386 + idx * 0.0001,
              lng: 78.487,
            }),
          });
          if (res.status !== 200) failedPings++;
        }),
      );
      await sleep(100);
    }

    await sleep(400);

    // Close all 100 SSE connections and verify cleanup
    for (const c of controllers) c.abort();
    await Promise.all(streamTasks);
    await sleep(200);

    const memMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(2);
    deliveryLatenciesMs.sort((a, b) => a - b);

    console.log('=== Realtime SSE Benchmark (100 moving riders, 100 SSE connections, localhost HTTP) ===');
    console.log(`Successful tracking connections: ${connectedCount}/100`);
    console.log(`Total received SSE events (100 snapshots + 100 location updates): ${receivedEvents}`);
    console.log(`Failed location pings: ${failedPings}`);
    console.log(`Event-delivery p50 latency: ${percentile(deliveryLatenciesMs, 50)} ms`);
    console.log(`Event-delivery p95 latency: ${percentile(deliveryLatenciesMs, 95)} ms`);
    console.log(`Event-delivery p99 latency: ${percentile(deliveryLatenciesMs, 99)} ms`);
    console.log(`Process RSS memory: ${memMb} MB`);
  } finally {
    for (const c of controllers) c.abort();
    await app.close();
    await redis.close();
    await db.close();
  }
}

main().catch((err) => {
  console.error('SSE benchmark failed:', err);
  process.exit(1);
});
