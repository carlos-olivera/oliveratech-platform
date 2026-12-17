import { createHash } from 'node:crypto';
import { DISCOUNT_QUESTION_ES, discountStepOf } from '../domain/discount-code.js';
import { DomainError, notFound } from '../domain/errors.js';
import type { Charge, ChargeQr, Order, Quote } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import { formatBoliviaNumericDateTime } from '../domain/time.js';
import { ProviderError, type ProviderCharge, type ProviderLimits } from '../ports/payments.js';
import type { Repos } from '../ports/repositories.js';
import { assertBillingReady } from './billing-identity-service.js';
import { assertContactReady } from './order-contact-service.js';
import {
  analyticsOf,
  type AppContext,
  createBoardTask,
  invoicingOf,
  phoneVerificationAvailable,
  waRequireContactEmail,
} from './context.js';
import { isOrderPaid, loadOrder, transitionOrder } from './orders.js';
import { sameRefs } from './quote-service.js';
import type { RcBalanceService } from './rc-balance-service.js';
import { assertWorkspaceAdminReady } from './workspace-admin-data.js';
import { workspaceSetupStatusView } from './workspace-setup-views.js';

/** Provider attempts per quote: a definitive rejection is offered to the customer as a retry first. */
export const MAX_CHARGE_ATTEMPTS = 3;

/**
 * Idempotency key for the provider's `Idempotency-Key` header (8–64 chars). Derived only from the
 * quote id and the attempt number: retries of one attempt always reuse the same key. Attempt 1 keeps
 * the original derivation (`charge:<quoteId>`); a new attempt only starts after a definitive rejection.
 */
export function chargeIdempotencyKey(quoteId: string, attempt = 1): string {
  const seed = attempt <= 1 ? `charge:${quoteId}` : `charge:${quoteId}:${attempt}`;
  return `oat-q-${createHash('sha256').update(seed).digest('hex').slice(0, 40)}`;
}

/** Attempt number of a stored charge, from its key. An unrecognised key counts as the last attempt. */
export function chargeAttemptOf(c: Pick<Charge, 'quoteId' | 'idempotencyKey'>): number {
  for (let n = 1; n <= MAX_CHARGE_ATTEMPTS; n++) {
    if (chargeIdempotencyKey(c.quoteId, n) === c.idempotencyKey) return n;
  }
  return MAX_CHARGE_ATTEMPTS;
}

/**
 * Outcome-unknown provider errors: no HTTP status (network/timeout), 5xx (incl. proxy errors with
 * non-JSON bodies) or 429. Everything else (4xx, malformed 2xx) is a definitive answer.
 */
export function isTransientProviderError(e: ProviderError): boolean {
  return e.httpStatus === null || e.httpStatus >= 500 || e.httpStatus === 429;
}

/**
 * A 2xx answer we could not read: the provider did create (or know) the charge, so it is NOT a
 * rejection. Outcome-unknown: keep `creating`, the same-key retry gets the charge back.
 */
export function isUnreadableSuccess(e: ProviderError): boolean {
  return (
    e.providerCode === 'INVALID_RESPONSE' &&
    e.httpStatus !== null &&
    e.httpStatus >= 200 &&
    e.httpStatus < 300
  );
}

const hasUsableQr = (qr: ChargeQr | null | undefined): boolean =>
  !!qr && !!(qr.payload || qr.imagePngBase64 || qr.imageUrl || qr.pageUrl);

/**
 * `error.details` of an issue_charge failure: the exact Spanish text the agent says and what it may do
 * next, so retry-first is enforced by the tool response and not only by the prompt.
 *  - `first`: momentary failure (also outcome-unknown / limits unreadable), retry when the customer agrees;
 *  - `second`: one attempt left, the customer chooses a person or a later retry;
 *  - `final`: no retries, a person was notified.
 */
