import { z } from 'zod';

export const supportAskSchema = z.object({
  order_id: z.string().min(1).max(128),
  question: z.string().trim().min(1).max(500),
});

export type SupportAskInput = z.infer<typeof supportAskSchema>;

export const DELAY_REASONS = [
  'PAYMENT_PENDING',
  'RESTAURANT_PREPARATION',
  'WAITING_FOR_RIDER',
  'NO_RIDER_AVAILABLE',
  'OFFER_TIMEOUT',
  'RIDER_OFFLINE',
  'DELIVERY_IN_PROGRESS',
  'DELIVERED',
  'CANCELLED',
  'UNKNOWN',
] as const;

export type DelayReason = (typeof DELAY_REASONS)[number];

export type SupportToolName =
  | 'get_order_status'
  | 'get_dispatch_status'
  | 'get_rider_location'
  | 'get_order_eta'
  | 'classify_delay_reason';

export interface SupportResponse {
  answer: string;
  order_id: string;
  status: string;
  delay_reason: DelayReason;
  eta_seconds: number | null;
  sources: string[];
  mode: 'ai' | 'fallback';
}
