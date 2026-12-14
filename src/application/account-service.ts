import {
  ACCOUNT_CHANGE_LABELS_ES,
  type AccountChangeKind,
  addMonthsLaPaz,
  type ContactKind,
  type ContactRole,
  type ContactSource,
  type Customer,
  type CustomerOrderLink,
  customerActor,
  extendedExpiry,
  type Invoice,
  normalizeEmail,
  normalizeNit,
  normalizePhone,
  type OrderApplicationEffect,
  type Subscription,
} from '../domain/accounts.js';
import { DomainError, notFound } from '../domain/errors.js';
import { type BillingIdentityInput, documentTypeName, fiscalBillingSnapshot } from '../domain/invoicing.js';
import type { AgentIdentity, Order, SupportCase } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import { boliviaDay } from '../domain/time.js';
import { redactString } from '../observability/logger.js';
import type { Repos } from '../ports/repositories.js';
import { auditAccount } from './account-audit.js';
import type { BillingIdentityService } from './billing-identity-service.js';
import { requireUsableCustomer } from './account-views.js';
import { presentCharge, type ChargeService } from './charge-service.js';
import { accountsOf, type AppContext, createBoardTask, invoicingOf } from './context.js';
import type { HandoffService } from './handoff-service.js';
import type { RcBalanceService } from './rc-balance-service.js';
import { isOrderPaid } from './orders.js';
import type { QuoteService } from './quote-service.js';
import { customerOrderStateLabelEs, workspaceSetupLabelEs } from './workspace-setup-views.js';

const SYSTEM_ACTOR = 'system:accounts';
const CORRELATION_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Provisioning fields that hold the customer's admin/account e-mail (workspace, software). */
const CONFIRMED_EMAIL_FIELDS = ['adminEmail', 'accountEmail'] as const;

export interface ApplyResult {
  orderId: string;
  customerId: string;
  subscriptionId: string | null;
  effect: OrderApplicationEffect;
  duplicate: boolean;
}

/**
 * Customer accounts. A customer is created by code at the first verified payment of a lead; paid
 * orders create or extend subscriptions (never automatically renewed). Everything sensitive a
 * customer asks for (contacts, legal data, domain) becomes a case for a human.
 *
 * Application of a paid order runs after the payment transaction committed (post-commit hook in the
 * payment worker) and from a periodic sweep, so it can neither block nor roll back a verified payment;
 * `customer_order_links` makes it exactly-once per order.
 */
