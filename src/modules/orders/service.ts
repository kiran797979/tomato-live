import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Database } from '../../infrastructure/db.js';
import { AppError } from '../../shared/errors.js';
import type { AuthTokenPayload } from '../auth/jwt.js';
import { noopTrackingPublisher, type TrackingPublisher } from '../tracking/publisher.js';
import {
  type CreateOrderInput,
  type OrderItemInput,
  type OrderStatus,
  type PaymentStatus,
  type UpdateOrderStatusInput,
  computeItemsTotalMinor,
  fromMinorUnits,
  hashOrderPayload,
  toMinorUnits,
} from './schemas.js';

interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  total: string | number;
  items: OrderItemInput[];
  delivery_lat: number;
  delivery_lng: number;
  idempotency_key: string;
  request_hash: string;
  payment_status: PaymentStatus;
  confirmed_rider_id: string | null;
  delay_reason: string | null;
  estimated_arrival_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface OrderDto {
  id: string;
  status: OrderStatus;
  total: number;
  payment_status: PaymentStatus;
  customer_id: string;
  restaurant_id: string;
  items: OrderItemInput[];
  delivery_location: {
    lat: number;
    lng: number;
  };
  confirmed_rider_id: string | null;
  created_at: string;
  updated_at: string;
}

function toOrderDto(row: OrderRow): OrderDto {
  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    items: Array.isArray(row.items) ? row.items : [],
    delivery_location: {
      lat: row.delivery_lat,
      lng: row.delivery_lng,
    },
    confirmed_rider_id: row.confirmed_rider_id,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

const LEGAL_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function assertCanViewOrder(order: OrderRow, actor: AuthTokenPayload): void {
  if (actor.role === 'admin') return;
  if (actor.role === 'customer' && order.customer_id === actor.sub) return;
  if (actor.role === 'restaurant' && order.restaurant_id === actor.sub) return;
  if (actor.role === 'rider' && order.confirmed_rider_id === actor.sub) return;

  throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this order');
}

function assertCanTransitionOrder(
  order: OrderRow,
  targetStatus: UpdateOrderStatusInput['status'],
  actor: AuthTokenPayload,
): void {
  if (actor.role === 'admin') return;

  switch (targetStatus) {
    case 'ACCEPTED':
    case 'READY':
      if (actor.role === 'restaurant' && order.restaurant_id === actor.sub) return;
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the owning restaurant may transition an order to ${targetStatus}`,
      );

    case 'PICKED_UP':
    case 'DELIVERED':
      if (actor.role === 'rider' && order.confirmed_rider_id === actor.sub) return;
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the assigned rider may transition an order to ${targetStatus}`,
      );

    case 'CANCELLED':
      if (
        (actor.role === 'customer' && order.customer_id === actor.sub) ||
        (actor.role === 'restaurant' && order.restaurant_id === actor.sub)
      ) {
        return;
      }
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only the owning customer, restaurant, or admin may cancel this order',
      );
  }
}

async function insertAuditEvent(
  client: PoolClient,
  entityId: string,
  eventType: string,
  actorId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (entity_type, entity_id, event_type, actor_id, payload)
     VALUES ('order', $1, $2, $3, $4::jsonb)`,
    [entityId, eventType, actorId, JSON.stringify(payload)],
  );
}

export async function createOrder(
  db: Database,
  customerId: string,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ order: OrderDto; created: boolean }> {
  const computedMinor = computeItemsTotalMinor(input.items);

  if (input.total !== undefined && toMinorUnits(input.total) !== computedMinor) {
    throw new AppError(
      400,
      'TOTAL_MISMATCH',
      'Provided order total does not match the sum of item prices and quantities',
    );
  }

  const totalDecimal = fromMinorUnits(computedMinor);
  const requestHash = hashOrderPayload(input, computedMinor);
  const orderId = `ord_${crypto.randomUUID()}`;

  return db.withTransaction(async (client) => {
    let inserted: OrderRow | undefined;

    try {
      const insertResult = await client.query<OrderRow>(
        `INSERT INTO orders (
           id, customer_id, restaurant_id, status, total, items,
           delivery_lat, delivery_lng, idempotency_key, request_hash, payment_status
         )
         VALUES ($1, $2, $3, 'PLACED', $4, $5::jsonb, $6, $7, $8, $9, 'PENDING')
         ON CONFLICT (customer_id, idempotency_key) DO NOTHING
         RETURNING *`,
        [
          orderId,
          customerId,
          input.restaurant_id,
          totalDecimal,
          JSON.stringify(input.items),
          input.delivery_location.lat,
          input.delivery_location.lng,
          idempotencyKey,
          requestHash,
        ],
      );
      inserted = insertResult.rows[0];
    } catch (err: unknown) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23503' && pgErr.constraint === 'orders_restaurant_id_fkey') {
        throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Referenced restaurant does not exist');
      }
      throw err;
    }

    if (inserted) {
      await insertAuditEvent(client, inserted.id, 'ORDER_PLACED', customerId, {
        restaurant_id: inserted.restaurant_id,
        total: Number(inserted.total),
      });
      return { order: toOrderDto(inserted), created: true };
    }

    const existingResult = await client.query<OrderRow>(
      `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
      [customerId, idempotencyKey],
    );

    const existing = existingResult.rows[0];
    if (!existing) {
      throw new AppError(500, 'IDEMPOTENCY_LOOKUP_FAILED', 'Failed to resolve idempotent order');
    }

    if (existing.request_hash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used with a different order payload',
      );
    }

    return { order: toOrderDto(existing), created: false };
  });
}

