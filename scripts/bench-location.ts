import { performance } from 'node:perf_hooks';
import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/infrastructure/db.js';
import { createRedisClient } from '../src/infrastructure/redis.js';
import { buildApp } from '../src/app.js';
import { findNearbyOnlineRiders, REDIS_KEYS } from '../src/modules/riders/location_service.js';
import { signAuthToken } from '../src/modules/auth/jwt.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

async function main(): Promise<void> {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    REDIS_URL: process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/2',
  });

  const db = createDatabase(env);
  const redis = createRedisClient(env);
  const app = await buildApp({ env, db, redis });

  try {
    await redis.ping();
    await redis.client.flushdb();

    const riderCount = 100;
    const riders = Array.from({ length: riderCount }, (_, i) => {
      const id = `bench_rider_${i}`;
      return {
        id,
        token: signAuthToken({ sub: id, role: 'rider' }, env),
        lat: 17.385 + ((i % 10) - 5) * 0.002,
        lng: 78.4867 + ((Math.floor(i / 10) % 10) - 5) * 0.002,
      };
    });

    const pingLatenciesMs: number[] = [];
    const searchLatenciesMs: number[] = [];
    let successCount = 0;
    let failCount = 0;

    // Simulate 5 ticks at ~20 req/s (100 total pings across 100 riders) + concurrent nearby queries
    const batchSize = 20;
    for (let offset = 0; offset < riders.length; offset += batchSize) {
      const batch = riders.slice(offset, offset + batchSize);

      const pingPromises = batch.map(async (r) => {
        const start = performance.now();
        const res = await app.inject({
          method: 'POST',
          url: `/api/riders/${r.id}/location`,
          headers: { authorization: `Bearer ${r.token}` },
          payload: { lat: r.lat, lng: r.lng },
        });
        const elapsed = performance.now() - start;
        pingLatenciesMs.push(elapsed);
        if (res.statusCode === 200) {
          successCount++;
        } else {
          failCount++;
        }
      });

      const searchPromise = (async () => {
        const start = performance.now();
        await findNearbyOnlineRiders(redis.client, {
          lat: 17.385,
          lng: 78.4867,
          radiusMeters: 5000,
          staleAfterMs: 60_000,
        });
        searchLatenciesMs.push(performance.now() - start);
      })();

      await Promise.all([...pingPromises, searchPromise]);
    }

    pingLatenciesMs.sort((a, b) => a - b);
    searchLatenciesMs.sort((a, b) => a - b);

    console.log('=== Location Engine Benchmark (100 riders, 20 req/s batches, real Redis) ===');
    console.log(`Successful requests: ${successCount}`);
    console.log(`Failed requests: ${failCount}`);
    console.log(`Ping p50 latency: ${percentile(pingLatenciesMs, 50)} ms`);
    console.log(`Ping p95 latency: ${percentile(pingLatenciesMs, 95)} ms`);
    console.log(`Ping p99 latency: ${percentile(pingLatenciesMs, 99)} ms`);
    console.log(`Nearby search p50 latency: ${percentile(searchLatenciesMs, 50)} ms`);
    console.log(`Nearby search p95 latency: ${percentile(searchLatenciesMs, 95)} ms`);

    await redis.client.del(REDIS_KEYS.geo, REDIS_KEYS.lastSeen);
  } finally {
    await app.close();
    await redis.close();
    await db.close();
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
