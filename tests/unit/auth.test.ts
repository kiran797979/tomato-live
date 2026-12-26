import { describe, it, expect } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { parseEnv } from '../../src/config/env.js';
import { signAuthToken, verifyAuthToken, type ActorRole } from '../../src/modules/auth/jwt.js';
import { requireOwnershipOrAdmin, requireRole } from '../../src/modules/auth/middleware.js';
import { AppError } from '../../src/shared/errors.js';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@127.0.0.1:5432/tomato_live_test',
  REDIS_URL: 'redis://127.0.0.1:6379/1',
  JWT_SECRET: 'unit_test_jwt_secret_at_least_32_characters',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
});

describe('JWT authentication & authorization helpers', () => {
  it.each<ActorRole>(['customer', 'restaurant', 'rider', 'admin'])(
    'signs and verifies token for role %s',
    (role) => {
      const token = signAuthToken({ sub: `actor-${role}-1`, role }, testEnv);
      const claims = verifyAuthToken(token, testEnv);
      expect(claims).toEqual({ sub: `actor-${role}-1`, role });
    },
  );

  it('rejects tampered or wrong-secret tokens', () => {
    const token = signAuthToken({ sub: 'cust-1', role: 'customer' }, testEnv);
    const otherEnv = parseEnv({
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://tomato:tomato@127.0.0.1:5432/tomato_live_test',
      REDIS_URL: 'redis://127.0.0.1:6379/1',
      JWT_SECRET: 'completely_different_secret_32_chars_min',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    });

    expect(() => verifyAuthToken(`${token}tamper`, testEnv)).toThrow(AppError);
    expect(() => verifyAuthToken(token, otherEnv)).toThrow(AppError);
  });

  it('enforces role-based authorization', async () => {
    const guard = requireRole('restaurant', 'admin');
    const dummyReply = {} as FastifyReply;

    await expect(
      guard.call({} as never, { actor: { sub: 'r-1', role: 'restaurant' } } as FastifyRequest, dummyReply),
    ).resolves.toBeUndefined();

    await expect(
      guard.call({} as never, { actor: { sub: 'c-1', role: 'customer' } } as FastifyRequest, dummyReply),
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
  });

  it('enforces resource ownership or admin override', async () => {
    const guard = requireOwnershipOrAdmin((req) => (req.params as { id: string }).id);
    const dummyReply = {} as FastifyReply;

    await expect(
      guard.call(
        {} as never,
        { actor: { sub: 'rider-1', role: 'rider' }, params: { id: 'rider-1' } } as unknown as FastifyRequest,
        dummyReply,
      ),
    ).resolves.toBeUndefined();

    await expect(
      guard.call(
        {} as never,
        { actor: { sub: 'rider-1', role: 'rider' }, params: { id: 'rider-2' } } as unknown as FastifyRequest,
        dummyReply,
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

    await expect(
      guard.call(
        {} as never,
        { actor: { sub: 'admin-1', role: 'admin' }, params: { id: 'rider-2' } } as unknown as FastifyRequest,
        dummyReply,
      ),
    ).resolves.toBeUndefined();
  });
});
