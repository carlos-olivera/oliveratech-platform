import { DomainError, notFound } from '../domain/errors.js';
import type { Order, PolicyRef, Quote } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import { computePrice, defaultTermMonths } from '../domain/pricing/price-table.js';
import { analyticsOf, type AppContext, createBoardTask } from './context.js';

/**
 * Hold reason of a quote of OUR customer for a domain whose MX points to Google (its tenant may be ours: a person
 * checks). Unchanged value; the plugin itself reports GOOGLE_MX_MANUAL_REVIEW_REASON + GOOGLE_MX_DETECTED_REASON.
 */
export const EXISTING_TENANT_REASON = 'existing_tenant_detected_transfer_required';
/** Workspace plugin reasons: Google mail records in the DNS, no automatic sale, a person reviews it. */
export const GOOGLE_MX_MANUAL_REVIEW_REASON = 'google_mx_manual_review';
export const GOOGLE_MX_DETECTED_REASON = 'google_mx_detected';

/**
 * A domain whose MX points to Google: no automatic quote or charge, a person reviews it with the customer (owner
 * decision, 14 Dec 2026). The DNS cannot tell whether a licence is active or who sells it (an old account leaves the
 * same records), so the copy claims neither. Said word for word by the agent; a case only if the customer accepts.
 */
export const GOOGLE_MX_MANUAL_REVIEW_DETAILS = {
  customer_message:
    'Tu dominio tiene registros de Google en el DNS; puede ser una cuenta anterior. Una persona del equipo lo ' +
    'revisa contigo antes de activarlo. ¿Quieres que abra un caso para que te contacten?',
  next_step:
    'Say customer_message word for word. Do NOT create a quote and do NOT issue a charge for this domain (create_quote ' +
    'refuses it). Never say or suggest that the domain has an active licence, an account with another provider or ' +
    'that a transfer is needed: the DNS does not show that. Only if the customer accepts, open a case for a manual ' +
    'review (open_case, category other, with the domain in the summary; a role without open_case uses ' +
    'escalate_to_human) — never on your own. If the customer wants another domain, check_eligibility for that one.',
} as const;
import { loadOrder, transitionOrder } from './orders.js';
import type { RcBalanceService, RcQuoteDecision } from './rc-balance-service.js';

/** `monthly` for 1 month, `annual` for 12, else `<n> months` (get_prices labels; amounts stay code-computed). */
export const termLabel = (m: number): string => (m === 1 ? 'monthly' : m === 12 ? 'annual' : `${m} months`);

export type CreateQuoteResult = Awaited<ReturnType<QuoteService['createQuote']>>;

export interface CreateQuoteInput {
  leadId: string;
  productType: string;
  sku: string;
  quantity: number;
  termMonths: number | null;
  operation: 'new' | 'renewal';
  /** Customer-provided facts; validated by the product plugin. Never contains amounts. */
  facts: Record<string, unknown>;
  locale: string | null;
  agentId: string;
  /**
   * Internal only (AccountService, never an MCP argument): the subscription this renewal continues. With it,
   * the "existing tenant" hold is dropped if the quote keeps the plan, does not reduce seats and the
   * subscription is the lead's own active one for the same domain.
   */
  renewalOf?: string | null;
  /**
   * Internal only (the MCP tools, never an argument): contact verification of the conversation (owner rule,
   * 14 Dec 2026) — run after eligibility, term and price checks and before anything is created, so a domain that is
   * not sellable gets its own answer first. Throws (email_not_verified …) to refuse.
   */
  contactGate?: (() => Promise<void>) | null;
}

/**
 * Exact set equality of policy references (doc id + version + content hash). Duplicates on either
 * side are rejected, so repeating one accepted policy can never stand in for another.
 */
export function sameRefs(a: PolicyRef[], b: PolicyRef[]): boolean {
  const key = (r: PolicyRef) => `${r.docId}@${r.version}#${r.contentHash}`;
  const sa = new Set(a.map(key));
  const sb = new Set(b.map(key));
  if (sa.size !== a.length || sb.size !== b.length || sa.size !== sb.size) return false;
  return [...sb].every((k) => sa.has(k));
}

export class QuoteService {
  constructor(
    private readonly ctx: AppContext,
    /** Wholesaler balance gate (OT_RC_ENABLED=true); null keeps the ungated behaviour. */
    private readonly rc: RcBalanceService | null = null,
  ) {}

