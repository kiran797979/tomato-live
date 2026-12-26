import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { computeWebhookSignature } from '../../src/modules/payments/signature.js';
import { cleanDatabase, setupRealInfra } from '../integration/helpers/test_env.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

describe('Phase 4: Payment Webhook Concurrency (Real PostgreSQL)', () => {
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let customerToken: string;
  let restaurantId: string;

  beforeAll(async () => {
    const infra = await setupRealInfra({
      ENABLE_EVAL_ACTORS: 'true',
      PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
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
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  async function createOrder(total = 100): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': `conc-pay-${Date.now()}-${Math.random()}`,
      },
      payload: {
        restaurant_id: restaurantId,
        items: [{ name: 'Thali', quantity: 1, price: total }],
        total,
        delivery_location: { lat: 17.39, lng: 78.49 },
      },
    });
    return res.json().id;
  }

  it('handles 50 concurrent submissions of the same signed event with exactly one payment effect', async () => {
    const orderId = await createOrder(100);
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: 'evt_burst_50',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    });
    const sig = `t=${timestamp},v1=${computeWebhookSignature(WEBHOOK_SECRET, timestamp, rawBody)}`;

    const requests = Array.from({ length: 50 }, () =>
      app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': sig },
        payload: rawBody,
      }),
    );

    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.statusCode);

    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(49);

    const paymentCount = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM payments WHERE order_id = $1`,
      [orderId],
    );
    expect(Number(paymentCount.rows[0].count)).toBe(1);

    const auditCount = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM audit_events WHERE entity_id = $1 AND event_type = 'PAYMENT_SUCCEEDED'`,
      [orderId],
    );
    expect(Number(auditCount.rows[0].count)).toBe(1);
  });

  it('prevents distinct event IDs from creating duplicate successful payments for the same order', async () => {
    const orderId = await createOrder(100);
    const timestamp = Math.floor(Date.now() / 1000);

    const requests = Array.from({ length: 10 }, (_, idx) => {
      const rawBody = JSON.stringify({
        id: `evt_distinct_${idx}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 100 },
      });
      const sig = `t=${timestamp},v1=${computeWebhookSignature(WEBHOOK_SECRET, timestamp, rawBody)}`;

      return app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': sig },
        payload: rawBody,
      });
    });

    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.statusCode);

    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);

    const paymentCount = await db.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM payments WHERE order_id = $1`,
      [orderId],
    );
    expect(Number(paymentCount.rows[0].count)).toBe(1);
  });
});
