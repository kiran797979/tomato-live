import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { cleanDatabase, setupRealInfra } from '../integration/helpers/test_env.js';

describe('Phase 3: Orders Concurrency (Real PostgreSQL)', () => {
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let customerToken: string;
  let restaurantId: string;
  let restaurantToken: string;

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
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });
    const actors = res.json();
    customerToken = actors.customers[0].token;
    restaurantId = actors.restaurants[0].id;
    restaurantToken = actors.restaurants[0].token;
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  it('handles 100 concurrent POST /api/orders with the same Idempotency-Key and creates exactly 1 order', async () => {
    const payload = {
      restaurant_id: restaurantId,
      items: [{ name: 'Masala Dosa', quantity: 2, price: 80 }],
      total: 160,
      delivery_location: { lat: 17.39, lng: 78.49 },
    };

    const requests = Array.from({ length: 100 }, () =>
      app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${customerToken}`,
          'idempotency-key': 'concurrent-burst-100',
        },
        payload,
      }),
    );

    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.statusCode);

    expect(statuses.every((s) => s === 200 || s === 201)).toBe(true);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);

    const orderIds = new Set(responses.map((r) => r.json().id));
    expect(orderIds.size).toBe(1);

    const dbCount = await db.query<{ count: string }>('SELECT COUNT(*) AS count FROM orders');
    expect(Number(dbCount.rows[0].count)).toBe(1);
  });

  it('handles 20 concurrent READY transitions without creating duplicate dispatch jobs or audit events', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'concurrent-ready-1',
      },
      payload: {
        restaurant_id: restaurantId,
        items: [{ name: 'Idli', quantity: 1, price: 50 }],
        total: 50,
        delivery_location: { lat: 17.39, lng: 78.49 },
      },
    });
    const orderId = createRes.json().id;

    await db.query(`UPDATE orders SET payment_status = 'SUCCEEDED', status = 'ACCEPTED' WHERE id = $1`, [
      orderId,
    ]);

    const readyCalls = Array.from({ length: 20 }, () =>
      app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${restaurantToken}` },
        payload: { status: 'READY' },
      }),
    );

    const responses = await Promise.all(readyCalls);
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    expect(responses.every((r) => r.json().status === 'READY')).toBe(true);

    const jobCount = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM dispatch_jobs WHERE order_id = $1`,
      [orderId],
    );
    expect(Number(jobCount.rows[0].count)).toBe(1);

    const auditCount = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM audit_events WHERE entity_id = $1 AND event_type = 'ORDER_READY'`,
      [orderId],
    );
    expect(Number(auditCount.rows[0].count)).toBe(1);
  });
});
