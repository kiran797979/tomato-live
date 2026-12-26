import crypto from 'node:crypto';
import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import {
  cleanupOfflineRiders,
  findNearbyOnlineRiders,
} from '../riders/location_service.js';
import {
  claimDispatchJobs,
  createDispatchOfferForOrder,
  type DispatchJobRow,
  expireOverdueOffers,
  getOrderPickupInfo,
  getPreviouslyExpiredRiderIds,
  rescheduleDispatchJob,
} from './service.js';
import { computeAdaptiveRadiusMeters, computeZoneId } from './surge.js';

export interface DispatchWorkerOptions {
  workerId?: string;
  batchSize?: number;
  concurrency?: number;
  pollIntervalMs?: number;
  onError?: (err: unknown, context: string) => void;
}

export class DispatchWorker {
  public readonly workerId: string;
  private readonly env: Env;
  private readonly db: Database;
  private readonly redis: RedisClientWrapper;
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly onError: (err: unknown, context: string) => void;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private activeCycle: Promise<void> | null = null;

  constructor(
    env: Env,
    db: Database,
    redis: RedisClientWrapper,
    options: DispatchWorkerOptions = {},
  ) {
    this.env = env;
    this.db = db;
    this.redis = redis;
    this.workerId = options.workerId ?? `worker_${crypto.randomUUID().slice(0, 8)}`;
    this.batchSize = options.batchSize ?? 10;
    this.concurrency = options.concurrency ?? 5;
    this.pollIntervalMs = options.pollIntervalMs ?? env.DISPATCH_POLL_INTERVAL_MS;
    this.onError =
      options.onError ??
      ((err, context) => {
        console.error(`[DispatchWorker:${this.workerId}] ${context}:`, err);
      });
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNextTick(0);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activeCycle) {
      await this.activeCycle;
    }
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      if (!this.running) return;
      let nextDelay = this.pollIntervalMs;
      this.activeCycle = this.runOnce()
        .then((res) => {
          // Drain immediately when jobs were processed instead of sleeping the full poll interval
          if (res.processedJobs > 0 || res.expiredOffers > 0) {
            nextDelay = 10;
          }
        })
        .catch((err) => this.onError(err, 'runOnce'))
        .finally(() => {
          this.activeCycle = null;
          if (this.running) {
            this.scheduleNextTick(nextDelay);
          }
        });
    }, delayMs);
  }

  /**
   * Executes one bounded cycle: expire overdue offers, clean up stale Redis riders,
   * claim a batch of dispatch jobs with SKIP LOCKED, and process them with bounded concurrency.
   */
  public async runOnce(): Promise<{ expiredOffers: number; processedJobs: number }> {
    const expiredOffers = await expireOverdueOffers(this.db, 50);

    try {
      await cleanupOfflineRiders(
        this.redis.client,
        this.env.RIDER_STALE_AFTER_SECONDS * 1000,
        100,
      );
    } catch (err) {
      this.onError(err, 'cleanupOfflineRiders');
    }

    const { leaseToken, jobs } = await claimDispatchJobs(
      this.db,
      this.workerId,
      this.batchSize,
      this.env.DISPATCH_JOB_LEASE_SECONDS,
    );

    if (jobs.length === 0) {
      return { expiredOffers, processedJobs: 0 };
    }

    // Process claimed jobs in bounded concurrency chunks
    for (let i = 0; i < jobs.length; i += this.concurrency) {
      const chunk = jobs.slice(i, i + this.concurrency);
      await Promise.all(chunk.map((job) => this.processJob(job, leaseToken)));
    }

    return { expiredOffers, processedJobs: jobs.length };
  }

  private async processJob(job: DispatchJobRow, leaseToken: string): Promise<void> {
    try {
      const pickupInfo = await getOrderPickupInfo(this.db, job.order_id);
      if (!pickupInfo || pickupInfo.status !== 'READY' || pickupInfo.confirmed_rider_id !== null) {
        await createDispatchOfferForOrder(this.db, {
          orderId: job.order_id,
          jobId: job.id,
          leaseToken,
          candidates: [],
          previouslyExpiredRiderIds: new Set(),
          offerTtlSeconds: this.env.DISPATCH_OFFER_TTL_SECONDS,
        });
        return;
      }

      let radiusUsedMeters = this.env.DISPATCH_RADIUS_METERS;
      const staleAfterMs = this.env.RIDER_STALE_AFTER_SECONDS * 1000;

      const [initialCandidates, previouslyExpiredRiderIds] = await Promise.all([
        findNearbyOnlineRiders(this.redis.client, {
          lat: pickupInfo.restaurant_lat,
          lng: pickupInfo.restaurant_lng,
          radiusMeters: radiusUsedMeters,
          staleAfterMs,
        }),
        getPreviouslyExpiredRiderIds(this.db, job.order_id),
      ]);

      let candidates = initialCandidates;
      if (candidates.length === 0 && this.env.ENABLE_SURGE_AWARE_DISPATCH) {
        const expandedRadius = computeAdaptiveRadiusMeters(
          this.env.DISPATCH_RADIUS_METERS,
          this.env.SURGE_MAX_RADIUS_METERS,
          Math.max(2, job.attempts),
          'HIGH',
        );
        if (expandedRadius > radiusUsedMeters) {
          radiusUsedMeters = expandedRadius;
          candidates = await findNearbyOnlineRiders(this.redis.client, {
            lat: pickupInfo.restaurant_lat,
            lng: pickupInfo.restaurant_lng,
            radiusMeters: radiusUsedMeters,
            staleAfterMs,
          });
        }
      }

      const outcome = await createDispatchOfferForOrder(this.db, {
        orderId: job.order_id,
        jobId: job.id,
        leaseToken,
        candidates,
        previouslyExpiredRiderIds,
        offerTtlSeconds: this.env.DISPATCH_OFFER_TTL_SECONDS,
        batchPolicy: {
          enabled: this.env.ENABLE_ROUTE_BATCHING,
          maxBatchSize: this.env.BATCH_MAX_SIZE,
          maxDetourPercent: this.env.BATCH_MAX_DETOUR_PERCENT,
          maxExtraMeters: this.env.BATCH_MAX_EXTRA_METERS,
        },
        surgeInfo: {
          radiusUsedMeters,
          baseRadiusMeters: this.env.DISPATCH_RADIUS_METERS,
          zoneId: computeZoneId(
            pickupInfo.restaurant_lat,
            pickupInfo.restaurant_lng,
            this.env.SURGE_ZONE_PRECISION_DEG,
          ),
        },
      });

      if (outcome.status === 'NO_ELIGIBLE_RIDERS') {
        const backoff = Math.min(Math.pow(2, Math.min(job.attempts, 4)), 15);
        await rescheduleDispatchJob(
          this.db,
          job.id,
          leaseToken,
          backoff,
          'No eligible riders available within radius',
        );
      }
    } catch (err) {
      const backoff = Math.min(Math.pow(2, Math.min(job.attempts, 4)), 15);
      const message = err instanceof Error ? err.message : 'Unknown dispatch error';
      await rescheduleDispatchJob(this.db, job.id, leaseToken, backoff, message).catch(
        (reschedErr) => this.onError(reschedErr, `rescheduleJob:${job.id}`),
      );
    }
  }
}
