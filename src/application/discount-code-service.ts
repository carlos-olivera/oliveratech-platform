import {
  DISCOUNT_ALREADY_APPLIED_ES,
  DISCOUNT_ATTEMPT_WINDOW_MS,
  DISCOUNT_CHARGE_ALREADY_ISSUED_ES,
  DISCOUNT_INVALID_ES,
  DISCOUNT_MAX_FAILURES_PER_CONVERSATION,
  DISCOUNT_MAX_FAILURES_PER_LEAD,
  DISCOUNT_MAX_FAILURES_PER_ORDER,
  DISCOUNT_NO_SAVING_ES,
  DISCOUNT_RATE_LIMITED_ES,
  DISCOUNT_REMOVED_ES,
  DISCOUNT_USED_ES,
  type DiscountCode,
  type DiscountCodeEvent,
  type DiscountCodeStatus,
  discountAppliedEs,
  discountConversationKeyHash,
  discountDoesNotMatchEs,
  discountMatchesQuote,
  discountStepOf,
  normalizeDiscountCode,
  normalizeTypedDiscountCode,
} from '../domain/discount-code.js';
import { DomainError, notFound } from '../domain/errors.js';
import type { Charge, Order, Quote } from '../domain/model.js';
import { formatMoney, minorToDecimalString } from '../domain/money.js';
import type { Repos } from '../ports/repositories.js';
import type { AppContext } from './context.js';
import { appendDiscountEvent, markDiscountUsedInTx, releaseCodeInTx } from './discount-codes-tx.js';
import { isOrderPaid, loadOrder } from './orders.js';

/**
 * One-time discount codes (owner request, 16 Dec 2026). docs/runbooks/discount-codes.md.
 *
 * Where each rule is enforced:
 *  - single use: `discount_codes.status` moves only through conditional updates (active → reserved → used, or back
 *    to active); `markUsed` runs only inside the verified payment transaction;
 *  - one code per purchase, before the QR: `quotes.applyDiscount` locks the quote row and refuses once a charge exists;
 *    `ChargeService.issueCharge` re-reads the quote after inserting its charge row (a concurrent apply waits on
 *    the row lock), so the QR always charges the quote's amount;
 *  - exact purchase: product, plan SKU, term and seats must all match (`discountMatchesQuote`);
 *  - brute force / enumeration: unknown, malformed and disabled codes share one answer; failed attempts are
 *    counted per order, lead and conversation (`rejected` events) and refused after the limit;
 *  - release: an order that expires, is cancelled or is held after a charge failure releases its code in the same
 *    transaction (`transitionOrder` → `releaseDiscountForOrderInTx`); a quote that lapses without any transition is
 *    released by the sweep (`sweep`, every 5 minutes) or lazily when another order applies the code.
 *  - the question before the QR (owner request, 17 Dec 2026): an agent's issue_charge refuses with
 *    `discount_step_required` until the step is settled (`quotes.discount_step_done_at`, set by apply, remove,
 *    decline, and by an apply that ends the step: rate limited / no saving), see ChargeService.issueCharge.
 * The code value is never logged, put in a board task, an analytics event or an audit row; only admins see it.
 */

/** Admin endpoint errors: HTTP status + stable code (values are never echoed). */
export class DiscountAdminError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DiscountAdminError';
  }
}

export interface DiscountConversation {
  agentId: string;
  clientCorrelationId: string | null;
}

/** Admin view (the code value is shown here only). */
export function presentDiscountCode(c: DiscountCode) {
  return {
    id: c.id,
    code: c.code,
    product_type: c.productType,
    plan: c.planSku,
    term_months: c.termMonths,
    seats: c.seats,
    final_total_bs: minorToDecimalString(c.finalAmountMinor),
    final_amount_minor: c.finalAmountMinor,
    currency: c.currency,
    status: c.status,
    reserved_order_id: c.reservedOrderId,
    reserved_quote_id: c.reservedQuoteId,
    reserved_at: c.reservedAt?.toISOString() ?? null,
    used_order_id: c.usedOrderId,
    used_at: c.usedAt?.toISOString() ?? null,
    disabled_at: c.disabledAt?.toISOString() ?? null,
    note: c.note,
    created_by: c.createdBy,
    created_at: c.createdAt.toISOString(),
    updated_at: c.updatedAt.toISOString(),
  };
}

