import crypto from 'node:crypto';
import { z } from 'zod';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export const orderItemSchema = z.object({
  item_id: z.string().min(1).optional(),
  name: z.string().min(1).max(200),
  quantity: z.number().int().min(1).max(100),
  price: z.number().finite().min(0).max(100000),
});

export const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(orderItemSchema).min(1).max(100),
  total: z.number().finite().min(0).max(1000000).optional(),
  delivery_location: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().min(1).max(500).optional(),
});

export type OrderItemInput = z.infer<typeof orderItemSchema>;
export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;

/**
 * Converts a decimal currency amount to integer minor units (e.g. cents/paise)
 * to avoid IEEE-754 floating-point drift during total validation.
 */
export function toMinorUnits(amount: number): number {
  return Math.round(amount * 100);
}

export function fromMinorUnits(minor: number): number {
  return Number((minor / 100).toFixed(2));
}

export function computeItemsTotalMinor(items: OrderItemInput[]): number {
  return items.reduce((sum, item) => sum + toMinorUnits(item.price) * item.quantity, 0);
}

/**
 * Produces a deterministic SHA-256 hash of the validated order payload
 * so idempotency conflict checks are insensitive to JSON key ordering.
 */
export function hashOrderPayload(input: CreateOrderInput, computedTotalMinor: number): string {
  const canonical = {
    restaurant_id: input.restaurant_id,
    items: input.items.map((item) => ({
      item_id: item.item_id ?? null,
      name: item.name,
      quantity: item.quantity,
      price_minor: toMinorUnits(item.price),
    })),
    total_minor: computedTotalMinor,
    delivery_location: {
      lat: input.delivery_location.lat,
      lng: input.delivery_location.lng,
    },
  };

  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
