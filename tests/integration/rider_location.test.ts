import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import {
  cleanupOfflineRiders,
  findNearbyOnlineRiders,
  getLatestRiderLocation,
  isRiderOnline,
  REDIS_KEYS,
  updateRiderLocation,
} from '../../src/modules/riders/location_service.js';
import { cleanDatabase, setupRealInfra } from './helpers/test_env.js';

describe('Phase 5: Redis Rider Location Engine (Real Redis)', () => {
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let rider1: { id: string; token: string };
  let rider2: { id: string; token: string };
  let customer: { id: string; token: string };

  beforeAll(async () => {
    const infra = await setupRealInfra({ ENABLE_EVAL_ACTORS: 'true' });
    db = infra.db;
    redis = infra.redis;
    app = await buildApp({ env: infra.env, db, redis });
  });

  beforeEach(async () => {
    await cleanDatabase(db);
    // Clean only test Redis DB 1 keys
    await redis.client.del(REDIS_KEYS.geo, REDIS_KEYS.lastSeen);

    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });
    const actors = res.json();
    rider1 = actors.riders[0];
    rider2 = actors.riders[1];
    customer = actors.customers[0];

    await redis.client.del(
      REDIS_KEYS.riderLocation(rider1.id),
      REDIS_KEYS.riderLocation(rider2.id),
    );
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  it('updates rider location via HTTP without writing to PostgreSQL', async () => {
    const querySpy = vi.spyOn(db, 'query');
    const txSpy = vi.spyOn(db, 'withTransaction');

    const res = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: 17.385, lng: 78.4867 },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.rider_id).toBe(rider1.id);
    expect(body.lat).toBe(17.385);
    expect(body.lng).toBe(78.4867);
    expect(typeof body.updated_at_ms).toBe('number');

    expect(querySpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();

    const latest = await getLatestRiderLocation(redis.client, rider1.id);
    expect(latest).not.toBeNull();
    expect(latest!.lat).toBeCloseTo(17.385, 5);
    expect(latest!.lng).toBeCloseTo(78.4867, 5);
  });

  it('rejects invalid coordinates and unauthorized rider updates', async () => {
    // Latitude beyond Redis GEO Web Mercator limit (85.05112878)
    const badLat = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: 89.0, lng: 78.4867 },
    });
    expect(badLat.statusCode).toBe(400);

    // Longitude out of range
    const badLng = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: 17.385, lng: 185.0 },
    });
    expect(badLng.statusCode).toBe(400);

    // Rider 2 cannot update Rider 1
    const otherRider = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider2.token}` },
      payload: { lat: 17.385, lng: 78.4867 },
    });
    expect(otherRider.statusCode).toBe(403);

    // Customer cannot update Rider 1
    const custAttempt = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${customer.token}` },
      payload: { lat: 17.385, lng: 78.4867 },
    });
    expect(custAttempt.statusCode).toBe(403);
  });

  it('orders nearby online riders by distance, filters by radius, and excludes 60s stale riders', async () => {
    const baseTime = 1_700_000_000_000;
    const staleAfterMs = 60_000;

    // Rider 1 is closer (~0m) but stale (65s ago)
    await updateRiderLocation(redis.client, rider1.id, 17.385, 78.4867, {
      nowMs: baseTime - 65_000,
    });
    // Rider 2 is ~1.1km away and online (10s ago)
    await updateRiderLocation(redis.client, rider2.id, 17.395, 78.4867, {
      nowMs: baseTime - 10_000,
    });

    expect(await isRiderOnline(redis.client, rider1.id, staleAfterMs, baseTime)).toBe(false);
    expect(await isRiderOnline(redis.client, rider2.id, staleAfterMs, baseTime)).toBe(true);

    // Search within 5000m: Rider 1 must be excluded even though closer
    const nearby = await findNearbyOnlineRiders(redis.client, {
      lat: 17.385,
      lng: 78.4867,
      radiusMeters: 5000,
      staleAfterMs,
      nowMs: baseTime,
    });
    expect(nearby).toHaveLength(1);
    expect(nearby[0].rider_id).toBe(rider2.id);

    // Fresh ping brings Rider 1 back online and first in distance order
    await updateRiderLocation(redis.client, rider1.id, 17.385, 78.4867, {
      nowMs: baseTime,
    });

    const nearbyAfterPing = await findNearbyOnlineRiders(redis.client, {
      lat: 17.385,
      lng: 78.4867,
      radiusMeters: 5000,
      staleAfterMs,
      nowMs: baseTime,
    });
    expect(nearbyAfterPing).toHaveLength(2);
    expect(nearbyAfterPing[0].rider_id).toBe(rider1.id);
    expect(nearbyAfterPing[1].rider_id).toBe(rider2.id);
    expect(nearbyAfterPing[0].distance_meters).toBeLessThan(nearbyAfterPing[1].distance_meters);

    // Radius filter (500m) excludes Rider 2 (~1.1km away)
    const tightRadius = await findNearbyOnlineRiders(redis.client, {
      lat: 17.385,
      lng: 78.4867,
      radiusMeters: 500,
      staleAfterMs,
      nowMs: baseTime,
    });
    expect(tightRadius).toHaveLength(1);
    expect(tightRadius[0].rider_id).toBe(rider1.id);
  });

  it('handles cleanup racing with fresh pings and concurrent location updates safely', async () => {
    const baseTime = 1_700_000_000_000;
    const staleAfterMs = 60_000;

    // Rider 1 is stale; Rider 2 is fresh
    await updateRiderLocation(redis.client, rider1.id, 17.385, 78.4867, {
      nowMs: baseTime - 70_000,
    });

    // Race cleanup and fresh ping for Rider 2 concurrently
    const [removed] = await Promise.all([
      cleanupOfflineRiders(redis.client, staleAfterMs, 100, baseTime),
      updateRiderLocation(redis.client, rider2.id, 17.386, 78.487, {
        nowMs: baseTime,
      }),
    ]);

    expect(removed).toBe(1);
    expect(await isRiderOnline(redis.client, rider1.id, staleAfterMs, baseTime)).toBe(false);
    expect(await isRiderOnline(redis.client, rider2.id, staleAfterMs, baseTime)).toBe(true);

    // 25 concurrent HTTP pings for Rider 1
    const pings = Array.from({ length: 25 }, (_, i) =>
      app.inject({
        method: 'POST',
        url: `/api/riders/${rider1.id}/location`,
        headers: { authorization: `Bearer ${rider1.token}` },
        payload: { lat: 17.385 + i * 0.0001, lng: 78.4867 },
      }),
    );

    const responses = await Promise.all(pings);
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);

    const latest = await getLatestRiderLocation(redis.client, rider1.id);
    expect(latest).not.toBeNull();
    expect(latest!.lat).toBeGreaterThanOrEqual(17.385);
  });
});
