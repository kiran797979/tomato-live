import { z } from 'zod';

// Redis GEOADD uses Web Mercator projection, which restricts latitude to [-85.05112878, 85.05112878].
export const REDIS_GEO_MAX_LAT = 85.05112878;

export const updateRiderLocationSchema = z.object({
  lat: z.number().finite().min(-REDIS_GEO_MAX_LAT).max(REDIS_GEO_MAX_LAT),
  lng: z.number().finite().min(-180).max(180),
});

export type UpdateRiderLocationInput = z.infer<typeof updateRiderLocationSchema>;

export interface RiderLocationEvent {
  rider_id: string;
  lat: number;
  lng: number;
  timestamp_ms: number;
}

export interface LocationEventPublisher {
  publishRiderLocation(event: RiderLocationEvent): Promise<void>;
}

export const noopLocationEventPublisher: LocationEventPublisher = {
  async publishRiderLocation(): Promise<void> {
    // Phase 7 will wire Redis Pub/Sub / SSE distribution here.
  },
};
