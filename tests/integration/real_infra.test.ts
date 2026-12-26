import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Database } from '../../src/infrastructure/db.js';
import { runMigrations } from '../../src/infrastructure/migrate.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { cleanDatabase, MIGRATIONS_DIR, setupRealInfra } from './helpers/test_env.js';

describe('Real PostgreSQL & Redis integration', () => {
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;

  beforeAll(async () => {
    const infra = await setupRealInfra();
    db = infra.db;
    redis = infra.redis;
    app = await buildApp({ env: infra.env, db, redis });
  });

  beforeEach(async () => {
    await cleanDatabase(db);
  });

  afterAll(async () => {
    await app.close();
    await redis.close();
    await db.close();
  });

  it('GET /ready returns 200 against real PostgreSQL and Redis', async () => {
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ready',
      checks: { postgres: 'ok', redis: 'ok' },
    });
  });

  it('enforces rider capacity check constraint in PostgreSQL', async () => {
    await db.query(
      `INSERT INTO actors (id, role, name) VALUES ('rider-1', 'rider', 'Rider 1')`,
    );
    await db.query(
      `INSERT INTO riders (id, capacity, reserved_capacity, active_capacity) VALUES ('rider-1', 2, 1, 1)`,
    );

    await expect(
      db.query(
        `UPDATE riders SET reserved_capacity = 2 WHERE id = 'rider-1'`,
      ),
    ).rejects.toThrow(/chk_rider_capacity_bounds/);
  });

  it('runs concurrent migrations safely via PostgreSQL advisory transaction lock', async () => {
    const runs = await Promise.all([
      runMigrations(db, MIGRATIONS_DIR),
      runMigrations(db, MIGRATIONS_DIR),
      runMigrations(db, MIGRATIONS_DIR),
      runMigrations(db, MIGRATIONS_DIR),
      runMigrations(db, MIGRATIONS_DIR),
    ]);

    for (const applied of runs) {
      expect(Array.isArray(applied)).toBe(true);
    }

    const migrationRows = await db.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations WHERE filename = $1',
      ['001_initial_schema.sql'],
    );
    expect(migrationRows.rows).toHaveLength(1);
  });
});
