import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { AppError } from '../../shared/errors.js';
import { createRateLimitPreHandler } from '../../shared/rate_limit.js';
import { signAuthToken, type ActorRole } from '../auth/jwt.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(1000),
  restaurants: z.number().int().min(0).max(500),
  customers: z.number().int().min(0).max(2000),
  near: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20),
});

function jitterCoordinate(base: number, index: number, spread = 0.01): number {
  const offset = (((index * 37) % 100) / 100 - 0.5) * 2 * spread;
  return Number((base + offset).toFixed(6));
}

export function registerEvaluationRoutes(
  app: FastifyInstance,
  env: Env,
  db: Database,
  redis?: RedisClientWrapper,
): void {
  const evalRateLimit = redis
    ? createRateLimitPreHandler({
        env,
        redis: redis.client,
        bucket: 'eval_actors',
        maxRequests: env.RATE_LIMIT_EVAL_MAX,
      })
    : undefined;

  app.post(
    '/api/eval/actors',
    {
      ...(evalRateLimit ? { preHandler: [evalRateLimit] } : {}),
      schema: {
        tags: ['Evaluation'],
        summary: 'Create evaluation riders, restaurants, and customers with JWT tokens',
        body: {
          type: 'object',
          required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 1000 },
            restaurants: { type: 'integer', minimum: 0, maximum: 500 },
            customers: { type: 'integer', minimum: 0, maximum: 2000 },
            near: {
              type: 'object',
              required: ['lat', 'lng'],
              properties: {
                lat: { type: 'number', minimum: -90, maximum: 90 },
                lng: { type: 'number', minimum: -180, maximum: 180 },
              },
            },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 20 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              riders: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    token: { type: 'string' },
                    capacity: { type: 'integer' },
                  },
                },
              },
              restaurants: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    token: { type: 'string' },
                  },
                },
              },
              customers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    token: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      if (!env.ENABLE_EVAL_ACTORS) {
        throw new AppError(403, 'EVAL_DISABLED', 'Evaluation endpoints are disabled');
      }

      const parsed = evalActorsSchema.parse(request.body);

      const riderIds: string[] = [];
      const restaurantIds: string[] = [];
      const customerIds: string[] = [];

      const actorIds: string[] = [];
      const actorRoles: ActorRole[] = [];
      const actorNames: string[] = [];

      for (let i = 0; i < parsed.riders; i++) {
        const id = `rider_${crypto.randomUUID()}`;
        riderIds.push(id);
        actorIds.push(id);
        actorRoles.push('rider');
        actorNames.push(`Eval Rider ${i + 1}`);
      }

      for (let i = 0; i < parsed.restaurants; i++) {
        const id = `rest_${crypto.randomUUID()}`;
        restaurantIds.push(id);
        actorIds.push(id);
        actorRoles.push('restaurant');
        actorNames.push(`Eval Restaurant ${i + 1}`);
      }

      for (let i = 0; i < parsed.customers; i++) {
        const id = `cust_${crypto.randomUUID()}`;
        customerIds.push(id);
        actorIds.push(id);
        actorRoles.push('customer');
        actorNames.push(`Eval Customer ${i + 1}`);
      }

      await db.withTransaction(async (client) => {
        if (actorIds.length > 0) {
          await client.query(
            `INSERT INTO actors (id, role, name)
             SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[])`,
            [actorIds, actorRoles, actorNames],
          );
        }

        if (restaurantIds.length > 0) {
          const restNames = restaurantIds.map((_, i) => `Eval Restaurant ${i + 1}`);
          const restLats = restaurantIds.map((_, i) => jitterCoordinate(parsed.near.lat, i));
          const restLngs = restaurantIds.map((_, i) => jitterCoordinate(parsed.near.lng, i + 17));

          await client.query(
            `INSERT INTO restaurants (id, name, lat, lng)
             SELECT * FROM UNNEST($1::text[], $2::text[], $3::double precision[], $4::double precision[])`,
            [restaurantIds, restNames, restLats, restLngs],
          );
        }

        if (riderIds.length > 0) {
          const capacities = riderIds.map(() => parsed.rider_capacity);
          await client.query(
            `INSERT INTO riders (id, capacity)
             SELECT * FROM UNNEST($1::text[], $2::integer[])`,
            [riderIds, capacities],
          );
        }
      });

      return {
        riders: riderIds.map((id) => ({
          id,
          token: signAuthToken({ sub: id, role: 'rider' }, env),
          capacity: parsed.rider_capacity,
        })),
        restaurants: restaurantIds.map((id) => ({
          id,
          token: signAuthToken({ sub: id, role: 'restaurant' }, env),
        })),
        customers: customerIds.map((id) => ({
          id,
          token: signAuthToken({ sub: id, role: 'customer' }, env),
        })),
      };
    },
  );
}