const presentEvent = (e: DiscountCodeEvent) => ({
  kind: e.kind,
  order_id: e.orderId,
  reason: e.reason,
  actor: e.actor,
  at: e.at.toISOString(),
});

/** Why a reservation no longer holds (its order cannot be paid with the reserved price), or null. */
function staleReason(
  code: DiscountCode,
  order: Order | null,
  quote: Quote | null,
  charge: Charge | null,
  now: Date,
): string | null {
  if (!order) return 'order_missing';
  if (order.state === 'expired' || order.state === 'cancelled') return `order_${order.state}`;
  if (order.currentQuoteId !== code.reservedQuoteId || !quote) return 'quote_replaced';
  const ended = charge && ['expired', 'cancelled', 'rejected_mismatch'].includes(charge.status);
  if (ended && order.state !== 'quoted' && order.state !== 'charge_issued') return `charge_${charge.status}`;
  if (now.getTime() < quote.validUntil.getTime()) return null;
  if (!charge) return 'quote_expired';
  if (charge.status === 'qr_issued')
    return charge.expiresAt && now.getTime() >= charge.expiresAt.getTime() ? 'qr_expired' : null;
  if (charge.status === 'creating' || charge.status === 'paid') return null;
  return `charge_${charge.status}`;
}

export class DiscountCodeService {
  constructor(private readonly ctx: AppContext) {}

  private event(repos: Repos, e: Parameters<typeof appendDiscountEvent>[1]): Promise<void> {
    return appendDiscountEvent(repos, e);
  }

  // ---------------------------------------------------------------- admin

  async create(input: {
    code: string;
    productType?: string;
    planSku: string;
    termMonths: number;
    seats: number;
    finalAmountMinor: number;
    note?: string | null;
    actor: string;
  }) {
    const code = normalizeDiscountCode(input.code);
    if (!code)
      throw new DiscountAdminError('invalid_code', 400, 'The code must be 3–64 letters or digits (A–Z, 0–9)');
    const productType = input.productType ?? 'workspace';
    let termsMonths: number[] | undefined;
    try {
      termsMonths = this.ctx.products.sku(productType, input.planSku).termsMonths;
    } catch {
      throw new DiscountAdminError('invalid_plan', 400, 'Unknown product type or plan SKU');
    }
    if (!Number.isSafeInteger(input.termMonths) || (termsMonths && !termsMonths.includes(input.termMonths)))
      throw new DiscountAdminError('term_not_supported', 400, 'The plan is not sold with this term', {
        supported_terms_months: termsMonths ?? [],
      });
    if (!Number.isSafeInteger(input.seats) || input.seats < 1 || input.seats > 10_000)
      throw new DiscountAdminError('invalid_seats', 400, 'seats must be an integer between 1 and 10000');
    const amount = input.finalAmountMinor;
    if (!Number.isSafeInteger(amount) || amount <= 0)
      throw new DiscountAdminError('invalid_amount', 400, 'final_total_bs must be a positive amount');
    // Any total is accepted: when it does not split by the seats the invoice gets two lines (base and base + 1
    // centavo, see discountSplitLines). At least 1 centavo per user, so every unit price is positive.
    if (amount < input.seats)
      throw new DiscountAdminError('invalid_amount', 400, 'final_total_bs must be at least 0.01 per seat');
    const note = input.note?.trim() ? input.note.trim().slice(0, 500) : null;
    const now = this.ctx.clock.now();
    const row: DiscountCode = {
      id: this.ctx.ids.next('dsc'),
      code,
      productType,
      planSku: input.planSku,
      termMonths: input.termMonths,
      seats: input.seats,
      finalAmountMinor: amount,
      currency: 'BOB',
      status: 'active',
      reservedOrderId: null,
      reservedQuoteId: null,
      reservedAt: null,
      usedOrderId: null,
      usedAt: null,
      disabledAt: null,
      note,
      createdBy: input.actor.slice(0, 120),
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.ctx.tx.run(async (tx) => {
        await tx.discountCodes.insert(row);
        await this.event(tx, {
          codeId: row.id,
          kind: 'created',
          reason: null,
          actor: row.createdBy,
          at: now,
        });
      });
    } catch (e) {
      if (e instanceof DomainError && e.code === 'conflict')
        throw new DiscountAdminError('duplicate_code', 409, 'A discount code with this value already exists');
      throw e;
    }
    this.ctx.logger.info('discount code created', { discountCodeId: row.id, plan: row.planSku });
    return presentDiscountCode(row);
  }