export function chargeRetryDetails(
  quote: Pick<Quote, 'validUntil'>,
  kind: 'first' | 'second' | 'final',
  attemptsLeft: number,
): Record<string, unknown> {
  const until = formatBoliviaNumericDateTime(quote.validUntil);
  const base = {
    charged: false,
    quote_valid_until: quote.validUntil.toISOString(),
    quote_valid_until_bo: until,
  };
  if (kind === 'final') {
    return {
      ...base,
      retryable: false,
      attempts_left: 0,
      customer_message:
        'No pude generar el QR y no se hizo ningún cobro. Una persona del equipo revisará tu pedido y te escribirá.',
      next_step: 'Say customer_message word for word. Do not retry; a team member was notified.',
    };
  }
  if (kind === 'second') {
    return {
      ...base,
      retryable: true,
      attempts_left: attemptsLeft,
      customer_message:
        'Volvió a fallar, disculpa. No se hizo ningún cobro. Puedo pasar tu caso a una persona del equipo para que ' +
        `lo revise, o puedes intentarlo más tarde con la misma cotización (vigente hasta ${until} hora de Bolivia). ` +
        '¿Qué prefieres?',
      next_step:
        'Say customer_message word for word. Open a case (open_case) or escalate ONLY if the customer chooses a ' +
        'person; if they want to try later, issue_charge with the same quote_id later.',
    };
  }
  return {
    ...base,
    retryable: true,
    attempts_left: attemptsLeft,
    customer_message:
      'No pude generar el QR por un problema momentáneo con la pasarela de pagos. No se hizo ningún cobro y tu ' +
      `cotización sigue vigente hasta ${until} hora de Bolivia. ¿Quieres que lo intente de nuevo ahora?`,
    next_step:
      'Say customer_message word for word. If the customer says yes, call issue_charge again with the same ' +
      'quote_id. Do NOT open a case or escalate; do not create a new quote.',
  };
}

/**
 * `discount_step_required` (owner request, 17 Dec 2026): an agent asked for the first QR of a quote without a code
 * before the question «¿Tienes un código de descuento?» was settled. Nothing was created or sent to the provider.
 */
export function discountStepRequiredError(quoteId: string): DomainError {
  return new DomainError(
    'discount_step_required',
    'The discount-code question was not settled for this quote; QR not issued (nothing was charged)',
    {
      charged: false,
      discount_step: 'pending',
      customer_message: DISCOUNT_QUESTION_ES,
      next_step:
        'Say customer_message word for word as its own message and WAIT for the answer (do not call issue_charge in ' +
        'this turn). If the customer says no or wants to continue without a code: decline_discount_code (quote_id ' +
        `${quoteId}), then issue_charge with the same quote_id. If the customer gives a code: apply_discount_code ` +
        `(quote_id ${quoteId}, code exactly as given), then issue_charge with the same quote_id. Never suggest a ` +
        'code. Do not open a case or escalate because of this.',
    },
  );
}

export interface IssueChargeOptions {
  /**
   * Agent callers (MCP issue_charge): the first QR of a quote without a code needs the discount step settled
   * (`discount_step_required`). The "Mi cuenta" portal renewal (the customer pays from their account, no
   * conversation and no code field) does not set it.
   */
  requireDiscountStep?: boolean;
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

