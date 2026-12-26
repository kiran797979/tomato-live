import crypto from 'node:crypto';
import type { Database } from '../../infrastructure/db.js';
import { AppError } from '../../shared/errors.js';
import type { NearbyRiderCandidate } from '../riders/location_service.js';
import { noopTrackingPublisher, type TrackingPublisher } from '../tracking/publisher.js';
import { evaluateRouteBatch, type RouteOrderInput } from './batching.js';

export interface DispatchJobRow {
  id: string;
  order_id: string;
  job_type: 'DISPATCH_ORDER' | 'REDISPATCH_ORDER';
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'DEAD';
  attempts: number;
  max_attempts: number;
  run_at: Date;
  locked_until: Date | null;
  locked_by: string | null;
  last_error: string | null;
}

export interface RiderOfferSummary {
  offer_id: string;
  order_id: string;
}

export interface AcceptOfferResult {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: 'ACCEPTED';
}

export interface OrderPickupInfo {
  id: string;
  status: string;
  confirmed_rider_id: string | null;
  restaurant_lat: number;
  restaurant_lng: number;
}

/**
 * Claims up to `batchSize` dispatch jobs using SELECT FOR UPDATE SKIP LOCKED
 * with a recoverable lease and unique fencing token.
 */
export async function claimDispatchJobs(
  db: Database,
  workerId: string,
  batchSize: number,
  leaseSeconds: number,
): Promise<{ leaseToken: string; jobs: DispatchJobRow[] }> {
  const leaseToken = `${workerId}:${crypto.randomUUID()}`;

  const result = await db.query<DispatchJobRow>(
    `WITH claimable AS (
       SELECT id
       FROM dispatch_jobs
       WHERE (
         (status = 'PENDING' AND run_at <= clock_timestamp())
         OR
         (status = 'PROCESSING' AND locked_until <= clock_timestamp())
       )
       ORDER BY run_at ASC, created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     UPDATE dispatch_jobs j
     SET status = 'PROCESSING',
         locked_by = $2,
         locked_until = clock_timestamp() + ($3 * INTERVAL '1 second'),
         attempts = j.attempts + 1,
         updated_at = clock_timestamp()
     FROM claimable
     WHERE j.id = claimable.id
     RETURNING j.*`,
    [batchSize, leaseToken, leaseSeconds],
  );

  return { leaseToken, jobs: result.rows };
}

export async function getOrderPickupInfo(
  db: Database,
  orderId: string,
): Promise<OrderPickupInfo | null> {
  const res = await db.query<OrderPickupInfo>(
    `SELECT o.id, o.status, o.confirmed_rider_id,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );
  return res.rows[0] ?? null;
}

export async function getPreviouslyExpiredRiderIds(
  db: Database,
  orderId: string,
): Promise<Set<string>> {
  const res = await db.query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id
     FROM dispatch_offers
     WHERE order_id = $1 AND status IN ('EXPIRED', 'REJECTED')`,
    [orderId],
  );
  return new Set(res.rows.map((r) => r.rider_id));
}

export type CreateOfferOutcome =
  | { status: 'OFFER_CREATED'; offerId: string; riderId: string }
  | { status: 'NO_ELIGIBLE_RIDERS' }
  | { status: 'ORDER_NOT_DISPATCHABLE' }
  | { status: 'STALE_LEASE' };

/**
 * Selects the nearest eligible rider from `candidates` and atomically reserves
 * 1 capacity slot, creates a 30s pending offer, and completes the fenced job.
 * Lock order: orders -> dispatch_offers -> riders -> dispatch_jobs.
 */
