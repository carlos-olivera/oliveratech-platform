import type { ChargeQr } from '../domain/model.js';

/**
 * Payment provider port. The provider is a *client* concern: we request charges and read status,
 * but payment confirmation comes exclusively from verified webhook events (PaymentEventVerifier).
 */
export interface CreateChargeRequest {
  quoteId: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  /** Non-PII description (glosa), ≤ 120 chars. */
  description: string;
  /** Deterministic key derived from the quote id; the provider dedupes on it. */
  idempotencyKey: string;
}

export interface ProviderCharge {
  providerChargeId: string;
  reference: string;
  status: string;
  /** Amount as reported by the provider, already converted to minor units for comparison. */
  amountMinor: number;
  /** `amountCents` as reported by the provider (must equal amountMinor and the requested amount). */
  amountCents: number;
  currency: string;
  expiresAt: Date;
  qr: ChargeQr;
}

/** Informational only. NEVER used to transition an order to paid. */
export interface ProviderPaymentStatus {
  status: string;
  paid: boolean;
  paidAt: string | null;
  amountCents: number | null;
  currency: string | null;
}

export interface ProviderLimits {
  perChargeMaxMinor: number;
  windowRemainingMinor: number;
  /** Raw field names that were used, for diagnostics (TODO-sync-with-kaia-pay). */
  source: string;
}

export interface SettlementInfo {
  dispersionId: string | null;
  grossMinor: number | null;
  commissionMinor: number | null;
  netMinor: number | null;
  count: number | null;
  lastSyncedAt: string | null;
  status: string | null;
}

export interface PaymentProvider {
  readonly name: string;
  createCharge(req: CreateChargeRequest): Promise<ProviderCharge>;
  getPaymentStatus(ref: { chargeId: string } | { reference: string }): Promise<ProviderPaymentStatus>;
  getLimits(): Promise<ProviderLimits>;
  /** Read-only settlement backup (finance_supervisor). */
  getLatestSettlement(): Promise<SettlementInfo>;
}

/**
 * Minimized, provider-neutral projection of an event payload. Only these fields are persisted;
 * unknown fields (and unmasked payer data, if any) are dropped.
 */
export interface EventChargeData {
  chargeId: string | null;
  reference: string | null;
  externalReference: string | null;
  status: string | null;
  /** Decimal amount exactly as sent (string form), for exact comparison. */
  amount: string | null;
  amountCents: number | null;
  currency: string | null;
  late: boolean;
  amountMismatch: boolean;
  failureReason: string | null;
  paidAt: string | null;
  /** Optional settlement rail name reported by the provider (e.g. the acquirer). */
  rail: string | null;
  providerPaymentId: string | null;
  payerProviderTxId: string | null;
}

export interface EventSettlementData {
  dispersionId: string | null;
  grossMinor: number | null;
  commissionMinor: number | null;
  netMinor: number | null;
  count: number | null;
  currency: string | null;
  status: string | null;
  lastSyncedAt: string | null;
}

export interface NormalizedEventData {
  charge: EventChargeData | null;
  settlement: EventSettlementData | null;
  merchantStatus: string | null;
}

/** A webhook event whose signature, timestamp and identity have been verified. */
export interface VerifiedPaymentEvent {
  provider: string;
  eventId: string;
  eventType: string;
  signedAt: Date;
  data: NormalizedEventData;
}

export interface WebhookRequest {
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
  receivedAt: Date;
}

export type VerificationResult = { ok: true; event: VerifiedPaymentEvent } | { ok: false; reason: string };

export interface PaymentEventVerifier {
  readonly provider: string;
  verify(req: WebhookRequest): VerificationResult;
}

/** Thrown by provider adapters with a stable error code from the provider envelope. */
export class ProviderError extends Error {
  constructor(
    readonly providerCode: string,
    message: string,
    readonly httpStatus: number | null = null,
    /** Safe diagnostics only (e.g. schema issue paths/codes of a malformed payload): never payload data. */
    readonly details: { issues?: Array<{ path: string; code: string }> } | null = null,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
