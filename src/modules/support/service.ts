import type { Env } from '../../config/env.js';
import type { Database } from '../../infrastructure/db.js';
import type { RedisClientWrapper } from '../../infrastructure/redis.js';
import type { AuthTokenPayload } from '../auth/jwt.js';
import { OpenRouterClient } from './openrouter.js';
import type { DelayReason, SupportAskInput, SupportResponse, SupportToolName } from './schemas.js';
import {
  type AuthorizedOrderContext,
  classifyDelayReasonFromFacts,
  computeOrderEtaFromFacts,
  fetchDispatchStatus,
  fetchRiderLocationData,
  loadAuthorizedOrderContext,
  type RiderLocationData,
  validateToolCall,
} from './tools.js';

function formatEtaPhrase(etaSeconds: number | null): string {
  if (etaSeconds === null) {
    return 'an estimated arrival time is currently unavailable';
  }
  if (etaSeconds === 0) {
    return 'your order has arrived';
  }
  const minutes = Math.max(1, Math.round(etaSeconds / 60));
  return `estimated arrival is in about ${minutes} minute${minutes === 1 ? '' : 's'} (${etaSeconds} seconds)`;
}

function renderGroundedAnswer(
  order: AuthorizedOrderContext,
  delayReason: DelayReason,
  etaSeconds: number | null,
  riderLoc: RiderLocationData,
): string {
  switch (delayReason) {
    case 'PAYMENT_PENDING':
      return 'Your order has been placed and is waiting for payment confirmation before the restaurant can accept it.';
    case 'RESTAURANT_PREPARATION':
      return 'Your order has been accepted by the restaurant and is currently being prepared.';
    case 'NO_RIDER_AVAILABLE':
      return 'Your order is ready for pickup, but no eligible riders are currently available nearby. Dispatch is retrying automatically.';
    case 'OFFER_TIMEOUT':
      return 'Your order is ready for pickup; a previous rider offer timed out and dispatch is assigning another rider.';
    case 'WAITING_FOR_RIDER':
      return 'Your order is ready and waiting for a rider to accept the delivery offer.';
    case 'RIDER_OFFLINE':
      return `A rider (${riderLoc.rider_id}) is assigned to your order, but their live location is currently offline, so an accurate ETA is unavailable.`;
    case 'DELIVERY_IN_PROGRESS':
      if (order.status === 'PICKED_UP') {
        return `Your order has been picked up by your rider and is on the way; ${formatEtaPhrase(etaSeconds)}.`;
      }
      return `A rider has been assigned and is heading to the restaurant for pickup; ${formatEtaPhrase(etaSeconds)}.`;
    case 'DELIVERED':
      return 'Your order has been delivered.';
    case 'CANCELLED':
      return 'Your order has been cancelled.';
    case 'UNKNOWN':
    default:
      if (order.status === 'PLACED' && order.paymentStatus === 'SUCCEEDED') {
        return 'Your payment is confirmed and your order is waiting for the restaurant to accept it.';
      }
      return `Your order is currently in ${order.status} status.`;
  }
}

const TOOL_TO_SOURCE: Record<SupportToolName, string> = {
  get_order_status: 'order_status',
  get_dispatch_status: 'dispatch_status',
  get_rider_location: 'rider_location',
  get_order_eta: 'order_eta',
  classify_delay_reason: 'delay_classifier',
};

export async function answerSupportQuestion(
  db: Database,
  redis: RedisClientWrapper,
  env: Env,
  actor: AuthTokenPayload,
  input: SupportAskInput,
  openRouterClient: OpenRouterClient,
): Promise<SupportResponse> {
  // 1. Enforce order existence & ownership BEFORE any tool or AI call.
  const order = await loadAuthorizedOrderContext(db, input.order_id, actor);

  // 2. Ask OpenRouter (if configured & healthy) to select read-only tools.
  const aiSelection = await openRouterClient.requestToolSelection({
    orderId: order.orderId,
    question: input.question,
  });

  const validatedTools = new Set<SupportToolName>();
  if (aiSelection.ok) {
    for (const tc of aiSelection.toolCalls) {
      const check = validateToolCall(tc.function.name, tc.function.arguments, order.orderId);
      if (check.valid) {
        validatedTools.add(check.toolName);
      }
    }
  }

  const mode: 'ai' | 'fallback' = aiSelection.ok && validatedTools.size > 0 ? 'ai' : 'fallback';

  // 3. Execute grounded, read-only data fetches from PostgreSQL & Redis.
  const [dispatch, riderLoc] = await Promise.all([
    fetchDispatchStatus(db, order.orderId),
    fetchRiderLocationData(redis, env, order.confirmedRiderId),
  ]);

  const delayReason = classifyDelayReasonFromFacts(order, dispatch, riderLoc);
  const etaSeconds = computeOrderEtaFromFacts(env, order, riderLoc);
  const answer = renderGroundedAnswer(order, delayReason, etaSeconds, riderLoc);

  // Record which verified sources grounded this response.
  const sources = new Set<string>(['order_status', 'delay_classifier']);
  for (const tool of validatedTools) {
    sources.add(TOOL_TO_SOURCE[tool]);
  }
  if (order.status === 'READY' && order.confirmedRiderId === null) {
    sources.add('dispatch_status');
  }
  if (order.confirmedRiderId !== null) {
    sources.add('rider_location');
    sources.add('order_eta');
  }

  return {
    answer,
    order_id: order.orderId,
    status: order.status,
    delay_reason: delayReason,
    eta_seconds: etaSeconds,
    sources: Array.from(sources),
    mode,
  };
}
