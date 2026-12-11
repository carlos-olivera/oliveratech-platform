import { z } from 'zod';

/** WhatsApp Cloud API (Graph) contract: outbound messages and the inbound webhook payload. */
export const sendMessageRequest = z.union([
  z.strictObject({
    messaging_product: z.literal('whatsapp'),
    recipient_type: z.literal('individual'),
    to: z.string().regex(/^\d{6,20}$/),
    type: z.literal('text'),
    text: z.strictObject({ preview_url: z.literal(false), body: z.string().min(1).max(4096) }),
  }),
  z.strictObject({
    messaging_product: z.literal('whatsapp'),
    recipient_type: z.literal('individual'),
    to: z.string().regex(/^\d{6,20}$/),
    type: z.literal('template'),
    template: z.strictObject({
      name: z.string().regex(/^[a-z0-9_]+$/),
      language: z.strictObject({ code: z.string() }),
      components: z.array(z.unknown()).optional(),
    }),
  }),
]);
export const sendMessageResponse = z.strictObject({
  messaging_product: z.literal('whatsapp'),
  contacts: z.array(z.strictObject({ input: z.string(), wa_id: z.string() })),
  messages: z.array(z.strictObject({ id: z.string() })).length(1),
});

/** Minimal inbound text message notification as Meta sends it. */
export function inboundTextPayload(o: {
  phoneNumberId: string;
  wabaId: string;
  from: string;
  wamid: string;
  text: string;
  at: Date;
}) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: o.wabaId,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '59100000000', phone_number_id: o.phoneNumberId },
              contacts: [{ profile: { name: 'Cliente E2E' }, wa_id: o.from }],
              messages: [
                {
                  from: o.from,
                  id: o.wamid,
                  timestamp: String(Math.floor(o.at.getTime() / 1000)),
                  type: 'text',
                  text: { body: o.text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export const FIXTURE_SEND_RESPONSE = {
  messaging_product: 'whatsapp',
  contacts: [{ input: '59170000001', wa_id: '59170000001' }],
  messages: [{ id: 'wamid.E2E0000000000000001' }],
} as const;
