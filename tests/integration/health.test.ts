import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { parseEnv } from '../../src/config/env.js';
import type { Database } from '../../src/infrastructure/db.js';
import type { RedisClientWrapper } from '../../src/infrastructure/redis.js';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@127.0.0.1:5432/tomato_live',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_SECRET: 'super_secret_test_key_at_least_32_chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
});

function createMockDb(healthy: boolean): Database {
  return {
    pool: {} as Database['pool'],
    query: async () => {
      throw new Error('Not implemented in mock');
    },
    withTransaction: async () => {
      throw new Error('Not implemented in mock');
    },
    ping: async () => {
      if (!healthy) throw new Error('PG down');
      return true;
    },
    close: async () => undefined,
  };
}

function createMockRedis(healthy: boolean): RedisClientWrapper {
  return {
    client: {} as RedisClientWrapper['client'],
    ping: async () => {
      if (!healthy) throw new Error('Redis down');
      return true;
    },
    close: async () => undefined,
  };
}

describe('Health, readiness, Swagger, and error handling', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  it('GET / returns 200 with welcome JSON and actual package.json version', async () => {
    app = await buildApp({
      env: testEnv,
      db: createMockDb(true),
      redis: createMockRedis(true),
    });

    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.name).toBe('tomato-live');
    expect(typeof body.description).toBe('string');
    expect(body.version).toBe('0.1.0');
    expect(body.message).toMatch(/API-first/i);
    expect(body.status).toBeUndefined();
    expect(body.links).toEqual({
      docs: '/docs',
      openapi: '/docs/json',
      health: '/health',
      ready: '/ready',
      repository: 'https://github.com/kiran797979/tomato-live',
    });
  });

  it('GET /health returns 200 ok', async () => {
    app = await buildApp({
      env: testEnv,
      db: createMockDb(true),
      redis: createMockRedis(true),
    });

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(typeof body.uptimeSeconds).toBe('number');
    expect(typeof body.timestamp).toBe('string');
  });

  it('GET /ready returns 200 when Postgres and Redis are healthy', async () => {
    app = await buildApp({
      env: testEnv,
      db: createMockDb(true),
      redis: createMockRedis(true),
    });

    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ready',
      checks: { postgres: 'ok', redis: 'ok' },
    });
  });

  it('GET /ready returns 503 when a dependency is down', async () => {
    app = await buildApp({
      env: testEnv,
      db: createMockDb(true),
      redis: createMockRedis(false),
    });

    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'not_ready',
      checks: { postgres: 'ok', redis: 'error' },
    });
  });

  it('GET /docs serves Swagger UI and /docs/json serves OpenAPI spec', async () => {
    app = await buildApp({
      env: testEnv,
      db: createMockDb(true),
      redis: createMockRedis(true),
    });

    const docsRes = await app.inject({ method: 'GET', url: '/docs' });
    expect([200, 302]).toContain(docsRes.statusCode);

    const jsonRes = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(jsonRes.statusCode).toBe(200);
    expect(jsonRes.json().info.title).toBe('Tomato Live API');
  });

  it('returns consistent 404 error payload for unknown routes', async () => {
    app = await buildApp({
      env: testEnv,
      db: createMockDb(true),
      redis: createMockRedis(true),
    });

    const res = await app.inject({ method: 'GET', url: '/api/nonexistent' });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.message).toContain('/api/nonexistent');
  });
});
