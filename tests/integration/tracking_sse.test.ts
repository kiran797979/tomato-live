import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Env } from '../../src/config/env.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { DispatchWorker } from '../../src/modules/dispatch/worker.js';
import { updateRiderLocation } from '../../src/modules/riders/location_service.js';
import type { TrackingEventPayload } from '../../src/modules/tracking/hub.js';
import { cleanDatabase, setupRealInfra } from './helpers/test_env.js';

interface SseClient {
  events: TrackingEventPayload[];
  heartbeats: number;
  waitForEvent: (predicate: (e: TrackingEventPayload) => boolean, timeoutMs?: number) => Promise<TrackingEventPayload>;
  close: () => void;
}

async function openSseClient(url: string, token: string): Promise<{ status: number; client?: SseClient }> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal,
  });

  if (res.status !== 200 || !res.body) {
    controller.abort();
    return { status: res.status };
  }

  const events: TrackingEventPayload[] = [];
  const waiters: Array<{ predicate: (e: TrackingEventPayload) => boolean; resolve: (e: TrackingEventPayload) => void }> = [];
  let heartbeats = 0;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  void (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let sepIdx: number;
        while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);

          if (frame.startsWith(': heartbeat')) {
            heartbeats++;
            continue;
          }

          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) {
            const payload = JSON.parse(dataLine.slice(6)) as TrackingEventPayload;
            events.push(payload);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].predicate(payload)) {
                const w = waiters.splice(i, 1)[0];
                w.resolve(payload);
              }
            }
          }
        }
      }
    } catch {
      // Stream aborted on close
    }
  })();

  const client: SseClient = {
    events,
    get heartbeats() {
      return heartbeats;
    },
    waitForEvent(predicate, timeoutMs = 4000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
        }, timeoutMs);

        waiters.push({
          predicate,
          resolve: (ev) => {
            clearTimeout(timer);
            resolve(ev);
          },
        });
      });
    },
    close() {
      controller.abort();
      void reader.cancel().catch(() => undefined);
    },
  };

  return { status: res.status, client };
}

