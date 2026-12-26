import type { FastifyInstance } from 'fastify';
import type { Env } from '../../config/env.js';
import { createAuthPreHandler } from './middleware.js';

export function registerAuthRoutes(app: FastifyInstance, env: Env): void {
  const requireAuth = createAuthPreHandler(env);

  app.get(
    '/api/auth/me',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Auth'],
        summary: 'Return the authenticated actor identity and role',
        security: [{ bearerAuth: [] }],
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
            },
          },
        },
      },
    },
    async (request) => {
      return {
        id: request.actor!.sub,
        role: request.actor!.role,
      };
    },
  );
}
