import type { FastifyInstance } from 'fastify';
import type { Env } from '../../config/env.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { createRateLimitPreHandler } from '../../shared/rate_limit.js';
import { createAuthPreHandler, requireOwnershipOrAdmin, requireRole } from '../auth/middleware.js';
import {
  type LocationEventPublisher,
  noopLocationEventPublisher,
  REDIS_GEO_MAX_LAT,
  updateRiderLocationSchema,
} from './schemas.js';
import { updateRiderLocation } from './location_service.js';

export function registerRiderRoutes(
  app: FastifyInstance,
  env: Env,
  redis: RedisClientWrapper,
  eventPublisher: LocationEventPublisher = noopLocationEventPublisher,
): void {
  const requireAuth = createAuthPreHandler(env);
  const requireRiderRole = requireRole('rider');
  const requireOwnRider = requireOwnershipOrAdmin((req) => (req.params as { id: string }).id);
  const locationRateLimit = createRateLimitPreHandler({
    env,
    redis: redis.client,
    bucket: 'rider_location',
    maxRequests: env.RATE_LIMIT_LOCATIONS_MAX,
  });

  app.post<{ Params: { id: string } }>(
    '/api/riders/:id/location',
    {
      preHandler: [requireAuth, requireRiderRole, requireOwnRider, locationRateLimit],
      schema: {
        tags: ['Riders'],
        summary: 'Update rider live location in Redis GEO and presence store',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
          },
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -REDIS_GEO_MAX_LAT, maximum: REDIS_GEO_MAX_LAT },
            lng: { type: 'number', minimum: -180, maximum: 180 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              rider_id: { type: 'string' },
              lat: { type: 'number' },
              lng: { type: 'number' },
              updated_at_ms: { type: 'integer' },
            },
          },
        },
      },
    },
    async (request) => {
      const input = updateRiderLocationSchema.parse(request.body);
      const snapshot = await updateRiderLocation(
        redis.client,
        request.params.id,
        input.lat,
        input.lng,
      );

      await eventPublisher.publishRiderLocation({
        rider_id: snapshot.rider_id,
        lat: snapshot.lat,
        lng: snapshot.lng,
        timestamp_ms: snapshot.updated_at_ms,
      });

      return snapshot;
    },
  );
}
