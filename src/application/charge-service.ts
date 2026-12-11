import { createHash } from 'node:crypto';
import { DomainError, notFound } from '../domain/errors.js';
import type { Charge, Order, Quote } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import { ProviderError, type ProviderCharge, type ProviderLimits } from '../ports/payments.js';
import type { Repos } from '../ports/repositories.js';
import { assertBillingReady } from './billing-identity-service.js';
import { analyticsOf, type AppContext, createBoardTask, invoicingOf } from './context.js';
import { isOrderPaid, loadOrder, transitionOrder } from './orders.js';
import { sameRefs } from './quote-service.js';
import type { RcBalanceService } from './rc-balance-service.js';

/**
 * Idempotency key for the provider's `Idempotency-Key` header (8–64 chars). Derived only from the
 * quote id: one quote → at most one charge, so retries always reuse the same key.
 */
export function chargeIdempotencyKey(quoteId: string): string {
  return `oat-q-${createHash('sha256').update(`charge:${quoteId}`).digest('hex').slice(0, 40)}`;
}

/**
 * Outcome-unknown provider errors: no HTTP status (network/timeout), 5xx (incl. proxy errors with
 * non-JSON bodies) or 429. Everything else (4xx, malformed 2xx) is a definitive answer.
 */
export function isTransientProviderError(e: ProviderError): boolean {
  return e.httpStatus === null || e.httpStatus >= 500 || e.httpStatus === 429;
}

export interface ChargeServiceOptions {
  /** Retries for provider `IDEMPOTENCY_IN_PROGRESS` (same key, backoff). */
  inProgressRetries: number;
  backoffMs: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type IssueChargeResult =
  | { status: 'charge_issued'; charge: Charge; reused: boolean }
  | { status: 'awaiting_human'; reason: string }
  /** The provider reports the (replayed) charge as already paid: no QR is offered; wait for the webhook. */
  | { status: 'awaiting_payment_confirmation' };

export class ChargeService {
  private limitsCache: { value: ProviderLimits; at: number } | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly opts: ChargeServiceOptions = { inProgressRetries: 3, backoffMs: 500 },
    /** Wholesaler balance gate (OT_RC_ENABLED=true); null keeps the ungated behaviour. */
    private readonly rc: RcBalanceService | null = null,
  ) {}

  private async escalate(tx: Repos, order: Order, reason: string, refs: Record<string, string>) {
    await createBoardTask(tx, this.ctx, {
      kind: 'payment_review',
      reason,
      orderId: order.id,
      leadId: order.leadId,
      refs,
      createdBy: 'system:charge-service',
    });
  }

  /** Reads provider limits (short cache). Any failure propagates: no limits → no charge. */
  private async limits(): Promise<ProviderLimits> {
    const ttl = this.ctx.rules.providerLimitsCacheSeconds * 1000;
    const now = this.ctx.clock.now().getTime();
    if (this.limitsCache && now - this.limitsCache.at < ttl) return this.limitsCache.value;
    const value = await this.ctx.payments.getLimits();
    this.limitsCache = { value, at: now };
    return value;
  }

