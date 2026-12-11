import { z } from 'zod';

/** PostHog ingestion contract: server batch (/batch/) and the landing relay's single capture (/i/v0/e/). */
const eventProps = z.record(z.string(), z.unknown()).refine((p) => p.$process_person_profile === false, {
  message: 'person profiles must be disabled',
});
export const batchRequest = z.strictObject({
  api_key: z.string().regex(/^phc_[A-Za-z0-9]+$/),
  batch: z
    .array(
      z.strictObject({
        event: z.string().regex(/^[a-z_]+$/),
        distinct_id: z.string().min(1),
        properties: eventProps,
        timestamp: z.string(),
      }),
    )
    .min(1),
});
export const captureRequest = z.strictObject({
  api_key: z.string().regex(/^phc_[A-Za-z0-9]+$/),
  event: z.string().regex(/^[a-z_]+$/),
  distinct_id: z.string().min(1),
  timestamp: z.string(),
  properties: eventProps,
});