  async list(q: { status?: DiscountCodeStatus; limit?: number }) {
    const rows = await this.ctx.repos.discountCodes.list({
      ...(q.status ? { status: q.status } : {}),
      limit: Math.min(Math.max(q.limit ?? 100, 1), 500),
    });
    return { codes: rows.map(presentDiscountCode) };
  }

  /** By id (`dsc_…`) or by code value (normalized). */
  private async find(ref: string): Promise<DiscountCode | null> {
    const repo = this.ctx.repos.discountCodes;
    if (/^dsc_[A-Za-z0-9-]{1,76}$/.test(ref)) return repo.get(ref);
    const code = normalizeDiscountCode(ref);
    return code ? repo.getByCode(code) : null;
  }

  async get(ref: string) {
    const c = await this.find(ref);
    if (!c) throw new DiscountAdminError('not_found', 404, 'Discount code not found');
    const events = await this.ctx.repos.discountCodes.listEvents(c.id);
    return { ...presentDiscountCode(c), events: events.map(presentEvent) };
  }

  /**
   * Disable a code that was not used. A reserved code is refused unless `force` (the reservation is dropped and the
   * quote gets its price-table total back); a reserved code whose order already has a QR is always refused (that QR
   * may still be paid at the discounted price: wait for it to expire or be paid).
   */
  async disable(ref: string, o: { force: boolean; actor: string; reason?: string | null }) {
    const c = await this.find(ref);
    if (!c) throw new DiscountAdminError('not_found', 404, 'Discount code not found');
    if (c.status === 'used') throw new DiscountAdminError('code_used', 409, 'A used code cannot be disabled');
    if (c.status === 'disabled')
      throw new DiscountAdminError('already_disabled', 409, 'The code is already disabled');
    if (c.status === 'reserved') {
      const charge = c.reservedQuoteId ? await this.ctx.repos.charges.getByQuote(c.reservedQuoteId) : null;
      if (charge)
        throw new DiscountAdminError(
          'code_reserved_with_qr',
          409,
          'The code is reserved by an order that already has a QR; it cannot be disabled until that QR expires or is paid',
          { reserved_order_id: c.reservedOrderId },
        );
      if (!o.force)
        throw new DiscountAdminError(
          'code_reserved',
          409,
          'The code is reserved by an order without a QR; repeat with force=true to drop the reservation and disable it',
          { reserved_order_id: c.reservedOrderId },
        );
    }
    const now = this.ctx.clock.now();
    const done = await this.ctx.tx.run(async (tx) => {
      if (c.status === 'reserved' && c.reservedQuoteId) {
        // Restore the quote first; refused (and nothing changes) if a charge appeared meanwhile.
        if (!(await tx.quotes.removeDiscount(c.reservedQuoteId, c.id))) return false;
      }
      if (!(await tx.discountCodes.disable(c.id, now, o.force))) return false;
      await this.event(tx, {
        codeId: c.id,
        kind: 'disabled',
        orderId: c.reservedOrderId,
        reason: c.status === 'reserved' ? 'forced_while_reserved' : (o.reason ?? null),
        actor: o.actor.slice(0, 120),
        at: now,
      });
      return true;
    });
    if (!done) throw new DiscountAdminError('conflict', 409, 'The code changed meanwhile; read it and retry');
    this.ctx.logger.info('discount code disabled', { discountCodeId: c.id, forced: c.status === 'reserved' });
    return presentDiscountCode((await this.ctx.repos.discountCodes.get(c.id)) as DiscountCode);
  }

  // ---------------------------------------------------------------- agent (apply_discount_code)

