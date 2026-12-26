import type { Redis } from 'ioredis';
import type { LocationEventPublisher, RiderLocationEvent } from '../riders/schemas.js';

export const TRACKING_CHANNELS = {
  order: (orderId: string) => `tracking:order:${orderId}`,
  rider: (riderId: string) => `tracking:rider:${riderId}`,
} as const;

export interface OrderUpdateEvent {
  order_id: string;
  status: string;
  confirmed_rider_id: string | null;
  timestamp: string;
}

export interface TrackingPublisher extends LocationEventPublisher {
  publishOrderUpdate(event: OrderUpdateEvent): Promise<void>;
}

export const noopTrackingPublisher: TrackingPublisher = {
  async publishOrderUpdate(): Promise<void> {},
  async publishRiderLocation(): Promise<void> {},
};

export function createRedisTrackingPublisher(redis: Redis): TrackingPublisher {
  return {
    async publishOrderUpdate(event: OrderUpdateEvent): Promise<void> {
      await redis.publish(TRACKING_CHANNELS.order(event.order_id), JSON.stringify(event));
    },
    async publishRiderLocation(event: RiderLocationEvent): Promise<void> {
      await redis.publish(TRACKING_CHANNELS.rider(event.rider_id), JSON.stringify(event));
    },
  };
}
