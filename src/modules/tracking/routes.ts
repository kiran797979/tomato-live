import type { FastifyInstance } from 'fastify';
import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { AppError } from '../../shared/errors.js';
import { createAuthPreHandler } from '../auth/middleware.js';
import { getLatestRiderLocation, isRiderOnline } from '../riders/location_service.js';
import type { TrackedOrderMeta, TrackingEventPayload, TrackingHub } from './hub.js';

interface OrderTrackRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: string;
  confirmed_rider_id: string | null;
  delivery_lat: number;
  delivery_lng: number;
  restaurant_lat: number;
  restaurant_lng: number;
}

function formatSseEvent(eventName: string, data: TrackingEventPayload, eventId: number): string {
  return `id: ${eventId}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function registerTrackingRoutes(
  app: FastifyInstance,
  env: Env,
  db: Database,
  redis: RedisClientWrapper,
  hub: TrackingHub,
): void {
  const requireAuth = createAuthPreHandler(env);
  const activeCloseCallbacks = new Set<() => Promise<void>>();

  app.addHook('onClose', async () => {
    const callbacks = Array.from(activeCloseCallbacks);
    activeCloseCallbacks.clear();
    await Promise.all(callbacks.map((fn) => fn().catch(() => undefined)));
  });

  app.get<{ Params: { id: string } }>(
    '/api/orders/:id/track',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to real-time order tracking updates via Server-Sent Events (SSE)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
          },
        },
        response: {
          200: {
            description: 'SSE event stream (text/event-stream)',
            type: 'string',
          },
        },
      },
    },
    async (request, reply) => {
      const orderId = request.params.id;
      const actor = request.actor!;

      const res = await db.query<OrderTrackRow>(
        `SELECT o.id, o.customer_id, o.restaurant_id, o.status, o.confirmed_rider_id,
                o.delivery_lat, o.delivery_lng,
                r.lat AS restaurant_lat, r.lng AS restaurant_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [orderId],
      );

      const row = res.rows[0];
      if (!row) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      const authorized =
        actor.role === 'admin' ||
        (actor.role === 'customer' && row.customer_id === actor.sub) ||
        (actor.role === 'restaurant' && row.restaurant_id === actor.sub) ||
        (actor.role === 'rider' && row.confirmed_rider_id === actor.sub);

      if (!authorized) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to track this order');
      }

      let riderSnapshot: TrackedOrderMeta['riderSnapshot'] = null;
      if (row.confirmed_rider_id) {
        const [loc, online] = await Promise.all([
          getLatestRiderLocation(redis.client, row.confirmed_rider_id),
          isRiderOnline(
            redis.client,
            row.confirmed_rider_id,
            env.RIDER_STALE_AFTER_SECONDS * 1000,
          ),
        ]);

        if (loc) {
          riderSnapshot = {
            id: row.confirmed_rider_id,
            lat: loc.lat,
            lng: loc.lng,
            online,
            lastSeenMs: loc.updated_at_ms,
          };
        }
      }

      const meta: TrackedOrderMeta = {
        orderId: row.id,
        status: row.status,
        riderId: row.confirmed_rider_id,
        restaurant: { lat: row.restaurant_lat, lng: row.restaurant_lng },
        delivery: { lat: row.delivery_lat, lng: row.delivery_lng },
        riderSnapshot,
      };

      // Take over raw HTTP response for streaming SSE
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      let closed = false;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let unsubscribe: (() => Promise<void>) | null = null;

      const cleanup = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        activeCloseCallbacks.delete(cleanup);

        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (unsubscribe) {
          const fn = unsubscribe;
          unsubscribe = null;
          await fn().catch(() => undefined);
        }
        if (!raw.destroyed && !raw.writableEnded) {
          raw.end();
        }
      };

      activeCloseCallbacks.add(cleanup);
      request.raw.on('close', () => void cleanup());
      raw.on('error', () => void cleanup());

      const writeFrame = (frame: string, isLocationOnly: boolean): void => {
        if (closed || raw.destroyed || raw.writableEnded) return;
        // Drop non-critical intermediate location frames if client is backpressured
        if (isLocationOnly && raw.writableNeedDrain) {
          return;
        }
        raw.write(frame);
      };

      unsubscribe = await hub.subscribeOrder(meta, (payload, isLocationOnly) => {
        writeFrame(formatSseEvent('tracking', payload, Date.now()), isLocationOnly);
      });

      // Emit authoritative initial snapshot after subscribing so no in-flight events are missed
      const initialPayload = hub.buildPayload(meta);
      writeFrame(formatSseEvent('tracking', initialPayload, Date.now()), false);

      heartbeatTimer = setInterval(() => {
        if (closed || raw.destroyed || raw.writableEnded) {
          void cleanup();
          return;
        }
        hub.checkStaleRiders();
        raw.write(': heartbeat\n\n');
      }, env.SSE_HEARTBEAT_INTERVAL_MS);
    },
  );
}
