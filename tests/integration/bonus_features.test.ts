import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Env } from '../../src/config/env.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { DispatchWorker } from '../../src/modules/dispatch/worker.js';
import { updateRiderLocation } from '../../src/modules/riders/location_service.js';
import { cleanDatabase, setupRealInfra } from './helpers/test_env.js';

describe('Phase 10: Bonus Features Integration (Real PostgreSQL & Redis)', () => {
  let env: Env;
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let worker: DispatchWorker;

  let riders: Array<{ id: string; token: string; capacity: number }>;
  let rest: { id: string; token: string };
  let cust: { id: string; token: string };

  beforeAll(async () => {
    const infra = await setupRealInfra({
      ENABLE_EVAL_ACTORS: 'true',
      ENABLE_ROUTE_BATCHING: 'true',
      ENABLE_SURGE_AWARE_DISPATCH: 'true',
      ENABLE_RATE_LIMITING: 'true',
      RATE_LIMIT_LOCATIONS_MAX: '5',
      RATE_LIMIT_WINDOW_SECONDS: '60',
      DISPATCH_RADIUS_METERS: '2000',
      SURGE_MAX_RADIUS_METERS: '8000',
    });
    env = infra.env;
    db = infra.db;
    redis = infra.redis;
    app = await buildApp({ env, db, redis });
    worker = new DispatchWorker(env, db, redis, { workerId: 'bonus-worker' });
  });

  beforeEach(async () => {
    await cleanDatabase(db);
    await redis.client.flushdb();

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
    riders = actors.riders;
    rest = actors.restaurants[0];
    cust = actors.customers[0];
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  async function createReadyOrder(delivery = { lat: 17.395, lng: 78.495 }): Promise<string> {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `bonus-${Date.now()}-${Math.random()}`,
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: 'Meal', quantity: 1, price: 150 }],
        total: 150,
        delivery_location: delivery,
      },
    });
    const orderId = createRes.json().id;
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

  it('Bonus 1: returns rider route plan with batching_active and pickup-before-delivery order', async () => {
    const restRow = await db.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants WHERE id = $1', [rest.id]);
    const { lat, lng } = restRow.rows[0];
    const r0 = riders[0];

    await updateRiderLocation(redis.client, r0.id, lat, lng);

    const o1 = await createReadyOrder({ lat: lat + 0.008, lng: lng + 0.008 });
    await worker.runOnce();
    let offers = (
      await app.inject({
        method: 'GET',
        url: `/api/riders/${r0.id}/offers`,
        headers: { authorization: `Bearer ${r0.token}` },
      })
    ).json().offers;
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/offers/${offers[0].offer_id}/accept`,
      headers: { authorization: `Bearer ${r0.token}` },
    });

    const o2 = await createReadyOrder({ lat: lat + 0.0082, lng: lng + 0.0082 });
    await worker.runOnce();
    offers = (
      await app.inject({
        method: 'GET',
        url: `/api/riders/${r0.id}/offers`,
        headers: { authorization: `Bearer ${r0.token}` },
      })
    ).json().offers;
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/offers/${offers[0].offer_id}/accept`,
      headers: { authorization: `Bearer ${r0.token}` },
    });

    const routeRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${r0.id}/route`,
      headers: { authorization: `Bearer ${r0.token}` },
    });
    expect(routeRes.statusCode).toBe(200);
    const route = routeRes.json();
    expect(route.batching_active).toBe(true);
    expect(route.assigned_orders).toHaveLength(2);
    expect(route.stops).toHaveLength(4);

    for (const id of [o1, o2]) {
      const pIdx = route.stops.findIndex((s: { order_id: string; type: string }) => s.order_id === id && s.type === 'PICKUP');
      const dIdx = route.stops.findIndex((s: { order_id: string; type: string }) => s.order_id === id && s.type === 'DELIVERY');
      expect(pIdx).toBeLessThan(dIdx);
    }

    // Verify ROUTE_BATCH_CREATED audit event was recorded
    const audit = await db.query(
      `SELECT id FROM audit_events WHERE entity_id = $1 AND event_type = 'ROUTE_BATCH_CREATED'`,
      [o2],
    );
    expect(audit.rows.length).toBe(1);
  });

  it('Bonus 2: reports zone surge metrics and expands search radius within bounds', async () => {
    const restRow = await db.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants WHERE id = $1', [rest.id]);
    const { lat, lng } = restRow.rows[0];
    const r0 = riders[0];

    // Place rider ~3.5 km away (outside 2km base radius, inside 8km SURGE_MAX_RADIUS_METERS)
    await updateRiderLocation(redis.client, r0.id, lat + 0.032, lng);

    const orderId = await createReadyOrder();

    // Check /api/ops/surge
    const surgeRes = await app.inject({
      method: 'GET',
      url: '/api/ops/surge',
      headers: { authorization: `Bearer ${rest.token}` },
    });
    expect(surgeRes.statusCode).toBe(200);
    const zones = surgeRes.json().zones;
    expect(zones.length).toBeGreaterThanOrEqual(1);
    expect(zones.some((z: { waiting_orders: number }) => z.waiting_orders >= 1)).toBe(true);

    // Worker expands radius automatically and dispatches to r0
    await worker.runOnce();
    const offersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${r0.id}/offers`,
      headers: { authorization: `Bearer ${r0.token}` },
    });
    expect(offersRes.json().offers).toHaveLength(1);
    expect(offersRes.json().offers[0].order_id).toBe(orderId);

    const surgeAudit = await db.query(
      `SELECT id FROM audit_events WHERE entity_id = $1 AND event_type = 'SURGE_DISPATCH_APPLIED'`,
      [orderId],
    );
    expect(surgeAudit.rows.length).toBe(1);
  });

  it('Bonus 3: enforces actor-aware Redis rate limiting with Retry-After and isolates riders', async () => {
    const [r0, r1] = riders;

    // r0 sends 5 allowed pings
    for (let i = 0; i < 5; i++) {
      const ok = await app.inject({
        method: 'POST',
        url: `/api/riders/${r0.id}/location`,
        headers: { authorization: `Bearer ${r0.token}` },
        payload: { lat: 17.385, lng: 78.4867 },
      });
      expect(ok.statusCode).toBe(200);
    }

    // 6th ping for r0 returns 429 with Retry-After and standard error envelope
    const limited = await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/location`,
      headers: { authorization: `Bearer ${r0.token}` },
      payload: { lat: 17.385, lng: 78.4867 },
    });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.json().error.code).toBe('RATE_LIMITED');

    // r1 is unaffected because limits are keyed per actor, not IP
    const r1Ping = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: 17.385, lng: 78.4867 },
    });
    expect(r1Ping.statusCode).toBe(200);
  });
});
