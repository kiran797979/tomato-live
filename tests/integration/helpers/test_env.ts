import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, type Env } from '../../../src/config/env.js';
import { createDatabase, type Database } from '../../../src/infrastructure/db.js';
import { createRedisClient, type RedisClientWrapper } from '../../../src/infrastructure/redis.js';
import { runMigrations } from '../../../src/infrastructure/migrate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(__dirname, '../../../migrations');

export function createTestEnv(overrides: Partial<Record<keyof Env, string>> = {}): Env {
  return parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL:
      process.env.TEST_DATABASE_URL ||
      'postgres://tomato:tomato_dev_password@127.0.0.1:5432/tomato_live_test',
    REDIS_URL: process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/1',
    JWT_SECRET: 'test_jwt_secret_at_least_32_characters_long',
    PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    ENABLE_EVAL_ACTORS: 'true',
    ...overrides,
  });
}

export async function setupRealInfra(overrides: Partial<Record<keyof Env, string>> = {}): Promise<{
  env: Env;
  db: Database;
  redis: RedisClientWrapper;
}> {
  const env = createTestEnv(overrides);
  const db = createDatabase(env);
  const redis = createRedisClient(env);

  await runMigrations(db, MIGRATIONS_DIR);
  await redis.ping();

  return { env, db, redis };
}

export async function cleanDatabase(db: Database): Promise<void> {
  await db.query(`
    TRUNCATE TABLE
      audit_events,
      dispatch_jobs,
      order_assignments,
      dispatch_offers,
      payments,
      orders,
      riders,
      restaurants,
      actors
    RESTART IDENTITY CASCADE;
  `);
}
