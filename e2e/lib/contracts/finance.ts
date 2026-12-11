import { z } from 'zod';

/** Finance agent webhook (platform → finance agent), signed `X-OT-Signature: t=…,v1=…`. */
export const financeWebhookBody = z
  .object({
    event: z.string().regex(/^rc\.[a-z_.]+$/),
    delivery_id: z.string().min(1),
    occurred_at: z.string(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    order: z.unknown().nullable(),
    balance: z.object({ low_threshold: z.string() }).passthrough(),
    billing_name: z.string().nullable(),
  })
  .passthrough();
