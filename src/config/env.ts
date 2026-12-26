import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

const booleanFromString = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((val) => val === 'true' || val === '1');

const booleanFromStringDefaultTrue = z
  .enum(['true', 'false', '1', '0'])
  .default('true')
  .transform((val) => val === 'true' || val === '1');

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // PostgreSQL
  DATABASE_URL: z.string().url().startsWith('postgres'),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(100).default(20),
  PG_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
  PG_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).default(5000),

  // Redis (supports redis:// locally and rediss:// TLS in cloud)
  REDIS_URL: z
    .string()
    .url()
    .refine(
      (val) => val.startsWith('redis://') || val.startsWith('rediss://'),
      'REDIS_URL must start with redis:// or rediss://',
    ),

  // Deployment flags
  RUN_MIGRATIONS_ON_STARTUP: booleanFromString,
  START_EMBEDDED_WORKER: booleanFromString,

  // Auth
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),

  // Payments
  PAYMENT_WEBHOOK_SECRET: z.string().min(8),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).default(300),

  // Evaluation
  ENABLE_EVAL_ACTORS: booleanFromString,

  // Dispatch
  DISPATCH_RADIUS_METERS: z.coerce.number().int().min(100).default(5000),
  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().min(5).default(30),
  RIDER_STALE_AFTER_SECONDS: z.coerce.number().int().min(5).default(60),
  DISPATCH_JOB_LEASE_SECONDS: z.coerce.number().int().min(5).default(15),
  DISPATCH_POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(500),

  // Realtime Tracking & ETA
  ETA_AVERAGE_SPEED_KMH: z.coerce.number().positive().default(25),
  ETA_CIRCUITY_FACTOR: z.coerce.number().min(1).default(1.3),
  SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(50).default(15000),

  // AI Support (OpenRouter)
  AI_PROVIDER: z.enum(['openrouter']).default('openrouter'),
  OPENROUTER_API_KEY: z.string().optional().default(''),
  OPENROUTER_BASE_URL: z.string().url().default('https://openrouter.ai/api/v1'),
  AI_MODEL: z.string().min(1).default('~z-ai/glm-latest:free'),
  AI_FALLBACK_MODEL: z.string().min(1).default('openrouter/free'),
  AI_TIMEOUT_MS: z.coerce.number().int().min(500).default(8000),

  // Bonus 1: Route-Compatible Batching
  ENABLE_ROUTE_BATCHING: booleanFromStringDefaultTrue,
  BATCH_MAX_SIZE: z.coerce.number().int().min(1).max(2).default(2),
  BATCH_MAX_DETOUR_PERCENT: z.coerce.number().min(0).max(200).default(20),
  BATCH_MAX_EXTRA_METERS: z.coerce.number().min(0).default(1500),

  // Bonus 2: Surge-Aware Dispatch
  ENABLE_SURGE_AWARE_DISPATCH: booleanFromStringDefaultTrue,
  SURGE_ZONE_PRECISION_DEG: z.coerce.number().positive().max(1).default(0.02),
  SURGE_MAX_RADIUS_METERS: z.coerce.number().int().min(1000).default(10000),
  SURGE_HIGH_RATIO_THRESHOLD: z.coerce.number().positive().default(1.5),

  // Bonus 3: Distributed Rate Limiting
  ENABLE_RATE_LIMITING: booleanFromStringDefaultTrue,
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  RATE_LIMIT_ORDERS_MAX: z.coerce.number().int().min(1).default(300),
  RATE_LIMIT_LOCATIONS_MAX: z.coerce.number().int().min(1).default(120),
  RATE_LIMIT_OFFERS_MAX: z.coerce.number().int().min(1).default(600),
  RATE_LIMIT_SUPPORT_MAX: z.coerce.number().int().min(1).default(20),
  RATE_LIMIT_WEBHOOK_MAX: z.coerce.number().int().min(1).default(1000),
  RATE_LIMIT_EVAL_MAX: z.coerce.number().int().min(1).default(60),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${formatted}`);
  }
  return result.data;
}

let cachedEnv: Env | null = null;

export function getEnv(): Env {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