  /**
   * Applies a code the customer gave to the quote, before the QR. Order of checks: same code already on this quote
   * (idempotent) → rate limit → quote state (charge, paid, expired, another code) → the code itself (one answer for
   * unknown / malformed / disabled) → used / reserved elsewhere → exact purchase → reserve + reprice in one
   * transaction.
   */
  async apply(input: { quoteId: string; code: string; conversation: DiscountConversation; actor: string }) {
    const { repos, clock } = this.ctx;
    const quote = await repos.quotes.get(input.quoteId);
    if (!quote) throw notFound('Quote', input.quoteId);
    const order = await loadOrder(repos, quote.orderId);
    if (order.currentQuoteId !== quote.id)
      throw new DomainError('quote_not_chargeable', 'Quote is not the current quote of its order');
    const convHash = discountConversationKeyHash(input.conversation, order.leadId);
    const now = clock.now();

    const normalized = normalizeTypedDiscountCode(input.code);
    const code = normalized ? await repos.discountCodes.getByCode(normalized) : null;
    // Re-applying the code this quote already carries, while it is still held by (or used for) this order, is
    // idempotent (it reveals nothing new). A quote whose code was released (its QR expired) falls through.
    const heldHere =
      code &&
      quote.discountCodeId === code.id &&
      ((code.status === 'reserved' && code.reservedOrderId === order.id) ||
        (code.status === 'used' && code.usedOrderId === order.id));
    if (heldHere) {
      await repos.quotes.markDiscountStepDone(quote.id, now);
      return this.appliedResult(quote, true);
    }
    await this.assertNotRateLimited(
      order,
      quote,
      convHash,
      now,
      input.conversation.clientCorrelationId !== null,
    );

    await this.assertQuoteOpen(order, quote, now);
    if (quote.discountCodeId)
      throw new DomainError('discount_code_already_applied', 'The quote already carries a discount code', {
        customer_message: DISCOUNT_ALREADY_APPLIED_ES,
        next_step:
          'Say customer_message word for word. Only if the customer wants to use the new code: remove_discount_code ' +
          '(same quote_id), then apply_discount_code with the new code. Otherwise continue with issue_charge.',
      });

    const reject = async (
      kind: 'invalid' | 'used' | 'mismatch',
      c: DiscountCode | null,
      reason: string,
    ): Promise<never> => {
      await this.event(repos, {
        codeId: c?.id ?? null,
        kind: 'rejected',
        orderId: order.id,
        leadId: order.leadId,
        conversationKeyHash: convHash,
        reason,
        actor: input.actor,
        at: now,
      });
      this.ctx.logger.info('discount code rejected', { orderId: order.id, reason });
      if (kind === 'used') throw this.usedError();
      if (kind === 'mismatch' && c) throw this.mismatchError(c);
      throw this.invalidError();
    };

    if (!normalized) return reject('invalid', null, 'malformed');
    if (!code) return reject('invalid', null, 'unknown');
    if (code.status === 'disabled') return reject('invalid', code, 'disabled');
    if (code.status === 'used') return reject('used', code, 'used');

    let takeOver: DiscountCode | null = null;
    if (code.status === 'reserved' && code.reservedOrderId !== order.id) {
      const why = await this.reservationReleasable(code, order);
      if (!why) return reject('used', code, 'reserved_elsewhere');
      takeOver = code;
    }
    if (!discountMatchesQuote(code, quote)) return reject('mismatch', code, 'does_not_match_purchase');
    if (code.finalAmountMinor >= quote.amountMinor) {
      // The customer answered the question with a code that changes nothing: the step is settled at the quote total.
      await repos.quotes.markDiscountStepDone(quote.id, now);
      throw new DomainError('discount_code_no_saving', 'The code total is not lower than the quote total', {
        customer_message: DISCOUNT_NO_SAVING_ES,
        discount_step: 'declined',
        next_step: 'Say customer_message word for word and continue with issue_charge (same quote_id).',
      });
    }

    const outcome = await this.ctx.tx.run(async (tx) => {
      if (takeOver) {
        const reason = (await this.reservationReleasable(takeOver, order, tx)) ?? 'released';
        await releaseCodeInTx(tx, takeOver, reason, now, input.actor);
      }
      const reserved = await tx.discountCodes.reserve(code.id, order.id, quote.id, now);
      if (!reserved) return 'lost' as const;
      if (!(await tx.quotes.applyDiscount(quote.id, code.id, code.finalAmountMinor, quote.amountMinor))) {
        // Undo the reservation (a rollback in Postgres; explicit for the in-memory adapter).
        await tx.discountCodes.release(code.id, order.id, now);
        return 'quote_changed' as const;
      }
      await tx.quotes.markDiscountStepDone(quote.id, now);
      await this.event(tx, {
        codeId: code.id,
        kind: 'reserved',
        orderId: order.id,
        leadId: order.leadId,
        conversationKeyHash: convHash,
        reason: null,
        actor: input.actor,
        at: now,
      });
      return 'reserved' as const;
    });
    if (outcome === 'lost') {
      // Another order (or a concurrent call for this one) won the code.
      const fresh = await repos.discountCodes.get(code.id);
      const q = await repos.quotes.get(quote.id);
      if (
        fresh?.status === 'reserved' &&
        fresh.reservedOrderId === order.id &&
        q?.discountCodeId === code.id
      ) {
        await repos.quotes.markDiscountStepDone(q.id, now);
        return this.appliedResult(q, true);
      }
      return reject('used', code, 'lost_race');
    }
    if (outcome === 'quote_changed') {
      const q = await repos.quotes.get(quote.id);
      if (q?.discountCodeId === code.id) {
        await repos.quotes.markDiscountStepDone(q.id, now);
        return this.appliedResult(q, true);
      }
      throw this.chargeIssuedError();
    }
    this.ctx.logger.info('discount code applied', { orderId: order.id, discountCodeId: code.id });
    return this.appliedResult((await repos.quotes.get(quote.id)) as Quote, false);
  }

