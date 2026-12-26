import type { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import { getLatestRiderLocation, isRiderOnline } from '../riders/location_service.js';
import type { RiderLocationEvent } from '../riders/schemas.js';
import { calculateEtaSeconds, type Coordinates } from './eta.js';
import { type OrderUpdateEvent, TRACKING_CHANNELS } from './publisher.js';

export interface TrackingEventPayload {
  order_id: string;
  status: string;
  rider: {
    id: string;
    lat: number;
    lng: number;
    online: boolean;
  } | null;
  eta_seconds: number | null;
  timestamp: string;
}

export interface TrackedOrderMeta {
  orderId: string;
  status: string;
  riderId: string | null;
  restaurant: Coordinates;
  delivery: Coordinates;
  riderSnapshot: {
    id: string;
    lat: number;
    lng: number;
    online: boolean;
    lastSeenMs: number;
  } | null;
}

export type TrackingListener = (event: TrackingEventPayload, isLocationOnly: boolean) => void;

export class TrackingHub {
  private readonly sub: Redis | null;
  private readonly pubRedis: Redis;
  private readonly env: Env;
  private readonly orderListeners = new Map<string, Set<TrackingListener>>();
  private readonly orderStates = new Map<string, TrackedOrderMeta>();
  private readonly riderOrders = new Map<string, Set<string>>();
  private connectPromise: Promise<void> | null = null;
  private closed = false;

  constructor(env: Env, pubRedis: Redis) {
    this.env = env;
    this.pubRedis = pubRedis;
    this.sub =
      typeof pubRedis.duplicate === 'function'
        ? pubRedis.duplicate({ lazyConnect: true, enableReadyCheck: false })
        : null;

    if (this.sub) {
      this.sub.on('message', (channel, message) => {
        void this.handleMessage(channel, message);
      });
    }
  }

  public get activeOrderCount(): number {
    return this.orderListeners.size;
  }

  public get totalSubscriberCount(): number {
    let total = 0;
    for (const set of this.orderListeners.values()) {
      total += set.size;
    }
    return total;
  }

  public buildPayload(state: TrackedOrderMeta, timestamp = new Date().toISOString()): TrackingEventPayload {
    const rider = state.riderSnapshot
      ? {
          id: state.riderSnapshot.id,
          lat: state.riderSnapshot.lat,
          lng: state.riderSnapshot.lng,
          online: state.riderSnapshot.online,
        }
      : null;

    const etaSeconds = calculateEtaSeconds({
      status: state.status,
      rider,
      restaurant: state.restaurant,
      delivery: state.delivery,
      averageSpeedKmh: this.env.ETA_AVERAGE_SPEED_KMH,
      circuityFactor: this.env.ETA_CIRCUITY_FACTOR,
    });

    return {
      order_id: state.orderId,
      status: state.status,
      rider,
      eta_seconds: etaSeconds,
      timestamp,
    };
  }

  public async subscribeOrder(
    meta: TrackedOrderMeta,
    listener: TrackingListener,
  ): Promise<() => Promise<void>> {
    if (this.closed || !this.sub) {
      throw new Error('TrackingHub is unavailable or closed');
    }

    if (this.sub.status === 'wait') {
      if (!this.connectPromise) {
        this.connectPromise = this.sub.connect().finally(() => {
          this.connectPromise = null;
        });
      }
      await this.connectPromise;
    }

    let listeners = this.orderListeners.get(meta.orderId);
    const isFirstForOrder = !listeners;
    if (!listeners) {
      listeners = new Set();
      this.orderListeners.set(meta.orderId, listeners);
    }
    listeners.add(listener);
    this.orderStates.set(meta.orderId, meta);

    if (isFirstForOrder) {
      await this.sub.subscribe(TRACKING_CHANNELS.order(meta.orderId));
      if (meta.riderId) {
        await this.attachRiderSubscription(meta.orderId, meta.riderId);
      }
    }

    return async () => {
      const current = this.orderListeners.get(meta.orderId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.orderListeners.delete(meta.orderId);
        const oldState = this.orderStates.get(meta.orderId);
        this.orderStates.delete(meta.orderId);
        if (!this.closed && this.sub && this.sub.status === 'ready') {
          await this.sub.unsubscribe(TRACKING_CHANNELS.order(meta.orderId)).catch(() => undefined);
          if (oldState?.riderId) {
            await this.detachRiderSubscription(meta.orderId, oldState.riderId);
          }
        }
      }
    };
  }

  /**
   * Checks active tracked orders for riders whose last ping exceeded RIDER_STALE_AFTER_SECONDS
   * and notifies subscribers once when transitioning online -> offline.
   */
  public checkStaleRiders(nowMs = Date.now()): void {
    const staleAfterMs = this.env.RIDER_STALE_AFTER_SECONDS * 1000;
    for (const state of this.orderStates.values()) {
      if (
        state.riderSnapshot &&
        state.riderSnapshot.online &&
        state.status !== 'DELIVERED' &&
        state.status !== 'CANCELLED' &&
        nowMs - state.riderSnapshot.lastSeenMs > staleAfterMs
      ) {
        state.riderSnapshot.online = false;
        this.emitToOrder(state.orderId, this.buildPayload(state), false);
      }
    }
  }

  private async attachRiderSubscription(orderId: string, riderId: string): Promise<void> {
    let orders = this.riderOrders.get(riderId);
    const isFirst = !orders;
    if (!orders) {
      orders = new Set();
      this.riderOrders.set(riderId, orders);
    }
    orders.add(orderId);
    if (isFirst && !this.closed && this.sub) {
      await this.sub.subscribe(TRACKING_CHANNELS.rider(riderId));
    }
  }

  private async detachRiderSubscription(orderId: string, riderId: string): Promise<void> {
    const orders = this.riderOrders.get(riderId);
    if (!orders) return;
    orders.delete(orderId);
    if (orders.size === 0) {
      this.riderOrders.delete(riderId);
      if (!this.closed && this.sub && this.sub.status === 'ready') {
        await this.sub.unsubscribe(TRACKING_CHANNELS.rider(riderId)).catch(() => undefined);
      }
    }
  }

  private async handleMessage(channel: string, rawMessage: string): Promise<void> {
    if (this.closed) return;

    try {
      if (channel.startsWith('tracking:order:')) {
        const msg = JSON.parse(rawMessage) as OrderUpdateEvent;
        const state = this.orderStates.get(msg.order_id);
        if (!state) return;

        state.status = msg.status;

        if (msg.confirmed_rider_id && msg.confirmed_rider_id !== state.riderId) {
          if (state.riderId) {
            await this.detachRiderSubscription(state.orderId, state.riderId);
          }
          state.riderId = msg.confirmed_rider_id;
          await this.attachRiderSubscription(state.orderId, msg.confirmed_rider_id);

          const [loc, online] = await Promise.all([
            getLatestRiderLocation(this.pubRedis, msg.confirmed_rider_id),
            isRiderOnline(
              this.pubRedis,
              msg.confirmed_rider_id,
              this.env.RIDER_STALE_AFTER_SECONDS * 1000,
            ),
          ]);
          if (loc) {
            state.riderSnapshot = {
              id: msg.confirmed_rider_id,
              lat: loc.lat,
              lng: loc.lng,
              online,
              lastSeenMs: loc.updated_at_ms,
            };
          }
        }

        this.emitToOrder(state.orderId, this.buildPayload(state, msg.timestamp), false);
      } else if (channel.startsWith('tracking:rider:')) {
        const msg = JSON.parse(rawMessage) as RiderLocationEvent;
        const orderIds = this.riderOrders.get(msg.rider_id);
        if (!orderIds) return;

        for (const orderId of orderIds) {
          const state = this.orderStates.get(orderId);
          if (!state || state.status === 'DELIVERED' || state.status === 'CANCELLED') continue;

          state.riderSnapshot = {
            id: msg.rider_id,
            lat: msg.lat,
            lng: msg.lng,
            online: true,
            lastSeenMs: msg.timestamp_ms,
          };

          this.emitToOrder(
            orderId,
            this.buildPayload(state, new Date(msg.timestamp_ms).toISOString()),
            true,
          );
        }
      }
    } catch {
      // Ignore malformed pubsub messages
    }
  }

  private emitToOrder(orderId: string, payload: TrackingEventPayload, isLocationOnly: boolean): void {
    const listeners = this.orderListeners.get(orderId);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(payload, isLocationOnly);
      } catch {
        // Never allow one failing listener to block others
      }
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.orderListeners.clear();
    this.orderStates.clear();
    this.riderOrders.clear();
    if (this.sub && this.sub.status !== 'end') {
      await this.sub.quit().catch(() => undefined);
    }
  }
}
