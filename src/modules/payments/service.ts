import crypto from 'node:crypto';
import type { Database } from '../../infrastructure/db.js';
import { AppError } from '../../shared/errors.js';
import { toMinorUnits } from '../orders/schemas.js';
import type { PaymentWebhookPayload } from './signature.js';

interface LockedOrderRow {
  id: string;
  status: string;
  total: string | number;
  payment_status: string;
}

export interface PaymentWebhookResult {
  received: true;
  event_id: string;
  order_id: string;
  payment_status: 'SUCCEEDED';
}

export async function processPaymentWebhook(
  db: Database,
  payload: PaymentWebhookPayload,
): Promise<PaymentWebhookResult> {
  const { id: eventId, type: eventType, data } = payload;
  const { order_id: orderId, amount } = data;

  return db.withTransaction(async (client) => {
    // Consistent lock ordering: lock orders row first.
    const orderResult = await client.query<LockedOrderRow>(
      'SELECT id, status, total, payment_status FROM orders WHERE id = $1 FOR UPDATE',
      [orderId],
    );

    const order = orderResult.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Referenced order does not exist');
    }

    if (order.status === 'CANCELLED') {
      throw new AppError(
        409,
        'ORDER_CANCELLED',
        'Cannot process payment for a cancelled order',
      );
    }

    if (toMinorUnits(amount) !== toMinorUnits(Number(order.total))) {
      throw new AppError(
        400,
        'PAYMENT_AMOUNT_MISMATCH',
        'Payment amount does not match order total',
      );
    }

    // Attempt atomic insert into payments; unique event_id rejects replays.
    const paymentId = `pay_${crypto.randomUUID()}`;
    const insertPayment = await client.query<{ id: string }>(
      `INSERT INTO payments (id, order_id, event_id, event_type, amount, status, raw_payload)
       VALUES ($1, $2, $3, $4, $5, 'SUCCEEDED', $6::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [paymentId, orderId, eventId, eventType, amount, JSON.stringify(payload)],
    );

    if (insertPayment.rowCount === 0) {
      throw new AppError(
        409,
        'DUPLICATE_PAYMENT_EVENT',
        'Payment webhook event has already been processed',
      );
    }

    if (order.payment_status === 'SUCCEEDED') {
      throw new AppError(
        409,
        'ORDER_ALREADY_PAID',
        'Order has already been paid by a previous payment event',
      );
    }

    await client.query(
      `UPDATE orders
       SET payment_status = 'SUCCEEDED',
           updated_at = NOW()
       WHERE id = $1`,
      [orderId],
    );

    await client.query(
      `INSERT INTO audit_events (entity_type, entity_id, event_type, actor_id, payload)
       VALUES ('order', $1, 'PAYMENT_SUCCEEDED', 'payment_webhook', $2::jsonb)`,
      [
        orderId,
        JSON.stringify({
          event_id: eventId,
          payment_id: paymentId,
          amount,
        }),
      ],
    );

    return {
      received: true,
      event_id: eventId,
      order_id: orderId,
      payment_status: 'SUCCEEDED',
    };
  });
}
