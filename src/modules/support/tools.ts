import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { AppError } from '../../shared/errors.js';
import type { AuthTokenPayload } from '../auth/jwt.js';
import { getLatestRiderLocation, isRiderOnline } from '../riders/location_service.js';
import { calculateEtaSeconds } from '../tracking/eta.js';
import type { DelayReason, SupportToolName } from './schemas.js';

export interface AuthorizedOrderContext {
  orderId: string;
  customerId: string;
  restaurantId: string;
  status: string;
  paymentStatus: string;
  confirmedRiderId: string | null;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  createdAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
}

export interface DispatchStatusData {
  has_pending_offer: boolean;
  expired_offers_count: number;
  active_job_status: string | null;
  last_job_error: string | null;
}

export interface RiderLocationData {
  assigned: boolean;
  rider_id: string | null;
  online: boolean;
  lat: number | null;
  lng: number | null;
  updated_at_ms: number | null;
}

const toolArgsSchema = z
  .object({
    order_id: z.string().min(1).max(128).optional(),
  })
  .strict();

export const ALLOWED_SUPPORT_TOOLS: readonly SupportToolName[] = [
  'get_order_status',
  'get_dispatch_status',
  'get_rider_location',
  'get_order_eta',
  'classify_delay_reason',
] as const;

export const OPENROUTER_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'get_order_status',
      description: 'Get the current order status, payment status, and assigned rider status.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_dispatch_status',
      description: 'Get dispatch queue status, pending offers, and expired offer count for the order.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_rider_location',
      description: 'Get the assigned rider latest coordinates and online presence status.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_order_eta',
      description: 'Calculate the estimated time of arrival in seconds for the order.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'classify_delay_reason',
      description: 'Classify the operational reason why the order is waiting or delayed.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
  },
] as const;

export async function loadAuthorizedOrderContext(
  db: Database,
  orderId: string,
  actor: AuthTokenPayload,
): Promise<AuthorizedOrderContext> {
  const res = await db.query<{
    id: string;
    customer_id: string;
    restaurant_id: string;
    status: string;
    payment_status: string;
    confirmed_rider_id: string | null;
    delivery_lat: number;
    delivery_lng: number;
    restaurant_lat: number;
    restaurant_lng: number;
    created_at: Date;
    accepted_at: Date | null;
    ready_at: Date | null;
    picked_up_at: Date | null;
    delivered_at: Date | null;
    cancelled_at: Date | null;
  }>(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.status, o.payment_status,
            o.confirmed_rider_id, o.delivery_lat, o.delivery_lng,
            o.created_at, o.accepted_at, o.ready_at, o.picked_up_at, o.delivered_at, o.cancelled_at,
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
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this order');
  }

  return {
    orderId: row.id,
    customerId: row.customer_id,
    restaurantId: row.restaurant_id,
    status: row.status,
    paymentStatus: row.payment_status,
    confirmedRiderId: row.confirmed_rider_id,
    restaurantLat: row.restaurant_lat,
    restaurantLng: row.restaurant_lng,
    deliveryLat: row.delivery_lat,
    deliveryLng: row.delivery_lng,
    createdAt: new Date(row.created_at).toISOString(),
    acceptedAt: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
    readyAt: row.ready_at ? new Date(row.ready_at).toISOString() : null,
    pickedUpAt: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
  };
}

export async function fetchDispatchStatus(
  db: Database,
  orderId: string,
): Promise<DispatchStatusData> {
  const res = await db.query<{
    has_pending_offer: boolean;
    expired_offers_count: string;
    active_job_status: string | null;
    last_job_error: string | null;
  }>(
    `SELECT
       EXISTS(SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING') AS has_pending_offer,
       (SELECT COUNT(*) FROM dispatch_offers WHERE order_id = $1 AND status = 'EXPIRED') AS expired_offers_count,
       (SELECT status FROM dispatch_jobs WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1) AS active_job_status,
       (SELECT last_error FROM dispatch_jobs WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1) AS last_job_error`,
    [orderId],
  );
  const row = res.rows[0];
  return {
    has_pending_offer: row.has_pending_offer,
    expired_offers_count: Number(row.expired_offers_count),
    active_job_status: row.active_job_status,
    last_job_error: row.last_job_error,
  };
}

