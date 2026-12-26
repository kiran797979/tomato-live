import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Env } from '../../src/config/env.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import {
  claimDispatchJobs,
  createDispatchOfferForOrder,
  expireOverdueOffers,
} from '../../src/modules/dispatch/service.js';
import { DispatchWorker } from '../../src/modules/dispatch/worker.js';
import { updateRiderLocation } from '../../src/modules/riders/location_service.js';
import { cleanDatabase, setupRealInfra } from '../integration/helpers/test_env.js';

interface EvalActors {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

describe('Phase 6: Dispatch Concurrency & Recovery (Real PostgreSQL & Redis)', () => {
  let env: Env;
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;

  beforeAll(async () => {
    const infra = await setupRealInfra({
      ENABLE_EVAL_ACTORS: 'true',
      DISPATCH_RADIUS_METERS: '5000',
      DISPATCH_OFFER_TTL_SECONDS: '30',
      DISPATCH_JOB_LEASE_SECONDS: '15',
    });
    env = infra.env;
    db = infra.db;
    redis = infra.redis;
    app = await buildApp({ env, db, redis });
  });

  beforeEach(async () => {
    await cleanDatabase(db);
    await redis.client.flushdb();
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  async function seedActors(ridersCount: number, riderCapacity: number): Promise<EvalActors> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: ridersCount,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: riderCapacity,
      },
    });
    return res.json();
  }

