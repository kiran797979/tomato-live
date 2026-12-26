import type { Redis } from 'ioredis';

export const REDIS_KEYS = {
  geo: 'riders:geo',
  lastSeen: 'riders:last_seen',
  riderLocation: (riderId: string) => `rider:${riderId}:location`,
} as const;

const DEFAULT_LOCATION_TTL_SECONDS = 3600;

// Atomically updates geospatial index (lng, lat), last-seen sorted set, and latest hash.
const UPDATE_LOCATION_LUA = `
redis.call('GEOADD', KEYS[1], ARGV[1], ARGV[2], ARGV[3])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[3])
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[1], 'updated_at_ms', ARGV[4])
redis.call('EXPIRE', KEYS[3], ARGV[5])
return 1
`;

// Atomically removes bounded batch of riders whose last_seen < cutoff from both ZSET and GEO.
const CLEANUP_OFFLINE_LUA = `
local cutoff = ARGV[1]
local limit = tonumber(ARGV[2])
local stale = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', '(' .. cutoff, 'LIMIT', 0, limit)
if #stale == 0 then
  return 0
end
for i = 1, #stale do
  redis.call('ZREM', KEYS[2], stale[i])
  redis.call('ZREM', KEYS[1], stale[i])
end
return #stale
`;

export interface RiderLocationSnapshot {
  rider_id: string;
  lat: number;
  lng: number;
  updated_at_ms: number;
}

export interface NearbyRiderCandidate {
  rider_id: string;
  lat: number;
  lng: number;
  distance_meters: number;
  last_seen_ms: number;
}

export async function updateRiderLocation(
  redis: Redis,
  riderId: string,
  lat: number,
  lng: number,
  options?: { nowMs?: number; locationTtlSeconds?: number },
): Promise<RiderLocationSnapshot> {
  const nowMs = options?.nowMs ?? Date.now();
  const ttlSeconds = options?.locationTtlSeconds ?? DEFAULT_LOCATION_TTL_SECONDS;

  await redis.eval(
    UPDATE_LOCATION_LUA,
    3,
    REDIS_KEYS.geo,
    REDIS_KEYS.lastSeen,
    REDIS_KEYS.riderLocation(riderId),
    String(lng),
    String(lat),
    riderId,
    String(nowMs),
    String(ttlSeconds),
  );

  return {
    rider_id: riderId,
    lat,
    lng,
    updated_at_ms: nowMs,
  };
}

export async function getLatestRiderLocation(
  redis: Redis,
  riderId: string,
): Promise<RiderLocationSnapshot | null> {
  const data = await redis.hgetall(REDIS_KEYS.riderLocation(riderId));
  if (!data || !data.lat || !data.lng || !data.updated_at_ms) {
    return null;
  }

  return {
    rider_id: riderId,
    lat: Number(data.lat),
    lng: Number(data.lng),
    updated_at_ms: Number(data.updated_at_ms),
  };
}

export async function isRiderOnline(
  redis: Redis,
  riderId: string,
  staleAfterMs: number,
  nowMs = Date.now(),
): Promise<boolean> {
  const score = await redis.zscore(REDIS_KEYS.lastSeen, riderId);
  if (score === null) {
    return false;
  }
  return Number(score) >= nowMs - staleAfterMs;
}

export async function findNearbyOnlineRiders(
  redis: Redis,
  params: {
    lat: number;
    lng: number;
    radiusMeters: number;
    staleAfterMs: number;
    nowMs?: number;
  },
): Promise<NearbyRiderCandidate[]> {
  const nowMs = params.nowMs ?? Date.now();
  const cutoffMs = nowMs - params.staleAfterMs;

  // Always pass longitude before latitude to Redis GEOSEARCH.
  // Omit COUNT so offline riders within radius cannot hide online riders behind them.
  const rawResults = (await redis.call(
    'GEOSEARCH',
    REDIS_KEYS.geo,
    'FROMLONLAT',
    String(params.lng),
    String(params.lat),
    'BYRADIUS',
    String(params.radiusMeters),
    'm',
    'ASC',
    'WITHCOORD',
    'WITHDIST',
  )) as Array<[string, string, [string, string]]>;

  if (!rawResults || rawResults.length === 0) {
    return [];
  }

  const riderIds = rawResults.map((entry) => entry[0]);
  const scores = (await redis.call('ZMSCORE', REDIS_KEYS.lastSeen, ...riderIds)) as Array<
    string | null
  >;

  const onlineCandidates: NearbyRiderCandidate[] = [];
  for (let i = 0; i < rawResults.length; i++) {
    const scoreStr = scores[i];
    if (scoreStr === null || scoreStr === undefined) {
      continue;
    }
    const lastSeenMs = Number(scoreStr);
    if (lastSeenMs < cutoffMs) {
      continue;
    }

    const [riderId, distStr, [lngStr, latStr]] = rawResults[i];
    onlineCandidates.push({
      rider_id: riderId,
      lat: Number(latStr),
      lng: Number(lngStr),
      distance_meters: Number(distStr),
      last_seen_ms: lastSeenMs,
    });
  }

  return onlineCandidates;
}

export async function cleanupOfflineRiders(
  redis: Redis,
  staleAfterMs: number,
  batchSize = 100,
  nowMs = Date.now(),
): Promise<number> {
  const cutoffMs = nowMs - staleAfterMs;
  const removed = await redis.eval(
    CLEANUP_OFFLINE_LUA,
    2,
    REDIS_KEYS.geo,
    REDIS_KEYS.lastSeen,
    String(cutoffMs),
    String(batchSize),
  );
  return Number(removed);
}
