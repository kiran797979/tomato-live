import type { FastifyInstance } from 'fastify';
import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { createRateLimitPreHandler } from '../../shared/rate_limit.js';
import { createAuthPreHandler } from '../auth/middleware.js';
import { OpenRouterClient } from './openrouter.js';
import { DELAY_REASONS, supportAskSchema } from './schemas.js';
import { answerSupportQuestion } from './service.js';

export function registerSupportRoutes(
  app: FastifyInstance,
  env: Env,
  db: Database,
  redis: RedisClientWrapper,
  openRouterClient = new OpenRouterClient(env),
): void {
  const requireAuth = createAuthPreHandler(env);
  const supportRateLimit = createRateLimitPreHandler({
    env,
    redis: redis.client,
    bucket: 'support_ask',
    maxRequests: env.RATE_LIMIT_SUPPORT_MAX,
  });

  app.post(
    '/api/support/ask',
    {
      preHandler: [requireAuth, supportRateLimit],
      schema: {
        tags: ['Support'],
        summary: 'Ask a grounded AI support question about an authorized order',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          required: ['order_id', 'question'],
          properties: {
            order_id: { type: 'string', minLength: 1, maxLength: 128 },
            question: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              answer: { type: 'string' },
              order_id: { type: 'string' },
              status: { type: 'string' },
              delay_reason: { type: 'string', enum: [...DELAY_REASONS] },
              eta_seconds: { type: ['integer', 'null'] },
              sources: { type: 'array', items: { type: 'string' } },
              mode: { type: 'string', enum: ['ai', 'fallback'] },
            },
          },
        },
      },
    },
    async (request) => {
      const input = supportAskSchema.parse(request.body);
      return answerSupportQuestion(db, redis, env, request.actor!, input, openRouterClient);
    },
  );
}