  private parseFacts(productType: string, facts: Record<string, unknown>) {
    const plugin = this.ctx.products.get(productType);
    const parsed = plugin.factsSchema.safeParse(facts);
    if (!parsed.success) {
      throw new DomainError('invalid_input', 'Invalid product facts', {
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    return { plugin, facts: parsed.data };
  }

  async checkEligibility(productType: string, facts: Record<string, unknown>) {
    const { plugin, facts: f } = this.parseFacts(productType, facts);
    const r = await plugin.checkEligibility(f);
    return r.reasons.includes(GOOGLE_MX_MANUAL_REVIEW_REASON)
      ? { ...r, details: { ...GOOGLE_MX_MANUAL_REVIEW_DETAILS } }
      : r;
  }

  /**
   * Read-only, code-computed indicative prices. Binding amounts exist only in quotes. Without `termMonths`,
   * one item per (SKU, allowed term): the default term is always listed (`unavailable` when not priced);
   * other terms (e.g. the 1-month workspace plan) only when the price table has an entry for them. With
   * `termMonths`, only that term.
   */
  async getPrices(q: {
    productType: string;
    sku?: string;
    quantity?: number;
    termMonths?: number | null;
    operation?: 'new' | 'renewal';
  }) {
    const plugin = this.ctx.products.get(q.productType);
    const table = await this.ctx.prices.load();
    const skus = q.sku ? [this.ctx.products.sku(q.productType, q.sku)] : plugin.skus;
    const items = [];
    for (const sku of skus) {
      const requested = q.termMonths ?? null;
      const defaultTerm = defaultTermMonths(sku);
      const terms: Array<number | null> =
        requested !== null || sku.pricingUnit !== 'per_unit_month'
          ? [requested]
          : [...(sku.termsMonths ?? [defaultTerm])];
      for (const term of terms) {
        try {
          const quantity = q.quantity ?? sku.minQuantity;
          const p = computePrice(table, sku, q.productType, quantity, term, q.operation ?? 'new');
          items.push({
            sku: sku.sku,
            title: sku.title,
            quantity: p.quantity,
            term_months: p.termMonths,
            ...(p.termMonths !== null ? { term_label: termLabel(p.termMonths) } : {}),
            amount_minor: p.amountMinor,
            currency: p.currency,
            display: formatMoney({ amountMinor: p.amountMinor, currency: p.currency }),
          });
        } catch (e) {
          if (!(e instanceof DomainError && e.code === 'price_not_configured')) throw e;
          // A non-default term without its own price entry is simply not offered (not listed).
          if (requested !== null || term === defaultTerm)
            items.push({ sku: sku.sku, title: sku.title, unavailable: true });
        }
      }
    }
    const table_version = table.version;
    return {
      product_type: q.productType,
      operation: q.operation ?? 'new',
      price_table_version: table_version,
      items,
      notice:
        'Indicative figures computed by code from the price table. Only a quote (create_quote) is binding.',
    };
  }

  async createQuote(input: CreateQuoteInput) {
    const { repos, clock, ids, rules } = this.ctx;
    const lead = await repos.leads.get(input.leadId);
    if (!lead) throw notFound('Lead', input.leadId);
    const { plugin, facts } = this.parseFacts(input.productType, input.facts);
    if (!plugin.lifecycle.supports.includes(input.operation)) {
      throw new DomainError('invalid_input', `Operation ${input.operation} not supported for ${plugin.type}`);
    }
    const sku = this.ctx.products.sku(input.productType, input.sku);
    if (
      input.termMonths !== null &&
      input.termMonths !== undefined &&
      sku.termsMonths &&
      !sku.termsMonths.includes(input.termMonths)
    ) {
      throw new DomainError(
        'term_not_supported',
        `Term of ${input.termMonths} months is not offered for ${sku.sku}; supported term: ${sku.termsMonths.join(', ')} months`,
        { supported_terms_months: [...sku.termsMonths] },
      );
    }

    // 1. Eligibility is checked by code BEFORE any quote exists.
    let eligibility = await plugin.checkEligibility(facts);
    const googleMxOnly =
      eligibility.reasons.includes(GOOGLE_MX_MANUAL_REVIEW_REASON) &&
      eligibility.reasons.every(
        (r) => r === GOOGLE_MX_MANUAL_REVIEW_REASON || r === GOOGLE_MX_DETECTED_REASON,
      );
    if (googleMxOnly) {
      // The Google account may be OURS: a renewal of the customer's own active subscription (same domain, same
      // plan, not fewer seats) proceeds (other holds, caps and policies apply); any other quote of our own
      // customer for a domain it holds with us (pending subscription, fewer seats, another plan …) is held for a
      // person as before. Anyone else's domain with Google MX is refused below for a manual review.
      if (
        input.operation === 'renewal' &&
        input.renewalOf &&
        (await this.isOwnRenewal(input.renewalOf, lead.id, plugin.type, input.sku, input.quantity, facts))
      )
        eligibility = { eligible: true, reasons: ['renewal_of_own_subscription'], requiresHuman: false };
      else if (await this.holdsDomainWithUs(lead.id, plugin.type, facts))
        eligibility = { eligible: true, reasons: [EXISTING_TENANT_REASON], requiresHuman: true };
    }
    if (eligibility.reasons.includes(GOOGLE_MX_MANUAL_REVIEW_REASON) && !eligibility.eligible) {
      // Nothing is created: no order, no quote, no charge, no balance reservation.
      throw new DomainError(
        'google_mx_manual_review',
        'The domain has Google mail records: no automatic sale, a person reviews it',
        { reasons: eligibility.reasons, ...GOOGLE_MX_MANUAL_REVIEW_DETAILS },
      );
    }
    if (!eligibility.eligible) {
      throw new DomainError('not_eligible', 'Customer/product is not eligible', {
        reasons: eligibility.reasons,
      });
    }

    // 2. Amount computed by code from the price table (never from tool input).
    const price = computePrice(
      await this.ctx.prices.load(),
      sku,
      input.productType,
      input.quantity,
      input.termMonths,
      input.operation,
    );

    // 3. Conditions to disclose (fails closed if a required policy is not published).
    const policyRefs = await this.ctx.kb.requiredPolicyRefs(
      plugin.requiredPolicyKeys,
      plugin.type,
      input.locale ?? lead.locale,
    );

    // 4. The customer's e-mail must be verified in this conversation before a quote exists (nothing created
    // otherwise). Last of the read-only checks, so a domain or product that cannot be sold gets its own answer first.
    if (input.contactGate) await input.contactGate();

    const now = clock.now();
    const orderId = ids.next('ord');
    const quote: Quote = {
      id: ids.next('quo'),
      orderId,
      productType: price.productType,
      sku: price.sku,
      quantity: price.quantity,
      termMonths: price.termMonths,
      billableUnits: price.billableUnits,
      listUnitPriceMinor: price.listUnitPriceMinor,
      listCurrency: price.listCurrency,
      fx: price.fx,
      amountMinor: price.amountMinor,
      currency: price.currency,
      priceTableVersion: price.priceTableVersion,
      policyRefs,
      validUntil: new Date(now.getTime() + rules.quoteValidityHours * 3_600_000),
      createdAt: now,
    };
    const capReasons: string[] = [];
    if (price.quantity > rules.caps.maxQuantity) capReasons.push('quantity_cap_exceeded');
    if (price.amountMinor > rules.caps.maxAmountMinor) capReasons.push('amount_cap_exceeded');
    if (eligibility.requiresHuman) capReasons.push('eligibility_requires_review');

    // Wholesaler balance gate: only for the gated product and when nothing else already holds the quote.
    // The reseller provider balance is read here, outside the transaction; the reservation is decided inside
    // it.
    const gate = capReasons.length === 0 && this.rc?.appliesTo(plugin.type) ? this.rc : null;
    const prep = gate
      ? await gate.prepareQuote({
          sku: price.sku,
          quantity: price.quantity,
          termMonths: price.termMonths,
          operation: input.operation,
          quote,
        })
      : null;
    const rcOut: { decision: RcQuoteDecision | null } = { decision: null };
    const runTx = <T>(fn: Parameters<typeof this.ctx.tx.run<T>>[0]) =>
      gate ? gate.serialize(() => this.ctx.tx.run(fn)) : this.ctx.tx.run(fn);

    const order = await runTx(async (tx) => {
      let order: Order = {
        id: orderId,
        leadId: lead.id,
        productType: plugin.type,
        sku: price.sku,
        operation: input.operation,
        quantity: price.quantity,
        termMonths: price.termMonths,
        facts: facts as Record<string, unknown>,
        state: 'draft',
        holdReason: null,
        currentQuoteId: null,
        acceptedPolicies: null,
        acceptedAt: null,
        confirmation: null,
        provisioningResult: null,
        createdBy: input.agentId,
        createdAt: now,
        updatedAt: now,
      };
      await tx.orders.insert(order);
      await tx.quotes.insert(quote);
      await tx.orders.setCurrentQuote(order.id, quote.id, now);
      order = { ...order, currentQuoteId: quote.id };
      if (gate && prep) {
        rcOut.decision = await gate.decideAtQuote(tx, order, quote, prep);
        if (rcOut.decision.kind === 'cap') capReasons.push(rcOut.decision.reason);
      }
      if (capReasons.length > 0) {
        order = await transitionOrder(tx, order, 'awaiting_human', now, capReasons.join(','));
        await createBoardTask(tx, this.ctx, {
          kind: 'cap_review',
          reason: capReasons.join(','),
          orderId: order.id,
          leadId: lead.id,
          refs: { quoteId: quote.id },
          createdBy: 'system:quote-service',
        });
      } else {
        order = await transitionOrder(tx, order, 'quoted', now);
      }
      return order;
    });
    await repos.leads.update(lead.id, { stage: 'quoted', lastActivityAt: now });
    analyticsOf(this.ctx).emit('quote_created', lead.id, {
      product_type: quote.productType,
      sku: quote.sku,
      operation: input.operation,
      quantity: quote.quantity,
      amount_minor: quote.amountMinor,
      currency: quote.currency,
      channel: lead.contactChannel,
      held: order.state === 'awaiting_human',
    });
    const decision = rcOut.decision;
    if (gate && decision?.kind === 'gated') gate.checkLowBalance(decision.snapshot);
    return { order, quote, eligibility, rcGate: decision?.kind === 'gated' ? decision.gate : null };
  }

  /** The subscription is the lead's customer's active one for this product, domain and SKU, not fewer seats. */
  private async isOwnRenewal(
    subscriptionId: string,
    leadId: string,
    productType: string,
    sku: string,
    quantity: number,
    facts: Record<string, unknown>,
  ) {
    const domain = typeof facts.domain === 'string' ? facts.domain : null;
    const customer = await this.ctx.repos.customers.getByLead(leadId);
    const sub = await this.ctx.repos.subscriptions.get(subscriptionId);
    return (
      !!domain &&
      !!customer &&
      !customer.erasedAt &&
      customer.status !== 'closed' &&
      !!sub &&
      sub.customerId === customer.id &&
      sub.status === 'active' &&
      sub.productType === productType &&
      sub.productSku === sku &&
      sub.domain === domain &&
      quantity >= sub.seats
    );
  }

  /** The lead's customer has a (not cancelled) subscription of this product on the domain: its tenant is ours. */
  private async holdsDomainWithUs(leadId: string, productType: string, facts: Record<string, unknown>) {
    const domain = typeof facts.domain === 'string' ? facts.domain : null;
    const customer = await this.ctx.repos.customers.getByLead(leadId);
    if (!domain || !customer || customer.erasedAt) return false;
    return (await this.ctx.repos.subscriptions.listForCustomer(customer.id)).some(
      (s) => s.productType === productType && s.domain === domain && s.status !== 'cancelled',
    );
  }

  async getQuote(quoteId: string) {
    const q = await this.ctx.repos.quotes.get(quoteId);
    if (!q) throw notFound('Quote', quoteId);
    return q;
  }

  /**
   * Records that the customer accepted exactly the policy versions disclosed with the quote. The
   * agent must echo the refs it showed; code checks they match the quote.
   */
  async acceptTerms(input: { orderId: string; quoteId: string; acceptedPolicies: PolicyRef[] }) {
    const { repos, clock } = this.ctx;
    const order = await loadOrder(repos, input.orderId);
    const quote = await this.getQuote(input.quoteId);
    if (order.currentQuoteId !== quote.id || quote.orderId !== order.id) {
      throw new DomainError('invalid_input', 'Quote does not belong to this order');
    }
    if (order.state !== 'quoted') throw new DomainError('quote_not_chargeable', `Order is ${order.state}`);
    if (clock.now() >= quote.validUntil) throw new DomainError('quote_expired', 'Quote has expired');
    if (!sameRefs(quote.policyRefs, input.acceptedPolicies)) {
      throw new DomainError(
        'terms_not_accepted',
        'Accepted policies must match exactly the policies disclosed with the quote',
        {
          expected: quote.policyRefs.map((r) => `${r.docId}@${r.version}`),
          // Exactly what accept_quote_terms needs, so an agent can retry without guessing versions or hashes.
          expected_policies: quote.policyRefs.map((r) => ({
            doc_id: r.docId,
            version: r.version,
            content_hash: r.contentHash,
          })),
          next_step:
            'Call accept_quote_terms again with accepted_policies = expected_policies exactly (doc_id, version, ' +
            'content_hash). Do not ask the customer to accept again and do not escalate for this.',
        },
      );
    }
    await repos.orders.setAcceptedPolicies(order.id, quote.policyRefs, clock.now());
    analyticsOf(this.ctx).emit('terms_accepted', order.leadId, { product_type: order.productType });
    return { orderId: order.id, acceptedPolicies: quote.policyRefs };
  }
}
