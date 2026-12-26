import crypto from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../shared/errors.js';

export const paymentWebhookSchema = z.object({
  id: z.string().min(1).max(128),
  type: z.literal('payment.succeeded'),
  data: z.object({
    order_id: z.string().min(1).max(128),
    amount: z.number().finite().min(0).max(1000000),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookSchema>;

const SIGNATURE_HEADER_REGEX = /^t=(\d+),v1=([0-9a-fA-F]{64})$/;

export interface ParsedSignatureHeader {
  timestamp: number;
  signatureHex: string;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Missing X-Signature header');
  }

  const match = SIGNATURE_HEADER_REGEX.exec(headerValue.trim());
  if (!match) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Malformed X-Signature header');
  }

  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid signature timestamp');
  }

  return {
    timestamp,
    signatureHex: match[2].toLowerCase(),
  };
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer | string,
): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${timestamp}.`);
  hmac.update(rawBody);
  return hmac.digest('hex');
}

export function verifyWebhookSignature(params: {
  headerValue: string | undefined;
  rawBody: Buffer | string;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): ParsedSignatureHeader {
  const { headerValue, rawBody, secret, toleranceSeconds } = params;
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);

  const parsed = parseSignatureHeader(headerValue);

  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    throw new AppError(
      401,
      'EXPIRED_WEBHOOK_SIGNATURE',
      'Webhook signature timestamp is outside the allowed tolerance window',
    );
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(parsed.signatureHex, 'hex');

  if (
    expectedBuf.length !== receivedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, receivedBuf)
  ) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid webhook signature');
  }

  return parsed;
}
