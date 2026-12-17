import {
  abandonmentStage,
  type ConversationInsight,
  isAbandonedCharge,
  isAbandonedQuote,
  type QuoteFactRow,
  type UnansweredQuestion,
} from '../../domain/analytics.js';
import type {
  Customer,
  CustomerContact,
  CustomerOrderLink,
  CustomerSession,
  Invoice,
  OtpChallenge,
  RenewalReminder,
  Subscription,
} from '../../domain/accounts.js';
import { DomainError } from '../../domain/errors.js';
import { normalizeMessageId, type InboundEmail } from '../../domain/inbound-email.js';
import {
  type BillingIdentity,
  type InvoiceJob,
  type InvoiceSmokeJob,
  isLiveJob,
} from '../../domain/invoicing.js';
import type { KbCandidate, KbChunk, KbDocument, KbSearchFilter } from '../../domain/kb/model.js';
import { GENESIS_HASH, ledgerEntryHash } from '../../domain/ledger.js';
import type {
  AgentRecord,
  AuditRecord,
  BoardTask,
  ChannelWorkItem,
  Charge,
  Consent,
  FollowUp,
  HandoffLink,
  Interaction,
  Lead,
  LedgerEntry,
  LedgerEntryInput,
  Order,
  OrderNotice,
  OutboxMessage,
  PaymentEventRecord,
  Quote,
  SupportCase,
  Thread,
  WebConversationLink,
  WebConversationRecord,
  WebUsageDay,
  WhatsAppEventRecord,
  WhatsAppMessageRecord,
  WhatsAppUsageMonth,
} from '../../domain/model.js';
import type { OrderState } from '../../domain/order/state-machine.js';
import { qrLinkKey } from '../../domain/order/customer-status.js';
import type { OrderContact } from '../../domain/order-contact.js';
import type { OrderLookupCode } from '../../domain/order-lookup-code.js';
import type { ContactVerification } from '../../domain/contact-verification.js';
import type { DiscountCode, DiscountCodeEvent } from '../../domain/discount-code.js';
import type { WorkspaceSetup } from '../../domain/workspace-setup.js';
import type {
  RcLedgerEntry,
  RcLedgerKind,
  RcOrderGate,
  RcReservation,
  ReservationStatus,
} from '../../domain/rc-balance.js';
import { type RcAdminAuditEntry, type RcFxRateRow, type RcLimitsRow } from '../../domain/rc-limits.js';
import { boliviaDay } from '../../domain/time.js';
import type { RcBalanceRepo, Repos, TransactionRunner } from '../../ports/repositories.js';
import { contentTokens, cosine } from '../embeddings/index.js';

/**
 * In-memory adapters for unit tests and local development. Values are cloned on the way in and out
 * so callers cannot mutate stored state by reference (mirrors database semantics).
 */
const clone = <T>(v: T): T => structuredClone(v);
const maxDate = (a: Date, b: Date): Date => (a.getTime() >= b.getTime() ? a : b);

class Table<T> {
  readonly rows = new Map<string, T>();
  put(id: string, v: T) {
    this.rows.set(id, clone(v));
  }
  get(id: string): T | null {
    const v = this.rows.get(id);
    return v === undefined ? null : clone(v);
  }
  all(): T[] {
    return [...this.rows.values()].map(clone);
  }
  patch(id: string, p: Partial<T>) {
    const v = this.rows.get(id);
    if (v) this.rows.set(id, { ...v, ...clone(p) });
  }
  deleteWhere(pred: (v: T) => boolean) {
    for (const [k, v] of this.rows) if (pred(v)) this.rows.delete(k);
  }
}

export class MemoryLedger {
  private readonly entries: LedgerEntry[] = [];

  async append(e: LedgerEntryInput, at: Date): Promise<LedgerEntry> {
    if (!Number.isSafeInteger(e.amountMinor))
      throw new DomainError('invalid_input', 'Ledger amount must be integer');
    const provider = e.refs.paymentProvider;
    if (
      e.kind === 'payment_received' &&
      this.entries.some(
        (x) =>
          x.kind === 'payment_received' &&
          x.refs.paymentProvider === provider &&
          x.refs.chargeId === e.refs.chargeId,
      )
    ) {
      throw new DomainError('conflict', 'Payment already recorded for charge');
    }
    if (
      e.kind === 'extra_payment_received' &&
      this.entries.some(
        (x) =>
          x.kind === 'extra_payment_received' &&
          x.refs.paymentProvider === provider &&
          x.refs.chargeId === e.refs.chargeId &&
          x.refs.paymentRef === e.refs.paymentRef,
      )
    ) {
      throw new DomainError('conflict', 'Extra payment already recorded');
    }
    if (
      e.kind === 'settlement_reported' &&
      this.entries.some(
        (x) =>
          x.kind === 'settlement_reported' &&
          x.refs.paymentProvider === provider &&
          x.refs.dispersionId === e.refs.dispersionId,
      )
    ) {
      throw new DomainError('conflict', 'Settlement already recorded');
    }
    const prev = this.entries.at(-1);
    const seq = (prev?.seq ?? 0) + 1;
    const prevHash = prev?.entryHash ?? GENESIS_HASH;
    const entry: LedgerEntry = {
      ...clone(e),
      id: `led_${String(seq).padStart(8, '0')}`,
      seq,
      at: new Date(at),
      prevHash,
      entryHash: ledgerEntryHash(prevHash, seq, at, e),
    };
    this.entries.push(Object.freeze(entry));
    return clone(entry);
  }

  async get(id: string) {
    const e = this.entries.find((x) => x.id === id);
    return e ? clone(e) : null;
  }
  async findPaymentForCharge(provider: string, chargeId: string) {
    const e = this.entries.find(
      (x) =>
        x.kind === 'payment_received' && x.refs.paymentProvider === provider && x.refs.chargeId === chargeId,
    );
    return e ? clone(e) : null;
  }
  async findExtraPayment(provider: string, chargeId: string, paymentRef: string) {
    const e = this.entries.find(
      (x) =>
        x.kind === 'extra_payment_received' &&
        x.refs.paymentProvider === provider &&
        x.refs.chargeId === chargeId &&
        x.refs.paymentRef === paymentRef,
    );
    return e ? clone(e) : null;
  }
  async listPaymentsForOrder(orderId: string) {
    return this.entries.filter((x) => x.kind === 'payment_received' && x.orderId === orderId).map(clone);
  }
  async findSettlement(provider: string, dispersionId: string) {
    const e = this.entries.find(
      (x) =>
        x.kind === 'settlement_reported' &&
        x.refs.paymentProvider === provider &&
        x.refs.dispersionId === dispersionId,
    );
    return e ? clone(e) : null;
  }
  async findReversalOf(entryId: string) {
    const e = this.entries.find((x) => x.reversesEntryId === entryId);
    return e ? clone(e) : null;
  }
  async list(opts: { from?: Date; to?: Date; limit?: number }) {
    return this.entries
      .filter((e) => (!opts.from || e.at >= opts.from) && (!opts.to || e.at < opts.to))
      .slice(0, opts.limit ?? 1000)
      .map(clone);
  }
  async summarize(opts: { from?: Date; to?: Date }) {
    const totals = new Map<
      string,
      { kind: LedgerEntry['kind']; currency: string; count: number; sumMinor: number }
    >();
    for (const e of this.entries) {
      if ((opts.from && e.at < opts.from) || (opts.to && e.at >= opts.to)) continue;
      const key = `${e.kind}:${e.currency}`;
      const t = totals.get(key) ?? { kind: e.kind, currency: e.currency, count: 0, sumMinor: 0 };
      t.count += 1;
      t.sumMinor += e.amountMinor;
      totals.set(key, t);
    }
    return [...totals.values()];
  }
  async listRecentByKind(kind: LedgerEntry['kind'], limit: number) {
    return this.entries
      .filter((e) => e.kind === kind)
      .slice(-limit)
      .reverse()
      .map(clone);
  }
  async reconciliationTotals(provider: string, currency: string) {
    const t = { paymentsGrossMinor: 0, paymentsCount: 0, settledGrossMinor: 0, settledCount: 0 };
    const reversed = new Set(this.entries.map((e) => e.reversesEntryId).filter((x): x is string => !!x));
    for (const e of this.entries) {
      if (e.refs.paymentProvider !== provider || e.currency !== currency) continue;
      if (reversed.has(e.id)) continue;
      if (e.kind === 'payment_received' || e.kind === 'extra_payment_received') {
        t.paymentsGrossMinor += e.amountMinor;
        t.paymentsCount += 1;
      } else if (e.kind === 'settlement_reported') {
        t.settledGrossMinor += Number(e.refs.grossMinor ?? 0);
        t.settledCount += Number(e.refs.count ?? 0);
      }
    }
    return t;
  }
  /** Test helper: the raw frozen entries (attempting to mutate them throws). */
  rawEntries(): readonly LedgerEntry[] {
    return this.entries;
  }
}

function validAt(d: KbDocument, asOf: Date): boolean {
  return d.status !== 'draft' && d.validFrom <= asOf && (d.validTo === null || d.validTo > asOf);
}

export class MemoryKbStore {
  readonly docs = new Table<KbDocument>();
  readonly chunks = new Table<KbChunk>();

  async getActive(docId: string) {
    return this.docs.all().find((d) => d.docId === docId && d.status === 'active') ?? null;
  }
  async maxVersion(docId: string) {
    return Math.max(
      0,
      ...this.docs
        .all()
        .filter((d) => d.docId === docId)
        .map((d) => d.version),
    );
  }
  async publish(doc: KbDocument, chunks: KbChunk[]) {
    const prev = await this.getActive(doc.docId);
    if (prev)
      this.docs.patch(prev.id, { status: 'retired', validTo: maxDate(prev.validFrom, doc.validFrom) });
    this.docs.put(doc.id, doc);
    for (const c of chunks) this.chunks.put(c.id, c);
  }
  async retire(docId: string, at: Date) {
    const prev = await this.getActive(docId);
    if (prev) this.docs.patch(prev.id, { status: 'retired', validTo: maxDate(prev.validFrom, at) });
  }
  async listActive(filter?: { syncSource?: string }) {
    return this.docs
      .all()
      .filter((d) => d.status === 'active' && (!filter?.syncSource || d.syncSource === filter.syncSource));
  }
  async findValid(q: { docId?: string; policyKey?: string; kind?: KbDocument['kind'] } & KbSearchFilter) {
    return this.docs
      .all()
      .filter(
        (d) =>
          validAt(d, q.asOf) &&
          (!q.docId || d.docId === q.docId) &&
          (!q.policyKey || d.policyKey === q.policyKey) &&
          (!q.kind || d.kind === q.kind) &&
          (q.productType === null || d.productType === null || d.productType === q.productType) &&
          (q.locale === null || d.locale === q.locale),
      );
  }
  async search(
    queryEmbedding: number[],
    queryText: string,
    filter: KbSearchFilter,
    k: number,
  ): Promise<KbCandidate[]> {
    const docs = new Map((await this.findValid(filter)).map((d) => [d.id, d]));
    const qTokens = new Set(contentTokens(queryText));
    return this.chunks
      .all()
      .filter((c) => docs.has(c.documentId))
      .map((c) => {
        const toks = contentTokens(c.text);
        const textRank = toks.filter((t) => qTokens.has(t)).length / Math.max(1, Math.sqrt(toks.length));
        const { embedding, ...chunk } = c;
        return {
          chunk,
          document: docs.get(c.documentId) as KbDocument,
          vectorScore: cosine(queryEmbedding, embedding),
          textRank,
        };
      })
      .sort((a, b) => b.vectorScore + b.textRank - (a.vectorScore + a.textRank))
      .slice(0, k);
  }
}