export async function createDispatchOfferForOrder(
  db: Database,
  params: {
    orderId: string;
    jobId: string;
    leaseToken: string;
    candidates: NearbyRiderCandidate[];
    previouslyExpiredRiderIds: Set<string>;
    offerTtlSeconds: number;
    batchPolicy?: {
      enabled: boolean;
      maxBatchSize: number;
      maxDetourPercent: number;
      maxExtraMeters: number;
    };
    surgeInfo?: {
      radiusUsedMeters: number;
      baseRadiusMeters: number;
      zoneId: string;
    };
  },
): Promise<CreateOfferOutcome> {
  const {
    orderId,
    jobId,
    leaseToken,
    candidates,
    previouslyExpiredRiderIds,
    offerTtlSeconds,
    batchPolicy,
    surgeInfo,
  } = params;

  // Prefer riders who have not already expired on this order; fall back only if none remain.
  const orderedCandidates = [
    ...candidates.filter((c) => !previouslyExpiredRiderIds.has(c.rider_id)),
    ...candidates.filter((c) => previouslyExpiredRiderIds.has(c.rider_id)),
  ];

  return db.withTransaction(async (client) => {
    // 1. Lock order
    const orderRes = await client.query<{
      id: string;
      status: string;
      confirmed_rider_id: string | null;
    }>('SELECT id, status, confirmed_rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const order = orderRes.rows[0];

    if (!order || order.status !== 'READY' || order.confirmed_rider_id !== null) {
      // Reconcile job if order is no longer dispatchable and we still hold the lease.
      await client.query(
        `UPDATE dispatch_jobs
         SET status = 'COMPLETED', locked_by = NULL, locked_until = NULL, updated_at = clock_timestamp()
         WHERE id = $1 AND status = 'PROCESSING' AND locked_by = $2`,
        [jobId, leaseToken],
      );
      return { status: 'ORDER_NOT_DISPATCHABLE' };
    }

    // 2. Check existing pending offer
    const pendingRes = await client.query<{ id: string }>(
      `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' FOR UPDATE`,
      [orderId],
    );
    if (pendingRes.rows.length > 0) {
      await client.query(
        `UPDATE dispatch_jobs
         SET status = 'COMPLETED', locked_by = NULL, locked_until = NULL, updated_at = clock_timestamp()
         WHERE id = $1 AND status = 'PROCESSING' AND locked_by = $2`,
        [jobId, leaseToken],
      );
      return { status: 'ORDER_NOT_DISPATCHABLE' };
    }

    // 3. Find first candidate with available capacity in PostgreSQL in a single query.
    // Use SKIP LOCKED first to avoid serializing on a temporarily locked rider when others are free;
    // fall back to waiting on locks only if SKIP LOCKED finds no unlocked candidate.
    let selectedRiderId: string | null = null;
    if (orderedCandidates.length > 0) {
      const candidateIds = orderedCandidates.map((c) => c.rider_id);
      const skipLockedRes = await client.query<{ id: string }>(
        `SELECT r.id
         FROM UNNEST($1::text[]) WITH ORDINALITY AS c(id, ord)
         JOIN riders r ON r.id = c.id
         WHERE r.is_available = TRUE
           AND r.reserved_capacity + r.active_capacity < r.capacity
         ORDER BY c.ord ASC
         LIMIT 1
         FOR UPDATE OF r SKIP LOCKED`,
        [candidateIds],
      );

      if (skipLockedRes.rows[0]) {
        selectedRiderId = skipLockedRes.rows[0].id;
      } else {
        const lockedRes = await client.query<{ id: string }>(
          `SELECT r.id
           FROM UNNEST($1::text[]) WITH ORDINALITY AS c(id, ord)
           JOIN riders r ON r.id = c.id
           WHERE r.is_available = TRUE
             AND r.reserved_capacity + r.active_capacity < r.capacity
           ORDER BY c.ord ASC
           LIMIT 1
           FOR UPDATE OF r`,
          [candidateIds],
        );
        selectedRiderId = lockedRes.rows[0]?.id ?? null;
      }
    }

    // 4. Verify fencing token on dispatch_jobs before mutating capacity/offers
    const jobRes = await client.query<{ status: string; locked_by: string | null }>(
      `SELECT status, locked_by FROM dispatch_jobs WHERE id = $1 FOR UPDATE`,
      [jobId],
    );
    const job = jobRes.rows[0];
    if (!job || job.status !== 'PROCESSING' || job.locked_by !== leaseToken) {
      return { status: 'STALE_LEASE' };
    }

    if (!selectedRiderId) {
      return { status: 'NO_ELIGIBLE_RIDERS' };
    }

    // 5. Reserve 1 capacity slot, create pending offer (DB time + TTL), complete job, audit
    await client.query(
      `UPDATE riders
       SET reserved_capacity = reserved_capacity + 1,
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [selectedRiderId],
    );

    const offerId = `off_${crypto.randomUUID()}`;
    await client.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', clock_timestamp() + ($4 * INTERVAL '1 second'))`,
      [offerId, orderId, selectedRiderId, offerTtlSeconds],
    );

    await client.query(
      `UPDATE dispatch_jobs
       SET status = 'COMPLETED',
           locked_by = NULL,
           locked_until = NULL,
           last_error = NULL,
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [jobId],
    );

    await client.query(
      `INSERT INTO audit_events (entity_type, entity_id, event_type, actor_id, payload)
       VALUES ('order', $1, 'DISPATCH_OFFER_CREATED', 'dispatch_worker', $2::jsonb)`,
      [orderId, JSON.stringify({ offer_id: offerId, rider_id: selectedRiderId })],
    );

    if (surgeInfo && surgeInfo.radiusUsedMeters > surgeInfo.baseRadiusMeters) {
      await client.query(
        `INSERT INTO audit_events (entity_type, entity_id, event_type, actor_id, payload)
         VALUES ('order', $1, 'SURGE_DISPATCH_APPLIED', 'dispatch_worker', $2::jsonb)`,
        [
          orderId,
          JSON.stringify({
            zone_id: surgeInfo.zoneId,
            base_radius_meters: surgeInfo.baseRadiusMeters,
            used_radius_meters: surgeInfo.radiusUsedMeters,
          }),
        ],
      );
    }

    if (batchPolicy?.enabled) {
      // Check if this rider already has another active/pending order to record compatible batch metrics.
      const existingRes = await client.query<{
        id: string;
        status: string;
        restaurant_lat: number;
        restaurant_lng: number;
        delivery_lat: number;
        delivery_lng: number;
      }>(
        `SELECT DISTINCT o.id, o.status,
                r.lat AS restaurant_lat, r.lng AS restaurant_lng,
                o.delivery_lat, o.delivery_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         LEFT JOIN dispatch_offers f ON f.order_id = o.id AND f.status = 'PENDING' AND f.id <> $2
         WHERE (o.confirmed_rider_id = $1 AND o.status NOT IN ('DELIVERED', 'CANCELLED'))
            OR f.rider_id = $1`,
        [selectedRiderId, offerId],
      );

      if (existingRes.rows.length > 0 && existingRes.rows.length < batchPolicy.maxBatchSize) {
        const curOrdRes = await client.query<{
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
           WHERE o.id = $1`,
          [orderId],
        );
        const candidateMeta = candidates.find((c) => c.rider_id === selectedRiderId);
        const curOrd = curOrdRes.rows[0];
        if (curOrd && candidateMeta) {
          const ordersToEval: RouteOrderInput[] = [
            ...existingRes.rows.map((row) => ({
              order_id: row.id,
              status: row.status,
              pickup: { lat: row.restaurant_lat, lng: row.restaurant_lng },
              delivery: { lat: row.delivery_lat, lng: row.delivery_lng },
            })),
            {
              order_id: curOrd.id,
              status: curOrd.status,
              pickup: { lat: curOrd.restaurant_lat, lng: curOrd.restaurant_lng },
              delivery: { lat: curOrd.delivery_lat, lng: curOrd.delivery_lng },
            },
          ];

          const batchEval = evaluateRouteBatch(
            { lat: candidateMeta.lat, lng: candidateMeta.lng },
            ordersToEval,
            batchPolicy,
          );

          if (batchEval.compatible) {
            await client.query(
              `INSERT INTO audit_events (entity_type, entity_id, event_type, actor_id, payload)
               VALUES ('order', $1, 'ROUTE_BATCH_CREATED', 'dispatch_worker', $2::jsonb)`,
              [
                orderId,
                JSON.stringify({
                  rider_id: selectedRiderId,
                  batched_order_ids: ordersToEval.map((o) => o.order_id),
                  detour_percent: batchEval.detour_percent,
                  extra_distance_meters: batchEval.extra_distance_meters,
                }),
              ],
            );
          }
        }
      }
    }

    return { status: 'OFFER_CREATED', offerId, riderId: selectedRiderId };
  });
}