  /**
   * The customer changed their mind before the QR: the quote gets its price-table total back. Settles the discount
   * step (the customer decided), so issue_charge then charges the quote total unless another code is applied.
   */
  async remove(input: { quoteId: string; actor: string }) {
    const { repos, clock } = this.ctx;
    const quote = await repos.quotes.get(input.quoteId);
    if (!quote) throw notFound('Quote', input.quoteId);
    const order = await loadOrder(repos, quote.orderId);
    const codeId = quote.discountCodeId;
    const now = clock.now();
    if (!codeId) {
      if (!(await repos.charges.getByQuote(quote.id))) await repos.quotes.markDiscountStepDone(quote.id, now);
      return {
        removed: false,
        amount_minor: quote.amountMinor,
        currency: quote.currency,
        display: formatMoney(quote),
        discount_step: 'declined' as const,
        next_step: 'The quote has no discount code. Continue with issue_charge (same quote_id).',
      };
    }
    if (await repos.charges.getByQuote(quote.id)) throw this.chargeIssuedError();
    const removed = await this.ctx.tx.run(async (tx) => {
      if (!(await tx.quotes.removeDiscount(quote.id, codeId))) return false;
      await tx.quotes.markDiscountStepDone(quote.id, now);
      if (await tx.discountCodes.release(codeId, order.id, now))
        await this.event(tx, {
          codeId,
          kind: 'released',
          orderId: order.id,
          leadId: order.leadId,
          reason: 'removed_by_customer',
          actor: input.actor,
          at: now,
        });
      return true;
    });
    if (!removed) throw this.chargeIssuedError();
    const q = (await repos.quotes.get(quote.id)) as Quote;
    return {
      removed: true,
      amount_minor: q.amountMinor,
      currency: q.currency,
      display: formatMoney(q),
      customer_message: DISCOUNT_REMOVED_ES,
      discount_step: discountStepOf(q),
      next_step:
        'Say customer_message word for word, then apply_discount_code with the other code if the customer has one, ' +
        'or issue_charge (same quote_id).',
    };
  }

  /**
   * The customer answered «¿Tienes un código de descuento?» with no (or wants to continue without a code): settles
   * the discount step so issue_charge issues the QR at the quote total. Idempotent. A quote that already carries a
   * code keeps it (that is remove_discount_code); a quote that already has a charge is answered ok without changes
   * (the step only gates the first QR; issue_charge returns the existing one).
   */
  async decline(input: { quoteId: string; actor: string }) {
    const { repos, clock } = this.ctx;
    const quote = await repos.quotes.get(input.quoteId);
    if (!quote) throw notFound('Quote', input.quoteId);
    const order = await loadOrder(repos, quote.orderId);
    if (order.currentQuoteId !== quote.id)
      throw new DomainError('quote_not_chargeable', 'Quote is not the current quote of its order');
    const base = {
      quote_id: quote.id,
      order_id: quote.orderId,
      amount_minor: quote.amountMinor,
      currency: quote.currency,
      display: formatMoney(quote),
    };
    if (quote.discountCodeId)
      return {
        declined: false,
        ...base,
        discount_step: 'applied' as const,
        next_step:
          'The quote already carries a discount code (display is the discounted total). Only if the customer does ' +
          'not want it: remove_discount_code (same quote_id). Otherwise call issue_charge with the same quote_id.',
      };
    if (await repos.charges.getByQuote(quote.id))
      return {
        declined: false,
        ...base,
        charge_exists: true,
        discount_step: discountStepOf(quote),
        next_step:
          'The QR of this quote was already issued: call issue_charge with the same quote_id to get it again. Never ' +
          'create a new quote for this.',
      };
    await repos.quotes.markDiscountStepDone(quote.id, clock.now());
    this.ctx.logger.info('discount step declined', {
      orderId: order.id,
      quoteId: quote.id,
      actor: input.actor,
    });
    return {
      declined: true,
      ...base,
      discount_step: 'declined' as const,
      next_step: `Call issue_charge with the same quote_id (${quote.id}) now. Do not ask about a code again.`,
    };
  }

