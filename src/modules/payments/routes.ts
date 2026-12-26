import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { AppError } from '../../shared/errors.js';
import { createRateLimitPreHandler } from '../../shared/rate_limit.js';
import { paymentWebhookSchema, verifyWebhookSignature } from './signature.js';
import { processPaymentWebhook } from './service.js';

interface RawBodyRequest extends FastifyRequest {
  rawBody?: Buffer;
}

export function registerPaymentRoutes(
  app: FastifyInstance,
  env: Env,
  db: Database,
  redis?: RedisClientWrapper,
): void {
  const webhookRateLimit = redis
    ? createRateLimitPreHandler({
        env,
        redis: redis.client,
        bucket: 'payment_webhook',
        maxRequests: env.RATE_LIMIT_WEBHOOK_MAX,
      })
    : undefined;
  // Encapsulate the custom raw-body JSON parser so unrelated routes keep default Fastify parsing.
  app.register(async function paymentWebhookScope(scopedApp) {
    scopedApp.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (request, body, done) => {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
        (request as RawBodyRequest).rawBody = buf;

        if (buf.length === 0) {
          done(new AppError(400, 'EMPTY_BODY', 'Request body must not be empty'));
          return;
        }

        try {
          const parsed = JSON.parse(buf.toString('utf8'));
          done(null, parsed);
        } catch {
          done(new AppError(400, 'INVALID_JSON', 'Malformed JSON request body'));
        }
      },
    );

    scopedApp.post(
      '/api/payments/webhook',
      {
        ...(webhookRateLimit ? { preHandler: [webhookRateLimit] } : {}),
        schema: {
          tags: ['Payments'],
          summary: 'Receive signed payment provider webhook',
          headers: {
            type: 'object',
            properties: {
              'x-signature': {
                type: 'string',
                description: 't=<unix_seconds>,v1=<hex_hmac_sha256>',
              },
            },
          },
          body: {
            type: 'object',
            required: ['id', 'type', 'data'],
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ['payment.succeeded'] },
              data: {
                type: 'object',
                required: ['order_id', 'amount'],
                properties: {
                  order_id: { type: 'string' },
                  amount: { type: 'number', minimum: 0 },
                },
              },
            },
          },
          response: {
            200: {
              type: 'object',
              properties: {
                received: { type: 'boolean' },
                event_id: { type: 'string' },
                order_id: { type: 'string' },
                payment_status: { type: 'string' },
              },
            },
          },
        },
      },
      async (request) => {
        const rawReq = request as RawBodyRequest;
        if (!rawReq.rawBody) {
          throw new AppError(400, 'MISSING_RAW_BODY', 'Raw request body is required');
        }

        const sigHeader = request.headers['x-signature'];
        const headerValue = typeof sigHeader === 'string' ? sigHeader : undefined;

        verifyWebhookSignature({
          headerValue,
          rawBody: rawReq.rawBody,
          secret: env.PAYMENT_WEBHOOK_SECRET,
          toleranceSeconds: env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
        });

        const payload = paymentWebhookSchema.parse(request.body);
        return processPaymentWebhook(db, payload);
      },
    );
  });
}
