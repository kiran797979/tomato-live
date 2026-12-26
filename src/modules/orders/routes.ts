import type { FastifyInstance } from 'fastify';
import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { AppError } from '../../shared/errors.js';
import { createRateLimitPreHandler } from '../../shared/rate_limit.js';
import { createAuthPreHandler, requireRole } from '../auth/middleware.js';
import { noopTrackingPublisher, type TrackingPublisher } from '../tracking/publisher.js';
import { createOrderSchema, updateOrderStatusSchema } from './schemas.js';
import { createOrder, getOrderById, transitionOrderStatus } from './service.js';

const orderResponseSchema = {
  type: 'object',
  required: ['id', 'status', 'total'],
  properties: {
    id: { type: 'string' },
    status: {
      type: 'string',
      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
    },
    total: { type: 'number' },
    payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
    customer_id: { type: 'string' },
    restaurant_id: { type: 'string' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          name: { type: 'string' },
          quantity: { type: 'integer' },
          price: { type: 'number' },
        },
      },
    },
    delivery_location: {
      type: 'object',
      properties: {
        lat: { type: 'number' },
        lng: { type: 'number' },
      },
    },
    confirmed_rider_id: { type: ['string', 'null'] },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
};

export function registerOrderRoutes(
  app: FastifyInstance,
  env: Env,
  db: Database,
  publisher: TrackingPublisher = noopTrackingPublisher,
  redis?: RedisClientWrapper,
): void {
  const requireAuth = createAuthPreHandler(env);
  const requireCustomer = requireRole('customer');
  const orderRateLimit = redis
    ? createRateLimitPreHandler({
        env,
        redis: redis.client,
        bucket: 'orders_create',
        maxRequests: env.RATE_LIMIT_ORDERS_MAX,
      })
    : undefined;

  app.post(
    '/api/orders',
    {
      preHandler: orderRateLimit
        ? [requireAuth, requireCustomer, orderRateLimit]
        : [requireAuth, requireCustomer],
      schema: {
        tags: ['Orders'],
        summary: 'Create an order with customer-scoped Idempotency-Key',
        security: [{ bearerAuth: [] }],
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id', 'items', 'delivery_location'],
          properties: {
            restaurant_id: { type: 'string' },
            items: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['name', 'quantity', 'price'],
                properties: {
                  item_id: { type: 'string' },
                  name: { type: 'string' },
                  quantity: { type: 'integer', minimum: 1 },
                  price: { type: 'number', minimum: 0 },
                },
              },
            },
            total: { type: 'number', minimum: 0 },
            delivery_location: {
              type: 'object',
              required: ['lat', 'lng'],
              properties: {
                lat: { type: 'number', minimum: -90, maximum: 90 },
                lng: { type: 'number', minimum: -180, maximum: 180 },
              },
            },
          },
        },
        response: {
          200: orderResponseSchema,
          201: orderResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const rawKey = request.headers['idempotency-key'];
      const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';

      if (!idempotencyKey || idempotencyKey.length > 128) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required and must be between 1 and 128 characters',
        );
      }

      const input = createOrderSchema.parse(request.body);
      const { order, created } = await createOrder(db, request.actor!.sub, idempotencyKey, input);

      return reply.status(created ? 201 : 200).send(order);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/orders/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Orders'],
        summary: 'Get an order by ID',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
          },
        },
        response: {
          200: orderResponseSchema,
        },
      },
    },
    async (request) => {
      return getOrderById(db, request.params.id, request.actor!);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/orders/:id/status',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Orders'],
        summary: 'Transition an order to a new state',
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
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            reason: { type: 'string', maxLength: 500 },
          },
        },
        response: {
          200: orderResponseSchema,
        },
      },
    },
    async (request) => {
      const input = updateOrderStatusSchema.parse(request.body);
      return transitionOrderStatus(db, request.params.id, request.actor!, input, publisher);
    },
  );
}