/**
 * Reschedules a fenced job with bounded backoff when no riders are available or Redis errors.
 */
export async function rescheduleDispatchJob(
  db: Database,
  jobId: string,
  leaseToken: string,
  backoffSeconds: number,
  reason: string,
): Promise<boolean> {
  const res = await db.query(
    `UPDATE dispatch_jobs
     SET status = 'PENDING',
         run_at = clock_timestamp() + ($3 * INTERVAL '1 second'),
         locked_by = NULL,
         locked_until = NULL,
         last_error = $4,
         updated_at = clock_timestamp()
     WHERE id = $1 AND status = 'PROCESSING' AND locked_by = $2`,
    [jobId, leaseToken, backoffSeconds, reason],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Returns only pending, unexpired offers belonging to the rider.
 */
export async function getPendingRiderOffers(
  db: Database,
  riderId: string,
): Promise<RiderOfferSummary[]> {
  const res = await db.query<RiderOfferSummary>(
    `SELECT id AS offer_id, order_id
     FROM dispatch_offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > clock_timestamp()
     ORDER BY created_at ASC`,
    [riderId],
  );
  return res.rows;
}

/**
 * Atomically accepts a dispatch offer within a single PostgreSQL transaction.
 * Lock order: orders -> dispatch_offers -> riders -> dispatch_jobs.
 */
export async function acceptDispatchOffer(
  db: Database,
  offerId: string,
  riderId: string,
  publisher: TrackingPublisher = noopTrackingPublisher,
): Promise<AcceptOfferResult> {
  const { result, newlyAccepted, orderStatus } = await db.withTransaction(async (client) => {
    const lookup = await client.query<{ order_id: string; rider_id: string }>(
      'SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1',
      [offerId],
    );
    const meta = lookup.rows[0];
    if (!meta) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found');
    }
    if (meta.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }

    // 1. Lock order
    const orderRes = await client.query<{
      id: string;
      status: string;
      confirmed_rider_id: string | null;
    }>('SELECT id, status, confirmed_rider_id FROM orders WHERE id = $1 FOR UPDATE', [
      meta.order_id,
    ]);
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    // 2. Lock offer and read actual DB clock_timestamp()
    const offerRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
      status: string;
      expires_at: Date;
      db_now: Date;
    }>(
      `SELECT id, order_id, rider_id, status, expires_at, clock_timestamp() AS db_now
       FROM dispatch_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId],
    );
    const offer = offerRes.rows[0];

    // Idempotent repeat acceptance for the same rider/order
    if (
      offer.status === 'ACCEPTED' &&
      offer.rider_id === riderId &&
      order.confirmed_rider_id === riderId
    ) {
      return {
        result: {
          offer_id: offer.id,
          order_id: order.id,
          rider_id: riderId,
          status: 'ACCEPTED' as const,
        },
        newlyAccepted: false,
        orderStatus: order.status,
      };
    }

    if (order.status === 'CANCELLED') {
      throw new AppError(409, 'ORDER_CANCELLED', 'Order has been cancelled');
    }

    if (offer.status === 'EXPIRED') {
      throw new AppError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired');
    }

    if (offer.status === 'CANCELLED') {
      throw new AppError(409, 'OFFER_CANCELLED', 'Dispatch offer was cancelled');
    }

    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is in status ${offer.status}`);
    }

    if (new Date(offer.expires_at).getTime() <= new Date(offer.db_now).getTime()) {
      throw new AppError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired');
    }

    if (order.status !== 'READY' || order.confirmed_rider_id !== null) {
      throw new AppError(409, 'ORDER_NOT_ASSIGNABLE', 'Order is no longer available for assignment');
    }

    // 3. Lock rider and verify reserved capacity exists
    const riderRes = await client.query<{
      id: string;
      capacity: number;
      reserved_capacity: number;
      active_capacity: number;
    }>(
      'SELECT id, capacity, reserved_capacity, active_capacity FROM riders WHERE id = $1 FOR UPDATE',
      [riderId],
    );
    const rider = riderRes.rows[0];
    if (!rider || rider.reserved_capacity < 1) {
      throw new AppError(409, 'RESERVATION_MISSING', 'Rider capacity reservation is missing');
    }

    // 4. Atomic state & capacity transfer
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED',
           responded_at = clock_timestamp()
       WHERE id = $1`,
      [offerId],
    );

    await client.query(
      `UPDATE riders
       SET reserved_capacity = reserved_capacity - 1,
           active_capacity = active_capacity + 1,
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [riderId],
    );

    const assignmentId = `asg_${crypto.randomUUID()}`;
    await client.query(
      `INSERT INTO order_assignments (id, order_id, rider_id, offer_id)
       VALUES ($1, $2, $3, $4)`,
      [assignmentId, order.id, riderId, offerId],
    );

    await client.query(
      `UPDATE orders
       SET confirmed_rider_id = $2,
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [order.id, riderId],
    );

    await client.query(
      `UPDATE dispatch_jobs
       SET status = 'COMPLETED',
           locked_by = NULL,
           locked_until = NULL,
           updated_at = clock_timestamp()
       WHERE order_id = $1 AND status IN ('PENDING', 'PROCESSING')`,
      [order.id],
    );

    await client.query(
      `INSERT INTO audit_events (entity_type, entity_id, event_type, actor_id, payload)
       VALUES ('order', $1, 'ORDER_ASSIGNED', $2, $3::jsonb)`,
      [order.id, riderId, JSON.stringify({ offer_id: offerId, assignment_id: assignmentId })],
    );

    return {
      result: {
        offer_id: offerId,
        order_id: order.id,
        rider_id: riderId,
        status: 'ACCEPTED' as const,
      },
      newlyAccepted: true,
      orderStatus: order.status,
    };
  });

  if (newlyAccepted) {
    await publisher
      .publishOrderUpdate({
        order_id: result.order_id,
        status: orderStatus,
        confirmed_rider_id: result.rider_id,
        timestamp: new Date().toISOString(),
      })
      .catch(() => undefined);
  }

  return result;
}

/**
 * Atomically expires overdue PENDING offers, releases reserved capacity,
 * and enqueues REDISPATCH_ORDER jobs for still-READY orders.
 */
export async function expireOverdueOffers(db: Database, limit = 50): Promise<number> {
  const candidates = await db.query<{ id: string; order_id: string }>(
    `SELECT id, order_id
     FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at <= clock_timestamp()
     ORDER BY expires_at ASC
     LIMIT $1`,
    [limit],
  );

  let expiredCount = 0;

  for (const candidate of candidates.rows) {
    const didExpire = await db.withTransaction(async (client) => {
      // Lock order -> offer -> rider -> dispatch_jobs
      const orderRes = await client.query<{
        id: string;
        status: string;
        confirmed_rider_id: string | null;
      }>('SELECT id, status, confirmed_rider_id FROM orders WHERE id = $1 FOR UPDATE', [
        candidate.order_id,
      ]);
      const order = orderRes.rows[0];

      const offerRes = await client.query<{
        id: string;
        rider_id: string;
        status: string;
        expires_at: Date;
        db_now: Date;
      }>(
        `SELECT id, rider_id, status, expires_at, clock_timestamp() AS db_now
         FROM dispatch_offers
         WHERE id = $1
         FOR UPDATE`,
        [candidate.id],
      );
      const offer = offerRes.rows[0];

      if (
        !offer ||
        offer.status !== 'PENDING' ||
        new Date(offer.expires_at).getTime() > new Date(offer.db_now).getTime()
      ) {
        return false;
      }

      await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED',
             responded_at = clock_timestamp()
         WHERE id = $1`,
        [offer.id],
      );

      await client.query(
        `UPDATE riders
         SET reserved_capacity = GREATEST(reserved_capacity - 1, 0),
             updated_at = clock_timestamp()
         WHERE id = $1`,
        [offer.rider_id],
      );

      if (order && order.status === 'READY' && order.confirmed_rider_id === null) {
        const jobId = `job_${crypto.randomUUID()}`;
        await client.query(
          `INSERT INTO dispatch_jobs (id, order_id, job_type, status)
           VALUES ($1, $2, 'REDISPATCH_ORDER', 'PENDING')
           ON CONFLICT (order_id) WHERE status IN ('PENDING', 'PROCESSING') DO NOTHING`,
          [jobId, order.id],
        );
      }

      await client.query(
        `INSERT INTO audit_events (entity_type, entity_id, event_type, actor_id, payload)
         VALUES ('order', $1, 'DISPATCH_OFFER_EXPIRED', 'dispatch_worker', $2::jsonb)`,
        [candidate.order_id, JSON.stringify({ offer_id: offer.id, rider_id: offer.rider_id })],
      );

      return true;
    });

    if (didExpire) {
      expiredCount++;
    }
  }

  return expiredCount;
}