  // ---------------------------------------------------------------- sweep

  /**
   * Releases reservations whose order can no longer be paid with the reserved price (quote lapsed without a QR, QR
   * expired, order ended) and marks used a code whose order was verifiably paid but not marked (repair). Idempotent;
   * run every 5 minutes by the server.
   */
  async sweep(limit = 200): Promise<{ released: number; used: number }> {
    const { repos, clock } = this.ctx;
    const out = { released: 0, used: 0 };
    for (const code of await repos.discountCodes.list({ status: 'reserved', limit })) {
      try {
        const order = code.reservedOrderId ? await repos.orders.get(code.reservedOrderId) : null;
        const now = clock.now();
        if (order && (await isOrderPaid(repos, order))) {
          const quote = code.reservedQuoteId ? await repos.quotes.get(code.reservedQuoteId) : null;
          const r = await this.ctx.tx.run((tx) =>
            markDiscountUsedInTx(tx, this.ctx, { order, quote, at: now }),
          );
          if (r === 'used') out.used++;
          continue;
        }
        const quote = code.reservedQuoteId ? await repos.quotes.get(code.reservedQuoteId) : null;
        const charge = quote ? await repos.charges.getByQuote(quote.id) : null;
        const reason = staleReason(code, order, quote, charge, now);
        if (!reason) continue;
        if (await this.ctx.tx.run((tx) => releaseCodeInTx(tx, code, reason, now, 'system:discount-sweep')))
          out.released++;
      } catch (err) {
        this.ctx.logger.warn('discount code sweep step failed', { discountCodeId: code.id, err });
      }
    }
    if (out.released || out.used) this.ctx.logger.info('discount code sweep', out);
    return out;
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Whether another order's reservation can be released for `order`: that order can no longer be paid with it
   * (stale), or it is a previous quote of the SAME lead without any charge (the customer re-quoted). Null = keep it.
   */
  private async reservationReleasable(
    code: DiscountCode,
    order: Order,
    repos: Repos = this.ctx.repos,
  ): Promise<string | null> {
    const other = code.reservedOrderId ? await repos.orders.get(code.reservedOrderId) : null;
    if (other && (await isOrderPaid(repos, other))) return null;
    const quote = code.reservedQuoteId ? await repos.quotes.get(code.reservedQuoteId) : null;
    const charge = quote ? await repos.charges.getByQuote(quote.id) : null;
    const stale = staleReason(code, other, quote, charge, this.ctx.clock.now());
    if (stale) return stale;
    if (other && other.leadId === order.leadId && !charge) return 'replaced_by_new_quote';
    return null;
  }

  private async assertNotRateLimited(
    order: Order,
    quote: Quote,
    convHash: string,
    now: Date,
    perConversation: boolean,
  ) {
    const repo = this.ctx.repos.discountCodes;
    const since = new Date(now.getTime() - DISCOUNT_ATTEMPT_WINDOW_MS);
    const limited =
      (await repo.countRejectedSince({ orderId: order.id }, since)) >= DISCOUNT_MAX_FAILURES_PER_ORDER ||
      (await repo.countRejectedSince({ leadId: order.leadId }, since)) >= DISCOUNT_MAX_FAILURES_PER_LEAD ||
      (perConversation &&
        (await repo.countRejectedSince({ conversationKeyHash: convHash }, since)) >=
          DISCOUNT_MAX_FAILURES_PER_CONVERSATION);
    if (!limited) return;
    this.ctx.logger.warn('discount code attempts rate limited', { orderId: order.id });
    // No more codes can be tried: the step is settled at the quote total (issue_charge does not ask again).
    if (order.currentQuoteId === quote.id && !(await this.ctx.repos.charges.getByQuote(quote.id)))
      await this.ctx.repos.quotes.markDiscountStepDone(quote.id, now);
    throw new DomainError('discount_code_rate_limited', 'Too many failed discount code attempts', {
      customer_message: DISCOUNT_RATE_LIMITED_ES,
      discount_step: 'declined',
      next_step:
        'Say customer_message word for word and continue with issue_charge (same quote_id) at the quote total. ' +
        'Do not try more codes in this conversation. Never open a case or escalate for this.',
    });
  }

  private async assertQuoteOpen(order: Order, quote: Quote, now: Date) {
    if (await this.ctx.repos.charges.getByQuote(quote.id)) throw this.chargeIssuedError();
    if (order.state !== 'quoted')
      throw new DomainError(
        'quote_not_chargeable',
        `Order is ${order.state}; a code applies to an open quote only`,
      );
    if (now.getTime() >= quote.validUntil.getTime())
      throw new DomainError('quote_expired', 'Quote has expired; create a new quote, then apply the code');
  }

  private appliedResult(quote: Quote, alreadyApplied: boolean) {
    const original = quote.originalAmountMinor ?? quote.amountMinor;
    return {
      applied: true,
      already_applied: alreadyApplied,
      quote_id: quote.id,
      order_id: quote.orderId,
      original_total_bs: minorToDecimalString(original),
      discounted_total_bs: minorToDecimalString(quote.amountMinor),
      original_amount_minor: original,
      amount_minor: quote.amountMinor,
      currency: quote.currency,
      original_display: formatMoney({ amountMinor: original, currency: quote.currency }),
      display: formatMoney(quote),
      customer_message: discountAppliedEs(quote.amountMinor, original, quote.currency),
      discount_step: 'applied' as const,
      next_step:
        'Say customer_message word for word (it already has the new total, VAT included), then call issue_charge with ' +
        'the same quote_id: the QR charges this total. Never repeat or reveal the code.',
    };
  }

  private invalidError() {
    return new DomainError('discount_code_invalid', 'Discount code not valid', {
      customer_message: DISCOUNT_INVALID_ES,
      next_step:
        'Say customer_message word for word. If the customer types the code again (maybe misspelled), call ' +
        'apply_discount_code again; if they have no other code or want to continue without one, call ' +
        'decline_discount_code (same quote_id) and then issue_charge. Never suggest, guess or invent a code. Never ' +
        'open a case or escalate for this.',
    });
  }

  private usedError() {
    return new DomainError('discount_code_used', 'Discount code already used', {
      customer_message: DISCOUNT_USED_ES,
      next_step:
        'Say customer_message word for word. Unless the customer has another code (apply_discount_code), call ' +
        'decline_discount_code (same quote_id) and then issue_charge. Never open a case or escalate for this.',
    });
  }

  private mismatchError(c: DiscountCode) {
    return new DomainError(
      'discount_code_does_not_match_purchase',
      'The code applies to another purchase (plan, term or seats)',
      {
        applies_to: {
          product_type: c.productType,
          plan: c.planSku,
          term_months: c.termMonths,
          seats: c.seats,
        },
        customer_message: discountDoesNotMatchEs(c),
        next_step:
          'Say customer_message word for word. If the customer wants exactly that purchase, create a new quote for ' +
          'it (create_quote with that plan, term and quantity), accept its terms and apply the code to the new ' +
          'quote; otherwise call decline_discount_code (same quote_id) and then issue_charge. Never change the ' +
          'purchase without asking.',
      },
    );
  }

  private chargeIssuedError() {
    return new DomainError(
      'discount_code_charge_already_issued',
      'A charge (QR) was already issued for this quote; codes apply before the QR only',
      {
        customer_message: DISCOUNT_CHARGE_ALREADY_ISSUED_ES,
        next_step:
          'Say customer_message word for word. Do not create a new quote or QR for the code; the QR already shown ' +
          'stays valid. Never open a case or escalate for this.',
      },
    );
  }
}
