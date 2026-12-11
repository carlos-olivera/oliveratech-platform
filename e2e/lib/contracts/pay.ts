import { z } from 'zod';

/**
 * Payment gateway provider (merchant REST API) contract used by the simulator and T1. Request schemas are
 * strict (what the platform must send); response fixtures are sanitised copies of production-observed
 * payloads (fake ids, made-up amounts).
 */
const amount2 = z
  .number()
  .positive()
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'at most 2 decimals');

export const createChargeRequest = z.strictObject({
  amount: amount2,
  description: z.string().min(1).max(120),
  usoUnico: z.literal(true),
  externalReference: z
    .string()
    .regex(/^quo_[A-Za-z0-9-]+$/)
    .max(100),
  metadata: z.strictObject({
    orderId: z.string().regex(/^ord_[A-Za-z0-9-]+$/),
    quoteId: z.string().regex(/^quo_[A-Za-z0-9-]+$/),
  }),
  tiempoDuracion: z.number().int().min(1).max(999).optional(),
  nombreComercio: z.string().max(20).optional(),
});
export type CreateChargeRequest = z.infer<typeof createChargeRequest>;

/** The platform derives it from the quote and attempt number (`oat-q-` + 40 hex). */
export const idempotencyKeyHeader = z.string().regex(/^oat-q-[0-9a-f]{40}$/);

export const chargeData = z
  .object({
    chargeId: z.string().regex(/^ch_[0-9a-f]{32}$/),
    reference: z.string().regex(/^KPY-[0-9a-f]{16}$/),
    status: z.enum(['qr_issued', 'paid', 'paid_late', 'expired', 'cancelled', 'failed']),
    amount: z.string().regex(/^\d+\.\d{2}$/),
    amountCents: z.number().int().positive(),
    currency: z.literal('BOB'),
    description: z.string(),
    externalReference: z.string(),
    metadata: z.object({ orderId: z.string(), quoteId: z.string() }),
    provider: z.string(),
    providerPaymentId: z.string().regex(/^\d{20}$/),
    qr: z.object({
      payload: z.string().nullable(),
      imagePngBase64: z.string().nullable(),
      expiresAt: z.string(),
    }),
    expiresAt: z.string(),
    qrParams: z.record(z.string(), z.unknown()),
    paidAt: z.string().nullable(),
    payer: z.unknown().nullable(),
    amountMismatch: z.boolean().nullable(),
    failureReason: z.string().nullable(),
    cancelledAt: z.string().nullable(),
    createdAt: z.string(),
    serverDate: z.object({ today: z.string(), timezone: z.string() }),
    qrPayable: z.boolean(),
    qr_image_url: z.string().url().nullable(),
    qr_page_url: z.string().url().nullable(),
    qr_link_expires_at: z.string().nullable(),
  })
  .strict();
export type ChargeData = z.infer<typeof chargeData>;

export const okEnvelope = <T extends z.ZodType>(data: T) => z.strictObject({ ok: z.literal(true), data });
export const errorEnvelope = z.strictObject({
  ok: z.literal(false),
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

/** Documented flat shape of GET /v1/limits. */
export const limitsData = z
  .object({
    currency: z.literal('BOB'),
    perTx: z.string(),
    weeklyLimit: z.string(),
    weeklyUsed: z.string(),
    weeklyRemaining: z.string(),
    cents: z.object({
      perTxCents: z.number().int(),
      weeklyLimitCents: z.number().int(),
      weeklyUsedCents: z.number().int(),
      weeklyRemainingCents: z.number().int(),
    }),
    windowDays: z.number().int(),
    demoEndsAt: z.string().nullable(),
    status: z.string(),
  })
  .strict();

export const paymentStatusData = z
  .object({
    chargeId: z.string(),
    status: z.string(),
    paid: z.boolean(),
    paidAt: z.string().nullable(),
    amountCents: z.number().int(),
    currency: z.string(),
  })
  .strict();

/** Webhook body (`{id, type, apiVersion, data}`), signed over the raw bytes. */
export const webhookEvent = z.strictObject({
  id: z.string().regex(/^evt_[A-Za-z0-9_-]+$/),
  type: z.string().regex(/^[a-z_]+\.[a-z_]+$/),
  apiVersion: z.literal('2026-11-10'),
  createdAt: z.string(),
  data: z
    .object({
      chargeId: z.string(),
      reference: z.string(),
      externalReference: z.string(),
      status: z.string(),
      amount: z.string(),
      amountCents: z.number().int(),
      currency: z.string(),
      late: z.boolean(),
      amountMismatch: z.boolean(),
      paidAt: z.string().nullable(),
      provider: z.string(),
      providerPaymentId: z.string(),
      payer: z.object({ providerTxId: z.string() }).nullable(),
    })
    .strict(),
});
export type WebhookEvent = z.infer<typeof webhookEvent>;

/** Sanitised production-observed 201 body: QR delivered as an image only (`qr.payload: null`, B1). */
export const FIXTURE_CHARGE_CREATED = {
  ok: true,
  data: {
    chargeId: 'ch_0123456789abcdef0123456789abcdef',
    reference: 'KPY-0123456789abcdef',
    status: 'qr_issued',
    amount: '139.00',
    amountCents: 13900,
    currency: 'BOB',
    description: 'Pedido 0123456789ab',
    externalReference: 'quo_00000000-0000-4000-8000-000000000001',
    metadata: {
      orderId: 'ord_00000000-0000-4000-8000-0123456789ab',
      quoteId: 'quo_00000000-0000-4000-8000-000000000001',
    },
    provider: 'gateway',
    providerPaymentId: '00000000000000000001',
    qr: { payload: null, imagePngBase64: 'iVBORw0KGgo=', expiresAt: '2026-12-01T12:15:00.000Z' },
    expiresAt: '2026-12-01T12:15:00.000Z',
    qrParams: {
      fechaVencimiento: '2026-12-01',
      tiempoDuracion: 15,
      pos: 'KAIA-Pay',
      cajero: 'Agentic',
      canal: 'WEB',
      nombreComercio: null,
      usoUnico: true,
      rule: 'today_default_duration',
      requested: { usoUnico: true },
    },
    paidAt: null,
    payer: null,
    amountMismatch: null,
    failureReason: null,
    cancelledAt: null,
    createdAt: '2026-12-01T12:00:00.000Z',
    serverDate: { today: '2026-12-01', timezone: 'America/La_Paz' },
    qrPayable: true,
    qr_image_url: 'https://pay.sandbox.test/q/AbCdEf123456.png',
    qr_page_url: 'https://pay.sandbox.test/q/AbCdEf123456',
    qr_link_expires_at: '2026-12-01T12:15:00.000Z',
  },
} as const;

export const FIXTURE_LIMITS = {
  ok: true,
  data: {
    currency: 'BOB',
    perTx: '5000.00',
    weeklyLimit: '200000.00',
    weeklyUsed: '0.00',
    weeklyRemaining: '200000.00',
    cents: {
      perTxCents: 500000,
      weeklyLimitCents: 20000000,
      weeklyUsedCents: 0,
      weeklyRemainingCents: 20000000,
    },
    windowDays: 7,
    demoEndsAt: null,
    status: 'active',
  },
} as const;

export const FIXTURE_ERROR_DEFINITIVE = {
  ok: false,
  error: { code: 'MERCHANT_INACTIVE', message: 'Merchant is not active' },
} as const;
