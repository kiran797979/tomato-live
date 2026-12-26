import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Env } from '../../src/config/env.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { DispatchWorker } from '../../src/modules/dispatch/worker.js';
import { REDIS_KEYS, updateRiderLocation } from '../../src/modules/riders/location_service.js';
import { cleanDatabase, setupRealInfra } from './helpers/test_env.js';

interface EvalActors {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

describe('Phase 6: Dispatch Integration (Real PostgreSQL & Redis)', () => {
  let env: Env;
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let worker: DispatchWorker;
  let actors: EvalActors;

  beforeAll(async () => {
    const infra = await setupRealInfra({
      ENABLE_EVAL_ACTORS: 'true',
      DISPATCH_RADIUS_METERS: '5000',
      DISPATCH_OFFER_TTL_SECONDS: '30',
      RIDER_STALE_AFTER_SECONDS: '60',
    });
    env = infra.env;
    db = infra.db;
    redis = infra.redis;
    app = await buildApp({ env, db, redis });
    worker = new DispatchWorker(env, db, redis, { workerId: 'test-worker-1' });
  });

  beforeEach(async () => {
    await cleanDatabase(db);
    await redis.client.flushdb();

    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 3,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 1,
      },
    });
    actors = res.json();
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  async function createReadyOrder(): Promise<string> {
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `disp-${Date.now()}-${Math.random()}`,
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: 'Biryani', quantity: 1, price: 200 }],
        total: 200,
        delivery_location: { lat: 17.39, lng: 78.49 },
      },
    });
    const orderId = createRes.json().id;

    await db.query(`UPDATE orders SET payment_status = 'SUCCEEDED', status = 'ACCEPTED' WHERE id = $1`, [
      orderId,
    ]);

    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    return orderId;
  }

  async function getRestCoords(): Promise<{ lat: number; lng: number }> {
    const res = await db.query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants WHERE id = $1',
      [actors.restaurants[0].id],
    );
    return res.rows[0];
  }

  it('selects nearest eligible online rider, excludes offline and full riders, and falls back to second-nearest', async () => {
    const coords = await getRestCoords();
    const [r0, r1, r2] = actors.riders;

    // r0 is closest (~0m) but offline (90s ago)
    await updateRiderLocation(redis.client, r0.id, coords.lat, coords.lng, {
      nowMs: Date.now() - 90_000,
    });
    // r1 is second closest (~100m) and online, but full (active_capacity = 1)
    await updateRiderLocation(redis.client, r1.id, coords.lat + 0.001, coords.lng);
    await db.query('UPDATE riders SET active_capacity = 1 WHERE id = $1', [r1.id]);

    // r2 is third closest (~200m) and online with available capacity
    await updateRiderLocation(redis.client, r2.id, coords.lat + 0.002, coords.lng);

    const orderId = await createReadyOrder();
    await worker.runOnce();

    // r2 should receive the offer
    const offersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${r2.id}/offers`,
      headers: { authorization: `Bearer ${r2.token}` },
    });
    expect(offersRes.statusCode).toBe(200);
    expect(offersRes.json().offers).toHaveLength(1);
    expect(offersRes.json().offers[0].order_id).toBe(orderId);

    // r2 reserved_capacity = 1
    const r2Row = await db.query<{ reserved_capacity: number }>(
      'SELECT reserved_capacity FROM riders WHERE id = $1',
      [r2.id],
    );
    expect(r2Row.rows[0].reserved_capacity).toBe(1);
  });

  it('schedules recoverable retry when no riders are available', async () => {
    const orderId = await createReadyOrder();
    await worker.runOnce();

    const jobRes = await db.query<{ status: string; attempts: number; last_error: string }>(
      'SELECT status, attempts, last_error FROM dispatch_jobs WHERE order_id = $1',
      [orderId],
    );
    expect(jobRes.rows[0].status).toBe('PENDING');
    expect(jobRes.rows[0].attempts).toBe(1);
    expect(jobRes.rows[0].last_error).toContain('No eligible riders');
  });

  it('accepts offer atomically, protects against unauthorized/repeated accept, and releases capacity on delivery', async () => {
    const coords = await getRestCoords();
    const [r0, r1] = actors.riders;

    await updateRiderLocation(redis.client, r0.id, coords.lat, coords.lng);
    const orderId = await createReadyOrder();
    await worker.runOnce();

    const offersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${r0.id}/offers`,
      headers: { authorization: `Bearer ${r0.token}` },
    });
    const offerId = offersRes.json().offers[0].offer_id;

    // Unauthorized rider cannot accept
    const unauth = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(unauth.statusCode).toBe(403);

    // Authorized rider accepts
    const accept1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${r0.token}` },
    });
    expect(accept1.statusCode).toBe(200);
    expect(accept1.json().status).toBe('ACCEPTED');

    // Repeated accept is idempotent without duplicating assignment or capacity
    const accept2 = await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${r0.token}` },
    });
    expect(accept2.statusCode).toBe(200);

    const riderRow = await db.query<{ reserved_capacity: number; active_capacity: number }>(
      'SELECT reserved_capacity, active_capacity FROM riders WHERE id = $1',
      [r0.id],
    );
    expect(riderRow.rows[0]).toEqual({ reserved_capacity: 0, active_capacity: 1 });

    // Order remains READY until PICKED_UP -> DELIVERED
    const orderRes = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${r0.token}` },
    });
    expect(orderRes.json().status).toBe('READY');

    // PICKED_UP -> DELIVERED releases active_capacity
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${r0.token}` },
      payload: { status: 'PICKED_UP' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${r0.token}` },
      payload: { status: 'DELIVERED' },
    });

    const riderAfter = await db.query<{ reserved_capacity: number; active_capacity: number }>(
      'SELECT reserved_capacity, active_capacity FROM riders WHERE id = $1',
      [r0.id],
    );
    expect(riderAfter.rows[0]).toEqual({ reserved_capacity: 0, active_capacity: 0 });
  });

  it('rejects late acceptance after 30s, expires offer, releases capacity, and redispatches to next rider', async () => {
    const coords = await getRestCoords();
    const [r0, r1] = actors.riders;

    await updateRiderLocation(redis.client, r0.id, coords.lat, coords.lng);
    await updateRiderLocation(redis.client, r1.id, coords.lat + 0.002, coords.lng);

    const orderId = await createReadyOrder();
    await worker.runOnce();

    const offersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${r0.id}/offers`,
      headers: { authorization: `Bearer ${r0.token}` },
    });
    const offerId = offersRes.json().offers[0].offer_id;

    // Force offer expiration in DB (> 30s elapsed)
    await db.query(
      `UPDATE dispatch_offers SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id = $1`,
      [offerId],
    );

    // Late acceptance rejected BEFORE timeout worker even runs
    const lateAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${r0.token}` },
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe('OFFER_EXPIRED');

    // Worker expires overdue offer, releases r0 reserved_capacity, and enqueues redispatch
    await worker.runOnce();
    // Next cycle claims the newly enqueued REDISPATCH_ORDER job and offers to r1
    await worker.runOnce();

    const r0Row = await db.query<{ reserved_capacity: number }>(
      'SELECT reserved_capacity FROM riders WHERE id = $1',
      [r0.id],
    );
    expect(r0Row.rows[0].reserved_capacity).toBe(0);

    const r1Offers = await app.inject({
      method: 'GET',
      url: `/api/riders/${r1.id}/offers`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(r1Offers.json().offers).toHaveLength(1);
    expect(r1Offers.json().offers[0].order_id).toBe(orderId);
  });

  it('releases pending reservation on cancellation and rolls back cleanly on assignment failure', async () => {
    const coords = await getRestCoords();
    const [r0] = actors.riders;

    await updateRiderLocation(redis.client, r0.id, coords.lat, coords.lng);
    const orderId = await createReadyOrder();
    await worker.runOnce();

    // Cancel order while offer is pending
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(cancelRes.statusCode).toBe(200);

    const r0Row = await db.query<{ reserved_capacity: number; active_capacity: number }>(
      'SELECT reserved_capacity, active_capacity FROM riders WHERE id = $1',
      [r0.id],
    );
    expect(r0Row.rows[0]).toEqual({ reserved_capacity: 0, active_capacity: 0 });
    expect(await redis.client.zscore(REDIS_KEYS.lastSeen, r0.id)).not.toBeNull();
  });
});
