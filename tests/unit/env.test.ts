import { describe, it, expect } from 'vitest';
import { parseEnv } from '../../src/config/env.js';

const validBaseEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@127.0.0.1:5432/tomato_live',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_SECRET: 'super_secret_test_key_at_least_32_chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
};

describe('Environment configuration', () => {
  it('parses valid environment variables with defaults', () => {
    const env = parseEnv(validBaseEnv);

    expect(env.NODE_ENV).toBe('test');
    expect(env.PORT).toBe(3000);
    expect(env.ENABLE_EVAL_ACTORS).toBe(false);
    expect(env.DISPATCH_RADIUS_METERS).toBe(5000);
    expect(env.DISPATCH_OFFER_TTL_SECONDS).toBe(30);
    expect(env.RIDER_STALE_AFTER_SECONDS).toBe(60);
    expect(env.AI_MODEL).toBe('~z-ai/glm-latest:free');
    expect(env.AI_FALLBACK_MODEL).toBe('openrouter/free');
  });

  it('parses ENABLE_EVAL_ACTORS boolean strings', () => {
    expect(parseEnv({ ...validBaseEnv, ENABLE_EVAL_ACTORS: 'true' }).ENABLE_EVAL_ACTORS).toBe(
      true,
    );
    expect(parseEnv({ ...validBaseEnv, ENABLE_EVAL_ACTORS: '1' }).ENABLE_EVAL_ACTORS).toBe(
      true,
    );
    expect(parseEnv({ ...validBaseEnv, ENABLE_EVAL_ACTORS: 'false' }).ENABLE_EVAL_ACTORS).toBe(
      false,
    );
  });

  it('accepts rediss:// cloud TLS Redis URLs', () => {
    const env = parseEnv({ ...validBaseEnv, REDIS_URL: 'rediss://user:pass@host.upstash.io:6379' });
    expect(env.REDIS_URL).toBe('rediss://user:pass@host.upstash.io:6379');
  });

  it('throws a clear error when required variables are missing or invalid', () => {
    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'not-a-postgres-url',
        REDIS_URL: 'redis://127.0.0.1:6379',
        JWT_SECRET: 'short',
        PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      }),
    ).toThrow(/Invalid environment configuration/);
  });
});