  async issueCharge(quoteId: string): Promise<IssueChargeResult> {
    const { repos, clock } = this.ctx;
    const quote = await repos.quotes.get(quoteId);
    if (!quote) throw notFound('Quote', quoteId);
    let order = await loadOrder(repos, quote.orderId);
    if (order.currentQuoteId !== quote.id)
      throw new DomainError('quote_not_chargeable', 'Quote is not the current quote of its order');

    const existing = await repos.charges.getByQuote(quote.id);
    if (existing && existing.status === 'qr_issued') {
      // Reuse only a QR that is still payable: order still waiting for it, quote and QR not expired.
      if (order.state !== 'charge_issued') {
        throw new DomainError('quote_not_chargeable', `Order is ${order.state}`);
      }
      const at = clock.now();
      const quoteExpired = at >= quote.validUntil;
      const qrExpired = existing.expiresAt !== null && at >= existing.expiresAt;
      if (quoteExpired || qrExpired) {
        await this.ctx.tx.run(async (tx) => {
          if (qrExpired) await tx.charges.update(existing.id, { status: 'expired', updatedAt: at });
          // A late payment can still arrive; it is then recorded and held for review (never auto-provisioned).
          await transitionOrder(tx, order, 'expired', at);
        });
        throw new DomainError(
          quoteExpired ? 'quote_expired' : 'quote_not_chargeable',
          'The QR or its quote has expired; an expired QR is never reopened — create a new quote',
        );
      }
      return { status: 'charge_issued', charge: existing, reused: true };
    }
    if (existing && existing.status !== 'creating') {
      throw new DomainError(
        'quote_not_chargeable',
        `A charge for this quote already ended as ${existing.status}; a new quote is required`,
      );
    }

    if (order.state !== 'quoted') throw new DomainError('quote_not_chargeable', `Order is ${order.state}`);
    const now = clock.now();
    if (now >= quote.validUntil) {
      await this.ctx.tx.run((tx) => transitionOrder(tx, order, 'expired', now));
      throw new DomainError('quote_expired', 'Quote has expired; create a new quote');
    }
    if (!order.acceptedPolicies || !sameRefs(order.acceptedPolicies, quote.policyRefs)) {
      throw new DomainError(
        'terms_not_accepted',
        'Customer must accept the disclosed policies (accept_quote_terms) before charging',
      );
    }
    // Pending-balance orders: no QR before the customer accepted the activation notice.
    if (this.rc?.appliesTo(order.productType)) await this.rc.assertChargeable(order);

    // SIAT invoice: who it is issued to (or the explicit "sin factura" choice) must be known before the QR
    // (fail closed, no provider call).
    if (invoicingOf(this.ctx).requireBillingIdentity) await assertBillingReady(repos, order);

    // Provider limits are checked BEFORE issuing a QR. Unreadable limits → fail closed.
    let limits: ProviderLimits;
    try {
      limits = await this.limits();
    } catch (e) {
      this.ctx.logger.warn('provider limits unavailable; refusing to charge', { quoteId, err: e });
      throw new DomainError('provider_error', 'Payment provider limits could not be read; charge not issued');
    }
    const limitReason =
      quote.amountMinor > limits.perChargeMaxMinor
        ? 'provider_per_charge_limit_exceeded'
        : quote.amountMinor > limits.windowRemainingMinor
          ? 'provider_window_limit_exceeded'
          : null;
    if (limitReason) {
      await this.ctx.tx.run(async (tx) => {
        order = await transitionOrder(tx, order, 'awaiting_human', now, limitReason);
        await createBoardTask(tx, this.ctx, {
          kind: 'cap_review',
          reason: limitReason,
          orderId: order.id,
          leadId: order.leadId,
          refs: { quoteId: quote.id },
          createdBy: 'system:charge-service',
        });
      });
      return { status: 'awaiting_human', reason: limitReason };
    }

    let charge = existing;
    if (!charge) {
      charge = {
        id: this.ctx.ids.next('chg'),
        quoteId: quote.id,
        orderId: order.id,
        provider: this.ctx.payments.name,
        idempotencyKey: chargeIdempotencyKey(quote.id),
        amountMinor: quote.amountMinor,
        currency: quote.currency,
        status: 'creating',
        providerChargeId: null,
        providerReference: null,
        expiresAt: null,
        qr: null,
        createdAt: now,
        updatedAt: now,
      };
      // Unique per quote: a concurrent caller gets `conflict` here instead of a second provider call.
      try {
        await repos.charges.insert(charge);
      } catch (e) {
        if (e instanceof DomainError && e.code === 'conflict') {
          throw new DomainError(
            'charge_in_progress',
            'A charge for this quote is being created; retry shortly',
          );
        }
        throw e;
      }
    }
    return this.createAtProvider(order, quote, charge);
  }