export interface MemoryRepos extends Repos {
  ledger: MemoryLedger;
  ledgerReader: MemoryLedger;
  kb: MemoryKbStore;
  auditRecords: AuditRecord[];
  /** Test/diagnostic helper: every stored row of every table (to assert what is never persisted). */
  snapshot(): Record<string, unknown>;
}

export function createMemoryRepos(): MemoryRepos {
  const leads = new Table<Lead>();
  const consents = new Table<Consent>();
  const threads = new Table<Thread>();
  const interactions = new Table<Interaction>();
  const followUps = new Table<FollowUp>();
  const cases = new Table<SupportCase>();
  const tasks = new Table<BoardTask>();
  const orders = new Table<Order>();
  const quotes = new Table<Quote>();
  const charges = new Table<Charge>();
  const events = new Table<PaymentEventRecord>();
  const outbox = new Table<OutboxMessage>();
  const agents = new Table<AgentRecord>();
  const waEvents = new Table<WhatsAppEventRecord>();
  const waMessages = new Table<WhatsAppMessageRecord>();
  const workItems = new Table<ChannelWorkItem>();
  const waUsage = new Table<WhatsAppUsageMonth>();
  const auditRecords: AuditRecord[] = [];
  const ledger = new MemoryLedger();
  const insights = new Table<ConversationInsight>();
  const questions = new Table<UnansweredQuestion>();
  const emitted = new Map<string, Date>();
  const handoffs = new Table<HandoffLink>();
  const webLinks = new Table<WebConversationLink>();
  const webConversations = new Table<WebConversationRecord>();
  const customers = new Table<Customer>();
  const contacts = new Table<CustomerContact>();
  const subscriptions = new Table<Subscription>();
  const invoices = new Table<Invoice>();
  const orderLinks = new Table<CustomerOrderLink>();
  const otp = new Table<OtpChallenge>();
  const sessions = new Table<CustomerSession>();
  const reminders = new Table<RenewalReminder>();
  const billing = new Table<BillingIdentity>();
  const jobs = new Table<InvoiceJob>();
  const smokeJobs = new Table<InvoiceSmokeJob>();
  const inbound = new Table<InboundEmail>();
  const notices = new Table<OrderNotice>();
  const orderContacts = new Table<OrderContact>();
  const lookupCodes = new Table<OrderLookupCode>();
  const contactCodes = new Table<ContactVerification>();
  const discountCodes = new Table<DiscountCode>();
  const discountEvents: DiscountCodeEvent[] = [];
  const setups = new Table<WorkspaceSetup>();
  const webhookDeliveries = new Map<string, Date>();
  const conflict = (what: string) => new DomainError('conflict', `Duplicate record (${what})`);
  /** Same as the Postgres CHECK: a reply matches a real job or a smoke job, never both. */
  const assertOneMatch = (x: InboundEmail | undefined, p: Partial<InboundEmail>) => {
    const real = p.matchedJobId !== undefined ? p.matchedJobId : (x?.matchedJobId ?? null);
    const smoke = p.smokeJobId !== undefined ? p.smokeJobId : (x?.smokeJobId ?? null);
    if (real !== null && smoke !== null)
      throw new Error('inbound_emails check: matched_job_id and smoke_job_id');
  };
  const byCreated = <T extends { createdAt: Date; id: string }>(a: T, b: T) =>
    a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);
  const byCreatedDesc = <T extends { createdAt: Date; id: string }>(a: T, b: T) => byCreated(b, a);

  /** Same join as the Postgres read model: quote ⋈ order ⋈ lead ⟕ charge. */
  const quoteFacts = (): QuoteFactRow[] => {
    const chargeByQuote = new Map(charges.all().map((c) => [c.quoteId, c]));
    const out: QuoteFactRow[] = [];
    for (const q of quotes.all()) {
      const o = orders.get(q.orderId);
      const l = o ? leads.get(o.leadId) : null;
      if (!o || !l) continue;
      const c = chargeByQuote.get(q.id) ?? null;
      out.push({
        quoteId: q.id,
        orderId: o.id,
        leadId: l.id,
        productType: q.productType,
        sku: q.sku,
        quantity: q.quantity,
        amountMinor: q.amountMinor,
        currency: q.currency,
        quoteCreatedAt: q.createdAt,
        validUntil: q.validUntil,
        orderState: o.state,
        termsAccepted: o.acceptedAt !== null,
        leadStage: l.stage,
        channel: l.contactChannel,
        chargeId: c?.id ?? null,
        chargeProvider: c?.provider ?? null,
        chargeStatus: c?.status ?? null,
        chargeExpiresAt: c?.expiresAt ?? null,
        chargeUpdatedAt: c?.updatedAt ?? null,
      });
    }
    return out;
  };
  const inRange = (d: Date | null, from: Date, to: Date) =>
    d !== null && d.getTime() >= from.getTime() && d.getTime() < to.getTime();
  const byTimeThenId =
    <T>(time: (r: T) => Date | null, id: (r: T) => string | null) =>
    (a: T, b: T) =>
      (time(a)?.getTime() ?? 0) - (time(b)?.getTime() ?? 0) || String(id(a)).localeCompare(String(id(b)));

  return {
    auditRecords,
    snapshot: () => ({
      leads: leads.all(),
      consents: consents.all(),
      threads: threads.all(),
      interactions: interactions.all(),
      followUps: followUps.all(),
      cases: cases.all(),
      tasks: tasks.all(),
      orders: orders.all(),
      quotes: quotes.all(),
      charges: charges.all(),
      paymentEvents: events.all(),
      outbox: outbox.all(),
      agents: agents.all(),
      whatsappEvents: waEvents.all(),
      whatsappMessages: waMessages.all(),
      workItems: workItems.all(),
      whatsappUsage: waUsage.all(),
      audit: clone(auditRecords),
      insights: insights.all(),
      unansweredQuestions: questions.all(),
      analyticsEmitted: [...emitted.keys()],
      handoffs: handoffs.all(),
      webConversationLinks: webLinks.all(),
      webConversations: webConversations.all(),
      customers: customers.all(),
      contacts: contacts.all(),
      subscriptions: subscriptions.all(),
      invoices: invoices.all(),
      orderLinks: orderLinks.all(),
      otpChallenges: otp.all(),
      sessions: sessions.all(),
      reminders: reminders.all(),
      billingIdentities: billing.all(),
      invoiceJobs: jobs.all(),
      invoiceSmokeJobs: smokeJobs.all(),
      inboundEmails: inbound.all(),
      orderNotices: notices.all(),
      orderContacts: orderContacts.all(),
      orderLookupCodes: lookupCodes.all(),
      workspaceSetups: setups.all(),
      contactVerifications: contactCodes.all(),
      discountCodes: discountCodes.all(),
      discountCodeEvents: clone(discountEvents),
    }),
    leads: {
      insert: async (l) => leads.put(l.id, l),
      get: async (id) => leads.get(id),
      lockForUpdate: async (id) => leads.get(id),
      findByContact: async (ch, h) =>
        leads.all().find((l) => l.contactChannel === ch && l.contactHandle === h) ?? null,
      update: async (id, p) => leads.patch(id, p),
      listInactiveSince: async (before) =>
        leads.all().filter((l) => l.lastActivityAt < before && !l.erasedAt),
      markErased: async (id, at) => leads.patch(id, { erasedAt: at }),
      delete: async (id) => leads.deleteWhere((l) => l.id === id),
    },
    consents: {
      insert: async (c) => consents.put(c.id, c),
      listForLead: async (id) => consents.all().filter((c) => c.leadId === id),
      deleteForLead: async (id) => consents.deleteWhere((c) => c.leadId === id),
    },
    threads: {
      insert: async (t) => threads.put(t.id, t),
      get: async (id) => threads.get(id),
      touchInbound: async (id, at) => {
        const prev = threads.get(id)?.lastInboundAt ?? null;
        threads.patch(id, { lastInboundAt: prev ? maxDate(prev, at) : at });
      },
      listForLead: async (id) => threads.all().filter((t) => t.leadId === id),
      deleteForLead: async (id) => threads.deleteWhere((t) => t.leadId === id),
    },
    interactions: {
      insert: async (i) => interactions.put(i.id, i),
      listForLead: async (id) => interactions.all().filter((i) => i.leadId === id),
      deleteForLead: async (id) => interactions.deleteWhere((i) => i.leadId === id),
    },
    followUps: {
      insert: async (f) => followUps.put(f.id, f),
      listForLead: async (id) => followUps.all().filter((f) => f.leadId === id),
      deleteForLead: async (id) => followUps.deleteWhere((f) => f.leadId === id),
    },
    cases: {
      insert: async (c) => cases.put(c.id, c),
      get: async (id) => cases.get(id),
      update: async (id, p) => cases.patch(id, p),
      listOpenForLead: async (id) => cases.all().filter((c) => c.leadId === id && c.status !== 'resolved'),
      listForLead: async (id) => cases.all().filter((c) => c.leadId === id),
      deleteForLead: async (id) => cases.deleteWhere((c) => c.leadId === id),
    },
    boardTasks: {
      insert: async (t) => tasks.put(t.id, t),
      get: async (id) => tasks.get(id),
      listOpen: async () => tasks.all().filter((t) => t.status === 'open'),
      resolve: async (id, by, at) => tasks.patch(id, { status: 'resolved', resolvedBy: by, resolvedAt: at }),
      redactForLead: async (leadId) => {
        const orderIds = new Set(
          orders
            .all()
            .filter((o) => o.leadId === leadId)
            .map((o) => o.id),
        );
        const caseIds = new Set(
          cases
            .all()
            .filter((c) => c.leadId === leadId)
            .map((c) => c.id),
        );
        for (const t of tasks.all()) {
          const linked =
            t.leadId === leadId ||
            (t.orderId !== null && orderIds.has(t.orderId)) ||
            (t.refs.caseId !== undefined && caseIds.has(t.refs.caseId));
          if (linked && t.kind === 'escalation') tasks.patch(t.id, { reason: '[erased]' });
        }
      },
    },
    orders: {
      insert: async (o) => orders.put(o.id, o),
      get: async (id) => orders.get(id),
      listForLead: async (id) => orders.all().filter((o) => o.leadId === id),
      listStalledForAdvance: async (before, limit) =>
        orders
          .all()
          .filter(
            (o) =>
              (o.state === 'data_confirmed' || (o.state === 'paid' && o.confirmation !== null)) &&
              o.updatedAt.getTime() < before.getTime(),
          )
          .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((o) => o.id),
      findRecentByDomain: async (domain, since) =>
        orders
          .all()
          .filter(
            (o) =>
              typeof o.facts.domain === 'string' &&
              o.facts.domain.toLowerCase() === domain &&
              o.createdAt.getTime() >= since.getTime(),
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))[0] ??
        null,
      findRecentByRef: async (ref, since) =>
        orders
          .all()
          .filter((o) => o.id.slice(-12).toLowerCase() === ref && o.createdAt.getTime() >= since.getTime())
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))[0] ??
        null,
      transition: async (
        id: string,
        from: OrderState,
        to: OrderState,
        at: Date,
        holdReason?: string | null,
      ) => {
        const o = orders.get(id);
        if (!o || o.state !== from) return false;
        orders.patch(id, { state: to, updatedAt: at, holdReason: holdReason ?? null });
        return true;
      },
      setCurrentQuote: async (id, quoteId, at) =>
        orders.patch(id, { currentQuoteId: quoteId, updatedAt: at }),
      setAcceptedPolicies: async (id, refs, at) =>
        orders.patch(id, { acceptedPolicies: refs, acceptedAt: at, updatedAt: at }),
      setConfirmation: async (id, c, at) => orders.patch(id, { confirmation: c, updatedAt: at }),
      setProvisioningResult: async (id, r, at) => orders.patch(id, { provisioningResult: r, updatedAt: at }),
      redactPersonalData: async (id, at) => {
        const o = orders.get(id);
        if (!o) return;
        orders.patch(id, {
          facts: { redacted: true },
          confirmation: o.confirmation
            ? {
                ...o.confirmation,
                values: Object.fromEntries(Object.keys(o.confirmation.values).map((k) => [k, '[erased]'])),
              }
            : null,
          updatedAt: at,
        });
      },
    },
    quotes: {
      insert: async (q) => quotes.put(q.id, q),
      get: async (id) => quotes.get(id),
      // Check-and-set in one synchronous step: the same guarantees as the Postgres row lock + conditional UPDATE.
      applyDiscount: async (id, codeId, amountMinor, originalAmountMinor) => {
        const q = quotes.get(id);
        if (
          !q ||
          q.discountCodeId ||
          q.amountMinor !== originalAmountMinor ||
          charges.all().some((c) => c.quoteId === id)
        )
          return false;
        quotes.patch(id, { amountMinor, discountCodeId: codeId, originalAmountMinor });
        return true;
      },
      removeDiscount: async (id, codeId) => {
        const q = quotes.get(id);
        if (
          !q ||
          q.discountCodeId !== codeId ||
          typeof q.originalAmountMinor !== 'number' ||
          charges.all().some((c) => c.quoteId === id)
        )
          return false;
        quotes.patch(id, {
          amountMinor: q.originalAmountMinor,
          discountCodeId: null,
          originalAmountMinor: null,
        });
        return true;
      },
      markDiscountStepDone: async (id, at) => {
        const q = quotes.get(id);
        if (q && !q.discountStepDoneAt) quotes.patch(id, { discountStepDoneAt: at });
      },
    },
    charges: {
      insert: async (c) => {
        if (charges.all().some((x) => x.quoteId === c.quoteId))
          throw new DomainError('conflict', 'Charge already exists for quote');
        charges.put(c.id, c);
      },
      get: async (id) => charges.get(id),
      getByQuote: async (qid) => charges.all().find((c) => c.quoteId === qid) ?? null,
      getByProviderChargeId: async (p, id) =>
        charges.all().find((c) => c.provider === p && c.providerChargeId === id) ?? null,
      getByProviderReference: async (p, r) =>
        charges.all().find((c) => c.provider === p && c.providerReference === r) ?? null,
      update: async (id, p) => charges.patch(id, p),
      reopenFailed: async (id, expectedKey, nextKey, at) => {
        const c = charges.get(id);
        if (!c || c.status !== 'failed' || c.idempotencyKey !== expectedKey) return false;
        charges.patch(id, { status: 'creating', idempotencyKey: nextKey, updatedAt: at });
        return true;
      },
      repriceCreating: async (id, amountMinor, at) => {
        const c = charges.get(id);
        if (!c || c.status !== 'creating' || c.providerChargeId !== null) return false;
        charges.patch(id, { amountMinor, updatedAt: at });
        return true;
      },
      findByQrLink: async (key) =>
        charges
          .all()
          .filter((c) =>
            [c.qr?.pageUrl, c.qr?.imageUrl].some((u) => typeof u === 'string' && qrLinkKey(u) === key),
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))[0] ??
        null,
    },
    paymentEvents: {
      insertIfNew: async (e) => {
        if (events.all().some((x) => x.provider === e.provider && x.eventId === e.eventId)) return false;
        events.put(e.id, e);
        return true;
      },
      listPending: async (limit) =>
        events
          .all()
          .filter((e) => e.status === 'pending')
          .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())
          .slice(0, limit),
      claim: async (id) => events.get(id)?.status === 'pending',
      markDone: async (id, status, outcome, at) => events.patch(id, { status, outcome, processedAt: at }),
    },
    ledger,
    ledgerReader: ledger,
    outbox: {
      insert: async (m) => outbox.put(m.id, m),
      get: async (id) => outbox.get(id),
      decide: async (id, status, by, at) => outbox.patch(id, { status, decidedBy: by, decidedAt: at }),
      listPendingApproval: async () => outbox.all().filter((m) => m.status === 'pending_approval'),
      deleteForLead: async (id) => outbox.deleteWhere((m) => m.leadId === id),
      deleteForCustomer: async (customerId) => {
        const contactIds = new Set(
          contacts
            .all()
            .filter((c) => c.customerId === customerId)
            .map((c) => c.id),
        );
        const subIds = new Set(
          subscriptions
            .all()
            .filter((x) => x.customerId === customerId)
            .map((x) => x.id),
        );
        outbox.deleteWhere(
          (m) =>
            (!!m.contactId && contactIds.has(m.contactId)) ||
            (!!m.subscriptionId && subIds.has(m.subscriptionId)),
        );
      },
      listForInvoiceJob: async (jobId) =>
        outbox
          .all()
          .filter((m) => m.invoiceJobId === jobId)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
      countMarketingSentWithoutBoard: async (from, to) =>
        outbox
          .all()
          .filter(
            (m) =>
              m.kind === 'marketing' &&
              m.status === 'sent' &&
              inRange(m.decidedAt, from, to) &&
              !(m.decidedBy ?? '').startsWith('board:'),
          ).length,
    },
    whatsappEvents: {
      insertIfNew: async (e) => {
        if (waEvents.all().some((x) => x.eventKey === e.eventKey)) return false;
        waEvents.put(e.id, e);
        return true;
      },
      listPending: async (limit) =>
        waEvents
          .all()
          .filter((e) => e.status === 'pending')
          .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())
          .slice(0, limit),
      claim: async (id) => waEvents.get(id)?.status === 'pending',
      markDone: async (id, status, outcome, at) =>
        waEvents.patch(id, { status, outcome, processedAt: at, data: null }),
      recordAttempt: async (id, outcome) => {
        const e = waEvents.get(id);
        if (e) waEvents.patch(id, { attempts: e.attempts + 1, outcome });
      },
      deletePendingMentioning: async (waId) => {
        const hits = waEvents
          .all()
          .filter((e) => e.status === 'pending' && JSON.stringify(e.data ?? {}).includes(waId));
        waEvents.deleteWhere((e) => hits.some((h) => h.id === e.id));
        return hits.length;
      },
    },
    whatsappMessages: {
      insert: async (m) => {
        if (m.wamid && waMessages.all().some((x) => x.wamid === m.wamid))
          throw new DomainError('conflict', 'WhatsApp message already recorded');
        waMessages.put(m.id, m);
      },
      getByWamid: async (w) => waMessages.all().find((m) => m.wamid === w) ?? null,
      getByOutbox: async (o) => waMessages.all().find((m) => m.outboxId === o) ?? null,
      update: async (id, p) => waMessages.patch(id, p),
      listForThread: async (t, limit) =>
        waMessages
          .all()
          .filter((m) => m.threadId === t)
          .sort((a, b) => b.at.getTime() - a.at.getTime())
          .slice(0, limit),
      lastWithPurpose: async (t, purpose) =>
        waMessages
          .all()
          .filter((m) => m.threadId === t && m.purpose === purpose)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
      listForLead: async (id) => waMessages.all().filter((m) => m.leadId === id),
      deleteForLead: async (id) => waMessages.deleteWhere((m) => m.leadId === id),
      countBilledAsMarketing: async (from, to) =>
        waMessages
          .all()
          .filter(
            (m) => m.direction === 'outbound' && m.pricingCategory === 'marketing' && inRange(m.at, from, to),
          ).length,
      countInboundThreads: async (from, to) =>
        new Set(
          waMessages
            .all()
            .filter((m) => m.direction === 'inbound' && m.threadId !== null && inRange(m.at, from, to))
            .map((m) => m.threadId),
        ).size,
    },
    workItems: {
      getOpenForThread: async (t) =>
        workItems.all().find((w) => w.threadId === t && w.status === 'open') ?? null,
      get: async (id) => workItems.get(id),
      insert: async (w) => {
        if (workItems.all().some((x) => x.threadId === w.threadId && x.status === 'open'))
          throw new DomainError('conflict', 'Open work item already exists for thread');
        workItems.put(w.id, w);
      },
      bump: async (id, type, lastInboundAt, at) => {
        const w = workItems.get(id);
        if (!w) return;
        workItems.patch(id, {
          pendingCount: w.pendingCount + 1,
          lastMessageType: type,
          lastInboundAt: maxDate(w.lastInboundAt, lastInboundAt),
          updatedAt: at,
        });
      },
      markHandled: async (id, by, note, at) => {
        if (workItems.get(id)?.status !== 'open') return false;
        workItems.patch(id, { status: 'handled', handledBy: by, handledAt: at, note, updatedAt: at });
        return true;
      },
      listOpen: async (channel, limit) =>
        workItems
          .all()
          .filter((w) => w.status === 'open' && (!channel || w.channel === channel))
          .sort((a, b) => a.lastInboundAt.getTime() - b.lastInboundAt.getTime())
          .slice(0, limit),
      listForLead: async (id) => workItems.all().filter((w) => w.leadId === id),
      deleteForLead: async (id) => workItems.deleteWhere((w) => w.leadId === id),
    },
    whatsappUsage: {
      increment: async (month, kind) => {
        const u = waUsage.get(month) ?? {
          month,
          serviceSent: 0,
          templateSent: 0,
          warnedAt: null,
          exceededAt: null,
        };
        if (kind === 'service') u.serviceSent += 1;
        else u.templateSent += 1;
        waUsage.put(month, u);
        return u;
      },
      get: async (month) => waUsage.get(month),
      flag: async (month, flag, at) => {
        const u = waUsage.get(month);
        if (!u) return false;
        const key = flag === 'warned' ? 'warnedAt' : 'exceededAt';
        if (u[key]) return false;
        waUsage.patch(month, { [key]: at });
        return true;
      },
    },
    agents: {
      insert: async (a) => agents.put(a.agentId, a),
      findByTokenHash: async (h) => agents.all().find((a) => a.tokenHash === h) ?? null,
      get: async (id) => agents.get(id),
      setActive: async (id, active) => agents.patch(id, { active }),
    },
    audit: {
      insert: async (r) => {
        auditRecords.push(clone(r));
      },
    },
    kb: new MemoryKbStore(),
    insights: {
      insertOnce: async (i) => {
        const existing = insights
          .all()
          .find(
            (x) =>
              x.leadId === i.leadId &&
              (x.threadId ?? '') === (i.threadId ?? '') &&
              x.intent === i.intent &&
              x.outcome === i.outcome &&
              x.recordedDay === i.recordedDay,
          );
        if (existing) return { insight: existing, duplicate: true };
        insights.put(i.id, i);
        return { insight: clone(i), duplicate: false };
      },
      listForLead: async (id) => insights.all().filter((x) => x.leadId === id),
      list: async (q) =>
        insights
          .all()
          .filter(
            (x) =>
              inRange(x.recordedAt, q.from, q.to) &&
              (!q.channel || x.channel === q.channel) &&
              (!q.intent || x.intent === q.intent),
          )
          .sort(
            byTimeThenId(
              (x) => x.recordedAt,
              (x) => x.id,
            ),
          )
          .slice(0, q.limit),
      deleteForLead: async (id) => insights.deleteWhere((x) => x.leadId === id),
      deleteRecordedBefore: async (before) => {
        const n = insights.all().filter((x) => x.recordedAt < before).length;
        insights.deleteWhere((x) => x.recordedAt < before);
        return n;
      },
    },
    unansweredQuestions: {
      upsert: async (q) => {
        const existing = questions
          .all()
          .find((x) => x.questionHash === q.questionHash && x.locale === q.locale);
        if (!existing) {
          questions.put(q.id, q);
          return clone(q);
        }
        const best =
          existing.bestScore === null
            ? q.bestScore
            : q.bestScore === null
              ? existing.bestScore
              : Math.max(existing.bestScore, q.bestScore);
        questions.patch(existing.id, {
          occurrences: existing.occurrences + 1,
          lastSeenAt: maxDate(existing.lastSeenAt, q.lastSeenAt),
          bestScore: best,
          intent: existing.intent ?? q.intent,
          channel: existing.channel ?? q.channel,
          ...(existing.status === 'added_to_kb'
            ? { status: 'open' as const, resolvedBy: null, resolvedAt: null }
            : {}),
        });
        return questions.get(existing.id) as UnansweredQuestion;
      },
      get: async (id) => questions.get(id),
      list: async (q) =>
        questions
          .all()
          .filter(
            (x) =>
              (!q.status || x.status === q.status) &&
              (!q.seenSince || x.lastSeenAt >= q.seenSince) &&
              x.occurrences >= q.minOccurrences,
          )
          .sort(
            (a, b) =>
              b.occurrences - a.occurrences ||
              b.lastSeenAt.getTime() - a.lastSeenAt.getTime() ||
              a.id.localeCompare(b.id),
          )
          .slice(0, q.limit),
      setStatus: async (id, status, by, at) =>
        questions.patch(id, { status, resolvedBy: by, resolvedAt: at }),
      deleteNotSeenSince: async (before) => {
        const n = questions.all().filter((x) => x.lastSeenAt < before).length;
        questions.deleteWhere((x) => x.lastSeenAt < before);
        return n;
      },
    },
    analytics: {
      quoteCohort: async (q) =>
        quoteFacts()
          .filter(
            (r) =>
              inRange(r.quoteCreatedAt, q.from, q.to) &&
              (!q.productType || r.productType === q.productType) &&
              (!q.channel || r.channel === q.channel),
          )
          .sort(
            byTimeThenId(
              (r) => r.quoteCreatedAt,
              (r) => r.quoteId,
            ),
          )
          .slice(0, q.limit),
      countLeadsCreated: async (q) =>
        leads
          .all()
          .filter((l) => inRange(l.createdAt, q.from, q.to) && (!q.channel || l.contactChannel === q.channel))
          .length,
      listAbandonedQuotes: async (q) =>
        quoteFacts()
          .filter(
            (r) =>
              inRange(r.validUntil, q.expiredFrom, q.expiredTo) &&
              isAbandonedQuote(r, q.expiredTo) &&
              (!q.stage || abandonmentStage(r) === q.stage) &&
              !(q.notEmitted && emitted.has(`quote_abandoned:${r.quoteId}`)),
          )
          .sort(
            byTimeThenId(
              (r) => r.validUntil,
              (r) => r.quoteId,
            ),
          )
          .slice(0, q.limit),
      listAbandonedCharges: async (q) =>
        quoteFacts()
          .filter(
            (r) =>
              inRange(r.chargeExpiresAt, q.expiredFrom, q.expiredTo) &&
              isAbandonedCharge(r, q.expiredTo) &&
              !(q.notEmitted && emitted.has(`qr_abandoned:${r.chargeId}`)),
          )
          .sort(
            byTimeThenId(
              (r) => r.chargeExpiresAt,
              (r) => r.chargeId,
            ),
          )
          .slice(0, q.limit),
      markEmitted: async (kind, refId, at) => {
        const key = `${kind}:${refId}`;
        if (emitted.has(key)) return false;
        emitted.set(key, new Date(at));
        return true;
      },
      purgeEmittedBefore: async (before) => {
        let n = 0;
        for (const [k, at] of emitted) {
          if (at < before) {
            emitted.delete(k);
            n++;
          }
        }
        return n;
      },
    },
    handoffs: {
      insert: async (h) => {
        if (handoffs.all().some((x) => x.tokenHash === h.tokenHash))
          throw new DomainError('conflict', 'Duplicate record (handoff_links_token_hash_key)');
        handoffs.put(h.id, h);
      },
      get: async (id) => handoffs.get(id),
      countCreatedForThreadSince: async (threadId, since) =>
        handoffs.all().filter((h) => h.threadId === threadId && h.createdAt > since).length,
      revokeOpenForThread: async (threadId, at) => {
        const open = handoffs
          .all()
          .filter((h) => h.threadId === threadId && h.consumedAt === null && h.revokedAt === null);
        for (const h of open) handoffs.patch(h.id, { revokedAt: at });
        return open.length;
      },
      countCreatedForCustomerSince: async (customerId, since) =>
        handoffs.all().filter((h) => h.customerId === customerId && h.createdAt > since).length,
      revokeOpenForCustomer: async (customerId, at) => {
        const open = handoffs
          .all()
          .filter((h) => h.customerId === customerId && h.consumedAt === null && h.revokedAt === null);
        for (const h of open) handoffs.patch(h.id, { revokedAt: at });
        return open.length;
      },
      countCreatedForLeadSince: async (leadId, reason, since) =>
        handoffs.all().filter((h) => h.leadId === leadId && h.reason === reason && h.createdAt > since)
          .length,
      revokeOpenForLead: async (leadId, reason, at) => {
        const open = handoffs
          .all()
          .filter(
            (h) =>
              h.leadId === leadId && h.reason === reason && h.consumedAt === null && h.revokedAt === null,
          );
        for (const h of open) handoffs.patch(h.id, { revokedAt: at });
        return open.length;
      },
      // Synchronous check-and-set (no await in between): atomic within the single JS thread.
      consume: async (tokenHash, agentId, at) => {
        const h = [...handoffs.rows.values()].find((x) => x.tokenHash === tokenHash);
        if (!h || h.consumedAt !== null || h.revokedAt !== null || h.expiresAt.getTime() <= at.getTime())
          return null;
        handoffs.patch(h.id, { consumedAt: at, consumedBy: agentId });
        return handoffs.get(h.id);
      },
      countCreated: async (from, to) => handoffs.all().filter((h) => inRange(h.createdAt, from, to)).length,
      countConsumed: async (from, to) => handoffs.all().filter((h) => inRange(h.consumedAt, from, to)).length,
      listForLead: async (id) => handoffs.all().filter((h) => h.leadId === id),
      deleteForLead: async (id) => handoffs.deleteWhere((h) => h.leadId === id),
    },
    webConversations: {
      upsertLink: async (l) => {
        const existing = webLinks.get(l.correlationId);
        if (!existing) webLinks.put(l.correlationId, { ...l, customerId: l.customerId ?? null });
        else if (
          (existing.handoffId === null && l.handoffId !== null) ||
          (!existing.customerId && l.customerId)
        )
          webLinks.patch(l.correlationId, {
            leadId: l.leadId,
            handoffId: l.handoffId,
            customerId: l.customerId ?? null,
            firstSeenAt: l.firstSeenAt,
          });
      },
      getLink: async (id) => webLinks.get(id),
      insertIfNew: async (c) => {
        if (webConversations.get(c.conversationId)) return false;
        webConversations.put(c.conversationId, c);
        return true;
      },
      get: async (id) => webConversations.get(id),
      list: async (q) =>
        webConversations
          .all()
          .filter((c) => inRange(c.startedAt, q.from, q.to))
          .sort(
            byTimeThenId(
              (c) => c.startedAt,
              (c) => c.conversationId,
            ),
          )
          .slice(0, q.limit),
      usageByDay: async (from, to) => {
        const acc = new Map<string, WebUsageDay>();
        for (const c of webConversations.all()) {
          if (!inRange(c.startedAt, from, to)) continue;
          const day = boliviaDay(c.startedAt);
          const key = `${day}|${c.channel}`;
          const u = acc.get(key) ?? { day, channel: c.channel, conversations: 0, seconds: 0 };
          u.conversations += 1;
          u.seconds += c.durationSecs;
          acc.set(key, u);
        }
        return [...acc.values()].sort(
          (a, b) => a.day.localeCompare(b.day) || a.channel.localeCompare(b.channel),
        );
      },
      firstStartedAt: async (channel) =>
        webConversations
          .all()
          .filter((c) => c.channel === channel)
          .reduce<Date | null>((m, c) => (!m || c.startedAt < m ? c.startedAt : m), null),
      countForSubject: async (q) =>
        webConversations
          .all()
          .filter(
            (c) =>
              c.subjectKey === q.subjectKey && c.channel === q.channel && inRange(c.startedAt, q.from, q.to),
          ).length,
      listForLead: async (id) => webConversations.all().filter((c) => c.leadId === id),
      deleteLinksForCustomer: async (customerId) => webLinks.deleteWhere((l) => l.customerId === customerId),
      unlinkLead: async (id) => {
        for (const c of webConversations.all())
          if (c.leadId === id) webConversations.patch(c.conversationId, { leadId: null, handoffId: null });
        webLinks.deleteWhere((l) => l.leadId === id);
      },
      deleteStartedBefore: async (before) => {
        const n = webConversations.all().filter((c) => c.startedAt < before).length;
        webConversations.deleteWhere((c) => c.startedAt < before);
        return n;
      },
    },
    customers: {
      insert: async (c) => {
        const all = customers.all();
        if (all.some((x) => x.leadId === c.leadId)) throw conflict('customers_lead_id_key');
        if (
          c.nit &&
          c.primaryDomain &&
          all.some((x) => x.nit === c.nit && x.primaryDomain === c.primaryDomain)
        )
          throw conflict('customers_nit_domain_uidx');
        customers.put(c.id, c);
      },
      get: async (id) => customers.get(id),
      getByLead: async (leadId) => customers.all().find((c) => c.leadId === leadId) ?? null,
      lockForUpdate: async (id) => customers.get(id),
      update: async (id, p) => {
        const cur = customers.get(id);
        if (!cur) return;
        const next = { ...cur, ...p };
        if (
          next.nit &&
          next.primaryDomain &&
          customers
            .all()
            .some((x) => x.id !== id && x.nit === next.nit && x.primaryDomain === next.primaryDomain)
        )
          throw conflict('customers_nit_domain_uidx');
        customers.patch(id, p);
      },
      markErased: async (id, at) =>
        customers.patch(id, {
          legalName: null,
          nit: null,
          primaryDomain: null,
          status: 'closed',
          erasedAt: at,
          updatedAt: at,
        }),
    },
    contacts: {
      insert: async (c) => {
        if (
          contacts
            .all()
            .some(
              (x) =>
                x.customerId === c.customerId && x.kind === c.kind && x.value === c.value && !x.removedAt,
            )
        )
          throw conflict('customer_contacts_active_uidx');
        contacts.put(c.id, c);
      },
      get: async (id) => contacts.get(id),
      listForCustomer: async (customerId) =>
        contacts
          .all()
          .filter((c) => c.customerId === customerId && !c.removedAt)
          .sort(byCreated),
      findActiveByValue: async (kind, value) =>
        contacts
          .all()
          .filter((c) => c.kind === kind && c.value === value && !c.removedAt)
          .sort(byCreated),
      markVerified: async (id, at) => contacts.patch(id, { verifiedAt: at }),
      markRemoved: async (id, at) => contacts.patch(id, { removedAt: at }),
      markSource: async (id, source) => contacts.patch(id, { source }),
      deleteForCustomer: async (customerId) => contacts.deleteWhere((c) => c.customerId === customerId),
    },
    subscriptions: {
      insert: async (x) => {
        if (subscriptions.all().some((y) => y.createdFromOrderId === x.createdFromOrderId))
          throw conflict('subscriptions_created_from_order_id_key');
        subscriptions.put(x.id, x);
      },
      get: async (id) => subscriptions.get(id),
      listForCustomer: async (customerId) =>
        subscriptions
          .all()
          .filter((x) => x.customerId === customerId)
          .sort((a, b) => b.expiresAt.getTime() - a.expiresAt.getTime() || a.id.localeCompare(b.id)),
      listByDomain: async (domain) =>
        subscriptions.all().filter((x) => x.domain === domain && x.status !== 'cancelled'),
      update: async (id, p) => subscriptions.patch(id, p),
      listExpiringBetween: async (from, to, limit) =>
        subscriptions
          .all()
          .filter((x) => (x.status === 'active' || x.status === 'pending') && inRange(x.expiresAt, from, to))
          .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, limit),
      listPendingWithActiveOrder: async (limit) =>
        subscriptions
          .all()
          .filter((x) => x.status === 'pending' && orders.get(x.createdFromOrderId)?.state === 'active')
          .slice(0, limit),
    },
    invoices: {
      insert: async (i) => {
        if (invoices.all().some((x) => x.chargeId === i.chargeId && x.kind === i.kind))
          throw conflict('invoices_charge_kind_uidx');
        invoices.put(i.id, i);
      },
      get: async (id) => invoices.get(id),
      update: async (id, p) => invoices.patch(id, p),
      getByChargeKind: async (chargeId, kind) =>
        invoices.all().find((x) => x.chargeId === chargeId && x.kind === kind) ?? null,
      listForCustomer: async (customerId) =>
        invoices
          .all()
          .filter((x) => x.customerId === customerId)
          .sort(
            (a, b) => b.issuedOn.localeCompare(a.issuedOn) || b.createdAt.getTime() - a.createdAt.getTime(),
          ),
      fillMissingBillingIdentity: async (customerId, identity) => {
        let n = 0;
        for (const x of invoices.all()) {
          if (x.customerId !== customerId) continue;
          // "Sin factura" orders deliberately keep no fiscal snapshot.
          if (billing.get(x.orderId)?.invoiceRequested === false) continue;
          const legalName = x.legalName ?? identity.legalName;
          const nit = x.nit ?? identity.nit;
          if (legalName === x.legalName && nit === x.nit) continue;
          invoices.put(x.id, { ...x, legalName, nit });
          n++;
        }
        return n;
      },
    },
    orderLinks: {
      insertIfNew: async (l) => {
        if (orderLinks.get(l.orderId)) return false;
        orderLinks.put(l.orderId, l);
        return true;
      },
      get: async (id) => orderLinks.get(id),
      update: async (id, p) => orderLinks.patch(id, p),
      listForCustomer: async (customerId) => orderLinks.all().filter((l) => l.customerId === customerId),
      listPaidOrdersWithoutLink: async (limit) =>
        charges
          .all()
          .filter((c) => {
            const lead = leads.get(orders.get(c.orderId)?.leadId ?? '');
            return c.status === 'paid' && !orderLinks.get(c.orderId) && !!lead && !lead.erasedAt;
          })
          .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
          .map((c) => c.orderId)
          .filter((id, i, arr) => arr.indexOf(id) === i)
          .slice(0, limit),
    },
    otp: {
      invalidateOpen: async (emailHash, at) => {
        const open = otp.all().filter((c) => c.emailHash === emailHash && !c.consumedAt && !c.invalidatedAt);
        for (const c of open) otp.patch(c.id, { invalidatedAt: at });
        return open.length;
      },
      insert: async (c) => {
        if (otp.all().some((x) => x.emailHash === c.emailHash && !x.consumedAt && !x.invalidatedAt))
          throw conflict('auth_otp_one_open_uidx');
        otp.put(c.id, c);
      },
      countCreatedSince: async (emailHash, since) =>
        otp.all().filter((c) => c.emailHash === emailHash && c.createdAt > since).length,
      sumAttemptsSince: async (emailHash, since) =>
        otp
          .all()
          .filter((c) => c.emailHash === emailHash && c.createdAt > since)
          .reduce((n, c) => n + c.attempts, 0),
      findOpen: async (emailHash) =>
        otp.all().find((c) => c.emailHash === emailHash && !c.consumedAt && !c.invalidatedAt) ?? null,
      // Synchronous check-and-set (no await in between): atomic within the single JS thread.
      registerAttempt: async (id, at) => {
        const c = otp.rows.get(id);
        if (
          !c ||
          c.consumedAt ||
          c.invalidatedAt ||
          c.expiresAt.getTime() <= at.getTime() ||
          c.attempts >= c.maxAttempts
        )
          return null;
        otp.patch(id, { attempts: c.attempts + 1 });
        return otp.get(id);
      },
      consume: async (id, at) => {
        const c = otp.rows.get(id);
        if (!c || c.consumedAt || c.invalidatedAt || c.expiresAt.getTime() <= at.getTime()) return false;
        otp.patch(id, { consumedAt: at });
        return true;
      },
      deleteCreatedBefore: async (before) => {
        const n = otp.all().filter((c) => c.createdAt < before).length;
        otp.deleteWhere((c) => c.createdAt < before);
        return n;
      },
      deleteForEmail: async (emailHash) => otp.deleteWhere((c) => c.emailHash === emailHash),
    },
    sessions: {
      insert: async (x) => {
        if (sessions.all().some((y) => y.tokenHash === x.tokenHash))
          throw conflict('customer_sessions_token_hash_key');
        sessions.put(x.id, x);
      },
      getByTokenHash: async (h) => sessions.all().find((x) => x.tokenHash === h) ?? null,
      touch: async (id, at) => sessions.patch(id, { lastSeenAt: at }),
      revoke: async (id, at, reason) => {
        if (sessions.get(id)?.revokedAt) return;
        sessions.patch(id, { revokedAt: at, revokedReason: reason });
      },
      revokeForCustomer: async (customerId, at, reason) => {
        const open = sessions.all().filter((x) => x.customerId === customerId && !x.revokedAt);
        for (const x of open) sessions.patch(x.id, { revokedAt: at, revokedReason: reason });
        return open.length;
      },
      deleteEndedBefore: async (before) => {
        const ended = (x: CustomerSession) =>
          x.expiresAt < before || (x.revokedAt !== null && x.revokedAt < before);
        const n = sessions.all().filter(ended).length;
        sessions.deleteWhere(ended);
        return n;
      },
      deleteForCustomer: async (customerId) => sessions.deleteWhere((x) => x.customerId === customerId),
      listForCustomer: async (customerId) => sessions.all().filter((x) => x.customerId === customerId),
    },
    billingIdentities: {
      get: async (orderId) => billing.get(orderId),
      upsert: async (b) => {
        if (!orders.get(b.orderId)) throw new DomainError('not_found', 'Order not found');
        billing.put(b.orderId, b);
      },
      listForOrders: async (ids) => billing.all().filter((b) => ids.includes(b.orderId)),
      listNotRequested: async (limit) =>
        billing
          .all()
          .filter((b) => !b.invoiceRequested)
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || a.orderId.localeCompare(b.orderId))
          .slice(0, limit),
    },
    invoiceSmokeJobs: {
      insert: async (j) => {
        if (smokeJobs.all().some((x) => x.providerReference === j.providerReference))
          throw conflict('invoice_smoke_jobs_provider_reference_key');
        if (smokeJobs.all().some((x) => x.idempotencyKey === j.idempotencyKey))
          throw conflict('invoice_smoke_jobs_idempotency_key_key');
        smokeJobs.put(j.id, j);
      },
      get: async (id) => smokeJobs.get(id),
      getByReference: async (ref) => smokeJobs.all().find((x) => x.providerReference === ref) ?? null,
      findByMessageIds: async (ids) => {
        const wanted = new Set(ids.map(normalizeMessageId));
        return smokeJobs
          .all()
          .filter((x) => wanted.has(normalizeMessageId(x.requestMessageId)))
          .sort((a, b) => a.id.localeCompare(b.id));
      },
      findByOutboundEmailId: async (emailId) =>
        smokeJobs.all().find((x) => x.requestEmailId === emailId) ?? null,
      update: async (id, p) => smokeJobs.patch(id, p),
      transition: async (id, from, p) => {
        const x = smokeJobs.rows.get(id);
        if (!x || !from.includes(x.status)) return false;
        smokeJobs.patch(id, p);
        return true;
      },
    },
    invoiceJobs: {
      insertIfNew: async (j) => {
        const all = jobs.all();
        if (all.some((x) => x.chargeId === j.chargeId && x.seq === j.seq)) return false;
        if (all.some((x) => x.idempotencyKey === j.idempotencyKey))
          throw conflict('invoice_jobs_idempotency_key_key');
        if (isLiveJob(j) && all.some((x) => x.chargeId === j.chargeId && isLiveJob(x)))
          throw conflict('invoice_jobs_one_live_uidx');
        jobs.put(j.id, j);
        return true;
      },
      get: async (id) => jobs.get(id),
      getByReference: async (ref) => jobs.all().find((x) => x.providerReference === ref) ?? null,
      findByMessageIds: async (ids) => {
        const wanted = new Set(ids.map(normalizeMessageId));
        const has = (v: string | null) => v !== null && wanted.has(normalizeMessageId(v));
        return jobs
          .all()
          .filter((x) => has(x.requestMessageId) || has(x.lastMessageId) || has(x.voidMessageId))
          .sort((a, b) => a.id.localeCompare(b.id));
      },
      findByOutboundEmailId: async (emailId) =>
        jobs.all().find((x) => x.requestEmailId === emailId || x.voidEmailId === emailId) ?? null,
      listForCharge: async (chargeId) =>
        jobs
          .all()
          .filter((x) => x.chargeId === chargeId)
          .sort((a, b) => a.seq - b.seq),
      listDue: async (now, limit) =>
        jobs
          .all()
          .filter((x) => memoryClaimable(x, now))
          .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((x) => x.id),
      // Synchronous check-and-set (no await in between): the in-process equivalent of SKIP LOCKED.
      claim: async (id, now, leaseUntil, token) => {
        const x = jobs.rows.get(id);
        if (!x || !memoryClaimable(x, now)) return null;
        jobs.patch(id, {
          status: 'sending',
          attempts: x.attempts + 1,
          lockedUntil: leaseUntil,
          lockToken: token,
          updatedAt: now,
        });
        return jobs.get(id);
      },
      patchLeased: async (id, token, p) => {
        const x = jobs.rows.get(id);
        if (!x || x.lockToken !== token) return false;
        if (
          p.providerReference &&
          jobs.all().some((o) => o.id !== id && o.providerReference === p.providerReference)
        )
          throw conflict('invoice_jobs_provider_reference_key');
        jobs.patch(id, p);
        return true;
      },
      finish: async (id, token, p) => {
        const x = jobs.rows.get(id);
        if (!x || x.lockToken !== token) return false;
        jobs.patch(id, { ...p, lockToken: null, lockedUntil: null });
        return true;
      },
      update: async (id, p) => jobs.patch(id, p),
      transition: async (id, from, p, now) => {
        const x = jobs.rows.get(id);
        if (
          !x ||
          !from.includes(x.status) ||
          (x.lockedUntil !== null && x.lockedUntil.getTime() >= now.getTime())
        )
          return false;
        if (p.status && isLiveJob({ status: p.status }) && !isLiveJob(x))
          if (jobs.all().some((o) => o.id !== id && o.chargeId === x.chargeId && isLiveJob(o)))
            throw conflict('invoice_jobs_one_live_uidx');
        jobs.patch(id, { ...p, lockToken: null, lockedUntil: null });
        return true;
      },
      listSlaDue: async (now, limit) =>
        jobs
          .all()
          .filter(
            (x) =>
              x.status === 'sent_to_provider' &&
              x.escalatedAt === null &&
              x.slaDueAt !== null &&
              x.slaDueAt.getTime() <= now.getTime(),
          )
          .sort(
            (a, b) => (a.slaDueAt?.getTime() ?? 0) - (b.slaDueAt?.getTime() ?? 0) || a.id.localeCompare(b.id),
          )
          .slice(0, limit),
      listEmailPending: async (limit) =>
        jobs
          .all()
          .filter((x) => x.status === 'validated' && x.emailQueuedAt !== null && x.emailedAt === null)
          .sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, limit),
      countByStatus: async () => {
        const m = new Map<InvoiceJob['status'], { count: number; escalated: number }>();
        for (const x of jobs.all()) {
          const c = m.get(x.status) ?? { count: 0, escalated: 0 };
          c.count++;
          if (x.escalatedAt) c.escalated++;
          m.set(x.status, c);
        }
        return [...m.entries()]
          .map(([status, c]) => ({ status, ...c }))
          .sort((a, b) => a.status.localeCompare(b.status));
      },
      list: async (q) =>
        jobs
          .all()
          .filter((x) => q.status === null || x.status === q.status)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
          .slice(0, q.limit),
    },
    inboundEmails: {
      insertIfNew: async (e) => {
        if (
          inbound
            .all()
            .some(
              (x) => x.providerEmailId === e.providerEmailId || (e.svixId !== null && x.svixId === e.svixId),
            )
        )
          return false;
        inbound.put(e.id, e);
        return true;
      },
      recordWebhookDelivery: async (svixId, _type, at) => {
        if (webhookDeliveries.has(svixId)) return false;
        webhookDeliveries.set(svixId, at);
        return true;
      },
      get: async (id) => inbound.get(id),
      listPending: async (now, limit) =>
        inbound
          .all()
          .filter((x) => memoryInboundClaimable(x, now))
          .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((x) => x.id),
      claim: async (id, now, leaseUntil) => {
        const x = inbound.rows.get(id);
        if (!x || !memoryInboundClaimable(x, now)) return null;
        inbound.patch(id, { status: 'processing', lockedUntil: leaseUntil });
        return inbound.get(id);
      },
      update: async (id, p) => {
        assertOneMatch(inbound.rows.get(id), p);
        inbound.patch(id, p);
      },
      updateIf: async (id, expect, p) => {
        const x = inbound.rows.get(id);
        if (!x || x.status !== expect.status) return false;
        assertOneMatch(x, p);
        if (
          expect.lockedUntil !== undefined &&
          (x.lockedUntil?.getTime() ?? null) !== (expect.lockedUntil?.getTime() ?? null)
        )
          return false;
        inbound.patch(id, p);
        return true;
      },
      list: async (q) =>
        inbound
          .all()
          .filter((x) => q.status === null || x.status === q.status)
          .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime() || b.id.localeCompare(a.id))
          .slice(0, q.limit),
      countByStatus: async () => {
        const m = new Map<InboundEmail['status'], number>();
        for (const x of inbound.all()) m.set(x.status, (m.get(x.status) ?? 0) + 1);
        return [...m.entries()]
          .map(([status, count]) => ({ status, count }))
          .sort((a, b) => a.status.localeCompare(b.status));
      },
      purge: async (o) => {
        let n = 0;
        for (const [k, at] of [...webhookDeliveries.entries()])
          if (at < o.webhookEventsBefore) {
            webhookDeliveries.delete(k);
            n++;
          }
        const old = (x: InboundEmail) => x.receivedAt < o.inboundBefore && x.fiscalDocumentRef === null;
        const referenced = new Set([
          ...jobs.all().map((j) => j.inboundEmailId),
          ...smokeJobs.all().map((j) => j.inboundEmailId),
        ]);
        const victims = inbound.all().filter((x) => old(x) && !referenced.has(x.id));
        inbound.deleteWhere((x) => victims.some((v) => v.id === x.id));
        return n + victims.length;
      },
    },
    reminders: {
      insertIfNew: async (r) => {
        const dup = reminders
          .all()
          .some(
            (x) =>
              x.subscriptionId === r.subscriptionId &&
              x.cycleExpiresAt.getTime() === r.cycleExpiresAt.getTime() &&
              x.milestoneDays === r.milestoneDays &&
              x.channel === r.channel &&
              (x.contactId ?? '') === (r.contactId ?? ''),
          );
        if (dup) return false;
        reminders.put(r.id, r);
        return true;
      },
      setOutbox: async (id, outboxId) => reminders.patch(id, { outboxId }),
      listForSubscription: async (id) => reminders.all().filter((r) => r.subscriptionId === id),
      deleteForSubscription: async (id) => reminders.deleteWhere((r) => r.subscriptionId === id),
    },
    orderContacts: {
      get: async (orderId) => orderContacts.get(orderId),
      upsert: async (c) => orderContacts.put(c.orderId, c),
      deleteForOrders: async (ids) => orderContacts.deleteWhere((c) => ids.includes(c.orderId)),
      deleteUpdatedBefore: async (before) => {
        const n = orderContacts.all().filter((c) => c.updatedAt.getTime() < before.getTime()).length;
        orderContacts.deleteWhere((c) => c.updatedAt.getTime() < before.getTime());
        return n;
      },
      findRecentOrderIdByEmail: async (email, since) =>
        orderContacts
          .all()
          .filter((c) => c.email === email)
          .map((c) => orders.get(c.orderId))
          .filter((o): o is Order => !!o && o.createdAt.getTime() >= since.getTime())
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))[0]?.id ??
        null,
    },
    orderLookupCodes: {
      insert: async (c) => lookupCodes.put(c.id, c),
      listOpenForConversation: async (conv, now, maxAttempts) =>
        lookupCodes
          .all()
          .filter(
            (c) =>
              c.conversationKeyHash === conv &&
              c.consumedAt === null &&
              c.expiresAt.getTime() > now.getTime() &&
              c.attempts < maxAttempts,
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id)),
      incrementAttempts: async (ids) => {
        for (const id of ids) {
          const c = lookupCodes.get(id);
          if (c) lookupCodes.patch(id, { attempts: c.attempts + 1 });
        }
      },
      consume: async (id, at) => {
        const c = lookupCodes.get(id);
        if (!c || c.consumedAt) return false;
        lookupCodes.patch(id, { consumedAt: at });
        return true;
      },
      deleteExpiredBefore: async (before) => {
        const n = lookupCodes.all().filter((c) => c.expiresAt.getTime() < before.getTime()).length;
        lookupCodes.deleteWhere((c) => c.expiresAt.getTime() < before.getTime());
        return n;
      },
      deleteForOrders: async (ids) => lookupCodes.deleteWhere((c) => ids.includes(c.orderId)),
    },
    contactVerifications: {
      insert: async (v) => {
        const open = (x: ContactVerification) =>
          x.leadId === v.leadId &&
          x.conversationKeyHash === v.conversationKeyHash &&
          x.channel === v.channel &&
          x.verifiedAt === null &&
          x.invalidatedAt === null;
        // Same as the Postgres partial unique index: one open code per lead, conversation and channel.
        if (v.verifiedAt === null && v.invalidatedAt === null && contactCodes.all().some(open))
          throw conflict('contact_verifications open code');
        contactCodes.put(v.id, v);
      },
      invalidateOpen: async (leadId, conv, channel, at) => {
        for (const x of contactCodes.all())
          if (
            x.leadId === leadId &&
            x.conversationKeyHash === conv &&
            x.channel === channel &&
            x.verifiedAt === null &&
            x.invalidatedAt === null
          )
            contactCodes.patch(x.id, { invalidatedAt: at });
      },
      latestPending: async (leadId, conv, channel) =>
        contactCodes
          .all()
          .filter(
            (x) =>
              x.leadId === leadId &&
              x.conversationKeyHash === conv &&
              (channel === null || x.channel === channel) &&
              x.verifiedAt === null &&
              x.invalidatedAt === null,
          )
          .sort(byCreatedDesc)[0] ?? null,
      registerAttempt: async (id, now) => {
        const x = contactCodes.get(id);
        if (
          !x ||
          x.verifiedAt !== null ||
          x.invalidatedAt !== null ||
          x.expiresAt.getTime() <= now.getTime() ||
          x.attempts >= x.maxAttempts
        )
          return null;
        contactCodes.patch(id, { attempts: x.attempts + 1 });
        return contactCodes.get(id);
      },
      markVerified: async (id, at, until) => {
        const x = contactCodes.get(id);
        if (!x || x.verifiedAt !== null || x.invalidatedAt !== null) return false;
        contactCodes.patch(id, { verifiedAt: at, verifiedUntil: until });
        return true;
      },
      listVerified: async (leadId, conv, channel, now, valueHash) =>
        contactCodes
          .all()
          .filter(
            (x) =>
              x.leadId === leadId &&
              x.conversationKeyHash === conv &&
              x.channel === channel &&
              x.verifiedUntil !== null &&
              x.verifiedUntil.getTime() > now.getTime() &&
              (valueHash === undefined || x.valueHash === valueHash),
          )
          .sort(byCreatedDesc),
      countForValueSince: async (channel, valueHash, since) =>
        contactCodes
          .all()
          .filter(
            (x) =>
              x.channel === channel && x.valueHash === valueHash && x.createdAt.getTime() >= since.getTime(),
          ).length,
      countForConversationSince: async (conv, since) =>
        contactCodes
          .all()
          .filter((x) => x.conversationKeyHash === conv && x.createdAt.getTime() >= since.getTime()).length,
      sumAttemptsForValueSince: async (channel, valueHash, since) =>
        contactCodes
          .all()
          .filter(
            (x) =>
              x.channel === channel && x.valueHash === valueHash && x.createdAt.getTime() >= since.getTime(),
          )
          .reduce((n, x) => n + x.attempts, 0),
      deleteForLead: async (leadId) => contactCodes.deleteWhere((x) => x.leadId === leadId),
      deleteExpiredBefore: async (before) => {
        const ended = (x: ContactVerification) =>
          x.expiresAt.getTime() < before.getTime() &&
          (x.verifiedUntil === null || x.verifiedUntil.getTime() < before.getTime());
        const n = contactCodes.all().filter(ended).length;
        contactCodes.deleteWhere(ended);
        return n;
      },
    },
    // Every state change is one synchronous check-and-set (no await in between): the in-process equivalent of the
    // Postgres conditional UPDATEs, so concurrent applies of one code have exactly one winner.
    discountCodes: {
      insert: async (c) => {
        if (discountCodes.all().some((x) => x.code === c.code)) throw conflict('discount_codes code');
        discountCodes.put(c.id, c);
      },
      get: async (id) => discountCodes.get(id),
      getByCode: async (code) => discountCodes.all().find((x) => x.code === code) ?? null,
      getReservedForOrder: async (orderId) =>
        discountCodes.all().find((x) => x.status === 'reserved' && x.reservedOrderId === orderId) ?? null,
      list: async ({ status, limit }) =>
        discountCodes
          .all()
          .filter((x) => !status || x.status === status)
          .sort(byCreatedDesc)
          .slice(0, limit),
      reserve: async (id, orderId, quoteId, at) => {
        const x = discountCodes.get(id);
        if (!x || x.status !== 'active') return null;
        // Same as the partial unique index: one live reservation per order.
        if (discountCodes.all().some((y) => y.status === 'reserved' && y.reservedOrderId === orderId))
          throw conflict('discount_codes reserved order');
        discountCodes.patch(id, {
          status: 'reserved',
          reservedOrderId: orderId,
          reservedQuoteId: quoteId,
          reservedAt: at,
          updatedAt: at,
        });
        return discountCodes.get(id);
      },
      release: async (id, orderId, at) => {
        const x = discountCodes.get(id);
        if (!x || x.status !== 'reserved' || x.reservedOrderId !== orderId) return false;
        discountCodes.patch(id, {
          status: 'active',
          reservedOrderId: null,
          reservedQuoteId: null,
          reservedAt: null,
          updatedAt: at,
        });
        return true;
      },
      markUsed: async (id, orderId, at) => {
        const x = discountCodes.get(id);
        if (!x || !(x.status === 'active' || (x.status === 'reserved' && x.reservedOrderId === orderId)))
          return false;
        discountCodes.patch(id, {
          status: 'used',
          usedOrderId: orderId,
          usedAt: at,
          reservedOrderId: null,
          reservedQuoteId: null,
          reservedAt: null,
          updatedAt: at,
        });
        return true;
      },
      disable: async (id, at, force) => {
        const x = discountCodes.get(id);
        if (!x || !(x.status === 'active' || (force && x.status === 'reserved'))) return false;
        discountCodes.patch(id, {
          status: 'disabled',
          disabledAt: at,
          reservedOrderId: null,
          reservedQuoteId: null,
          reservedAt: null,
          updatedAt: at,
        });
        return true;
      },
      appendEvent: async (e) => {
        discountEvents.push(clone(e));
      },
      listEvents: async (codeId) =>
        discountEvents
          .filter((e) => e.codeId === codeId)
          .sort((a, b) => a.at.getTime() - b.at.getTime())
          .map(clone),
      countRejectedSince: async (by, since) =>
        discountEvents.filter(
          (e) =>
            e.kind === 'rejected' &&
            e.at.getTime() >= since.getTime() &&
            (by.orderId === undefined || e.orderId === by.orderId) &&
            (by.leadId === undefined || e.leadId === by.leadId) &&
            (by.conversationKeyHash === undefined || e.conversationKeyHash === by.conversationKeyHash),
        ).length,
    },
    orderNotices: {
      insertIfNew: async (n) => {
        if (notices.all().some((x) => x.orderId === n.orderId && x.kind === n.kind)) return false;
        notices.put(n.id, n);
        return true;
      },
      get: async (orderId, kind) =>
        notices.all().find((x) => x.orderId === orderId && x.kind === kind) ?? null,
      listDue: async (now, limit) =>
        notices
          .all()
          .filter((x) => memoryNoticeClaimable(x, now))
          .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((x) => x.id),
      // Synchronous check-and-set (no await in between): the in-process equivalent of SKIP LOCKED.
      claim: async (id, now, leaseUntil, token) => {
        const x = notices.rows.get(id);
        if (!x || !memoryNoticeClaimable(x, now)) return null;
        notices.patch(id, {
          status: 'processing',
          attempts: x.attempts + 1,
          lockedUntil: leaseUntil,
          lockToken: token,
          updatedAt: now,
        });
        return notices.get(id);
      },
      patchLeased: async (id, token, p) => {
        const x = notices.rows.get(id);
        if (!x || x.lockToken !== token) return false;
        notices.patch(id, p);
        return true;
      },
    },
    workspaceSetups: {
      insertIfNew: async (x) => {
        if (setups.rows.has(x.orderId)) return false;
        setups.put(x.orderId, x);
        return true;
      },
      get: async (orderId) => setups.get(orderId),
      listForOrders: async (ids) => setups.all().filter((x) => ids.includes(x.orderId)),
      listDue: async (now, limit) =>
        setups
          .all()
          .filter((x) => memorySetupClaimable(x, now))
          .sort(
            (a, b) =>
              (a.nextAttemptAt?.getTime() ?? 0) - (b.nextAttemptAt?.getTime() ?? 0) ||
              a.orderId.localeCompare(b.orderId),
          )
          .slice(0, limit)
          .map((x) => x.orderId),
      // Synchronous check-and-set (no await in between): the in-process equivalent of SKIP LOCKED.
      claim: async (orderId, now, leaseUntil, token) => {
        const x = setups.rows.get(orderId);
        if (!x || !memorySetupClaimable(x, now)) return null;
        setups.patch(orderId, {
          attempts: x.attempts + (x.status === 'admin_pending' ? 1 : 0),
          noticeAttempts: x.noticeAttempts + (x.status === 'admin_created' ? 1 : 0),
          lockedUntil: leaseUntil,
          lockToken: token,
          updatedAt: now,
        });
        return setups.get(orderId);
      },
      patchLeased: async (orderId, token, p) => {
        const x = setups.rows.get(orderId);
        if (!x || x.lockToken !== token) return false;
        setups.patch(orderId, p);
        return true;
      },
      listAwaitingDomain: async (limit) =>
        setups
          .all()
          .filter((x) => x.status === 'awaiting_domain_verification')
          .sort(
            (a, b) =>
              (a.noticeSentAt ?? a.createdAt).getTime() - (b.noticeSentAt ?? b.createdAt).getTime() ||
              a.orderId.localeCompare(b.orderId),
          )
          .slice(0, limit),
      markOnce: async (orderId, field, at) => {
        const x = setups.rows.get(orderId);
        if (!x || x[field] !== null) return false;
        setups.patch(orderId, { [field]: at, updatedAt: at });
        return true;
      },
      transition: async (orderId, from, to, at, lastErrorCode) => {
        const x = setups.rows.get(orderId);
        if (!x || x.status !== from) return false;
        setups.patch(orderId, {
          status: to,
          updatedAt: at,
          ...(lastErrorCode !== undefined ? { lastErrorCode } : {}),
        });
        return true;
      },
    },
    rc: createMemoryRcRepo((id) => orders.get(id)),
  };
}