export async function fetchRiderLocationData(
  redis: RedisClientWrapper,
  env: Env,
  riderId: string | null,
): Promise<RiderLocationData> {
  if (!riderId) {
    return {
      assigned: false,
      rider_id: null,
      online: false,
      lat: null,
      lng: null,
      updated_at_ms: null,
    };
  }

  const [loc, online] = await Promise.all([
    getLatestRiderLocation(redis.client, riderId),
    isRiderOnline(redis.client, riderId, env.RIDER_STALE_AFTER_SECONDS * 1000),
  ]);

  if (!loc) {
    return {
      assigned: true,
      rider_id: riderId,
      online: false,
      lat: null,
      lng: null,
      updated_at_ms: null,
    };
  }

  return {
    assigned: true,
    rider_id: riderId,
    online,
    lat: loc.lat,
    lng: loc.lng,
    updated_at_ms: loc.updated_at_ms,
  };
}

export function classifyDelayReasonFromFacts(
  order: AuthorizedOrderContext,
  dispatch: DispatchStatusData,
  riderLoc: RiderLocationData,
): DelayReason {
  if (order.status === 'DELIVERED') return 'DELIVERED';
  if (order.status === 'CANCELLED') return 'CANCELLED';

  if (order.status === 'PLACED' && order.paymentStatus !== 'SUCCEEDED') {
    return 'PAYMENT_PENDING';
  }

  if (order.status === 'ACCEPTED') {
    return 'RESTAURANT_PREPARATION';
  }

  if (order.confirmedRiderId !== null) {
    if (!riderLoc.online) {
      return 'RIDER_OFFLINE';
    }
    return 'DELIVERY_IN_PROGRESS';
  }

  if (order.status === 'READY') {
    if (
      dispatch.last_job_error &&
      dispatch.last_job_error.toLowerCase().includes('no eligible riders')
    ) {
      return 'NO_RIDER_AVAILABLE';
    }
    if (dispatch.expired_offers_count > 0 && !dispatch.has_pending_offer) {
      return 'OFFER_TIMEOUT';
    }
    return 'WAITING_FOR_RIDER';
  }

  return 'UNKNOWN';
}

export function computeOrderEtaFromFacts(
  env: Env,
  order: AuthorizedOrderContext,
  riderLoc: RiderLocationData,
): number | null {
  const rider =
    riderLoc.assigned && riderLoc.lat !== null && riderLoc.lng !== null
      ? { lat: riderLoc.lat, lng: riderLoc.lng, online: riderLoc.online }
      : null;

  return calculateEtaSeconds({
    status: order.status,
    rider,
    restaurant: { lat: order.restaurantLat, lng: order.restaurantLng },
    delivery: { lat: order.deliveryLat, lng: order.deliveryLng },
    averageSpeedKmh: env.ETA_AVERAGE_SPEED_KMH,
    circuityFactor: env.ETA_CIRCUITY_FACTOR,
  });
}

export function validateToolCall(
  toolName: string,
  rawArgsJson: string,
  authorizedOrderId: string,
): { valid: true; toolName: SupportToolName } | { valid: false; reason: string } {
  if (!ALLOWED_SUPPORT_TOOLS.includes(toolName as SupportToolName)) {
    return { valid: false, reason: `Unknown tool requested: ${toolName}` };
  }

  let parsedRaw: unknown = {};
  if (rawArgsJson && rawArgsJson.trim() !== '') {
    try {
      parsedRaw = JSON.parse(rawArgsJson);
    } catch {
      return { valid: false, reason: 'Malformed JSON tool arguments' };
    }
  }

  const parsed = toolArgsSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    return { valid: false, reason: 'Invalid tool arguments schema' };
  }

  if (parsed.data.order_id && parsed.data.order_id !== authorizedOrderId) {
    return {
      valid: false,
      reason: 'Tool argument order_id does not match authorized order',
    };
  }

  return { valid: true, toolName: toolName as SupportToolName };
}
