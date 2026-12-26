import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { Env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import { type ActorRole, type AuthTokenPayload, verifyAuthToken } from './jwt.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor?: AuthTokenPayload;
  }
}

export function extractBearerToken(request: FastifyRequest): string {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header');
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing bearer token');
  }
  return token;
}

export function createAuthPreHandler(env: Env): preHandlerHookHandler {
  return async (request) => {
    const token = extractBearerToken(request);
    request.actor = verifyAuthToken(token, env);
  };
}

export function requireRole(...allowedRoles: ActorRole[]): preHandlerHookHandler {
  return async (request) => {
    if (!request.actor) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    if (!allowedRoles.includes(request.actor.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Insufficient role permissions');
    }
  };
}

export function requireOwnershipOrAdmin(
  getOwnerId: (request: FastifyRequest) => string,
): preHandlerHookHandler {
  return async (request) => {
    if (!request.actor) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    if (request.actor.role === 'admin') {
      return;
    }
    const ownerId = getOwnerId(request);
    if (request.actor.sub !== ownerId) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this resource');
    }
  };
}
