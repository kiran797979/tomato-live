import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import { REDIS_KEYS } from '../riders/location_service.js';

export type SurgeLevel = 'NORMAL' | 'ELEVATED' | 'HIGH';

export interface ZoneSurgeMetric {
  zone_id: string;
  waiting_orders: number;
  online_riders: number;
  available_slots: number;
  surge_ratio: number;
  surge_level: SurgeLevel;
  recommended_radius_meters: number;
}

export function computeZoneId(lat: number, lng: number, precisionDeg: number): string {
  const latBucket = Math.floor(lat / precisionDeg);
  const lngBucket = Math.floor(lng / precisionDeg);
  return `zone_${latBucket}_${lngBucket}`;
}

export function classifySurgeLevel(ratio: number, highThreshold: number): SurgeLevel {
  if (ratio >= highThreshold) return 'HIGH';
  if (ratio >= 1.0) return 'ELEVATED';
  return 'NORMAL';
}

export function computeAdaptiveRadiusMeters(
  baseRadiusMeters: number,
  maxRadiusMeters: number,
  attempt: number,
  surgeLevel: SurgeLevel,
): number {
  const base = Math.max(baseRadiusMeters, 100);
  if (attempt <= 1 && surgeLevel !== 'HIGH') {
    return base;
  }
  const factor = surgeLevel === 'HIGH' ? 2 : 1.5;
  return Math.min(maxRadiusMeters, Math.round(base * factor));
}

const SURGE_CACHE_KEY = 'ops:surge:zones';
const SURGE_CACHE_TTL_SECONDS = 5;

export async function getSurgeZoneMetrics(
  db: Database,
  redis: RedisClientWrapper,
  env: Env,
): Promise<ZoneSurgeMetric[]> {
  // Check short-lived Redis cache first to avoid repetitive aggregation queries
  const cached = await redis.client.get(SURGE_CACHE_KEY).catch(() => null);
  if (cached) {
    try {
      return JSON.parse(cached) as ZoneSurgeMetric[];
    } catch {
      // Cache corrupt; recompute below
    }
  }

  const precision = env.SURGE_ZONE_PRECISION_DEG;
  const staleCutoffMs = Date.now() - env.RIDER_STALE_AFTER_SECONDS * 1000;

  // 1. Waiting READY orders grouped by restaurant zone
  const waitingRes = await db.query<{ lat: number; lng: number }>(
    `SELECT r.lat, r.lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY' AND o.confirmed_rider_id IS NULL`,
  );

  const zones = new Map<
    string,
    { waiting_orders: number; online_riders: number; available_slots: number }
  >();

  const ensureZone = (zoneId: string) => {
    let z = zones.get(zoneId);
    if (!z) {
      z = { waiting_orders: 0, online_riders: 0, available_slots: 0 };
      zones.set(zoneId, z);
    }
    return z;
  };

  for (const row of waitingRes.rows) {
    ensureZone(computeZoneId(row.lat, row.lng, precision)).waiting_orders++;
  }

  // 2. Online riders from Redis sorted set
  const onlineIds = await redis.client.zrangebyscore(
    REDIS_KEYS.lastSeen,
    staleCutoffMs,
    '+inf',
  );

  if (onlineIds.length > 0) {
    const [positions, capRows] = await Promise.all([
      redis.client.geopos(REDIS_KEYS.geo, ...onlineIds),
      db.query<{ id: string; available: number }>(
        `SELECT id, GREATEST(capacity - reserved_capacity - active_capacity, 0) AS available
         FROM riders
         WHERE id = ANY($1::text[]) AND is_available = TRUE`,
        [onlineIds],
      ),
    ]);

    const availMap = new Map(capRows.rows.map((r) => [r.id, Number(r.available)]));

    for (let i = 0; i < onlineIds.length; i++) {
      const pos = positions[i];
      if (!pos) continue;
      const [lngStr, latStr] = pos;
      const zone = ensureZone(computeZoneId(Number(latStr), Number(lngStr), precision));
      zone.online_riders++;
      zone.available_slots += availMap.get(onlineIds[i]) ?? 0;
    }
  }

  const metrics: ZoneSurgeMetric[] = Array.from(zones.entries()).map(([zoneId, z]) => {
    const ratio = Number((z.waiting_orders / Math.max(z.available_slots, 1)).toFixed(2));
    const level = classifySurgeLevel(ratio, env.SURGE_HIGH_RATIO_THRESHOLD);
    const recommendedRadius = computeAdaptiveRadiusMeters(
      env.DISPATCH_RADIUS_METERS,
      env.SURGE_MAX_RADIUS_METERS,
      level === 'HIGH' ? 2 : 1,
      level,
    );

    return {
      zone_id: zoneId,
      waiting_orders: z.waiting_orders,
      online_riders: z.online_riders,
      available_slots: z.available_slots,
      surge_ratio: ratio,
      surge_level: level,
      recommended_radius_meters: recommendedRadius,
    };
  });

  metrics.sort((a, b) => b.surge_ratio - a.surge_ratio);

  await redis.client
    .set(SURGE_CACHE_KEY, JSON.stringify(metrics), 'EX', SURGE_CACHE_TTL_SECONDS)
    .catch(() => undefined);

  return metrics;
}
