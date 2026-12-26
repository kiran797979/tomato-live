import type { FastifyServerOptions } from 'fastify';
import type { Env } from '../config/env.js';

/**
 * Redacts sensitive fields from structured logs so secrets, tokens,
 * and webhook signatures never appear in stdout or log files.
 */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-signature"]',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'password',
  'token',
  'jwt',
  'apiKey',
  'OPENROUTER_API_KEY',
  'JWT_SECRET',
  'PAYMENT_WEBHOOK_SECRET',
];

export function buildLoggerOptions(env: Env): FastifyServerOptions['logger'] {
  if (env.NODE_ENV === 'test') {
    return false;
  }

  return {
    level: env.LOG_LEVEL,
    redact: {
      paths: LOG_REDACT_PATHS,
      censor: '[REDACTED]',
    },
  };
}