  async function createReadyOrder(actors: EvalActors): Promise<string> {
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `conc-${Date.now()}-${Math.random()}`,
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: 'Dosa', quantity: 1, price: 100 }],
        total: 100,
        delivery_location: { lat: 17.39, lng: 78.49 },
      },
    });
    const orderId = res.json().id;

    await db.query(`UPDATE orders SET payment_status = 'SUCCEEDED', status = 'ACCEPTED' WHERE id = $1`, [
      orderId,
    ]);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    return orderId;
  }

  async function assertDatabaseInvariants(): Promise<void> {
    const capViolations = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM riders
       WHERE reserved_capacity < 0
          OR active_capacity < 0
          OR reserved_capacity + active_capacity > capacity`,
    );
    expect(Number(capViolations.rows[0].count)).toBe(0);

    const dupAssignments = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM (
         SELECT order_id FROM order_assignments GROUP BY order_id HAVING COUNT(*) > 1
       ) t`,
    );
    expect(Number(dupAssignments.rows[0].count)).toBe(0);

    const dupPending = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM (
         SELECT order_id FROM dispatch_offers WHERE status = 'PENDING' GROUP BY order_id HAVING COUNT(*) > 1
       ) t`,
    );
    expect(Number(dupPending.rows[0].count)).toBe(0);

    // Reserved capacity matches actual PENDING offers
    const reservedMismatch = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM riders r
       WHERE r.reserved_capacity <> (
         SELECT COUNT(*) FROM dispatch_offers o WHERE o.rider_id = r.id AND o.status = 'PENDING'
       )`,
    );
    expect(Number(reservedMismatch.rows[0].count)).toBe(0);

    // Active capacity matches non-terminal confirmed assignments
    const activeMismatch = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM riders r
       WHERE r.active_capacity <> (
         SELECT COUNT(*) FROM orders o
         WHERE o.confirmed_rider_id = r.id AND o.status NOT IN ('DELIVERED', 'CANCELLED')
       )`,
    );
    expect(Number(activeMismatch.rows[0].count)).toBe(0);
  }

  it('handles 50 concurrent dispatch attempts for the same order with at most 1 pending offer', async () => {
    const actors = await seedActors(3, 2);
    const restRow = await db.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants LIMIT 1');
    const { lat, lng } = restRow.rows[0];

    for (const r of actors.riders) {
      await updateRiderLocation(redis.client, r.id, lat, lng);
    }

    const orderId = await createReadyOrder(actors);
    const workers = Array.from(
      { length: 50 },
      (_, i) => new DispatchWorker(env, db, redis, { workerId: `w-${i}` }),
    );

    await Promise.all(workers.map((w) => w.runOnce()));

    const offers = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
    expect(Number(offers.rows[0].count)).toBe(1);
    await assertDatabaseInvariants();
  });

  it('handles 20 READY orders competing for one capacity-2 rider without exceeding capacity', async () => {
    const actors = await seedActors(1, 2);
    const restRow = await db.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants LIMIT 1');
    await updateRiderLocation(redis.client, actors.riders[0].id, restRow.rows[0].lat, restRow.rows[0].lng);

    await Promise.all(Array.from({ length: 20 }, () => createReadyOrder(actors)));

    const w1 = new DispatchWorker(env, db, redis, { workerId: 'w1', batchSize: 10 });
    const w2 = new DispatchWorker(env, db, redis, { workerId: 'w2', batchSize: 10 });
    await Promise.all([w1.runOnce(), w2.runOnce()]);

    const riderRow = await db.query<{ reserved_capacity: number }>(
      'SELECT reserved_capacity FROM riders WHERE id = $1',
      [actors.riders[0].id],
    );
    expect(riderRow.rows[0].reserved_capacity).toBe(2);
    await assertDatabaseInvariants();
  });

  it('handles 50 concurrent acceptance requests for the same offer with exactly 1 assignment', async () => {
    const actors = await seedActors(1, 2);
    const restRow = await db.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants LIMIT 1');
    const rider = actors.riders[0];
    await updateRiderLocation(redis.client, rider.id, restRow.rows[0].lat, restRow.rows[0].lng);

    const orderId = await createReadyOrder(actors);
    const worker = new DispatchWorker(env, db, redis);
    await worker.runOnce();

    const offersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    const offerId = offersRes.json().offers[0].offer_id;

    const responses = await Promise.all(
      Array.from({ length: 50 }, () =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
      ),
    );

    expect(responses.every((r) => r.statusCode === 200)).toBe(true);

    const asgCount = await db.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM order_assignments WHERE order_id = $1',
      [orderId],
    );
    expect(Number(asgCount.rows[0].count)).toBe(1);
    await assertDatabaseInvariants();
  });

  it('handles simultaneous acceptance vs expiration and acceptance vs cancellation without leaking capacity', async () => {
    const actors = await seedActors(2, 2);
    const restRow = await db.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants LIMIT 1');
    const [r0, r1] = actors.riders;
    await updateRiderLocation(redis.client, r0.id, restRow.rows[0].lat, restRow.rows[0].lng);
    await updateRiderLocation(redis.client, r1.id, restRow.rows[0].lat + 0.001, restRow.rows[0].lng);

    // 1. Accept vs Expiration race
    const order1 = await createReadyOrder(actors);
    const worker = new DispatchWorker(env, db, redis);
    await worker.runOnce();

    const offers1 = await db.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [order1],
    );
    const off1 = offers1.rows[0];
    const token1 = off1.rider_id === r0.id ? r0.token : r1.token;

    await db.query(
      `UPDATE dispatch_offers SET expires_at = clock_timestamp() - INTERVAL '1 millisecond' WHERE id = $1`,
      [off1.id],
    );

    await Promise.all([
      expireOverdueOffers(db, 10),
      app.inject({
        method: 'POST',
        url: `/api/riders/${off1.rider_id}/offers/${off1.id}/accept`,
        headers: { authorization: `Bearer ${token1}` },
      }),
    ]);
    await assertDatabaseInvariants();

    // 2. Accept vs Cancellation race
    const order2 = await createReadyOrder(actors);
    await worker.runOnce();

    const offers2 = await db.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [order2],
    );
    const off2 = offers2.rows[0];
    const token2 = off2.rider_id === r0.id ? r0.token : r1.token;

    await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/orders/${order2}/status`,
        headers: { authorization: `Bearer ${actors.customers[0].token}` },
        payload: { status: 'CANCELLED' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/riders/${off2.rider_id}/offers/${off2.id}/accept`,
        headers: { authorization: `Bearer ${token2}` },
      }),
    ]);
    await assertDatabaseInvariants();
  });

  it('recovers expired worker leases and fences out stale workers', async () => {
    const actors = await seedActors(1, 2);
    const restRow = await db.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants LIMIT 1');
    const rider = actors.riders[0];
    await updateRiderLocation(redis.client, rider.id, restRow.rows[0].lat, restRow.rows[0].lng);

    const orderId = await createReadyOrder(actors);

    // Worker 1 claims job and "crashes" (lease expires)
    const claim1 = await claimDispatchJobs(db, 'crashed-worker', 1, 15);
    expect(claim1.jobs).toHaveLength(1);
    const job = claim1.jobs[0];

    await db.query(
      `UPDATE dispatch_jobs SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE id = $1`,
      [job.id],
    );

    // Worker 2 recovers the expired lease and completes dispatch
    const worker2 = new DispatchWorker(env, db, redis, { workerId: 'recovery-worker' });
    await worker2.runOnce();

    // Stale Worker 1 wakes up and tries to commit with its old leaseToken -> fenced out!
    const staleOutcome = await createDispatchOfferForOrder(db, {
      orderId,
      jobId: job.id,
      leaseToken: claim1.leaseToken,
      candidates: [
        {
          rider_id: rider.id,
          lat: restRow.rows[0].lat,
          lng: restRow.rows[0].lng,
          distance_meters: 0,
          last_seen_ms: Date.now(),
        },
      ],
      previouslyExpiredRiderIds: new Set(),
      offerTtlSeconds: 30,
    });

    expect(['ORDER_NOT_DISPATCHABLE', 'STALE_LEASE']).toContain(staleOutcome.status);
    await assertDatabaseInvariants();

    // Also test stale fencing on a still-PENDING/PROCESSING job when lease was stolen before offer creation
    const order2 = await createReadyOrder(actors);
    const claimA = await claimDispatchJobs(db, 'stale-a', 1, 15);
    await db.query(
      `UPDATE dispatch_jobs SET locked_until = clock_timestamp() - INTERVAL '1 second', locked_by = $2 WHERE id = $1`,
      [claimA.jobs[0].id, `newer-b:${crypto.randomUUID()}`],
    );

    const fenced = await createDispatchOfferForOrder(db, {
      orderId: order2,
      jobId: claimA.jobs[0].id,
      leaseToken: claimA.leaseToken,
      candidates: [
        {
          rider_id: rider.id,
          lat: restRow.rows[0].lat,
          lng: restRow.rows[0].lng,
          distance_meters: 0,
          last_seen_ms: Date.now(),
        },
      ],
      previouslyExpiredRiderIds: new Set(),
      offerTtlSeconds: 30,
    });
    expect(fenced.status).toBe('STALE_LEASE');
    await assertDatabaseInvariants();
  });
});