  async issueCharge(quoteId: string, opts: IssueChargeOptions = {}): Promise<IssueChargeResult> {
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
    // A `failed` charge of a still-quoted order ended in a definitive provider rejection (nothing was
    // charged): the customer may retry with a new attempt key until MAX_CHARGE_ATTEMPTS. Any other end
    // state (expired, cancelled, rejected_mismatch, paid, …) is never reopened.
    const retryAfterFailure =
      existing?.status === 'failed' &&
      order.state === 'quoted' &&
      chargeAttemptOf(existing) < MAX_CHARGE_ATTEMPTS;
    if (existing && existing.status !== 'creating' && !retryAfterFailure) {
      throw new DomainError(
        'quote_not_chargeable',
        `A charge for this quote already ended as ${existing.status}; a new quote is required`,
      );
    }
    // Definitive rejections so far (the current `creating` attempt is still open).
    const failedAttempts = !existing
      ? 0
      : existing.status === 'failed'
        ? chargeAttemptOf(existing)
        : chargeAttemptOf(existing) - 1;
    const retryLater = (code: 'provider_error' | 'charge_in_progress', message: string) =>
      new DomainError(
        code,
        message,
        chargeRetryDetails(quote, 'first', MAX_CHARGE_ATTEMPTS - failedAttempts),
      );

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
    // Contact details (asked after the invoice choice): where we tell the customer that the payment was confirmed
    // and the licence is active. Web: e-mail; WhatsApp: the confirmed number (+ e-mail while
    // OT_WA_REQUIRE_CONTACT_EMAIL=true). Every e-mail and typed mobile must be verified by a one-time code (owner
    // rule, 14 Dec 2026): email_not_verified / phone_not_verified. Fail closed, no provider call.
    await assertContactReady(repos, order, {
      requireWaEmail: waRequireContactEmail(this.ctx),
      phoneVerification: phoneVerificationAvailable(this.ctx),
    });
    // New Workspace order with the admin setup on: admin names and a contact e-mail outside the domain (the
    // stored contact e-mail first). After the contact check, so the questions keep the approved order.
    await assertWorkspaceAdminReady(this.ctx, order);
    // Discount-code question (owner request, 17 Dec 2026): last pre-QR check, so the earlier ones keep priority, and
    // before any provider call. Only the FIRST QR of the quote (a quote with a charge row — creating, or failed and
    // retried — already passed it) and only for agent callers. A quote carrying a code is settled.
    if (opts.requireDiscountStep && !existing && discountStepOf(quote) === 'pending')
      throw discountStepRequiredError(quote.id);

    // Provider limits are checked BEFORE issuing a QR. Unreadable limits → fail closed.
    let limits: ProviderLimits;
    try {
      limits = await this.limits();
    } catch (e) {
      // Nothing was created at the provider: the customer can retry.
      this.ctx.logger.warn('provider limits unavailable; refusing to charge', { quoteId, err: e });
      throw retryLater('provider_error', 'Payment provider limits could not be read; charge not issued');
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
          throw retryLater('charge_in_progress', 'A charge for this quote is being created; retry shortly');
        }
        throw e;
      }
      // A discount code applied while this row was being inserted (apply_discount_code holds the quote row lock, so
      // the insert waited for it): nothing went to the provider yet, the charge takes the quote's amount as it is now.
      // Once the row exists no code can change the quote any more.
      const current = await repos.quotes.get(quote.id);
      if (current && current.amountMinor !== charge.amountMinor) {
        if (!(await repos.charges.repriceCreating(charge.id, current.amountMinor, now)))
          throw retryLater('charge_in_progress', 'A charge for this quote is being created; retry shortly');
        charge = { ...charge, amountMinor: current.amountMinor };
      }
    } else if (charge.status === 'failed') {
      // New attempt after a definitive rejection: new key, same row (one charge row per quote).
      const nextKey = chargeIdempotencyKey(quote.id, chargeAttemptOf(charge) + 1);
      if (!(await repos.charges.reopenFailed(charge.id, charge.idempotencyKey, nextKey, now))) {
        throw retryLater('charge_in_progress', 'A charge for this quote is being created; retry shortly');
      }
      charge = { ...charge, status: 'creating', idempotencyKey: nextKey, updatedAt: now };
    }
    return this.createAtProvider(order, quote, charge);
  }

  /**
   * Definitive provider rejection of attempt n (nothing was charged). Attempts before the last keep the
   * order `quoted` so the customer can retry (the second one opens one payment_review task for ops
   * visibility); the last attempt holds the order for a person.
   */
  private async onDefinitiveRejection(
    order: Order,
    quote: Quote,
    charge: Charge,
    e: ProviderError,
  ): Promise<DomainError> {
    const attempt = chargeAttemptOf(charge);
    const reason = `provider_error:${e.providerCode}`;
    const refs = { chargeId: charge.id, quoteId: quote.id, attempt: String(attempt) };
    const now = this.ctx.clock.now();
    this.ctx.logger.warn('provider rejected createCharge', {
      chargeId: charge.id,
      errorCode: e.providerCode,
      httpStatus: e.httpStatus,
      attempt,
    });
    const final = attempt >= MAX_CHARGE_ATTEMPTS;
    await this.ctx.tx.run(async (tx) => {
      await tx.charges.update(charge.id, { status: 'failed', updatedAt: now });
      const o = await loadOrder(tx, order.id);
      if (final) {
        await transitionOrder(tx, o, 'awaiting_human', now, reason);
        await this.escalate(tx, o, reason, refs);
      } else if (attempt === MAX_CHARGE_ATTEMPTS - 1) {
        await this.escalate(tx, o, reason, refs);
      }
    });
    const left = MAX_CHARGE_ATTEMPTS - attempt;
    if (final) {
      return new DomainError(
        'provider_error',
        `Payment provider rejected the charge (${e.providerCode}); escalated`,
        chargeRetryDetails(quote, 'final', 0),
      );
    }
    return new DomainError(
      'provider_error',
      `Payment provider rejected the charge (${e.providerCode}); nothing was charged, the customer may retry`,
      chargeRetryDetails(quote, left >= 2 ? 'first' : 'second', left),
    );
  }

  private async createAtProvider(order: Order, quote: Quote, charge: Charge): Promise<IssueChargeResult> {
    const sleep = this.opts.sleep ?? defaultSleep;
    // Outcome unknown: the open attempt is not consumed (a retry reuses the same key).
    const retryLater = (message: string) =>
      new DomainError(
        'charge_in_progress',
        message,
        chargeRetryDetails(quote, 'first', MAX_CHARGE_ATTEMPTS - chargeAttemptOf(charge) + 1),
      );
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
          throw retryLater('Provider is still processing this charge; retry later');
        }
        if (e instanceof ProviderError && isTransientProviderError(e)) {
          // 5xx / 429 / no HTTP status: the provider may or may not have created the charge. Keep
          // `creating` so a retry reuses the same Idempotency-Key and gets the original charge back.
          this.ctx.logger.warn('provider createCharge transient error; outcome unknown', {
            chargeId: charge.id,
            errorCode: e.providerCode,
          });
          throw retryLater('Payment provider temporarily unavailable; retry later (same idempotency key)');
        }
        if (e instanceof ProviderError && isUnreadableSuccess(e)) {
          // 2xx we could not read: the provider created/knows the charge. Not a rejection: keep
          // `creating`, no order transition, no escalation. Log only schema paths/codes (no payload data).
          this.ctx.logger.warn('provider createCharge 2xx payload unreadable; outcome unknown', {
            chargeId: charge.id,
            httpStatus: e.httpStatus,
            issues: e.details?.issues ?? [],
          });
          throw retryLater('Payment provider answer could not be read; retry later (same idempotency key)');
        }
        if (e instanceof ProviderError) {
          // Definitive provider rejection (e.g. merchant not active, validation, IDEMPOTENCY_KEY_REUSED).
          // Nothing was charged: retry-first, a person only after the last attempt.
          throw await this.onDefinitiveRejection(order, quote, charge, e);
        }
        // Network/timeout: outcome unknown. Keep `creating`; retrying with the same key is safe.
        this.ctx.logger.warn('provider createCharge failed with unknown outcome', {
          chargeId: charge.id,
          err: e,
        });
        throw retryLater('Payment provider unavailable; retry later (same idempotency key)');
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
        chargeRetryDetails(quote, 'final', 0),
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
      throw new DomainError(
        'provider_error',
        `Provider returned a charge in status ${pc.status}; escalated`,
        chargeRetryDetails(quote, 'final', 0),
      );
    }
    if (!hasUsableQr(pc.qr)) {
      // `qr_issued` without any QR (no payload, image or link): never offer an empty QR. Outcome-unknown:
      // keep `creating`; the same-key retry gets the charge (and, hopefully, its QR) back.
      this.ctx.logger.warn('provider returned qr_issued without a usable QR; outcome unknown', {
        chargeId: charge.id,
      });
      throw retryLater('Payment provider returned no usable QR; retry later (same idempotency key)');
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
            ...discountView(quote),
            valid_until: quote.validUntil.toISOString(),
            expired: this.ctx.clock.now() >= quote.validUntil,
          }
        : null,
      charge: charge ? presentCharge(charge) : null,
      terms_accepted: order.acceptedPolicies !== null,
      provisioning_data_confirmed: order.confirmation !== null,
      ...(await this.fulfillmentView(order)),
      ...(await workspaceSetupStatusView(repos, order)),
      ...(providerStatus ? { provider_poll: providerStatus } : {}),
    };
  }
}

/**
 * A quote repriced by a one-time discount code: `amount_minor` / `display` are already the discounted total (what the
 * QR charges); this adds the original price-table total. Never the code itself. Empty without a code.
 */
export function discountView(q: Pick<Quote, 'discountCodeId' | 'originalAmountMinor' | 'currency'>) {
  if (!q.discountCodeId || typeof q.originalAmountMinor !== 'number') return {};
  return {
    discount_applied: true,
    original_amount_minor: q.originalAmountMinor,
    original_display: formatMoney({ amountMinor: q.originalAmountMinor, currency: q.currency }),
  };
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