export class AccountService {
  /**
   * Set by the composition root: refuses a manual invoice while an automatic one exists or is in flight
   * for the charge (and cancels jobs that never reached the provider).
   */
  beforeManualInvoice: ((chargeId: string, boardActor: string) => Promise<void>) | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly quotes: QuoteService,
    private readonly charges: ChargeService,
    private readonly handoffs: HandoffService,
    private readonly billing: BillingIdentityService | null = null,
    /** Wholesaler balance gate (OT_RC_ENABLED=true): pending-balance notice on renewal quotes. */
    private readonly rc: RcBalanceService | null = null,
  ) {}

  // ---------------------------------------------------------------- paid order → customer / subscription

  /**
   * Idempotent. `force` re-applies an order that was recorded as `held_for_review` (board decision after
   * reviewing a held payment): the subscription is then created/extended.
   */
  async applyPaidOrder(orderId: string, opts: { force?: boolean } = {}): Promise<ApplyResult | null> {
    const { clock } = this.ctx;
    const result = await this.ctx.tx.run(async (tx): Promise<ApplyResult | null> => {
      const order = await tx.orders.get(orderId);
      if (!order) throw notFound('Order', orderId);
      if (!(await isOrderPaid(tx, order))) return null;
      // Serializes per lead (customer creation, concurrent application of the same order, erasure).
      const lead = await tx.leads.lockForUpdate(order.leadId);
      const existing = await tx.orderLinks.get(order.id);
      if (existing && !(opts.force && existing.effect === 'held_for_review')) {
        return { ...linkResult(existing), duplicate: true };
      }
      if (!lead || lead.erasedAt) return null;
      const now = clock.now();
      const charge = order.currentQuoteId ? await tx.charges.getByQuote(order.currentQuoteId) : null;
      const ledgerEntry =
        charge?.providerChargeId && charge.status === 'paid'
          ? await tx.ledgerReader.findPaymentForCharge(charge.provider, charge.providerChargeId)
          : null;
      const paidAt = ledgerEntry?.at ?? charge?.updatedAt ?? now;

      let customer = await tx.customers.getByLead(lead.id);
      if (!customer) {
        customer = {
          id: this.ctx.ids.next('cus'),
          // The order/quote capture no billing identity (NIT, razón social): the board completes them.
          legalName: null,
          nit: null,
          primaryDomain: typeof order.facts.domain === 'string' ? order.facts.domain : null,
          leadId: lead.id,
          createdFromOrderId: order.id,
          status: 'active',
          createdAt: now,
          updatedAt: now,
          erasedAt: null,
        };
        await tx.customers.insert(customer);
        await createBoardTask(tx, this.ctx, {
          kind: 'account_review',
          reason: 'customer_billing_data_missing',
          orderId: order.id,
          leadId: lead.id,
          refs: { customerId: customer.id },
          createdBy: SYSTEM_ACTOR,
        });
        if (lead.contactChannel === 'email' && lead.contactHandle) {
          const e = normalizeEmail(lead.contactHandle);
          if (e) await this.seedContact(tx, customer.id, 'email', e, 'admin', now, false);
        } else if (lead.contactChannel === 'whatsapp' && lead.contactHandle) {
          const p = normalizePhone(lead.contactHandle);
          if (p) await this.seedContact(tx, customer.id, 'phone', p, 'admin', now, false);
        }
        await auditAccount(this.ctx, {
          event: 'customer_created',
          outcome: 'ok',
          actor: customerActor(customer.id),
          role: 'system',
        });
      }
      await this.seedConfirmedEmail(tx, customer.id, order, now);
      await this.seedOrderContact(tx, customer.id, order, now);

      const held = order.state === 'awaiting_human' && !opts.force;
      let effect: OrderApplicationEffect = 'customer_only';
      let subscriptionId: string | null = null;
      if (held) effect = 'held_for_review';
      else if (order.termMonths !== null) {
        const r = await this.applySubscription(tx, customer, order, paidAt, now, !!opts.force);
        effect = r.effect;
        subscriptionId = r.subscriptionId;
      }

      if (charge && charge.status === 'paid' && !(await tx.invoices.getByChargeKind(charge.id, 'receipt'))) {
        const snap = fiscalBillingSnapshot(await tx.billingIdentities.get(order.id), customer);
        await tx.invoices.insert({
          id: this.ctx.ids.next('inv'),
          customerId: customer.id,
          orderId: order.id,
          chargeId: charge.id,
          kind: 'receipt',
          siatNumber: null,
          cuf: null,
          issuedOn: boliviaDay(paidAt),
          pdfRef: null,
          // Prefer the order's billing identity (captured before the QR); otherwise the customer record.
          legalName: snap.legalName,
          nit: snap.nit,
          createdBy: SYSTEM_ACTOR,
          createdAt: now,
        });
      }

      const link: CustomerOrderLink = {
        orderId: order.id,
        customerId: customer.id,
        subscriptionId,
        effect,
        appliedAt: now,
      };
      if (existing) await tx.orderLinks.update(order.id, link);
      else if (!(await tx.orderLinks.insertIfNew(link))) {
        // Lost a race with another worker: its transaction applied the order.
        throw new DomainError('conflict', 'Order already applied');
      }
      return { ...linkResult(link), duplicate: false };
    });
    if (result && !result.duplicate) {
      this.ctx.logger.info('paid order applied to customer account', {
        orderId,
        customerId: result.customerId,
        effect: result.effect,
      });
      await auditAccount(this.ctx, {
        event: 'subscription_applied',
        outcome: 'ok',
        actor: customerActor(result.customerId),
        role: opts.force ? 'board' : 'system',
        errorCode: result.effect,
      });
    }
    return result;
  }

  private async applySubscription(
    tx: Repos,
    customer: Customer,
    order: Order,
    paidAt: Date,
    now: Date,
    force: boolean,
  ): Promise<{ effect: OrderApplicationEffect; subscriptionId: string }> {
    const termMonths = order.termMonths as number;
    const domain = typeof order.facts.domain === 'string' ? order.facts.domain : null;
    const mine = (await tx.subscriptions.listForCustomer(customer.id)).filter(
      (s) => s.status !== 'cancelled' && s.productType === order.productType && s.domain === domain,
    );
    if (order.operation === 'renewal' && mine.length > 0) {
      const sub = mine[0] as Subscription; // newest expiry first
      if (sub.lastRenewalOrderId === order.id)
        return { effect: 'subscription_extended', subscriptionId: sub.id };
      // A renewal that changes the plan or reduces seats is never applied automatically.
      if (!force && (order.sku !== sub.productSku || order.quantity < sub.seats)) {
        await createBoardTask(tx, this.ctx, {
          kind: 'account_review',
          reason: 'renewal_changes_plan_or_reduces_seats',
          orderId: order.id,
          leadId: customer.leadId,
          refs: { customerId: customer.id, subscriptionId: sub.id },
          createdBy: SYSTEM_ACTOR,
        });
        return { effect: 'held_for_review', subscriptionId: sub.id };
      }
      await tx.subscriptions.update(sub.id, {
        productSku: order.sku,
        seats: order.quantity,
        termMonths,
        expiresAt: extendedExpiry(sub.expiresAt, paidAt, termMonths),
        lastRenewalOrderId: order.id,
        updatedAt: now,
      });
      return { effect: 'subscription_extended', subscriptionId: sub.id };
    }
    const sub: Subscription = {
      id: this.ctx.ids.next('sub'),
      customerId: customer.id,
      domain,
      productType: order.productType,
      productSku: order.sku,
      seats: order.quantity,
      termMonths,
      startsAt: paidAt,
      expiresAt: addMonthsLaPaz(paidAt, termMonths),
      vendorOrderRef: order.provisioningResult?.externalRef ?? null,
      autoRenew: false,
      status: order.state === 'active' ? 'active' : 'pending',
      createdFromOrderId: order.id,
      lastRenewalOrderId: null,
      createdAt: now,
      updatedAt: now,
    };
    await tx.subscriptions.insert(sub);
    // A renewal we cannot match, or a second subscription for a domain that already has one (possibly of
    // another customer): created, but a human must look at it.
    const sameDomain = domain
      ? (await tx.subscriptions.listByDomain(domain)).filter((s) => s.id !== sub.id)
      : [];
    const reason =
      order.operation === 'renewal'
        ? 'renewal_without_known_subscription'
        : sameDomain.length > 0
          ? 'subscription_domain_already_present'
          : null;
    if (reason) {
      await createBoardTask(tx, this.ctx, {
        kind: 'account_review',
        reason,
        orderId: order.id,
        leadId: customer.leadId,
        refs: { customerId: customer.id, subscriptionId: sub.id },
        createdBy: SYSTEM_ACTOR,
      });
    }
    return { effect: 'subscription_created', subscriptionId: sub.id };
  }

  /** Adds the contact if missing; `verified` also marks an existing unverified one as verified. */
  private async seedContact(
    tx: Repos,
    customerId: string,
    kind: ContactKind,
    value: string,
    role: ContactRole,
    now: Date,
    verified: boolean,
    source: ContactSource | null = null,
  ) {
    const existing = (await tx.contacts.listForCustomer(customerId)).find(
      (c) => c.kind === kind && c.value === value,
    );
    if (existing) {
      if (verified && !existing.verifiedAt) await tx.contacts.markVerified(existing.id, now);
      if (source && existing.source !== source) await tx.contacts.markSource(existing.id, source);
      return;
    }
    await tx.contacts.insert({
      id: this.ctx.ids.next('cct'),
      customerId,
      kind,
      value,
      role,
      verifiedAt: verified ? now : null,
      createdAt: now,
      removedAt: null,
      source,
    });
  }

  /**
   * The admin e-mail the customer confirmed in writing for provisioning (double confirmation) counts as
   * verified (owner decision, 6 Dec 2026): it is stored verified, and an existing unverified contact with
   * that address (e.g. seeded from the lead handle) is marked verified. Only these confirmed addresses:
   * the lead's own handle is never verified just because the lead exists.
   */
  private async seedConfirmedEmail(tx: Repos, customerId: string, order: Order, now: Date) {
    const values = order.confirmation?.values ?? {};
    for (const f of CONFIRMED_EMAIL_FIELDS) {
      const raw = values[f];
      const e = typeof raw === 'string' ? normalizeEmail(raw) : null;
      if (e) await this.seedContact(tx, customerId, 'email', e, 'admin', now, true);
    }
  }

  /**
   * The contact e-mail / mobile the customer confirmed before the QR (set_contact_details) become account
   * contacts when not already present: verified when the order carries the proof (one-time code in the chat, or the
   * lead's own WhatsApp number — owner rule, 14 Dec 2026), unverified for older orders (read back only).
   */
  private async seedOrderContact(tx: Repos, customerId: string, order: Order, now: Date) {
    const c = await tx.orderContacts.get(order.id);
    if (c?.email)
      await this.seedContact(
        tx,
        customerId,
        'email',
        c.email,
        'admin',
        now,
        !!c.emailVerifiedAt,
        'order_contact',
      );
    if (c?.phone)
      await this.seedContact(
        tx,
        customerId,
        'phone',
        c.phone,
        'admin',
        now,
        !!c.phoneVerifiedAt,
        'order_contact',
      );
  }

  /** Called when an order became `active`: pending subscription → active, vendor reference, contacts. */
  async onOrderActive(orderId: string): Promise<void> {
    let link = await this.ctx.repos.orderLinks.get(orderId);
    if (!link) {
      await this.applyPaidOrder(orderId);
      link = await this.ctx.repos.orderLinks.get(orderId);
    }
    if (!link) return;
    await this.ctx.tx.run(async (tx) => {
      const order = await tx.orders.get(orderId);
      if (!order || order.state !== 'active') return;
      const now = this.ctx.clock.now();
      await this.seedConfirmedEmail(tx, link.customerId, order, now);
      const sub = link.subscriptionId ? await tx.subscriptions.get(link.subscriptionId) : null;
      if (!sub) return;
      const ref = order.provisioningResult?.externalRef ?? null;
      if (sub.status === 'pending' && sub.createdFromOrderId === order.id) {
        await tx.subscriptions.update(sub.id, {
          status: 'active',
          ...(sub.vendorOrderRef === null && ref ? { vendorOrderRef: ref.slice(0, 120) } : {}),
          updatedAt: now,
        });
      } else if (sub.vendorOrderRef === null && ref) {
        await tx.subscriptions.update(sub.id, { vendorOrderRef: ref.slice(0, 120), updatedAt: now });
      }
    });
  }

  /** Sweep: paid orders not applied yet (e.g. crash after the payment commit) and pending activations. */
  async sync(limit = 50): Promise<{ applied: number; activated: number; failed: number }> {
    let applied = 0;
    let activated = 0;
    let failed = 0;
    for (const orderId of await this.ctx.repos.orderLinks.listPaidOrdersWithoutLink(limit)) {
      try {
        if (await this.applyPaidOrder(orderId)) applied++;
      } catch (err) {
        failed++;
        this.ctx.logger.error('account application failed', { orderId, err });
      }
    }
    for (const sub of await this.ctx.repos.subscriptions.listPendingWithActiveOrder(limit)) {
      try {
        await this.onOrderActive(sub.createdFromOrderId);
        activated++;
      } catch (err) {
        failed++;
        this.ctx.logger.error('subscription activation failed', { orderId: sub.createdFromOrderId, err });
      }
    }
    return { applied, activated, failed };
  }

  // ---------------------------------------------------------------- renewal quotes (existing money path)

  /**
   * Renewal (or renewal with more seats) of one of the customer's subscriptions, through the existing
   * quote service: eligibility, price table, caps and policies exactly as for any quote. Seat reductions
   * are not self-service (a person handles them through a case).
   */
  async createRenewalQuote(input: {
    customerId: string;
    subscriptionId: string;
    seats?: number | null;
    termMonths?: number | null;
    agentId: string;
    /** Contact verification of the agent conversation (QuoteService.createQuote); absent for the portal session. */
    contactGate?: (() => Promise<void>) | null;
  }) {
    const customer = await requireUsableCustomer(this.ctx.repos, input.customerId);
    const sub = await this.ctx.repos.subscriptions.get(input.subscriptionId);
    if (!sub || sub.customerId !== customer.id) throw notFound('Subscription', input.subscriptionId);
    if (sub.status === 'cancelled') throw new DomainError('invalid_input', 'Subscription is cancelled');
    const seats = input.seats ?? sub.seats;
    if (seats < sub.seats) {
      throw new DomainError(
        'invalid_input',
        'Seat reductions are handled by a person: request an account change instead',
      );
    }
    const source = await this.ctx.repos.orders.get(sub.lastRenewalOrderId ?? sub.createdFromOrderId);
    if (!source || source.facts.redacted) throw new DomainError('conflict', 'Subscription data unavailable');
    const r = await this.quotes.createQuote({
      leadId: customer.leadId,
      productType: sub.productType,
      sku: sub.productSku,
      quantity: seats,
      termMonths: input.termMonths ?? sub.termMonths,
      operation: 'renewal',
      facts: source.facts,
      locale: null,
      agentId: input.agentId,
      renewalOf: sub.id,
      contactGate: input.contactGate ?? null,
    });
    await auditAccount(this.ctx, {
      event: 'renewal_quote_created',
      outcome: 'ok',
      actor: input.agentId,
      role: input.agentId.startsWith('customer:') ? 'customer' : 'agent',
    });
    return r;
  }

  /** The quote, its order and charge, only if the order belongs to the customer (IDOR → not_found). */
  async ownedQuote(customerId: string, quoteId: string) {
    const customer = await requireUsableCustomer(this.ctx.repos, customerId);
    const quote = await this.ctx.repos.quotes.get(quoteId);
    const order = quote ? await this.ctx.repos.orders.get(quote.orderId) : null;
    if (!quote || !order || order.leadId !== customer.leadId) throw notFound('Quote', quoteId);
    return { customer, quote, order };
  }

  /** Quote page: the policies are shown with their exact text; `current=false` → a new quote is needed. */
  async quoteView(customerId: string, quoteId: string) {
    const { quote, order } = await this.ownedQuote(customerId, quoteId);
    const policies = [];
    for (const ref of quote.policyRefs) {
      const doc = await this.ctx.repos.kb.getActive(ref.docId);
      const current = doc !== null && doc.version === ref.version && doc.contentHash === ref.contentHash;
      policies.push({
        ref,
        title: doc?.title ?? ref.docId,
        content: current && doc ? doc.content : null,
        current,
      });
    }
    const charge = await this.ctx.repos.charges.getByQuote(quote.id);
    const now = this.ctx.clock.now();
    const customer = await this.ctx.repos.customers.get(customerId);
    const current = await this.ctx.repos.billingIdentities.get(order.id);
    const gate = this.rc?.appliesTo(order.productType) ? await this.rc.getGate(order.id) : null;
    return {
      quote,
      order,
      // The customer's own data (portal): the order's billing identity, else the customer record.
      billing: {
        required: invoicingOf(this.ctx).requireBillingIdentity,
        current: current
          ? {
              documentType: current.documentType === null ? 'NIT' : documentTypeName(current.documentType),
              documentNumber: current.documentNumber ?? '',
              complement: current.complement,
              legalName: current.legalName ?? '',
              invoiceEmail: current.invoiceEmail,
              invoiceRequested: current.invoiceRequested,
            }
          : customer?.nit && customer.legalName
            ? {
                documentType: 'NIT' as const,
                documentNumber: customer.nit,
                complement: null,
                legalName: customer.legalName,
                invoiceEmail: null,
                invoiceRequested: true,
              }
            : null,
      },
      policies,
      /**
       * pending_balance: the exact activation notice, shown next to the acceptance checkbox (with the billing
       * form). Worded from the recorded invoice choice; nothing recorded yet → with the invoice sentence, and
       * acceptAndCharge re-shows it if the submitted form turns out "sin factura".
       */
      activationNotice:
        gate?.mode === 'pending_balance' && this.rc ? this.rc.noticeText(gate, current) : null,
      activationNoticeAccepted: !!gate?.noticeAcceptedAt,
      display: formatMoney(quote),
      expired: now >= quote.validUntil,
      termsAccepted: order.acceptedPolicies !== null,
      charge: charge ? presentCharge(charge) : null,
      plan: this.planTitle(order.productType, order.sku),
      orderStateLabel: customerOrderStateLabelEs(
        order.state,
        await this.ctx.repos.workspaceSetups.get(order.id),
      ),
    };
  }

  /**
   * Explicit acceptance in the portal (checkbox over the exact policy texts shown), then the QR through
   * the existing charge path. Refuses if any policy changed since the quote was made.
   */
  async acceptAndCharge(input: {
    customerId: string;
    quoteId: string;
    /** Billing identity from the portal form (or the customer's recorded NIT + legal name). */
    billing?: (BillingIdentityInput & { useCustomerRecord?: boolean }) | null;
  }) {
    const view = await this.quoteView(input.customerId, input.quoteId);
    if (view.policies.some((p) => !p.current)) {
      throw new DomainError(
        'terms_not_accepted',
        'The conditions changed after this quote was made; request a new quote',
      );
    }
    // INVOICE_REQUIRE_BILLING_IDENTITY=false (legacy mode): a blank form records nothing, as before.
    const blankWhileOptional =
      input.billing?.invoiceRequested === false && !invoicingOf(this.ctx).requireBillingIdentity;
    if (input.billing && this.billing && view.order.state === 'quoted' && !blankWhileOptional) {
      const { useCustomerRecord, ...data } = input.billing;
      const r = await this.billing.set({
        orderId: view.order.id,
        data,
        useCustomerRecord: useCustomerRecord ?? false,
        actor: customerActor(input.customerId),
        source: 'portal',
        customerId: input.customerId,
      });
      if (r.status === 'nit_invalid')
        throw new DomainError(
          'datos_facturacion_nit_invalido',
          'El NIT no figura como válido en el padrón del SIN',
        );
    }
    if (view.order.state === 'quoted' && !view.termsAccepted) {
      await this.quotes.acceptTerms({
        orderId: view.order.id,
        quoteId: view.quote.id,
        acceptedPolicies: view.quote.policyRefs,
      });
      await auditAccount(this.ctx, {
        event: 'renewal_terms_accepted',
        outcome: 'ok',
        actor: customerActor(input.customerId),
        role: 'customer',
      });
    }
    // The same checkbox covers the activation notice displayed above it (pending_balance only).
    if (this.rc && view.activationNotice && !view.activationNoticeAccepted && view.order.state === 'quoted') {
      // The checkbox covers the notice as displayed; the billing choice just submitted may change its invoice
      // sentence: then nothing is accepted and the page shows the right text again.
      if ((await this.rc.noticeFor(await this.rc.getGate(view.order.id))) !== view.activationNotice)
        throw new DomainError(
          'balance_notice_not_accepted',
          'The activation notice depends on the billing choice just recorded; show it again',
        );
      await this.rc.acceptNotice({ orderId: view.order.id, quoteId: view.quote.id });
      await auditAccount(this.ctx, {
        event: 'activation_notice_accepted',
        outcome: 'ok',
        actor: customerActor(input.customerId),
        role: 'customer',
      });
    }
    return this.charges.issueCharge(view.quote.id);
  }

  // ---------------------------------------------------------------- portal reads

  planTitle(productType: string, sku: string): string {
    try {
      return this.ctx.products.sku(productType, sku).title;
    } catch {
      return sku;
    }
  }

  allowedTerms(productType: string, sku: string): number[] {
    try {
      return this.ctx.products.sku(productType, sku).termsMonths ?? [];
    } catch {
      return [];
    }
  }

  async overview(customerId: string) {
    const { repos } = this.ctx;
    const customer = await requireUsableCustomer(repos, customerId);
    const cases = (await repos.cases.listForLead(customer.leadId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 20);
    const threads = (await repos.threads.listForLead(customer.leadId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 10);
    const subscriptions = await repos.subscriptions.listForCustomer(customer.id);
    const invoices = await repos.invoices.listForCustomer(customer.id);
    const orderIds = [
      ...new Set([
        ...invoices.map((i) => i.orderId),
        ...subscriptions.map((x) => x.lastRenewalOrderId ?? x.createdFromOrderId),
      ]),
    ];
    return {
      customer,
      subscriptions,
      invoices,
      // Orders recorded "sin factura" (the customer gave no NIT nor razón social): shown as such.
      sinFacturaOrderIds: (await repos.billingIdentities.listForOrders(orderIds))
        .filter((b) => !b.invoiceRequested)
        .map((b) => b.orderId),
      contacts: await repos.contacts.listForCustomer(customer.id),
      // Workspace admin setup of the subscriptions' orders: "en configuración" instead of "vigente" until done.
      setupLabels: Object.fromEntries(
        (await repos.workspaceSetups.listForOrders(orderIds)).flatMap((x) => {
          const label = workspaceSetupLabelEs(x);
          return label ? [[x.orderId, label]] : [];
        }),
      ) as Record<string, string>,
      cases: cases.map((c) => ({ ...c, summary: caseSummaryForCustomer(c) })),
      // Channel and date only: internal notes and post-call summaries are staff data, never shown.
      conversations: threads.map((t) => ({ id: t.id, channel: t.channel, at: t.createdAt, summary: null })),
    };
  }

  async ownedDocument(customerId: string, documentId: string): Promise<Invoice> {
    const customer = await requireUsableCustomer(this.ctx.repos, customerId);
    const inv = await this.ctx.repos.invoices.get(documentId);
    if (!inv || inv.customerId !== customer.id) throw notFound('Document', documentId);
    return inv;
  }

  /** Receipt (comprobante) of a verified Kaia Pay payment, rendered from charge data. */
  async receiptView(customerId: string, documentId: string) {
    const inv = await this.ownedDocument(customerId, documentId);
    if (inv.kind !== 'receipt') throw notFound('Document', documentId);
    const { repos } = this.ctx;
    const customer = await requireUsableCustomer(repos, customerId);
    const charge = await repos.charges.get(inv.chargeId);
    const order = await repos.orders.get(inv.orderId);
    if (!charge || !order || charge.status !== 'paid') throw notFound('Document', documentId);
    return {
      documentId: inv.id,
      issuedOn: inv.issuedOn,
      orderId: order.id,
      plan: this.planTitle(order.productType, order.sku),
      quantity: order.quantity,
      termMonths: order.termMonths,
      domain: typeof order.facts.domain === 'string' ? order.facts.domain : null,
      amount: formatMoney(charge),
      providerReference: charge.providerReference,
      // The identity the receipt was issued to; the customer's current data until a snapshot exists.
      legalName: inv.legalName ?? customer.legalName,
      nit: inv.nit ?? customer.nit,
    };
  }

  /** Invoice PDF from the document storage port; null when not available (yet). */
  async invoiceDocument(customerId: string, documentId: string) {
    const inv = await this.ownedDocument(customerId, documentId);
    if (inv.kind !== 'invoice' || !inv.pdfRef) return null;
    return accountsOf(this.ctx).storage.get(inv.pdfRef);
  }

  // ---------------------------------------------------------------- sensitive changes → case for a human

  /**
   * Opens an `account_change` case and a board task; nothing changes automatically. `erasure` (close the
   * account and delete the data) cancels nothing either: the human first cancels the service at the
   * vendor (reseller provider), marks the subscriptions cancelled and then runs `erase-subject`. An already
   * open erasure case of the customer is reused.
   */
  async requestChange(input: {
    customerId: string;
    kind: AccountChangeKind;
    details: string | null;
    actor: string;
    source: 'portal' | 'agent';
  }): Promise<{ caseId: string; reused?: boolean }> {
    const customer = await requireUsableCustomer(this.ctx.repos, input.customerId);
    const r = await this.ctx.tx.run((tx) =>
      this.openChangeCase(tx, customer, {
        kind: input.kind,
        details: input.details,
        actor: input.actor,
        via: input.source === 'portal' ? 'Mi cuenta' : 'asistente web',
      }),
    );
    await auditAccount(this.ctx, {
      event: 'account_change_requested',
      outcome: 'ok',
      actor: input.actor,
      role: input.source === 'portal' ? 'customer' : 'agent',
      errorCode: input.kind,
    });
    return r.reused ? r : { caseId: r.caseId };
  }

  /**
   * Erasure of a subject who is a customer: the case + board task for the human who cancels at the vendor
   * (reused when one is open). Used by `requestChange` and by `erase-subject` when it must defer.
   */
  async ensureErasureCase(
    tx: Repos,
    customer: Customer,
    actor: string,
  ): Promise<{ caseId: string; reused: boolean }> {
    return this.openChangeCase(tx, customer, { kind: 'erasure', details: null, actor, via: 'equipo' });
  }

  private async openChangeCase(
    tx: Repos,
    customer: Customer,
    input: { kind: AccountChangeKind; details: string | null; actor: string; via: string },
  ): Promise<{ caseId: string; reused: boolean }> {
    const erasure = input.kind === 'erasure';
    if (erasure) {
      const open = await this.openErasureCaseId(tx, customer);
      if (open) return { caseId: open, reused: true };
    }
    const now = this.ctx.clock.now();
    const details = input.details?.replace(/\s+/g, ' ').trim().slice(0, 500) ?? '';
    const c: SupportCase = {
      id: this.ctx.ids.next('case'),
      leadId: customer.leadId,
      orderId: null,
      category: 'account_change',
      status: 'open',
      summary:
        `Solicitud de cambio de cuenta (${input.via}): ` +
        `${ACCOUNT_CHANGE_LABELS_ES[input.kind]}.${details ? ` Detalle: ${details}` : ''}`,
      // An erasure request is a data-rights matter: while it is open, outbound to the subject needs approval.
      involvesMoneyOrLegal: erasure,
      createdBy: input.actor,
      createdAt: now,
      updatedAt: now,
    };
    const refs: Record<string, string> = { caseId: c.id, customerId: customer.id };
    if (erasure) {
      const subs = (await tx.subscriptions.listForCustomer(customer.id)).filter(
        (s) => s.status !== 'cancelled',
      );
      const vendorRefs = vendorOrderRefs(subs);
      refs.action = 'cancel_at_vendor_reseller_provider_then_subscription_cancel_then_erase_subject';
      if (subs.length) refs.subscriptionIds = subs.map((s) => s.id).join(',');
      if (vendorRefs.length) refs.vendorOrderRefs = vendorRefs.join(',');
    }
    await tx.cases.insert(c);
    await createBoardTask(tx, this.ctx, {
      kind: 'account_review',
      reason: `account_change:${input.kind}`,
      leadId: customer.leadId,
      refs,
      createdBy: input.actor,
    });
    return { caseId: c.id, reused: false };
  }

  /** The customer's open erasure case (via its open board task), if any. */
  private async openErasureCaseId(tx: Repos, customer: Customer): Promise<string | null> {
    for (const t of await tx.boardTasks.listOpen()) {
      if (t.reason !== 'account_change:erasure' || t.refs.customerId !== customer.id || !t.refs.caseId)
        continue;
      const c = await tx.cases.get(t.refs.caseId);
      if (c && c.status !== 'resolved') return c.id;
    }
    return null;
  }

  /** "Hablar con el asistente" from Mi cuenta: a customer-scoped, single-use, short-lived link. */
  async createAgentHandoff(customerId: string) {
    await requireUsableCustomer(this.ctx.repos, customerId);
    const r = await this.handoffs.createCustomerLink({ customerId, createdBy: customerActor(customerId) });
    await auditAccount(this.ctx, {
      event: 'agent_handoff_created',
      outcome: 'ok',
      actor: customerActor(customerId),
      role: 'customer',
    });
    return r;
  }

  // ---------------------------------------------------------------- customer-scoped agent tools

  /**
   * The customer bound to this web-agent conversation by a customer-scoped handoff. The binding is the
   * client's X-Correlation-Id (ElevenLabs conversation id) → customer, valid ACCOUNT_AGENT_BINDING_HOURS
   * from redemption. Tools take no customer id: they can only ever act on the bound customer.
   */
  /** The bound customer, or null when the conversation is not customer-scoped (no error). */
  async findBoundCustomer(
    identity: AgentIdentity,
    clientCorrelationId: string | null,
  ): Promise<Customer | null> {
    try {
      return await this.requireBoundCustomer(identity, clientCorrelationId);
    } catch (e) {
      if (e instanceof DomainError && e.code === 'forbidden') return null;
      throw e;
    }
  }

  async requireBoundCustomer(identity: AgentIdentity, clientCorrelationId: string | null): Promise<Customer> {
    const refuse = () =>
      new DomainError(
        'forbidden',
        'Customer tools need a conversation opened from "Mi cuenta" (resume_handoff with its link)',
      );
    // Only the web agent: its conversation id is per visitor (WhatsApp/support runtimes may reuse ids).
    if (identity.role !== 'web_attention') throw refuse();
    if (!clientCorrelationId || !CORRELATION_RE.test(clientCorrelationId)) throw refuse();
    const link = await this.ctx.repos.webConversations.getLink(clientCorrelationId);
    if (!link?.customerId) throw refuse();
    const maxMs = accountsOf(this.ctx).agentBindingHours * 3_600_000;
    if (this.ctx.clock.now().getTime() - link.firstSeenAt.getTime() > maxMs) throw refuse();
    const customer = await this.ctx.repos.customers.get(link.customerId);
    if (!customer || customer.erasedAt || customer.status === 'closed') throw refuse();
    this.ctx.logger.debug('customer tool binding', { agentId: identity.agentId, customerId: customer.id });
    return customer;
  }

  // ---------------------------------------------------------------- board operations (CLI only)

  async setBillingData(customerId: string, data: { legalName?: string; nit?: string }, boardActor: string) {
    const customer = await requireUsableCustomer(this.ctx.repos, customerId);
    const patch: { legalName?: string; nit?: string } = {};
    if (data.legalName !== undefined) {
      const n = data.legalName.replace(/\s+/g, ' ').trim();
      if (n.length < 1 || n.length > 200)
        throw new DomainError('invalid_input', 'legal name must be 1–200 chars');
      patch.legalName = n;
    }
    if (data.nit !== undefined) {
      const nit = normalizeNit(data.nit);
      if (!nit) throw new DomainError('invalid_input', 'NIT must have 5–20 digits');
      patch.nit = nit;
    }
    const documentsBackfilled = await this.ctx.tx.run(async (tx) => {
      await tx.customers.update(customer.id, { ...patch, updatedAt: this.ctx.clock.now() });
      // Documents issued before the billing identity was known get it now; existing snapshots stay.
      return tx.invoices.fillMissingBillingIdentity(customer.id, {
        legalName: patch.legalName ?? customer.legalName,
        nit: patch.nit ?? customer.nit,
      });
    });
    await auditAccount(this.ctx, {
      event: 'billing_data_set',
      outcome: 'ok',
      actor: boardActor,
      role: 'board',
    });
    return {
      customerId: customer.id,
      legalNameSet: !!patch.legalName,
      nitSet: !!patch.nit,
      documentsBackfilled,
    };
  }

  async addContact(
    customerId: string,
    kind: ContactKind,
    raw: string,
    role: ContactRole,
    boardActor: string,
  ) {
    const customer = await requireUsableCustomer(this.ctx.repos, customerId);
    const value = kind === 'email' ? normalizeEmail(raw) : normalizePhone(raw);
    if (!value) throw new DomainError('invalid_input', `Invalid ${kind}`);
    const id = this.ctx.ids.next('cct');
    await this.ctx.repos.contacts.insert({
      id,
      customerId: customer.id,
      kind,
      value,
      role,
      verifiedAt: null,
      createdAt: this.ctx.clock.now(),
      removedAt: null,
    });
    await auditAccount(this.ctx, { event: 'contact_added', outcome: 'ok', actor: boardActor, role: 'board' });
    return { contactId: id, customerId: customer.id };
  }

  /** Removes a contact; its portal sessions stop working on their next request. */
  async removeContact(contactId: string, boardActor: string) {
    const c = await this.ctx.repos.contacts.get(contactId);
    if (!c || c.removedAt) throw notFound('Contact', contactId);
    await this.ctx.repos.contacts.markRemoved(c.id, this.ctx.clock.now());
    await auditAccount(this.ctx, {
      event: 'contact_removed',
      outcome: 'ok',
      actor: boardActor,
      role: 'board',
    });
    return { contactId: c.id, removed: true };
  }

  /**
   * Records the SIAT tax invoice issued by a human for a paid order (number, CUF, stored PDF
   * reference) and resolves the order's open `invoice_due` task.
   */
  async recordInvoice(input: {
    orderId: string;
    siatNumber: string;
    cuf: string;
    pdfRef: string | null;
    boardActor: string;
  }) {
    const { repos, clock } = this.ctx;
    if (!/^\d{1,20}$/.test(input.siatNumber))
      throw new DomainError('invalid_input', 'SIAT number: 1–20 digits');
    if (!/^[0-9A-Za-z]{10,100}$/.test(input.cuf))
      throw new DomainError('invalid_input', 'CUF: 10–100 alphanumerics');
    if (input.pdfRef !== null && !/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,199}$/.test(input.pdfRef))
      throw new DomainError('invalid_input', 'pdf_ref must be an opaque storage key (no scheme, no spaces)');
    if (input.pdfRef?.includes('..')) throw new DomainError('invalid_input', 'pdf_ref must not contain ..');
    let link = await repos.orderLinks.get(input.orderId);
    if (!link) {
      await this.applyPaidOrder(input.orderId);
      link = await repos.orderLinks.get(input.orderId);
    }
    if (!link) throw new DomainError('conflict', 'Order has no verified payment');
    const order = await repos.orders.get(input.orderId);
    const charge = order?.currentQuoteId ? await repos.charges.getByQuote(order.currentQuoteId) : null;
    if (!order || !charge || charge.status !== 'paid')
      throw new DomainError('conflict', 'Order has no verified payment');
    await this.beforeManualInvoice?.(charge.id, input.boardActor);
    const receipt = await repos.invoices.getByChargeKind(charge.id, 'receipt');
    const customer = await repos.customers.get(link.customerId);
    const snap = fiscalBillingSnapshot(await repos.billingIdentities.get(order.id), customer);
    const inv: Invoice = {
      id: this.ctx.ids.next('inv'),
      customerId: link.customerId,
      orderId: order.id,
      chargeId: charge.id,
      kind: 'invoice',
      siatNumber: input.siatNumber,
      cuf: input.cuf,
      issuedOn: receipt?.issuedOn ?? boliviaDay(charge.updatedAt),
      pdfRef: input.pdfRef,
      // Prefer the order's billing identity; otherwise the customer record (then backfilled if still unknown).
      legalName: snap.legalName,
      nit: snap.nit,
      createdBy: input.boardActor,
      createdAt: clock.now(),
    };
    await repos.invoices.insert(inv);
    for (const t of await repos.boardTasks.listOpen()) {
      if (t.kind === 'invoice_due' && t.orderId === order.id)
        await repos.boardTasks.resolve(t.id, input.boardActor, clock.now());
    }
    await auditAccount(this.ctx, {
      event: 'invoice_recorded',
      outcome: 'ok',
      actor: input.boardActor,
      role: 'board',
    });
    return { invoiceId: inv.id, customerId: inv.customerId, issuedOn: inv.issuedOn };
  }

  /** Board: a subscription was provisioned by hand (or the vendor reference became known). */
  async activateSubscription(subscriptionId: string, vendorRef: string | null, boardActor: string) {
    const sub = await this.ctx.repos.subscriptions.get(subscriptionId);
    if (!sub) throw notFound('Subscription', subscriptionId);
    if (vendorRef !== null && !/^[A-Za-z0-9_.:-]{1,120}$/.test(vendorRef))
      throw new DomainError('invalid_input', 'vendor reference: 1–120 chars [A-Za-z0-9_.:-]');
    await this.ctx.repos.subscriptions.update(sub.id, {
      status: sub.status === 'pending' ? 'active' : sub.status,
      ...(vendorRef ? { vendorOrderRef: vendorRef } : {}),
      updatedAt: this.ctx.clock.now(),
    });
    await auditAccount(this.ctx, {
      event: 'subscription_activated',
      outcome: 'ok',
      actor: boardActor,
      role: 'board',
    });
    return { subscriptionId: sub.id, status: sub.status === 'pending' ? 'active' : sub.status };
  }

  /**
   * Board: records that a human already cancelled the subscription at the vendor (reseller provider). Only the
   * platform status changes (`cancelled`); there is no vendor API call. Needed before `erase-subject`.
   */
  async cancelSubscription(subscriptionId: string, boardActor: string) {
    const sub = await this.ctx.repos.subscriptions.get(subscriptionId);
    if (!sub) throw notFound('Subscription', subscriptionId);
    if (sub.status !== 'cancelled') {
      await this.ctx.repos.subscriptions.update(sub.id, {
        status: 'cancelled',
        updatedAt: this.ctx.clock.now(),
      });
    }
    await auditAccount(this.ctx, {
      event: 'subscription_cancelled',
      outcome: 'ok',
      actor: boardActor,
      role: 'board',
    });
    return {
      subscriptionId: sub.id,
      status: 'cancelled' as const,
      alreadyCancelled: sub.status === 'cancelled',
    };
  }
}

/** Distinct vendor (reseller provider) order references of the subscriptions. */
export function vendorOrderRefs(subs: Subscription[]): string[] {
  return [...new Set(subs.map((s) => s.vendorOrderRef).filter((r): r is string => !!r))];
}

function linkResult(l: CustomerOrderLink): Omit<ApplyResult, 'duplicate'> {
  return { orderId: l.orderId, customerId: l.customerId, subscriptionId: l.subscriptionId, effect: l.effect };
}

/** What the customer sees of a case: its first line (the request), redacted and short. */
export function caseSummaryForCustomer(c: SupportCase): string {
  const first = c.summary.split('\n')[0] ?? '';
  const s = redactString(first).replace(/\s+/g, ' ').trim();
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}
