import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { getLatestRiderLocation } from '../riders/location_service.js';
import { type Coordinates, haversineDistanceMeters } from '../tracking/eta.js';

export interface RouteOrderInput {
  order_id: string;
  status: string;
  pickup: Coordinates;
  delivery: Coordinates;
}

export interface RouteStop {
  order_id: string;
  type: 'PICKUP' | 'DELIVERY';
  lat: number;
  lng: number;
}

export interface BatchEvaluationResult {
  compatible: boolean;
  sequence: RouteStop[];
  batched_distance_meters: number;
  unbatched_distance_meters: number;
  extra_distance_meters: number;
  detour_percent: number;
}

export interface RiderRoutePlan {
  rider_id: string;
  assigned_orders: Array<{ order_id: string; status: string }>;
  stops: RouteStop[];
  estimated_distance_meters: number;
  estimated_eta_seconds: number | null;
  batching_active: boolean;
}

function sequenceDistanceMeters(start: Coordinates, stops: RouteStop[]): number {
  let total = 0;
  let cur = start;
  for (const stop of stops) {
    total += haversineDistanceMeters(cur, { lat: stop.lat, lng: stop.lng });
    cur = { lat: stop.lat, lng: stop.lng };
  }
  return total;
}

function singleOrderDistance(start: Coordinates, order: RouteOrderInput): number {
  if (order.status === 'PICKED_UP') {
    return haversineDistanceMeters(start, order.delivery);
  }
  return (
    haversineDistanceMeters(start, order.pickup) +
    haversineDistanceMeters(order.pickup, order.delivery)
  );
}

/**
 * Generates all valid stop permutations where every order's PICKUP strictly precedes its DELIVERY.
 * Orders already in PICKED_UP status only require their DELIVERY stop.
 */
export function generateFeasibleSequences(orders: RouteOrderInput[]): RouteStop[][] {
  const results: RouteStop[][] = [];
  const state = orders.map((o) => ({
    order: o,
    picked: o.status === 'PICKED_UP',
    delivered: false,
  }));

  function backtrack(current: RouteStop[]): void {
    let done = true;
    for (let i = 0; i < state.length; i++) {
      const s = state[i];
      if (!s.delivered) {
        done = false;
        if (!s.picked) {
          s.picked = true;
          current.push({
            order_id: s.order.order_id,
            type: 'PICKUP',
            lat: s.order.pickup.lat,
            lng: s.order.pickup.lng,
          });
          backtrack(current);
          current.pop();
          s.picked = false;
        } else {
          s.delivered = true;
          current.push({
            order_id: s.order.order_id,
            type: 'DELIVERY',
            lat: s.order.delivery.lat,
            lng: s.order.delivery.lng,
          });
          backtrack(current);
          current.pop();
          s.delivered = false;
        }
      }
    }
    if (done) {
      results.push([...current]);
    }
  }

  backtrack([]);
  return results;
}

/**
 * Evaluates whether batching `orders` (up to 2) from `riderStart` satisfies
 * pickup-before-delivery precedence and configurable detour bounds.
 */
export function evaluateRouteBatch(
  riderStart: Coordinates,
  orders: RouteOrderInput[],
  policy: { maxBatchSize: number; maxDetourPercent: number; maxExtraMeters: number },
): BatchEvaluationResult {
  if (orders.length === 0 || orders.length > policy.maxBatchSize) {
    return {
      compatible: false,
      sequence: [],
      batched_distance_meters: 0,
      unbatched_distance_meters: 0,
      extra_distance_meters: 0,
      detour_percent: 0,
    };
  }

  const sequences = generateFeasibleSequences(orders);
  let bestSeq = sequences[0] ?? [];
  let bestDist = Infinity;

  for (const seq of sequences) {
    const dist = sequenceDistanceMeters(riderStart, seq);
    if (dist < bestDist) {
      bestDist = dist;
      bestSeq = seq;
    }
  }

  if (orders.length === 1) {
    return {
      compatible: true,
      sequence: bestSeq,
      batched_distance_meters: Math.round(bestDist),
      unbatched_distance_meters: Math.round(bestDist),
      extra_distance_meters: 0,
      detour_percent: 0,
    };
  }

  const sumIndividual = orders.reduce((acc, o) => acc + singleOrderDistance(riderStart, o), 0);
  // Batched route saves returning to origin vs. two separate trips; compare against max individual leg baseline + extra detour.
  const baseline = Math.max(
    sumIndividual * 0.5,
    ...orders.map((o) => singleOrderDistance(riderStart, o)),
  );
  const extraMeters = Math.max(0, bestDist - baseline);
  const detourPercent = baseline > 0 ? (extraMeters / baseline) * 100 : 0;

  const compatible =
    detourPercent <= policy.maxDetourPercent && extraMeters <= policy.maxExtraMeters;

  return {
    compatible,
    sequence: bestSeq,
    batched_distance_meters: Math.round(bestDist),
    unbatched_distance_meters: Math.round(sumIndividual),
    extra_distance_meters: Math.round(extraMeters),
    detour_percent: Number(detourPercent.toFixed(2)),
  };
}

export async function getRiderRoutePlan(
  db: Database,
  redis: RedisClientWrapper,
  env: Env,
  riderId: string,
): Promise<RiderRoutePlan> {
  const res = await db.query<{
    id: string;
    status: string;
    restaurant_lat: number;
    restaurant_lng: number;
    delivery_lat: number;
    delivery_lng: number;
  }>(
    `SELECT o.id, o.status,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng,
            o.delivery_lat, o.delivery_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.confirmed_rider_id = $1
       AND o.status NOT IN ('DELIVERED', 'CANCELLED')
     ORDER BY o.created_at ASC`,
    [riderId],
  );

  if (res.rows.length === 0) {
    return {
      rider_id: riderId,
      assigned_orders: [],
      stops: [],
      estimated_distance_meters: 0,
      estimated_eta_seconds: 0,
      batching_active: false,
    };
  }

  const loc = await getLatestRiderLocation(redis.client, riderId);
  const start: Coordinates = loc
    ? { lat: loc.lat, lng: loc.lng }
    : { lat: res.rows[0].restaurant_lat, lng: res.rows[0].restaurant_lng };

  const routeOrders: RouteOrderInput[] = res.rows.map((r) => ({
    order_id: r.id,
    status: r.status,
    pickup: { lat: r.restaurant_lat, lng: r.restaurant_lng },
    delivery: { lat: r.delivery_lat, lng: r.delivery_lng },
  }));

  const evalResult = evaluateRouteBatch(start, routeOrders, {
    maxBatchSize: env.BATCH_MAX_SIZE,
    maxDetourPercent: env.BATCH_MAX_DETOUR_PERCENT,
    maxExtraMeters: env.BATCH_MAX_EXTRA_METERS,
  });

  const speedMetersPerSec = (env.ETA_AVERAGE_SPEED_KMH * 1000) / 3600;
  const routeMeters = evalResult.batched_distance_meters * env.ETA_CIRCUITY_FACTOR;
  const etaSeconds =
    loc && speedMetersPerSec > 0 ? Math.max(1, Math.round(routeMeters / speedMetersPerSec)) : null;

  return {
    rider_id: riderId,
    assigned_orders: res.rows.map((r) => ({ order_id: r.id, status: r.status })),
    stops: evalResult.sequence,
    estimated_distance_meters: Math.round(routeMeters),
    estimated_eta_seconds: etaSeconds,
    batching_active: res.rows.length >= 2,
  };
}
