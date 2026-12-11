import { z } from 'zod';

/** Resend HTTP API contract: outbound e-mail and Inbound (received e-mail) reads. */
export const sendEmailRequest = z.strictObject({
  from: z.string().min(3),
  to: z.array(z.string().email()).length(1),
  subject: z.string().min(1),
  text: z.string().min(1),
  reply_to: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  tags: z.array(z.strictObject({ name: z.string(), value: z.string().regex(/^[A-Za-z0-9_-]+$/) })).min(1),
  attachments: z
    .array(z.strictObject({ filename: z.string(), content: z.string(), content_type: z.string() }))
    .optional(),
});
export const sendEmailResponse = z.strictObject({ id: z.string() });

export const receivedEmail = z
  .object({
    object: z.literal('email'),
    id: z.string(),
    from: z.string(),
    to: z.array(z.string()),
    subject: z.string(),
    text: z.string(),
    message_id: z.string(),
    in_reply_to: z.string().nullable(),
    references: z.string().nullable(),
    headers: z.record(z.string(), z.string()),
    authentication: z.object({
      dkim: z.array(z.object({ result: z.string(), domain: z.string() })),
      dmarc: z.object({ result: z.string() }),
    }),
    attachments: z.array(
      z.object({ id: z.string(), filename: z.string(), content_type: z.string(), size: z.number() }),
    ),
  })
  .strict();
/** GET /emails/receiving/:id/attachments/:attachmentId (fields the client reads + the documented rest). */
export const attachmentMeta = z
  .object({
    object: z.literal('attachment'),
    id: z.string(),
    filename: z.string(),
    content_type: z.string(),
    download_url: z.string().url(),
    expires_at: z.string(),
  })
  .strict();

export const FIXTURE_SEND_RESPONSE = { id: 'e2e-email-00000001' } as const;