describe('Phase 7: Realtime SSE Tracking & ETA (Real HTTP, Postgres & Redis)', () => {
  let env: Env;
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let baseUrl: string;
  let worker: DispatchWorker;

  let cust1: { id: string; token: string };
  let cust2: { id: string; token: string };
  let rest1: { id: string; token: string };
  let rider1: { id: string; token: string };

  beforeAll(async () => {
    const infra = await setupRealInfra({
      ENABLE_EVAL_ACTORS: 'true',
      SSE_HEARTBEAT_INTERVAL_MS: '100',
      RIDER_STALE_AFTER_SECONDS: '5',
    });
    env = infra.env;
    db = infra.db;
    redis = infra.redis;
    app = await buildApp({ env, db, redis });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Invalid server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    worker = new DispatchWorker(env, db, redis, { workerId: 'sse-test-worker' });
  });

  beforeEach(async () => {
    await cleanDatabase(db);
    await redis.client.flushdb();

    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });
    const actors = res.json();
    cust1 = actors.customers[0];
    cust2 = actors.customers[1];
    rest1 = actors.restaurants[0];
    rider1 = actors.riders[0];
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  async function createOrder(customer = cust1): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': `sse-${Date.now()}-${Math.random()}`,
      },
      payload: {
        restaurant_id: rest1.id,
        items: [{ name: 'Biryani', quantity: 1, price: 200 }],
        total: 200,
        delivery_location: { lat: 17.4, lng: 78.5 },
      },
    });
    return res.json().id;
  }

  it('enforces SSE auth and ownership, sends initial snapshot, heartbeats, and cleans up on disconnect', async () => {
    const orderId = await createOrder(cust1);

    // Missing token -> 401
    const noAuth = await fetch(`${baseUrl}/api/orders/${orderId}/track`);
    expect(noAuth.status).toBe(401);

    // Another customer -> 403
    const wrongCust = await openSseClient(`${baseUrl}/api/orders/${orderId}/track`, cust2.token);
    expect(wrongCust.status).toBe(403);

    // Authorized customer connects -> receives initial snapshot and heartbeats
    const { status, client } = await openSseClient(`${baseUrl}/api/orders/${orderId}/track`, cust1.token);
    expect(status).toBe(200);
    const snap = await client!.waitForEvent((e) => e.status === 'PLACED');
    expect(snap.order_id).toBe(orderId);
    expect(snap.rider).toBeNull();
    expect(snap.eta_seconds).toBeNull();

    // Wait briefly for at least 1 heartbeat (100ms interval)
    await new Promise((r) => setTimeout(r, 250));
    expect(client!.heartbeats).toBeGreaterThanOrEqual(1);

    client!.close();
    await new Promise((r) => setTimeout(r, 100));
  });

  it('streams assignment, rider location ETA updates, status transitions, delivery, and isolates orders', async () => {
    const order1 = await createOrder(cust1);
    const order2 = await createOrder(cust2);

    // Subscribe to both order1 (with 2 subscribers) and order2 BEFORE assignment
    const sub1a = (await openSseClient(`${baseUrl}/api/orders/${order1}/track`, cust1.token)).client!;
    const sub1b = (await openSseClient(`${baseUrl}/api/orders/${order1}/track`, rest1.token)).client!;
    const sub2 = (await openSseClient(`${baseUrl}/api/orders/${order2}/track`, cust2.token)).client!;

    await Promise.all([
      sub1a.waitForEvent((e) => e.status === 'PLACED'),
      sub1b.waitForEvent((e) => e.status === 'PLACED'),
      sub2.waitForEvent((e) => e.status === 'PLACED'),
    ]);

    try {
      // Pay, ACCEPT, READY for order1
      await db.query(`UPDATE orders SET payment_status = 'SUCCEEDED' WHERE id = $1`, [order1]);
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order1}/status`,
        headers: { authorization: `Bearer ${rest1.token}` },
        payload: { status: 'ACCEPTED' },
      });
      await sub1a.waitForEvent((e) => e.status === 'ACCEPTED');

      // Rider pings near restaurant, then order1 -> READY -> worker dispatches -> rider accepts
      await app.inject({
        method: 'POST',
        url: `/api/riders/${rider1.id}/location`,
        headers: { authorization: `Bearer ${rider1.token}` },
        payload: { lat: 17.37, lng: 78.47 },
      });
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order1}/status`,
        headers: { authorization: `Bearer ${rest1.token}` },
        payload: { status: 'READY' },
      });
      await sub1a.waitForEvent((e) => e.status === 'READY');

      await worker.runOnce();
      const offersRes = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider1.id}/offers`,
        headers: { authorization: `Bearer ${rider1.token}` },
      });
      const offerId = offersRes.json().offers[0].offer_id;

      await app.inject({
        method: 'POST',
        url: `/api/riders/${rider1.id}/offers/${offerId}/accept`,
        headers: { authorization: `Bearer ${rider1.token}` },
      });

      const assignedEv = await sub1a.waitForEvent((e) => e.rider !== null);
      expect(assignedEv.rider!.id).toBe(rider1.id);
      expect(assignedEv.rider!.online).toBe(true);
      expect(typeof assignedEv.eta_seconds).toBe('number');
      expect(assignedEv.eta_seconds!).toBeGreaterThan(0);

      // Both subscribers on order1 received assignment; order2 received ZERO events from order1
      await sub1b.waitForEvent((e) => e.rider !== null);
      expect(sub2.events.every((e) => e.order_id === order2)).toBe(true);
      expect(sub2.events).toHaveLength(1);

      // Rider picks up order1
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order1}/status`,
        headers: { authorization: `Bearer ${rider1.token}` },
        payload: { status: 'PICKED_UP' },
      });
      const pickedEv = await sub1a.waitForEvent((e) => e.status === 'PICKED_UP');
      const initialPickupEta = pickedEv.eta_seconds!;

      // Rider moves much closer to delivery (17.4, 78.5) -> ETA decreases
      await app.inject({
        method: 'POST',
        url: `/api/riders/${rider1.id}/location`,
        headers: { authorization: `Bearer ${rider1.token}` },
        payload: { lat: 17.399, lng: 78.499 },
      });
      const movedEv = await sub1a.waitForEvent(
        (e) => e.rider !== null && Math.abs(e.rider.lat - 17.399) < 0.0005,
      );
      expect(movedEv.eta_seconds!).toBeLessThan(initialPickupEta);

      // Rider delivers -> eta_seconds = 0
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order1}/status`,
        headers: { authorization: `Bearer ${rider1.token}` },
        payload: { status: 'DELIVERED' },
      });
      const delivEv = await sub1a.waitForEvent((e) => e.status === 'DELIVERED');
      expect(delivEv.eta_seconds).toBe(0);
    } finally {
      sub1a.close();
      sub1b.close();
      sub2.close();
    }
  });

  it('handles offline rider transition, reconnection resynchronization, cancellation, and rolled-back transactions', async () => {
    const orderId = await createOrder(cust1);

    // Assign rider with stale location (10s ago > 5s RIDER_STALE_AFTER_SECONDS)
    await db.query(
      `UPDATE orders SET payment_status = 'SUCCEEDED', status = 'PICKED_UP', confirmed_rider_id = $1 WHERE id = $2`,
      [rider1.id, orderId],
    );
    await updateRiderLocation(redis.client, rider1.id, 17.39, 78.49, {
      nowMs: Date.now() - 10_000,
    });

    const sub = (await openSseClient(`${baseUrl}/api/orders/${orderId}/track`, cust1.token)).client!;
    const offlineSnap = await sub.waitForEvent((e) => e.status === 'PICKED_UP');
    expect(offlineSnap.rider!.online).toBe(false);
    expect(offlineSnap.eta_seconds).toBeNull();

    // Disconnect, cancel order while disconnected, then reconnect -> snapshot resynchronizes
    sub.close();
    await new Promise((r) => setTimeout(r, 50));

    // Rolled-back transition must NOT emit any event
    await db.query(`
      CREATE OR REPLACE FUNCTION fail_cancel_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.event_type = 'ORDER_CANCELLED' THEN
          RAISE EXCEPTION 'Simulated rollback';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_cancel_audit BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION fail_cancel_audit();
    `);
    try {
      // Create a fresh order to test rollback does not emit
      const ordRollback = await createOrder(cust1);
      const subRb = (await openSseClient(`${baseUrl}/api/orders/${ordRollback}/track`, cust1.token))
        .client!;
      await subRb.waitForEvent((e) => e.status === 'PLACED');

      const cancelFail = await app.inject({
        method: 'POST',
        url: `/api/orders/${ordRollback}/status`,
        headers: { authorization: `Bearer ${cust1.token}` },
        payload: { status: 'CANCELLED' },
      });
      expect(cancelFail.statusCode).toBe(500);
      await new Promise((r) => setTimeout(r, 150));
      expect(subRb.events.some((e) => e.status === 'CANCELLED')).toBe(false);
      subRb.close();
    } finally {
      await db.query(`
        DROP TRIGGER IF EXISTS trg_fail_cancel_audit ON audit_events;
        DROP FUNCTION IF EXISTS fail_cancel_audit();
      `);
    }

    // Cancel order via DB/API? Note PICKED_UP cannot be cancelled, so test cancellation on a new order
    const ordCancel = await createOrder(cust1);
    const subCancel = (await openSseClient(`${baseUrl}/api/orders/${ordCancel}/track`, cust1.token))
      .client!;
    await subCancel.waitForEvent((e) => e.status === 'PLACED');
    subCancel.close();

    await app.inject({
      method: 'POST',
      url: `/api/orders/${ordCancel}/status`,
      headers: { authorization: `Bearer ${cust1.token}` },
      payload: { status: 'CANCELLED' },
    });

    // Reconnect after missing the CANCELLED event -> receives authoritative CANCELLED snapshot
    const subReconn = (await openSseClient(`${baseUrl}/api/orders/${ordCancel}/track`, cust1.token))
      .client!;
    const reconnSnap = await subReconn.waitForEvent((e) => e.status === 'CANCELLED');
    expect(reconnSnap.eta_seconds).toBeNull();
    subReconn.close();
  });
});
