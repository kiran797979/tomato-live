import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { computeWebhookSignature } from '../../src/modules/payments/signature.js';
import { cleanDatabase, setupRealInfra } from './helpers/test_env.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

describe('Phase 4: Signed Payment Webhooks (Real PostgreSQL)', () => {
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let customerToken: string;
  let restaurantId: string;
  let restaurantToken: string;

  beforeAll(async () => {
    const infra = await setupRealInfra({
      ENABLE_EVAL_ACTORS: 'true',
      PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
      PAYMENT_WEBHOOK_TOLERANCE_SECONDS: '300',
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
    restaurantToken = actors.restaurants[0].token;
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  async function createTestOrder(total = 100): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': `pay-order-${Date.now()}-${Math.random()}`,
      },
      payload: {
        restaurant_id: restaurantId,
        items: [{ name: 'Paneer Tikka', quantity: 1, price: total }],
        total,
        delivery_location: { lat: 17.39, lng: 78.49 },
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id;
  }

  function signRaw(rawBody: string, timestamp = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET) {
    const sig = computeWebhookSignature(secret, timestamp, rawBody);
    return `t=${timestamp},v1=${sig}`;
  }

  it('verifies raw body with unusual JSON whitespace, updates payment_status, and allows restaurant ACCEPTED', async () => {
    const orderId = await createTestOrder(100);

    // Deliberately non-compact JSON formatting to prove exact raw bytes are verified
    const rawBody = `{\n  "id":   "evt_ws_1",\n  "type": "payment.succeeded",\n  "data": {\n    "order_id": "${orderId}",\n    "amount":   100\n  }\n}`;
    const signature = signRaw(rawBody);

    const webhookRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signature,
      },
      payload: rawBody,
    });

    expect(webhookRes.statusCode).toBe(200);
    expect(webhookRes.json()).toEqual({
      received: true,
      event_id: 'evt_ws_1',
      order_id: orderId,
      payment_status: 'SUCCEEDED',
    });

    // Payment must NOT automatically transition order to ACCEPTED
    const orderGet = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(orderGet.json().status).toBe('PLACED');
    expect(orderGet.json().payment_status).toBe('SUCCEEDED');

    // Restaurant can now ACCEPT
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().status).toBe('ACCEPTED');
  });

  it('rejects missing, forged, malformed, tampered-body, expired, and future signatures', async () => {
    const orderId = await createTestOrder(100);
    const rawBody = JSON.stringify({
      id: 'evt_sec_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    });
    const now = Math.floor(Date.now() / 1000);

    // Missing signature
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: { 'content-type': 'application/json' },
          payload: rawBody,
        })
      ).statusCode,
    ).toBe(401);

    // Forged signature (wrong secret)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: {
            'content-type': 'application/json',
            'x-signature': signRaw(rawBody, now, 'wrong_secret_key'),
          },
          payload: rawBody,
        })
      ).statusCode,
    ).toBe(401);

    // Malformed signature
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: {
            'content-type': 'application/json',
            'x-signature': 't=abc,v1=short',
          },
          payload: rawBody,
        })
      ).statusCode,
    ).toBe(401);

    // Modified body after signing
    const validSigForOriginal = signRaw(rawBody, now);
    const modifiedBody = rawBody.replace('100', '101');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: {
            'content-type': 'application/json',
            'x-signature': validSigForOriginal,
          },
          payload: modifiedBody,
        })
      ).statusCode,
    ).toBe(401);

    // Expired timestamp (> 300s old)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: {
            'content-type': 'application/json',
            'x-signature': signRaw(rawBody, now - 305),
          },
          payload: rawBody,
        })
      ).statusCode,
    ).toBe(401);

    // Excessive future timestamp (> 300s ahead)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: {
            'content-type': 'application/json',
            'x-signature': signRaw(rawBody, now + 305),
          },
          payload: rawBody,
        })
      ).statusCode,
    ).toBe(401);
  });

  it('rejects unknown order, wrong amount, duplicate event ID, and cancelled order', async () => {
    const orderId = await createTestOrder(250);

    // Unknown order
    const unknownBody = JSON.stringify({
      id: 'evt_unknown',
      type: 'payment.succeeded',
      data: { order_id: 'ord_missing', amount: 250 },
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: { 'content-type': 'application/json', 'x-signature': signRaw(unknownBody) },
          payload: unknownBody,
        })
      ).statusCode,
    ).toBe(404);

    // Wrong amount
    const wrongAmtBody = JSON.stringify({
      id: 'evt_wrong_amt',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 249.99 },
    });
    const wrongAmtRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signRaw(wrongAmtBody) },
      payload: wrongAmtBody,
    });
    expect(wrongAmtRes.statusCode).toBe(400);
    expect(wrongAmtRes.json().error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    // Valid payment
    const validBody = JSON.stringify({
      id: 'evt_dup_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: { 'content-type': 'application/json', 'x-signature': signRaw(validBody) },
          payload: validBody,
        })
      ).statusCode,
    ).toBe(200);

    // Duplicate event ID rejected with 409
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signRaw(validBody) },
      payload: validBody,
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json().error.code).toBe('DUPLICATE_PAYMENT_EVENT');

    // Cancelled order rejected
    const cancelledOrderId = await createTestOrder(100);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${cancelledOrderId}/status`,
      headers: { authorization: `Bearer ${customerToken}` },
      payload: { status: 'CANCELLED' },
    });

    const cancelPayBody = JSON.stringify({
      id: 'evt_cancelled_1',
      type: 'payment.succeeded',
      data: { order_id: cancelledOrderId, amount: 100 },
    });
    const cancelPayRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signRaw(cancelPayBody) },
      payload: cancelPayBody,
    });
    expect(cancelPayRes.statusCode).toBe(409);
    expect(cancelPayRes.json().error.code).toBe('ORDER_CANCELLED');
  });

  it('rolls back payment_status and payment record on transaction failure', async () => {
    const orderId = await createTestOrder(100);
    const rawBody = JSON.stringify({
      id: 'evt_rollback_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    });

    await db.query(`
      CREATE OR REPLACE FUNCTION fail_payment_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.event_type = 'PAYMENT_SUCCEEDED' THEN
          RAISE EXCEPTION 'Simulated audit_events failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_payment_audit
      BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION fail_payment_audit();
    `);

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': signRaw(rawBody) },
        payload: rawBody,
      });
      expect(res.statusCode).toBe(500);

      const orderRow = await db.query<{ payment_status: string }>(
        `SELECT payment_status FROM orders WHERE id = $1`,
        [orderId],
      );
      expect(orderRow.rows[0].payment_status).toBe('PENDING');

      const paymentRows = await db.query(`SELECT id FROM payments WHERE order_id = $1`, [orderId]);
      expect(paymentRows.rows).toHaveLength(0);
    } finally {
      await db.query(`
        DROP TRIGGER IF EXISTS trg_fail_payment_audit ON audit_events;
        DROP FUNCTION IF EXISTS fail_payment_audit();
      `);
    }
  });
});
