import { createHash } from 'node:crypto';
import type {
  CreateChargeRequest,
  PaymentProvider,
  ProviderCharge,
  ProviderLimits,
  ProviderPaymentStatus,
  SettlementInfo,
} from '../../ports/payments.js';
import { ProviderError } from '../../ports/payments.js';

/**
 * FAKE payment provider — a test double for unit tests and local development (PAYMENT_PROVIDER=fake).
 * It never moves money. It mimics provider idempotency (same key → same charge) and can be scripted
 * to misbehave so the fail-closed paths can be tested. Rejected at boot when NODE_ENV=production.
 */
export class FakePaymentProvider implements PaymentProvider {
  readonly name: string;
  readonly calls: CreateChargeRequest[] = [];
  private readonly byKey = new Map<string, { req: CreateChargeRequest; charge: ProviderCharge }>();
  /** Scripted provider errors for the next createCharge calls (consumed in order). */
  readonly nextErrors: Array<ProviderError | Error> = [];
  /** If set, the provider reports this amount instead of the requested one (mismatch tests). */
  reportAmountCentsOverride: number | null = null;
  limits: ProviderLimits | Error = {
    perChargeMaxMinor: 1_000_000,
    windowRemainingMinor: 5_000_000,
    source: 'fake',
  };
  statusOverride: ProviderPaymentStatus | null = null;
  settlement: SettlementInfo = {
    dispersionId: null,
    grossMinor: null,
    commissionMinor: null,
    netMinor: null,
    count: null,
    lastSyncedAt: null,
    status: null,
  };

  constructor(
    private readonly now: () => Date = () => new Date(),
    name = 'kaia-pay',
  ) {
    // Defaults to the same provider name as the real adapter so webhook fixtures exercise the same path.
    this.name = name;
  }

  async createCharge(req: CreateChargeRequest): Promise<ProviderCharge> {
    this.calls.push(req);
    const scripted = this.nextErrors.shift();
    if (scripted) throw scripted;
    const prior = this.byKey.get(req.idempotencyKey);
    if (prior) {
      if (prior.req.amountMinor !== req.amountMinor || prior.req.currency !== req.currency) {
        throw new ProviderError('IDEMPOTENCY_KEY_REUSED', 'Same key, different params', 409);
      }
      return prior.charge;
    }
    const n = this.byKey.size + 1;
    // Ids derive from the idempotency key (unique per quote), not from a per-instance counter: a
    // counter restarts with the process and collides with charges already stored in Postgres.
    const digest = createHash('sha256').update(req.idempotencyKey).digest('hex');
    const hex = digest.slice(0, 16).toUpperCase();
    const reported = this.reportAmountCentsOverride ?? req.amountMinor;
    const charge: ProviderCharge = {
      providerChargeId: `ch_fake_${digest.slice(16, 40)}`,
      reference: `KPY-${hex}`,
      status: 'qr_issued',
      amountMinor: reported,
      amountCents: reported,
      currency: req.currency,
      expiresAt: new Date(this.now().getTime() + 15 * 60_000),
      qr: {
        payload: `FAKE-QR-PAYLOAD-${n}`,
        imagePngBase64: null,
        imageUrl: `https://example.invalid/fake-qr/${n}.png`,
        pageUrl: `https://example.invalid/fake-qr/${n}`,
      },
    };
    this.byKey.set(req.idempotencyKey, { req, charge });
    return this.chargeOverride ? { ...charge, ...this.chargeOverride } : charge;
  }

  /**
   * Test hook: fields the provider reports instead of the fresh values, e.g. to simulate an
   * idempotency replay of a charge created earlier that has since expired, been paid or failed.
   */
  chargeOverride: Partial<ProviderCharge> | null = null;

  async getPaymentStatus(): Promise<ProviderPaymentStatus> {
    return (
      this.statusOverride ?? {
        status: 'qr_issued',
        paid: false,
        paidAt: null,
        amountCents: null,
        currency: null,
      }
    );
  }

  async getLimits(): Promise<ProviderLimits> {
    if (this.limits instanceof Error) throw this.limits;
    return this.limits;
  }

  async getLatestSettlement(): Promise<SettlementInfo> {
    return this.settlement;
  }
}
