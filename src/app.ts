import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { Env } from './config/env.js';
import type { Database } from './infrastructure/db.js';
import type { RedisClientWrapper } from './infrastructure/redis.js';
import { buildLoggerOptions } from './infrastructure/logger.js';
import { formatErrorResponse, globalErrorHandler } from './shared/errors.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { registerEvaluationRoutes } from './modules/evaluation/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { registerDispatchRoutes } from './modules/dispatch/routes.js';
import { TrackingHub } from './modules/tracking/hub.js';
import { createRedisTrackingPublisher } from './modules/tracking/publisher.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';
import type { OpenRouterClient } from './modules/support/openrouter.js';
import { registerSupportRoutes } from './modules/support/routes.js';

export interface AppDependencies {
  env: Env;
  db: Database;
  redis: RedisClientWrapper;
  openRouterClient?: OpenRouterClient;
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const { env, db, redis, openRouterClient } = deps;

  const app = Fastify({
    logger: buildLoggerOptions(env),
  });

  app.setErrorHandler(globalErrorHandler);

  app.setNotFoundHandler((request, reply) => {
    reply
      .status(404)
      .send(
        formatErrorResponse(
          'NOT_FOUND',
          `Route ${request.method} ${request.url} not found`,
          request.id,
        ),
      );
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description:
          'Food delivery dispatch, capacity management, and real-time order tracking backend.',
        version: '0.1.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false,
    },
  });

  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Liveness probe',
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              uptimeSeconds: { type: 'number' },
              timestamp: { type: 'string' },
            },
          },
        },
      },
    },
    async () => {
      return {
        status: 'ok',
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      };
    },
  );

  app.get(
    '/ready',
    {
      schema: {
        tags: ['System'],
        summary: 'Readiness probe checking PostgreSQL and Redis connectivity',
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              checks: {
                type: 'object',
                properties: {
                  postgres: { type: 'string' },
                  redis: { type: 'string' },
                },
              },
            },
          },
          503: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              checks: {
                type: 'object',
                properties: {
                  postgres: { type: 'string' },
                  redis: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    async (_request, reply) => {
      let pgOk = false;
      let redisOk = false;

      try {
        pgOk = await db.ping();
      } catch {
        pgOk = false;
      }

      try {
        redisOk = await redis.ping();
      } catch {
        redisOk = false;
      }

      const checks = {
        postgres: pgOk ? 'ok' : 'error',
        redis: redisOk ? 'ok' : 'error',
      };

      if (!pgOk || !redisOk) {
        return reply.status(503).send({
          status: 'not_ready',
          checks,
        });
      }

      return {
        status: 'ready',
        checks,
      };
    },
  );

  const trackingPublisher = createRedisTrackingPublisher(redis.client);
  const trackingHub = new TrackingHub(env, redis.client);

  app.addHook('onClose', async () => {
    await trackingHub.close();
  });

  registerAuthRoutes(app, env);
  registerEvaluationRoutes(app, env, db, redis);
  registerOrderRoutes(app, env, db, trackingPublisher, redis);
  registerPaymentRoutes(app, env, db, redis);
  registerRiderRoutes(app, env, redis, trackingPublisher);
  registerDispatchRoutes(app, env, db, trackingPublisher, redis);
  registerTrackingRoutes(app, env, db, redis, trackingHub);
  registerSupportRoutes(app, env, db, redis, openRouterClient);

  return app;
}