  private async createAtProvider(order: Order, quote: Quote, charge: Charge): Promise<IssueChargeResult> {
    const sleep = this.opts.sleep ?? defaultSleep;
    let pc: ProviderCharge | null = null;
    for (let attempt = 0; ; attempt++) {
      try {
        pc = await this.ctx.payments.createCharge({
          quoteId: quote.id,
          orderId: order.id,
          amountMinor: charge.amountMinor,
          currency: charge.currency,
          description: `Pedido ${order.id.slice(-12)}`,
          idempotencyKey: charge.idempotencyKey,
        });
        break;
      } catch (e) {
        if (e instanceof ProviderError && e.providerCode === 'IDEMPOTENCY_IN_PROGRESS') {
          if (attempt < this.opts.inProgressRetries) {
            await sleep(this.opts.backoffMs * 2 ** attempt);
            continue;
          }
          // Leave the charge in `creating`; a later call retries with the same key.
          throw new DomainError(
            'charge_in_progress',
            'Provider is still processing this charge; retry later',
          );
        }
        if (e instanceof ProviderError && isTransientProviderError(e)) {
          // 5xx / 429 / no HTTP status: the provider may or may not have created the charge. Keep
          // `creating` so a retry reuses the same Idempotency-Key and gets the original charge back.
          this.ctx.logger.warn('provider createCharge transient error; outcome unknown', {
            chargeId: charge.id,
            errorCode: e.providerCode,
          });
          throw new DomainError(
            'charge_in_progress',
            'Payment provider temporarily unavailable; retry later (same idempotency key)',
          );
        }
        if (e instanceof ProviderError) {
          // Definitive provider rejection (e.g. IDEMPOTENCY_KEY_REUSED is a bug on our side, merchant not
          // active, validation). Fail closed and escalate.
          await this.ctx.tx.run(async (tx) => {
            await tx.charges.update(charge.id, { status: 'failed', updatedAt: this.ctx.clock.now() });
            const o = await loadOrder(tx, order.id);
            await transitionOrder(
              tx,
              o,
              'awaiting_human',
              this.ctx.clock.now(),
              `provider_error:${e.providerCode}`,
            );
            await this.escalate(tx, o, `provider_error:${e.providerCode}`, {
              chargeId: charge.id,
              quoteId: quote.id,
            });
          });
          throw new DomainError(
            'provider_error',
            `Payment provider rejected the charge (${e.providerCode}); escalated`,
          );
        }
        // Network/timeout: outcome unknown. Keep `creating`; retrying with the same key is safe.
        this.ctx.logger.warn('provider createCharge failed with unknown outcome', {
          chargeId: charge.id,
          err: e,
        });
        throw new DomainError(
          'charge_in_progress',
          'Payment provider unavailable; retry later (same idempotency key)',
        );
      }
    }

    const mismatch =
      pc.amountMinor !== charge.amountMinor ||
      pc.amountCents !== charge.amountMinor ||
      pc.currency !== charge.currency;
    if (mismatch) {
      await this.ctx.tx.run(async (tx) => {
        await tx.charges.update(charge.id, {
          status: 'rejected_mismatch',
          providerChargeId: pc.providerChargeId,
          providerReference: pc.reference,
          updatedAt: this.ctx.clock.now(),
        });
        const o = await loadOrder(tx, order.id);
        await transitionOrder(tx, o, 'awaiting_human', this.ctx.clock.now(), 'provider_amount_mismatch');
        await this.escalate(tx, o, 'provider_amount_mismatch', {
          chargeId: charge.id,
          providerChargeId: pc.providerChargeId,
        });
      });
      throw new DomainError(
        'provider_amount_mismatch',
        'Provider returned a different amount/currency; charge not offered to customer',
      );
    }

    // The provider may answer a same-key retry with the charge it created earlier (idempotency
    // replay), possibly after the QR expired or ended. Only a still-payable `qr_issued` charge inside
    // the quote's validity may be offered to the customer.
    const now = this.ctx.clock.now();
    const ids = { providerChargeId: pc.providerChargeId, providerReference: pc.reference, updatedAt: now };
    const quoteExpired = now >= quote.validUntil;
    const qrExpired = pc.status === 'expired' || now.getTime() >= pc.expiresAt.getTime();
    if (quoteExpired || qrExpired) {
      await this.ctx.tx.run(async (tx) => {
        // Keep provider ids so a late verified payment can still be matched (and held for review).
        await tx.charges.update(charge.id, { ...ids, status: 'expired', expiresAt: pc.expiresAt });
        const o = await loadOrder(tx, order.id);
        if (o.state === 'quoted') await transitionOrder(tx, o, 'expired', now);
      });
      throw new DomainError(
        quoteExpired ? 'quote_expired' : 'quote_not_chargeable',
        'The provider returned an expired charge; an expired QR is never reopened — create a new quote',
      );
    }
    if (pc.status === 'paid' || pc.status === 'paid_late') {
      // Already paid at the provider: record ids, never re-offer the QR, wait for the verified webhook.
      await this.ctx.tx.run(async (tx) => {
        await tx.charges.update(charge.id, {
          ...ids,
          status: 'qr_issued',
          expiresAt: pc.expiresAt,
          qr: pc.qr,
        });
        const o = await loadOrder(tx, order.id);
        await transitionOrder(tx, o, 'charge_issued', now);
      });
      this.decrementCachedWindow(charge.amountMinor);
      return { status: 'awaiting_payment_confirmation' };
    }
    if (pc.status !== 'qr_issued') {
      // failed / cancelled / cancel_requested / anything unknown: fail closed and escalate.
      await this.ctx.tx.run(async (tx) => {
        await tx.charges.update(charge.id, {
          ...ids,
          status: pc.status === 'cancelled' || pc.status === 'cancel_requested' ? 'cancelled' : 'failed',
        });
        const o = await loadOrder(tx, order.id);
        await transitionOrder(tx, o, 'awaiting_human', now, `provider_charge_status:${pc.status}`);
        await this.escalate(tx, o, `provider_charge_status:${pc.status}`, { chargeId: charge.id });
      });
      throw new DomainError('provider_error', `Provider returned a charge in status ${pc.status}; escalated`);
    }

    const updated = await this.ctx.tx.run(async (tx) => {
      await tx.charges.update(charge.id, { ...ids, status: 'qr_issued', expiresAt: pc.expiresAt, qr: pc.qr });
      const o = await loadOrder(tx, order.id);
      await transitionOrder(tx, o, 'charge_issued', now);
      return (await tx.charges.get(charge.id)) as Charge;
    });
    this.decrementCachedWindow(charge.amountMinor);
    if (this.rc?.appliesTo(order.productType)) await this.rc.onChargeIssued(order.id, updated.expiresAt);
    analyticsOf(this.ctx).emit('charge_issued', order.leadId, {
      product_type: order.productType,
      provider: charge.provider,
      amount_minor: charge.amountMinor,
      currency: charge.currency,
    });
    return { status: 'charge_issued', charge: updated, reused: false };
  }

