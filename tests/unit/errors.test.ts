import { describe, it, expect } from 'vitest';
import { AppError, formatErrorResponse } from '../../src/shared/errors.js';

describe('Error formatting', () => {
  it('formats standard error responses consistently', () => {
    const body = formatErrorResponse('CONFLICT', 'Order already exists', 'req-123', {
      field: 'idempotency_key',
    });

    expect(body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'Order already exists',
        requestId: 'req-123',
        details: { field: 'idempotency_key' },
      },
    });
  });

  it('constructs AppError with statusCode, code, and message', () => {
    const err = new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Payload mismatch');
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(err.message).toBe('Payload mismatch');
  });
});
