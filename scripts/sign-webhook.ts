import { getEnv } from '../src/config/env.js';
import { computeWebhookSignature } from '../src/modules/payments/signature.js';

function main(): void {
  const orderId = process.argv[2];
  const amount = Number(process.argv[3] ?? '100');
  const eventId = process.argv[4] ?? `evt_${Date.now()}`;

  if (!orderId) {
    console.error('Usage: tsx scripts/sign-webhook.ts <order_id> [amount] [event_id]');
    process.exit(1);
  }

  const env = getEnv();
  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: {
      order_id: orderId,
      amount,
    },
  });

  const sig = computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, timestamp, rawBody);

  console.log('X-Signature:', `t=${timestamp},v1=${sig}`);
  console.log('Body:', rawBody);
}

main();