/** Same predicate as the Postgres workspace-setup claim query. */
function memorySetupClaimable(x: WorkspaceSetup, now: Date): boolean {
  if (x.status !== 'admin_pending' && x.status !== 'admin_created') return false;
  if (x.nextAttemptAt !== null && x.nextAttemptAt.getTime() > now.getTime()) return false;
  return x.lockedUntil === null || x.lockedUntil.getTime() < now.getTime();
}

/**
 * In-memory reseller provider balance repository (same semantics as the Postgres adapter, without row locks).
 */
function createMemoryRcRepo(getOrder: (id: string) => Order | null): RcBalanceRepo {
  const gates = new Table<RcOrderGate>();
  const reservations = new Table<RcReservation>();
  const alerts = new Map<string, Date>();
  const entries: RcLedgerEntry[] = [];
  // Caps/FX (migration 009): no seeded rate (the env fallback applies until a rate is stored).
  const audit: RcAdminAuditEntry[] = [];
  let limits: RcLimitsRow | null = null;
  const fx = new Map<string, RcFxRateRow>();
  const t = (d: Date | null) => d?.getTime() ?? Number.POSITIVE_INFINITY;
  const isLive = (r: RcReservation, at: Date) =>
    r.status === 'active' && (r.expiresAt === null || r.expiresAt.getTime() > at.getTime());
  // A reservation has its gate's currency; one whose gate is missing still counts (conservative).
  const inCurrency = (r: RcReservation, currency: string) => {
    const g = gates.get(r.orderId);
    return !g || g.currency === currency;
  };
  const awaiting = () => gates.all().filter((g) => getOrder(g.orderId)?.state === 'awaiting_balance');
  const sumOf = (kind: RcLedgerKind, pred: (e: RcLedgerEntry) => boolean) =>
    entries.filter((e) => e.kind === kind && pred(e)).reduce((n, e) => n + e.amountMinor, 0);
  return {
    lockState: async () => undefined,
    insertGate: async (g) => {
      if (gates.get(g.orderId)) throw new DomainError('conflict', 'Duplicate record (rc_order_gates_pkey)');
      gates.put(g.orderId, g);
    },
    getGate: async (id) => gates.get(id),
    updateGate: async (id, patch) => gates.patch(id, patch),
    markSlaBreached: async (id, at) => {
      const g = gates.get(id);
      if (!g || g.slaBreachedAt) return false;
      gates.patch(id, { slaBreachedAt: at, updatedAt: at });
      return true;
    },
    sumRequiredCreatedBetween: async (from, to, currency) =>
      gates
        .all()
        .filter(
          (g) =>
            g.releasedAt === null &&
            g.currency === currency &&
            g.createdAt.getTime() >= from.getTime() &&
            g.createdAt.getTime() < to.getTime(),
        )
        .reduce((n, g) => n + g.requiredMinor, 0),
    listAwaitingBalance: async (limit) =>
      awaiting()
        .sort(
          (a, b) =>
            t(a.paidAt) - t(b.paidAt) ||
            a.createdAt.getTime() - b.createdAt.getTime() ||
            a.orderId.localeCompare(b.orderId),
        )
        .slice(0, limit),
    listSlaBreached: async (now, limit) =>
      awaiting()
        .filter(
          (g) => g.slaDueAt !== null && g.slaDueAt.getTime() <= now.getTime() && g.slaBreachedAt === null,
        )
        .sort((a, b) => t(a.slaDueAt) - t(b.slaDueAt) || a.orderId.localeCompare(b.orderId))
        .slice(0, limit),
    listLapsedPending: async (limit) =>
      gates
        .all()
        .filter((g) => {
          const state = getOrder(g.orderId)?.state;
          return (
            g.mode === 'pending_balance' &&
            g.releasedAt === null &&
            g.paidAt === null &&
            (state === 'expired' || state === 'cancelled')
          );
        })
        .slice(0, limit),
    insertReservation: async (r) => {
      if (reservations.get(r.orderId))
        throw new DomainError('conflict', 'Duplicate record (rc_reservations_order_id_key)');
      reservations.put(r.orderId, r);
    },
    getReservation: async (id) => reservations.get(id),
    updateReservation: async (id, patch, onlyIf: readonly ReservationStatus[] = ['active']) => {
      const r = reservations.get(id);
      if (!r || !onlyIf.includes(r.status)) return false;
      reservations.patch(id, patch);
      return true;
    },
    sumActiveReservations: async (at, currency, exclude = null) =>
      reservations
        .all()
        .filter((r) => isLive(r, at) && r.orderId !== exclude && inCurrency(r, currency))
        .reduce((n, r) => n + r.amountMinor, 0),
    expireDue: async (at) => {
      const due = reservations
        .all()
        .filter(
          (r) => r.status === 'active' && r.expiresAt !== null && r.expiresAt.getTime() <= at.getTime(),
        );
      for (const r of due) reservations.patch(r.orderId, { status: 'expired', updatedAt: at });
      return due.map((r) => ({ ...r, status: 'expired' as const, updatedAt: at }));
    },
    reservationTotals: async (currency) => {
      const by = new Map<ReservationStatus, { count: number; sumMinor: number }>();
      for (const r of reservations.all().filter((x) => inCurrency(x, currency))) {
        const v = by.get(r.status) ?? { count: 0, sumMinor: 0 };
        by.set(r.status, { count: v.count + 1, sumMinor: v.sumMinor + r.amountMinor });
      }
      return [...by]
        .map(([status, v]) => ({ status, ...v }))
        .sort((a, b) => a.status.localeCompare(b.status));
    },
    awaitingBalanceTotals: async (currency) => {
      const a = awaiting().filter((g) => g.currency === currency);
      return { count: a.length, sumRequiredMinor: a.reduce((n, g) => n + g.requiredMinor, 0) };
    },
    claimAlert: async (kind, at, minIntervalMs) => {
      const last = alerts.get(kind);
      if (last && last.getTime() > at.getTime() - minIntervalMs) return false;
      alerts.set(kind, new Date(at));
      return true;
    },
    appendLedger: async (e, at) => {
      if (!Number.isSafeInteger(e.amountMinor))
        throw new DomainError('invalid_input', 'Reseller provider ledger amount must be integer');
      if (
        (e.kind === 'rc_order_attempt' || e.kind === 'rc_debit') &&
        entries.some((x) => x.kind === e.kind && x.orderId === e.orderId)
      )
        throw new DomainError('conflict', `Duplicate record (rc_ledger_${e.kind})`);
      const entry: RcLedgerEntry = { ...clone(e), createdAt: new Date(at) };
      entries.push(Object.freeze(entry));
      return clone(entry);
    },
    hasLedgerEntry: async (id, kind) => entries.some((e) => e.orderId === id && e.kind === kind),
    listLedgerForOrder: async (id) => entries.filter((e) => e.orderId === id).map(clone),
    ledgerTotals: async () => {
      const by = new Map<string, { kind: RcLedgerKind; currency: string; count: number; sumMinor: number }>();
      for (const e of entries) {
        const key = `${e.kind}|${e.currency}`;
        const v = by.get(key) ?? { kind: e.kind, currency: e.currency, count: 0, sumMinor: 0 };
        by.set(key, { ...v, count: v.count + 1, sumMinor: v.sumMinor + e.amountMinor });
      }
      return [...by.values()].sort(
        (a, b) => a.kind.localeCompare(b.kind) || a.currency.localeCompare(b.currency),
      );
    },
    sumLedgerBetween: async (kind, from, to, currency) =>
      sumOf(
        kind,
        (e) =>
          e.currency === currency &&
          e.createdAt.getTime() >= from.getTime() &&
          e.createdAt.getTime() < to.getTime(),
      ),
    getLimits: async () => (limits ? { ...limits } : null),
    upsertLimits: async (row) => {
      limits = { ...row };
    },
    revertExpiredLimits: async (at, auditId) => {
      const l = limits;
      if (!l || l.effectiveUntil === null || l.effectiveUntil.getTime() > at.getTime()) return false;
      if (l.previousOrderUsdMinor === null || l.previousDayUsdMinor === null) return false;
      limits = {
        maxOrderUsdMinor: l.previousOrderUsdMinor,
        maxDayUsdMinor: l.previousDayUsdMinor,
        effectiveUntil: null,
        previousOrderUsdMinor: null,
        previousDayUsdMinor: null,
        updatedAt: new Date(at),
        auditId,
      };
      return true;
    },
    getFxRate: async (pair) => {
      const r = fx.get(pair);
      return r ? { ...r, updatedAt: new Date(r.updatedAt) } : null;
    },
    upsertFxRate: async (row) => {
      fx.set(row.pair, { ...row, updatedAt: new Date(row.updatedAt) });
    },
    insertAdminAudit: async (e) => {
      // Checked and appended without an intervening await: atomic within the process.
      if (audit.some((x) => x.requestId === e.requestId || x.id === e.id))
        throw new DomainError('conflict', 'Duplicate record (rc_admin_audit_request_id_key)');
      audit.push(Object.freeze(clone(e)));
    },
    getAdminAuditByRequestId: async (requestId) => {
      const e = audit.find((x) => x.requestId === requestId);
      return e ? clone(e) : null;
    },
    listAdminAudit: async (kinds, limit) =>
      audit
        .filter((e) => kinds.includes(e.kind))
        .reverse()
        .slice(0, limit)
        .map(clone),
  };
}

