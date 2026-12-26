import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';
import { signAuthToken } from '../../src/modules/auth/jwt.js';
import { cleanDatabase, setupRealInfra } from './helpers/test_env.js';

describe('Phase 2: Auth & Evaluation Actors (Real Infrastructure)', () => {
  let db: Database;
  let redis: RedisClientWrapper;
  let app: FastifyInstance;
  let disabledEvalApp: FastifyInstance;
  let jwtSecretEnv: Awaited<ReturnType<typeof setupRealInfra>>['env'];

  beforeAll(async () => {
    const infra = await setupRealInfra({ ENABLE_EVAL_ACTORS: 'true' });
    db = infra.db;
    redis = infra.redis;
    jwtSecretEnv = infra.env;
    app = await buildApp({ env: infra.env, db, redis });

    const disabledEnv = (await setupRealInfra({ ENABLE_EVAL_ACTORS: 'false' })).env;
    disabledEvalApp = await buildApp({ env: disabledEnv, db, redis });
  });

  beforeEach(async () => {
    await cleanDatabase(db);
  });

  afterAll(async () => {
    await app.close();
    await disabledEvalApp.close();
    await redis.close();
    await db.close();
  });

  it('POST /api/eval/actors creates actors in PostgreSQL and returns exact contract with valid JWTs', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 3,
        restaurants: 2,
        customers: 4,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.riders).toHaveLength(3);
    expect(body.restaurants).toHaveLength(2);
    expect(body.customers).toHaveLength(4);

    for (const rider of body.riders) {
      expect(typeof rider.id).toBe('string');
      expect(typeof rider.token).toBe('string');
      expect(rider.capacity).toBe(2);
    }
    for (const restaurant of body.restaurants) {
      expect(typeof restaurant.id).toBe('string');
      expect(typeof restaurant.token).toBe('string');
    }
    for (const customer of body.customers) {
      expect(typeof customer.id).toBe('string');
      expect(typeof customer.token).toBe('string');
    }

    // Verify database persistence and coordinates near (17.385, 78.4867)
    const riderRows = await db.query<{ id: string; capacity: number }>(
      'SELECT id, capacity FROM riders',
    );
    expect(riderRows.rows).toHaveLength(3);
    expect(riderRows.rows.every((r) => r.capacity === 2)).toBe(true);

    const restRows = await db.query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants',
    );
    expect(restRows.rows).toHaveLength(2);
    for (const rest of restRows.rows) {
      expect(Math.abs(rest.lat - 17.385)).toBeLessThanOrEqual(0.02);
      expect(Math.abs(rest.lng - 78.4867)).toBeLessThanOrEqual(0.02);
    }

    // Verify generated tokens authenticate against GET /api/auth/me
    const riderMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${body.riders[0].token}` },
    });
    expect(riderMe.statusCode).toBe(200);
    expect(riderMe.json()).toEqual({ id: body.riders[0].id, role: 'rider' });

    const custMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${body.customers[0].token}` },
    });
    expect(custMe.statusCode).toBe(200);
    expect(custMe.json()).toEqual({ id: body.customers[0].id, role: 'customer' });
  });

  it('rejects POST /api/eval/actors when ENABLE_EVAL_ACTORS is false', async () => {
    const res = await disabledEvalApp.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('EVAL_DISABLED');
  });

  it('rejects malformed requests and unreasonable actor counts', async () => {
    const tooManyRiders = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 5000,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      },
    });
    expect(tooManyRiders.statusCode).toBe(400);
    expect(tooManyRiders.json().error.code).toBe('VALIDATION_ERROR');

    const badCapacity = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 0,
      },
    });
    expect(badCapacity.statusCode).toBe(400);
    expect(badCapacity.json().error.code).toBe('VALIDATION_ERROR');

    const badCoords = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 200, lng: 78.4867 },
        rider_capacity: 2,
      },
    });
    expect(badCoords.statusCode).toBe(400);
  });

  it('rejects unauthenticated and invalid-token requests to protected endpoints', async () => {
    const missingAuth = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(missingAuth.statusCode).toBe(401);
    expect(missingAuth.json().error.code).toBe('UNAUTHORIZED');

    const badToken = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: 'Bearer invalid.jwt.token' },
    });
    expect(badToken.statusCode).toBe(401);
    expect(badToken.json().error.code).toBe('INVALID_TOKEN');

    const adminToken = signAuthToken({ sub: 'admin-1', role: 'admin' }, jwtSecretEnv);
    const adminMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminMe.statusCode).toBe(200);
    expect(adminMe.json()).toEqual({ id: 'admin-1', role: 'admin' });
  });
});