export async function getOrderById(
  db: Database,
  orderId: string,
  actor: AuthTokenPayload,
): Promise<OrderDto> {
  const result = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const order = result.rows[0];

  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  assertCanViewOrder(order, actor);
  return toOrderDto(order);
}

export async function transitionOrderStatus(
  db: Database,
  orderId: string,
  actor: AuthTokenPayload,
  input: UpdateOrderStatusInput,
  publisher: TrackingPublisher = noopTrackingPublisher,
): Promise<OrderDto> {
  const targetStatus = input.status;

  const { dto, changed } = await db.withTransaction(async (client) => {
    // Lock order row first; all other locks (offers, riders) follow this order.
    const orderResult = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId],
    );
    const order = orderResult.rows[0];

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    assertCanTransitionOrder(order, targetStatus, actor);

    // Idempotent repeat of current state: no duplicate events or jobs.
    if (order.status === targetStatus) {
      return { dto: toOrderDto(order), changed: false };
    }

    const allowedNext = LEGAL_TRANSITIONS[order.status];
    if (!allowedNext.includes(targetStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot transition order from ${order.status} to ${targetStatus}`,
      );
    }

    if (targetStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
      throw new AppError(
        409,
        'PAYMENT_NOT_CONFIRMED',
        'Order cannot be accepted before payment confirmation succeeds',
      );
    }

    const timestampColumn =
      targetStatus === 'ACCEPTED'
        ? 'accepted_at'
        : targetStatus === 'READY'
          ? 'ready_at'
          : targetStatus === 'PICKED_UP'
            ? 'picked_up_at'
            : targetStatus === 'DELIVERED'
              ? 'delivered_at'
              : 'cancelled_at';

    const updatedResult = await client.query<OrderRow>(
      `UPDATE orders
       SET status = $2,
           ${timestampColumn} = NOW(),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [orderId, targetStatus],
    );
    const updated = updatedResult.rows[0];

    if (targetStatus === 'READY') {
      const jobId = `job_${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO dispatch_jobs (id, order_id, job_type, status)
         VALUES ($1, $2, 'DISPATCH_ORDER', 'PENDING')
         ON CONFLICT (order_id) WHERE status IN ('PENDING', 'PROCESSING') DO NOTHING`,
        [jobId, orderId],
      );
    }

    if (targetStatus === 'DELIVERED' && order.confirmed_rider_id) {
      await client.query(
        `UPDATE riders
         SET active_capacity = GREATEST(active_capacity - 1, 0),
             updated_at = NOW()
         WHERE id = $1`,
        [order.confirmed_rider_id],
      );
    }

    if (targetStatus === 'CANCELLED') {
      // Cancel any pending offer and release its reserved capacity atomically.
      const cancelledOffers = await client.query<{ rider_id: string }>(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED',
             responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'
         RETURNING rider_id`,
        [orderId],
      );

      for (const offer of cancelledOffers.rows) {
        await client.query(
          `UPDATE riders
           SET reserved_capacity = GREATEST(reserved_capacity - 1, 0),
               updated_at = NOW()
           WHERE id = $1`,
          [offer.rider_id],
        );
      }

      if (order.confirmed_rider_id) {
        await client.query(
          `UPDATE riders
           SET active_capacity = GREATEST(active_capacity - 1, 0),
               updated_at = NOW()
           WHERE id = $1`,
          [order.confirmed_rider_id],
        );
      }

      await client.query(
        `UPDATE dispatch_jobs
         SET status = 'DEAD',
             last_error = 'Order cancelled',
             updated_at = NOW()
         WHERE order_id = $1 AND status IN ('PENDING', 'PROCESSING')`,
        [orderId],
      );
    }

    await insertAuditEvent(client, orderId, `ORDER_${targetStatus}`, actor.sub, {
      from: order.status,
      to: targetStatus,
      reason: input.reason ?? null,
    });

    return { dto: toOrderDto(updated), changed: true };
  });

  if (changed) {
    await publisher
      .publishOrderUpdate({
        order_id: dto.id,
        status: dto.status,
        confirmed_rider_id: dto.confirmed_rider_id,
        timestamp: dto.updated_at,
      })
      .catch(() => undefined);
  }

  return dto;
}
