import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { Redis } from 'ioredis';
import type { Env } from '../config/env.js';
import { formatErrorResponse } from './errors.js';

// Atomic fixed-window counter: increments key, sets expiry on first hit, returns [count, pttl_ms].
const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
return {current, pttl}
`;

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  retryAfterSeconds: number;
}

export async function checkRateLimit(
  redis: Redis,
  key: string,
  maxRequests: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const windowMs = windowSeconds * 1000;
  try {
    const res = (await redis.eval(RATE_LIMIT_LUA, 1, key, String(windowMs))) as [number, number];
    const count = Number(res[0]);
    const pttlMs = Math.max(0, Number(res[1]));
    const retryAfterSeconds = Math.max(1, Math.ceil(pttlMs / 1000));

    return {
      allowed: count <= maxRequests,
      count,
      retryAfterSeconds,
    };
  } catch {
    // Fail open if Redis rate-limiting backend is temporarily unavailable so core traffic isn't halted.
    return {
      allowed: true,
      count: 0,
      retryAfterSeconds: 0,
    };
  }
}

export function createRateLimitPreHandler(params: {
  env: Env;
  redis: Redis;
  bucket: string;
  maxRequests: number;
  keyBy?: (request: FastifyRequest) => string;
}): preHandlerHookHandler {
  const { env, redis, bucket, maxRequests, keyBy } = params;

  return async (request, reply) => {
    if (!env.ENABLE_RATE_LIMITING) {
      return;
    }

    const identity = keyBy
      ? keyBy(request)
      : request.actor
        ? `actor:${request.actor.sub}`
        : `ip:${request.ip}`;

    const key = `rl:${bucket}:${identity}`;
    const result = await checkRateLimit(redis, key, maxRequests, env.RATE_LIMIT_WINDOW_SECONDS);

    if (!result.allowed) {
      reply.header('Retry-After', String(result.retryAfterSeconds));
      return reply
        .status(429)
        .send(
          formatErrorResponse(
            'RATE_LIMITED',
            `Rate limit exceeded for ${bucket}. Retry after ${result.retryAfterSeconds}s.`,
            request.id,
            { bucket, retry_after_seconds: result.retryAfterSeconds },
          ),
        );
    }
  };
}