/** Same predicate as the Postgres claim query. */
function memoryClaimable(x: InvoiceJob, now: Date): boolean {
  const due = x.nextAttemptAt.getTime() <= now.getTime();
  if ((x.status === 'queued' || x.status === 'failed_retryable') && x.escalatedAt === null) return due;
  // A crashed worker's lease expired: recovered (the same Message-ID and idempotency key are reused).
  if (x.status === 'sending' && x.escalatedAt === null)
    return x.lockedUntil === null || x.lockedUntil.getTime() < now.getTime();
  return false;
}

/** Same predicate as the Postgres order-notice claim query. */
function memoryNoticeClaimable(x: OrderNotice, now: Date): boolean {
  if (x.status === 'pending') return x.nextAttemptAt.getTime() <= now.getTime();
  return x.status === 'processing' && (x.lockedUntil === null || x.lockedUntil.getTime() < now.getTime());
}

function memoryInboundClaimable(x: InboundEmail, now: Date): boolean {
  if (x.status === 'pending') return x.lockedUntil === null || x.lockedUntil.getTime() <= now.getTime();
  return x.status === 'processing' && (x.lockedUntil === null || x.lockedUntil.getTime() < now.getTime());
}

/**
 * In-memory "transactions": no isolation or rollback (adequate for tests/dev). Atomicity guarantees
 * are exercised by the Postgres integration tests.
 */
export function memoryTx(repos: Repos): TransactionRunner {
  return { run: (fn) => fn(repos) };
}