  /** Wholesaler gate view (mode, notice, acceptance, SLA); empty when the order is not gated. */
  private async fulfillmentView(order: Order) {
    if (!this.rc?.appliesTo(order.productType)) return {};
    const view = await this.rc.present(await this.rc.getGate(order.id));
    return view ? { fulfillment: view } : {};
  }

  /** Keep the cached rolling-window allowance honest between limit refreshes. */
  private decrementCachedWindow(amountMinor: number) {
    if (!this.limitsCache) return;
    this.limitsCache.value = {
      ...this.limitsCache.value,
      windowRemainingMinor: Math.max(0, this.limitsCache.value.windowRemainingMinor - amountMinor),
    };
  }

  /**
   * Order status for agents. The optional provider poll is INFORMATIONAL ONLY: it never transitions
   * the order. Only a verified `charge.paid` webhook does.
   */
  async getOrderStatus(orderId: string, opts: { pollProvider?: boolean } = {}) {
    const { repos } = this.ctx;
    const order = await loadOrder(repos, orderId);
    const quote = order.currentQuoteId ? await repos.quotes.get(order.currentQuoteId) : null;
    const charge = quote ? await repos.charges.getByQuote(quote.id) : null;
    let providerStatus: Record<string, unknown> | null = null;
    if (opts.pollProvider && charge?.providerChargeId && charge.status === 'qr_issued') {
      try {
        const s = await this.ctx.payments.getPaymentStatus({ chargeId: charge.providerChargeId });
        providerStatus = {
          provider_status: s.status,
          note:
            'Informational only. Payment is confirmed exclusively by a verified provider webhook; until then tell the ' +
            'customer the payment is pending/processing.',
        };
      } catch {
        providerStatus = { provider_status: 'unavailable' };
      }
    }
    return {
      order_id: order.id,
      state: order.state,
      paid: await isOrderPaid(repos, order),
      active: order.state === 'active',
      hold_reason: order.holdReason,
      product_type: order.productType,
      sku: order.sku,
      quantity: order.quantity,
      // Lets an agent resume a restarted purchase of the SAME lead: "<domain>, <plan> for <term>".
      domain: typeof order.facts.domain === 'string' ? order.facts.domain : null,
      quote: quote
        ? {
            quote_id: quote.id,
            term_months: quote.termMonths,
            amount_minor: quote.amountMinor,
            currency: quote.currency,
            display: formatMoney(quote),
            valid_until: quote.validUntil.toISOString(),
            expired: this.ctx.clock.now() >= quote.validUntil,
          }
        : null,
      charge: charge ? presentCharge(charge) : null,
      terms_accepted: order.acceptedPolicies !== null,
      provisioning_data_confirmed: order.confirmation !== null,
      ...(await this.fulfillmentView(order)),
      ...(providerStatus ? { provider_poll: providerStatus } : {}),
    };
  }
}

/** Pass-through of provider QR data, exactly as returned. */
export function presentCharge(c: Charge) {
  return {
    charge_id: c.id,
    status: c.status,
    amount_minor: c.amountMinor,
    currency: c.currency,
    display: formatMoney(c),
    provider_reference: c.providerReference,
    expires_at: c.expiresAt?.toISOString() ?? null,
    qr_page_url: c.qr?.pageUrl ?? null,
    qr_image_url: c.qr?.imageUrl ?? null,
    qr_payload: c.qr?.payload ?? null,
  };
}
