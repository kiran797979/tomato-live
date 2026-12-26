import type { FastifyInstance } from 'fastify';
import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { createRateLimitPreHandler } from '../../shared/rate_limit.js';
import { createAuthPreHandler, requireOwnershipOrAdmin, requireRole } from '../auth/middleware.js';
import { noopTrackingPublisher, type TrackingPublisher } from '../tracking/publisher.js';
import { getRiderRoutePlan } from './batching.js';
import { acceptDispatchOffer, getPendingRiderOffers } from './service.js';
import { getSurgeZoneMetrics } from './surge.js';

export function registerDispatchRoutes(
  app: FastifyInstance,
  env: Env,
  db: Database,
  publisher: TrackingPublisher = noopTrackingPublisher,
  redis?: RedisClientWrapper,
): void {
  const requireAuth = createAuthPreHandler(env);
  const requireRiderRole = requireRole('rider');
  const requireOwnRider = requireOwnershipOrAdmin((req) => (req.params as { id: string }).id);
  const offerRateLimit = redis
    ? createRateLimitPreHandler({
        env,
        redis: redis.client,
        bucket: 'rider_offers',
        maxRequests: env.RATE_LIMIT_OFFERS_MAX,
      })
    : undefined;

  app.get<{ Params: { id: string } }>(
    '/api/riders/:id/offers',
    {
      preHandler: offerRateLimit
        ? [requireAuth, requireRiderRole, requireOwnRider, offerRateLimit]
        : [requireAuth, requireRiderRole, requireOwnRider],
      schema: {
        tags: ['Dispatch'],
        summary: 'List pending unexpired dispatch offers for a rider',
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
            type: 'object',
            required: ['offers'],
            properties: {
              offers: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['offer_id', 'order_id'],
                  properties: {
                    offer_id: { type: 'string' },
                    order_id: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const offers = await getPendingRiderOffers(db, request.params.id);
      return { offers };
    },
  );

  app.post<{ Params: { id: string; offerId: string } }>(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: offerRateLimit
        ? [requireAuth, requireRiderRole, requireOwnRider, offerRateLimit]
        : [requireAuth, requireRiderRole, requireOwnRider],
      schema: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a pending dispatch offer',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: {
            id: { type: 'string' },
            offerId: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              offer_id: { type: 'string' },
              order_id: { type: 'string' },
              rider_id: { type: 'string' },
              status: { type: 'string', enum: ['ACCEPTED'] },
            },
          },
        },
      },
    },
    async (request) => {
      return acceptDispatchOffer(db, request.params.offerId, request.params.id, publisher);
    },
  );

  if (redis) {
    app.get<{ Params: { id: string } }>(
      '/api/riders/:id/route',
      {
        preHandler: [requireAuth, requireRiderRole, requireOwnRider],
        schema: {
          tags: ['Dispatch'],
          summary: 'Get rider active route plan and batching status',
          security: [{ bearerAuth: [] }],
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' } },
          },
          response: {
            200: {
              type: 'object',
              properties: {
                rider_id: { type: 'string' },
                assigned_orders: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      order_id: { type: 'string' },
                      status: { type: 'string' },
                    },
                  },
                },
                stops: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      order_id: { type: 'string' },
                      type: { type: 'string', enum: ['PICKUP', 'DELIVERY'] },
                      lat: { type: 'number' },
                      lng: { type: 'number' },
                    },
                  },
                },
                estimated_distance_meters: { type: 'integer' },
                estimated_eta_seconds: { type: ['integer', 'null'] },
                batching_active: { type: 'boolean' },
              },
            },
          },
        },
      },
      async (request) => {
        return getRiderRoutePlan(db, redis, env, request.params.id);
      },
    );

    app.get(
      '/api/ops/surge',
      {
        preHandler: [requireAuth, requireRole('admin', 'restaurant', 'rider')],
        schema: {
          tags: ['Operations'],
          summary: 'Get zone-based demand, available rider capacity, and surge metrics',
          security: [{ bearerAuth: [] }],
          response: {
            200: {
              type: 'object',
              properties: {
                zones: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      zone_id: { type: 'string' },
                      waiting_orders: { type: 'integer' },
                      online_riders: { type: 'integer' },
                      available_slots: { type: 'integer' },
                      surge_ratio: { type: 'number' },
                      surge_level: { type: 'string', enum: ['NORMAL', 'ELEVATED', 'HIGH'] },
                      recommended_radius_meters: { type: 'integer' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      async () => {
        const zones = await getSurgeZoneMetrics(db, redis, env);
        return { zones };
      },
    );
  }
}
