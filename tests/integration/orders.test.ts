import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { cleanDatabase, setupRealInfra } from '../integration/helpers/test_env.js';

interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

describe('Phase 3: Orders & State Machine (Real PostgreSQL)', () => {
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let actors: EvalActorsResponse;

  beforeAll(async () => {
    const infra = await setupRealInfra({ ENABLE_EVAL_ACTORS: 'true' });
    db = infra.db;
    redis = infra.redis;
    app = await buildApp({ env: infra.env, db, redis });
  });

  beforeEach(async () => {
    await cleanDatabase(db);
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 2,
        restaurants: 2,
        customers: 2,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(200);
    actors = res.json();
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  function baseOrderPayload(restaurantId: string) {
    return {
      restaurant_id: restaurantId,
      items: [{ name: 'Biryani', quantity: 2, price: 150 }],
      total: 300,
      delivery_location: { lat: 17.39, lng: 78.49 },
    };
  }

  it('creates an order, handles identical idempotent retry, and rejects conflicting payload', async () => {
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'idem-key-1',
      },
      payload: baseOrderPayload(rest.id),
    });

    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.id).toMatch(/^ord_/);
    expect(created.status).toBe('PLACED');
    expect(created.total).toBe(300);
    expect(created.payment_status).toBe('PENDING');
    expect(created.customer_id).toBe(cust.id);

    // Identical retry returns same order
    const retryRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'idem-key-1',
      },
      payload: baseOrderPayload(rest.id),
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json().id).toBe(created.id);

    // Same key with different payload returns 409
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'idem-key-1',
      },
      payload: {
        ...baseOrderPayload(rest.id),
        items: [{ name: 'Biryani', quantity: 3, price: 150 }],
        total: 450,
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('scopes idempotency keys per customer and rejects invalid restaurant or missing key', async () => {
    const cust1 = actors.customers[0];
    const cust2 = actors.customers[1];
    const rest = actors.restaurants[0];

    const missingKey = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust1.token}` },
      payload: baseOrderPayload(rest.id),
    });
    expect(missingKey.statusCode).toBe(400);
    expect(missingKey.json().error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    const badRest = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust1.token}`,
        'idempotency-key': 'shared-key',
      },
      payload: baseOrderPayload('rest_does_not_exist'),
    });
    expect(badRest.statusCode).toBe(404);
    expect(badRest.json().error.code).toBe('RESTAURANT_NOT_FOUND');

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust1.token}`,
        'idempotency-key': 'shared-key',
      },
      payload: baseOrderPayload(rest.id),
    });
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust2.token}`,
        'idempotency-key': 'shared-key',
      },
      payload: baseOrderPayload(rest.id),
    });

    expect(res1.statusCode).toBe(201);
    expect(res2.statusCode).toBe(201);
    expect(res1.json().id).not.toBe(res2.json().id);
  });

  it('enforces order retrieval ownership', async () => {
    const cust1 = actors.customers[0];
    const cust2 = actors.customers[1];
    const rest1 = actors.restaurants[0];
    const rest2 = actors.restaurants[1];
    const rider1 = actors.riders[0];

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust1.token}`,
        'idempotency-key': 'own-1',
      },
      payload: baseOrderPayload(rest1.id),
    });
    const orderId = createRes.json().id;

    // Owner customer & restaurant succeed
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/orders/${orderId}`,
          headers: { authorization: `Bearer ${cust1.token}` },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/orders/${orderId}`,
          headers: { authorization: `Bearer ${rest1.token}` },
        })
      ).statusCode,
    ).toBe(200);

    // Other customer, other restaurant, and unassigned rider are rejected
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/orders/${orderId}`,
          headers: { authorization: `Bearer ${cust2.token}` },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/orders/${orderId}`,
          headers: { authorization: `Bearer ${rest2.token}` },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/orders/${orderId}`,
          headers: { authorization: `Bearer ${rider1.token}` },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('rejects ACCEPTED before payment, enforces full lifecycle, and creates exactly one dispatch job on READY', async () => {
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];
    const rider = actors.riders[0];

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'life-1',
      },
      payload: baseOrderPayload(rest.id),
    });
    const orderId = createRes.json().id;

    // Cannot ACCEPT before payment succeeds
    const earlyAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(earlyAccept.statusCode).toBe(409);
    expect(earlyAccept.json().error.code).toBe('PAYMENT_NOT_CONFIRMED');

    // Cannot skip to READY from PLACED
    const skipToReady = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(skipToReady.statusCode).toBe(409);
    expect(skipToReady.json().error.code).toBe('INVALID_STATE_TRANSITION');

    // DB fixture: mark payment succeeded
    await db.query(`UPDATE orders SET payment_status = 'SUCCEEDED' WHERE id = $1`, [orderId]);

    // Customer cannot accept
    const custAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(custAccept.statusCode).toBe(403);

    // Restaurant accepts
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().status).toBe('ACCEPTED');

    // Restaurant marks READY -> creates dispatch job + audit event atomically
    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().status).toBe('READY');

    // Repeated READY is idempotent and does not duplicate jobs or audit events
    const repeatReady = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(repeatReady.statusCode).toBe(200);

    const jobCount = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM dispatch_jobs WHERE order_id = $1`,
      [orderId],
    );
    expect(Number(jobCount.rows[0].count)).toBe(1);

    const readyAuditCount = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM audit_events WHERE entity_id = $1 AND event_type = 'ORDER_READY'`,
      [orderId],
    );
    expect(Number(readyAuditCount.rows[0].count)).toBe(1);

    // DB fixture: assign rider with active_capacity = 1
    await db.query(`UPDATE orders SET confirmed_rider_id = $1 WHERE id = $2`, [rider.id, orderId]);
    await db.query(`UPDATE riders SET active_capacity = 1 WHERE id = $1`, [rider.id]);

    // Assigned rider marks PICKED_UP -> DELIVERED
    const pickedUp = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(pickedUp.statusCode).toBe(200);
    expect(pickedUp.json().status).toBe('PICKED_UP');

    // Cannot cancel after pickup
    const cancelAfterPickup = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(cancelAfterPickup.statusCode).toBe(409);

    const delivered = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().status).toBe('DELIVERED');

    // Rider active capacity released
    const riderRow = await db.query<{ active_capacity: number }>(
      `SELECT active_capacity FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(riderRow.rows[0].active_capacity).toBe(0);

    // Terminal state protection
    const afterDelivered = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(afterDelivered.statusCode).toBe(409);
  });

  it('rolls back READY transition if dispatch_jobs insertion fails', async () => {
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': 'rollback-1',
      },
      payload: baseOrderPayload(rest.id),
    });
    const orderId = createRes.json().id;

    await db.query(`UPDATE orders SET payment_status = 'SUCCEEDED', status = 'ACCEPTED' WHERE id = $1`, [
      orderId,
    ]);

    // Temporary trigger to force dispatch_jobs insert failure inside the transaction
    await db.query(`
      CREATE OR REPLACE FUNCTION fail_dispatch_job_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'Simulated dispatch_jobs failure';
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_dispatch_job
      BEFORE INSERT ON dispatch_jobs
      FOR EACH ROW EXECUTE FUNCTION fail_dispatch_job_insert();
    `);

    try {
      const readyRes = await app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'READY' },
      });
      expect(readyRes.statusCode).toBe(500);

      // Verify order did NOT partially transition to READY
      const orderRow = await db.query<{ status: string }>(
        `SELECT status FROM orders WHERE id = $1`,
        [orderId],
      );
      expect(orderRow.rows[0].status).toBe('ACCEPTED');
    } finally {
      await db.query(`
        DROP TRIGGER IF EXISTS trg_fail_dispatch_job ON dispatch_jobs;
        DROP FUNCTION IF EXISTS fail_dispatch_job_insert();
      `);
    }
  });
});
