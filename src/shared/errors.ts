import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

export function formatErrorResponse(
  code: string,
  message: string,
  requestId?: string,
  details?: unknown,
): ErrorResponseBody {
  const body: ErrorResponseBody = {
    error: {
      code,
      message,
    },
  };

  if (details !== undefined) {
    body.error.details = details;
  }
  if (requestId) {
    body.error.requestId = requestId;
  }

  return body;
}

export function globalErrorHandler(
  err: FastifyError | Error,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const requestId = request.id;

  if (err instanceof AppError) {
    reply
      .status(err.statusCode)
      .send(formatErrorResponse(err.code, err.message, requestId, err.details));
    return;
  }

  if (err instanceof ZodError) {
    reply.status(400).send(
      formatErrorResponse(
        'VALIDATION_ERROR',
        'Request validation failed',
        requestId,
        err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      ),
    );
    return;
  }

  const fastifyErr = err as FastifyError;
  if (fastifyErr.validation) {
    reply.status(400).send(
      formatErrorResponse(
        'VALIDATION_ERROR',
        fastifyErr.message || 'Request validation failed',
        requestId,
        fastifyErr.validation,
      ),
    );
    return;
  }

  if (typeof fastifyErr.statusCode === 'number' && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
    reply.status(fastifyErr.statusCode).send(
      formatErrorResponse(
        fastifyErr.code || 'BAD_REQUEST',
        fastifyErr.message,
        requestId,
      ),
    );
    return;
  }

  request.log.error({ err }, 'Unhandled internal error');
  reply
    .status(500)
    .send(formatErrorResponse('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', requestId));
}
