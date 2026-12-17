import type {
  AgentRecord,
  ChannelWorkItem,
  AuditRecord,
  BoardTask,
  Charge,
  Consent,
  FollowUp,
  HandoffLink,
  HandoffReason,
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
} from '../domain/model.js';
import type {
  AbandonmentStage,
  ConversationInsight,
  QuoteFactRow,
  UnansweredQuestion,
  UnansweredStatus,
} from '../domain/analytics.js';
import type { OrderState } from '../domain/order/state-machine.js';
import type { WorkspaceSetup } from '../domain/workspace-setup.js';
import type {
  ContactKind,
  ContactSource,
  Customer,
  CustomerContact,
  CustomerOrderLink,
  CustomerSession,
  Invoice,
  OtpChallenge,
  RenewalReminder,
  Subscription,
} from '../domain/accounts.js';
import type { KbCandidate, KbChunk, KbDocument, KbSearchFilter } from '../domain/kb/model.js';
import type {
  RcAlertKind,
  RcLedgerEntry,
  RcLedgerEntryInput,
  RcLedgerKind,
  RcOrderGate,
  RcReservation,
  ReservationStatus,
} from '../domain/rc-balance.js';
import type { RcAdminAuditEntry, RcAdminAuditKind, RcFxRateRow, RcLimitsRow } from '../domain/rc-limits.js';
import type { BillingIdentity, InvoiceJob, InvoiceJobStatus, InvoiceSmokeJob } from '../domain/invoicing.js';
import type { InboundEmail, InboundStatus } from '../domain/inbound-email.js';
import type { OrderContact } from '../domain/order-contact.js';
import type { OrderLookupCode } from '../domain/order-lookup-code.js';
import type { ContactVerification, ContactVerificationChannel } from '../domain/contact-verification.js';
import type { DiscountCode, DiscountCodeEvent, DiscountCodeStatus } from '../domain/discount-code.js';

/**
 * Persistence ports. Two adapters implement them: in-memory (unit tests / dev) and Postgres.
 * Methods are deliberately narrow: there is no generic "update order" — order state changes go
 * through `OrderRepo.transition`, guarded by the expected current state (optimistic concurrency).
 */

export interface LeadRepo {
  insert(lead: Lead): Promise<void>;
  get(id: string): Promise<Lead | null>;
  /** Inside a transaction: reads the lead and locks its row until commit (Postgres: FOR UPDATE). */
  lockForUpdate(id: string): Promise<Lead | null>;
  findByContact(channel: Lead['contactChannel'], handle: string): Promise<Lead | null>;
  update(
    id: string,
    patch: Partial<Pick<Lead, 'displayName' | 'stage' | 'locale' | 'lastActivityAt' | 'contactHandle'>>,
  ): Promise<void>;
  /** Not-yet-erased leads whose last activity is older than `before` (privacy purge candidates). */
  listInactiveSince(before: Date): Promise<Lead[]>;
  markErased(id: string, at: Date): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface ConsentRepo {
  insert(c: Consent): Promise<void>;
  listForLead(leadId: string): Promise<Consent[]>;
  deleteForLead(leadId: string): Promise<void>;
}

export interface ThreadRepo {
  insert(t: Thread): Promise<void>;
  get(id: string): Promise<Thread | null>;
  /** Moves last_inbound_at forward to `at` (never backwards: webhooks can arrive out of order). */
  touchInbound(id: string, at: Date): Promise<void>;
  listForLead(leadId: string): Promise<Thread[]>;
  deleteForLead(leadId: string): Promise<void>;
}

export interface InteractionRepo {
  insert(i: Interaction): Promise<void>;
  listForLead(leadId: string): Promise<Interaction[]>;
  deleteForLead(leadId: string): Promise<void>;
}

export interface FollowUpRepo {
  insert(f: FollowUp): Promise<void>;
  listForLead(leadId: string): Promise<FollowUp[]>;
  deleteForLead(leadId: string): Promise<void>;
}

export interface CaseRepo {
  insert(c: SupportCase): Promise<void>;
  get(id: string): Promise<SupportCase | null>;
  update(id: string, patch: Partial<Pick<SupportCase, 'status' | 'summary' | 'updatedAt'>>): Promise<void>;
  listOpenForLead(leadId: string): Promise<SupportCase[]>;
  listForLead(leadId: string): Promise<SupportCase[]>;
  deleteForLead(leadId: string): Promise<void>;
}

export interface BoardTaskRepo {
  insert(t: BoardTask): Promise<void>;
  get(id: string): Promise<BoardTask | null>;
  listOpen(): Promise<BoardTask[]>;
  resolve(id: string, by: string, at: Date): Promise<void>;
  /**
   * Data-subject erasure: replaces free-text reasons of escalation tasks linked to the lead —
   * directly or through one of its orders — with a marker.
   */
  redactForLead(leadId: string): Promise<void>;
}

export interface OrderRepo {
  insert(o: Order): Promise<void>;
  get(id: string): Promise<Order | null>;
  listForLead(leadId: string): Promise<Order[]>;
  /**
   * Atomically moves the order from `from` to `to`. Returns false if the current state is not `from`
   * (lost race). Callers validate the transition with the state machine first.
   */
  transition(
    id: string,
    from: OrderState,
    to: OrderState,
    at: Date,
    holdReason?: string | null,
  ): Promise<boolean>;
  setCurrentQuote(id: string, quoteId: string, at: Date): Promise<void>;
  setAcceptedPolicies(id: string, refs: Order['acceptedPolicies'], at: Date): Promise<void>;
  setConfirmation(id: string, c: Order['confirmation'], at: Date): Promise<void>;
  setProvisioningResult(id: string, r: Order['provisioningResult'], at: Date): Promise<void>;
  /** Data-subject erasure: replaces customer facts and confirmed values with a redaction marker. */
  redactPersonalData(id: string, at: Date): Promise<void>;
  /**
   * Activation sweep: ids of orders a post-payment `advance` should have moved on but did not (crash after
   * the payment commit) — `data_confirmed`, or `paid` with confirmed data — last updated before `before`.
   */
  listStalledForAdvance(before: Date, limit: number): Promise<string[]>;
  /**
   * find_my_order: the most recent order created at or after `since` whose `facts.domain` equals `domain`
   * (already normalized, lowercase). Erased orders (redacted facts) never match.
   */
  findRecentByDomain(domain: string, since: Date): Promise<Order | null>;
  /**
   * find_my_order by the visible order reference: the most recent order created at or after `since` whose id
   * ends with `ref` (the last 12 characters, lowercase; see customerOrderRef).
   */
  findRecentByRef(ref: string, since: Date): Promise<Order | null>;
}

export interface QuoteRepo {
  insert(q: Quote): Promise<void>;
  get(id: string): Promise<Quote | null>;
  /**
   * Discount code (inside the apply transaction): locks the quote row (so a concurrent charge insert waits) and sets
   * `amountMinor` to `amountMinor`, `discountCodeId` and `originalAmountMinor`, only while the quote has no code, its
   * amount is still `originalAmountMinor` and no charge exists for it. False when any of that does not hold.
   */
  applyDiscount(
    id: string,
    codeId: string,
    amountMinor: number,
    originalAmountMinor: number,
  ): Promise<boolean>;
  /**
   * Restores the price-table amount of a quote carrying `codeId`, only while no charge exists for it (a charged
   * quote keeps the amount that was charged). False when nothing changed.
   */
  removeDiscount(id: string, codeId: string): Promise<boolean>;
  /** Records that the discount-code step was settled (`discountStepDoneAt`), keeping the first time. Idempotent. */
  markDiscountStepDone(id: string, at: Date): Promise<void>;
}

export interface ChargeRepo {
  /** Fails with a `conflict` DomainError if a charge already exists for the quote (one charge per quote). */
  insert(c: Charge): Promise<void>;
  get(id: string): Promise<Charge | null>;
  getByQuote(quoteId: string): Promise<Charge | null>;
  getByProviderChargeId(provider: string, providerChargeId: string): Promise<Charge | null>;
  getByProviderReference(provider: string, reference: string): Promise<Charge | null>;
  update(
    id: string,
    patch: Partial<
      Pick<Charge, 'status' | 'providerChargeId' | 'providerReference' | 'expiresAt' | 'qr' | 'updatedAt'>
    >,
  ): Promise<void>;
  /**
   * Compare-and-set for a customer retry after a definitive provider rejection: a `failed` charge that
   * still carries `expectedKey` goes back to `creating` with `nextKey`. False if another caller won.
   */
  reopenFailed(id: string, expectedKey: string, nextKey: string, at: Date): Promise<boolean>;
  /**
   * A `creating` charge never sent to the provider (no provider charge id) takes the quote's current amount: a
   * discount code applied while the row was being inserted. False when the charge is past that point.
   */
  repriceCreating(id: string, amountMinor: number, at: Date): Promise<boolean>;
  /**
   * find_my_order: the newest charge whose QR page or image URL, with a trailing `.png` removed, equals `key`
   * exactly (see qrLinkKey).
   */
  findByQrLink(key: string): Promise<Charge | null>;
}

export interface PaymentEventRepo {
  /** Returns false when (provider, eventId) already exists — replay / redelivery dedupe. */
  insertIfNew(e: PaymentEventRecord): Promise<boolean>;
  listPending(limit: number): Promise<PaymentEventRecord[]>;
  /**
   * Inside a transaction: locks the event if it is still pending (Postgres: FOR UPDATE SKIP LOCKED),
   * so concurrent workers/replicas never process the same event twice. False = taken or done.
   */
  claim(id: string): Promise<boolean>;
  markDone(id: string, status: PaymentEventRecord['status'], outcome: string, at: Date): Promise<void>;
}

/** Append-only ledger. There is intentionally no update or delete method on this port. */
export interface LedgerWriter {
  append(entry: LedgerEntryInput, at: Date): Promise<LedgerEntry>;
}

export interface LedgerReader {
  get(id: string): Promise<LedgerEntry | null>;
  findPaymentForCharge(provider: string, providerChargeId: string): Promise<LedgerEntry | null>;
  /** The `extra_payment_received` entry of (provider, provider charge id, payment reference), if recorded. */
  findExtraPayment(
    provider: string,
    providerChargeId: string,
    paymentRef: string,
  ): Promise<LedgerEntry | null>;
  /** `payment_received` entries of an order (any charge), oldest first. */
  listPaymentsForOrder(orderId: string): Promise<LedgerEntry[]>;
  findSettlement(provider: string, dispersionId: string): Promise<LedgerEntry | null>;
  findReversalOf(entryId: string): Promise<LedgerEntry | null>;
  /** Totals by kind and currency over the whole period (aggregated by the store, no row cap). */
  summarize(opts: {
    from?: Date;
    to?: Date;
  }): Promise<Array<{ kind: LedgerEntry['kind']; currency: string; count: number; sumMinor: number }>>;
  /** Newest entries of a kind first. */
  listRecentByKind(kind: LedgerEntry['kind'], limit: number): Promise<LedgerEntry[]>;
  /**
   * Batch reconciliation inputs (entries that were reversed are excluded): totals of verified payments (gross) and of provider-reported
   * settlements (gross/count from refs) for one payment provider and currency.
   */
  reconciliationTotals(
    paymentProvider: string,
    currency: string,
  ): Promise<{
    paymentsGrossMinor: number;
    paymentsCount: number;
    settledGrossMinor: number;
    settledCount: number;
  }>;
  list(opts: { from?: Date; to?: Date; limit?: number }): Promise<LedgerEntry[]>;
}

export interface OutboxRepo {
  insert(m: OutboxMessage): Promise<void>;
  get(id: string): Promise<OutboxMessage | null>;
  decide(
    id: string,
    status: 'approved' | 'rejected' | 'sent' | 'failed',
    by: string,
    at: Date,
  ): Promise<void>;
  listPendingApproval(): Promise<OutboxMessage[]>;
  deleteForLead(leadId: string): Promise<void>;
  /** Erasure: deletes messages addressed to contacts of the customer or about its subscriptions. */
  deleteForCustomer(customerId: string): Promise<void>;
  /** Delivery e-mails of an invoice job (oldest first). */
  listForInvoiceJob(jobId: string): Promise<OutboxMessage[]>;
  /**
   * Marketing messages that left (status `sent`, decided in [from, to)) without a board decision
   * (`decided_by` not starting with `board:`). Should always be 0: marketing is never `auto`.
   */
  countMarketingSentWithoutBoard(from: Date, to: Date): Promise<number>;
}

/** Inbox of verified WhatsApp webhook deliveries (processed asynchronously). */
export interface WhatsAppEventRepo {
  /** Returns false when the event key already exists (Meta retry of the same delivery). */
  insertIfNew(e: WhatsAppEventRecord): Promise<boolean>;
  listPending(limit: number): Promise<WhatsAppEventRecord[]>;
  /** Inside a transaction: locks the event if still pending (Postgres: FOR UPDATE SKIP LOCKED). */
  claim(id: string): Promise<boolean>;
  /** Final state; clears the stored data (minimization). */
  markDone(id: string, status: 'processed' | 'failed', outcome: string, at: Date): Promise<void>;
  /** Failed attempt that will be retried; keeps the data. */
  recordAttempt(id: string, outcome: string): Promise<void>;
  /** Data-subject erasure: deletes not-yet-processed events that mention the WhatsApp id. */
  deletePendingMentioning(waId: string): Promise<number>;
}

export interface WhatsAppMessageRepo {
  /** Fails with a `conflict` DomainError if the wamid already exists. */
  insert(m: WhatsAppMessageRecord): Promise<void>;
  getByWamid(wamid: string): Promise<WhatsAppMessageRecord | null>;
  getByOutbox(outboxId: string): Promise<WhatsAppMessageRecord | null>;
  update(
    id: string,
    patch: Partial<
      Pick<
        WhatsAppMessageRecord,
        'wamid' | 'status' | 'statusAt' | 'errorCode' | 'errorTitle' | 'pricingCategory' | 'billable'
      >
    >,
  ): Promise<void>;
  /** Newest first. */
  listForThread(threadId: string, limit: number): Promise<WhatsAppMessageRecord[]>;
  lastWithPurpose(threadId: string, purpose: string): Promise<WhatsAppMessageRecord | null>;
  listForLead(leadId: string): Promise<WhatsAppMessageRecord[]>;
  deleteForLead(leadId: string): Promise<void>;
  /** Outbound messages sent in [from, to) that Meta billed as `marketing` (we never send marketing). */
  countBilledAsMarketing(from: Date, to: Date): Promise<number>;
  /** Distinct threads with at least one inbound message in [from, to). */
  countInboundThreads(from: Date, to: Date): Promise<number>;
}

export interface WorkItemRepo {
  /** The open item for the thread, if any. */
  getOpenForThread(threadId: string): Promise<ChannelWorkItem | null>;
  get(id: string): Promise<ChannelWorkItem | null>;
  insert(w: ChannelWorkItem): Promise<void>;
  /** Refreshes an open item with a new inbound message (count + 1, latest type/time). */
  bump(id: string, lastMessageType: string, lastInboundAt: Date, at: Date): Promise<void>;
  /** Returns false if the item was not open. */
  markHandled(id: string, by: string, note: string | null, at: Date): Promise<boolean>;
  /** Oldest first. */
  listOpen(channel: ChannelWorkItem['channel'] | null, limit: number): Promise<ChannelWorkItem[]>;
  listForLead(leadId: string): Promise<ChannelWorkItem[]>;
  deleteForLead(leadId: string): Promise<void>;
}

export interface WhatsAppUsageRepo {
  /** Atomically increments the month counter and returns the new totals. */
  increment(month: string, kind: 'service' | 'template'): Promise<WhatsAppUsageMonth>;
  get(month: string): Promise<WhatsAppUsageMonth | null>;
  /** Sets the flag once; returns true only for the caller that set it. */
  flag(month: string, flag: 'warned' | 'exceeded', at: Date): Promise<boolean>;
}

/** Single-use WhatsApp → web handoff links (token stored as sha256 only). */
export interface HandoffRepo {
  insert(h: HandoffLink): Promise<void>;
  get(id: string): Promise<HandoffLink | null>;
  /** Links of the thread created strictly after `since` (rolling 24 h rate limit). */
  countCreatedForThreadSince(threadId: string, since: Date): Promise<number>;
  /** Revokes every unconsumed, unrevoked link of the thread; returns how many. */
  revokeOpenForThread(threadId: string, at: Date): Promise<number>;
  /** Customer-scoped links created strictly after `since`. */
  countCreatedForCustomerSince(customerId: string, since: Date): Promise<number>;
  /** Revokes every unconsumed, unrevoked customer-scoped link of the customer; returns how many. */
  revokeOpenForCustomer(customerId: string, at: Date): Promise<number>;
  /** Links of the lead with this reason created strictly after `since` (web-resume rate limit). */
  countCreatedForLeadSince(leadId: string, reason: HandoffReason, since: Date): Promise<number>;
  /** Revokes every unconsumed, unrevoked link of the lead with this reason; returns how many. */
  revokeOpenForLead(leadId: string, reason: HandoffReason, at: Date): Promise<number>;
  /**
   * Atomic single use: marks the link consumed only if it is unconsumed, unrevoked and not expired at
   * `at` (Postgres: one conditional UPDATE … RETURNING). Null for anything else — callers must not
   * tell the cases apart.
   */
  consume(tokenHash: string, agentId: string, at: Date): Promise<HandoffLink | null>;
  countCreated(from: Date, to: Date): Promise<number>;
  countConsumed(from: Date, to: Date): Promise<number>;
  listForLead(leadId: string): Promise<HandoffLink[]>;
  deleteForLead(leadId: string): Promise<void>;
}

/** Web-agent conversations: correlation links to leads and per-conversation usage rows. */
export interface WebConversationRepo {
  /**
   * Idempotent: the first link for a correlation id wins, except that a link carrying a handoff id
   * replaces one without (the handoff identifies the customer authoritatively), and a link carrying a
   * customer id (customer-scoped handoff) replaces one without.
   */
  upsertLink(l: WebConversationLink): Promise<void>;
  getLink(correlationId: string): Promise<WebConversationLink | null>;
  /** False when the conversation id was already recorded (webhook redelivery). */
  insertIfNew(c: WebConversationRecord): Promise<boolean>;
  get(conversationId: string): Promise<WebConversationRecord | null>;
  /** Conversations started in [from, to), oldest first. */
  list(q: { from: Date; to: Date; limit: number }): Promise<WebConversationRecord[]>;
  /** Totals per La Paz day and channel for conversations started in [from, to), by day. */
  usageByDay(from: Date, to: Date): Promise<WebUsageDay[]>;
  /** Started-at of the oldest recorded conversation of the channel, if any. */
  firstStartedAt(channel: WebConversationRecord['channel']): Promise<Date | null>;
  countForSubject(q: {
    subjectKey: string;
    channel: WebConversationRecord['channel'];
    from: Date;
    to: Date;
  }): Promise<number>;
  listForLead(leadId: string): Promise<WebConversationRecord[]>;
  /** Erasure of a customer: deletes conversation links bound to it. */
  deleteLinksForCustomer(customerId: string): Promise<void>;
  /** Erasure: usage rows stay (no PII) but lose their lead/handoff link; links are deleted. */
  unlinkLead(leadId: string): Promise<void>;
  /** Retention: deletes usage rows started before `before`; returns the count. */
  deleteStartedBefore(before: Date): Promise<number>;
}

// ---------------------------------------------------------------- customer accounts

export interface CustomerRepo {
  /** Fails with `conflict` when the lead already has a customer or (nit, domain) is taken. */
  insert(c: Customer): Promise<void>;
  get(id: string): Promise<Customer | null>;
  getByLead(leadId: string): Promise<Customer | null>;
  /** Inside a transaction: reads and locks the customer row (Postgres: FOR UPDATE). */
  lockForUpdate(id: string): Promise<Customer | null>;
  update(
    id: string,
    patch: Partial<Pick<Customer, 'legalName' | 'nit' | 'primaryDomain' | 'status' | 'updatedAt'>>,
  ): Promise<void>;
  /** Erasure: personal/business identifiers set to null, status closed, erased_at set. */
  markErased(id: string, at: Date): Promise<void>;
}

export interface CustomerContactRepo {
  /** Fails with `conflict` when an active contact with the same (customer, kind, value) exists. */
  insert(c: CustomerContact): Promise<void>;
  get(id: string): Promise<CustomerContact | null>;
  /** Active contacts of the customer, oldest first. */
  listForCustomer(customerId: string): Promise<CustomerContact[]>;
  /** Active contacts with this normalized value (any customer), oldest first. */
  findActiveByValue(kind: ContactKind, value: string): Promise<CustomerContact[]>;
  markVerified(id: string, at: Date): Promise<void>;
  markRemoved(id: string, at: Date): Promise<void>;
  /** Records where an existing contact came from (e.g. confirmed as the order contact). */
  markSource(id: string, source: ContactSource): Promise<void>;
  /** Erasure: deletes every contact of the customer (removed ones too). */
  deleteForCustomer(customerId: string): Promise<void>;
}

export interface SubscriptionRepo {
  /** Fails with `conflict` when a subscription was already created from the order. */
  insert(s: Subscription): Promise<void>;
  get(id: string): Promise<Subscription | null>;
  /** Newest expiry first. */
  listForCustomer(customerId: string): Promise<Subscription[]>;
  /** Non-cancelled subscriptions for the domain (any customer). */
  listByDomain(domain: string): Promise<Subscription[]>;
  update(
    id: string,
    patch: Partial<
      Pick<
        Subscription,
        | 'productSku'
        | 'seats'
        | 'termMonths'
        | 'expiresAt'
        | 'status'
        | 'vendorOrderRef'
        | 'lastRenewalOrderId'
        | 'domain'
        | 'updatedAt'
      >
    >,
  ): Promise<void>;
  /** Active/pending subscriptions expiring in [from, to), soonest first. */
  listExpiringBetween(from: Date, to: Date, limit: number): Promise<Subscription[]>;
  /** Pending subscriptions whose creating order is `active` (activation sweep). */
  listPendingWithActiveOrder(limit: number): Promise<Subscription[]>;
}

export interface InvoiceRepo {
  /** Fails with `conflict` when the charge already has a document of that kind. */
  insert(i: Invoice): Promise<void>;
  get(id: string): Promise<Invoice | null>;
  /** SIAT fields of the charge's current invoice (automatic issuance, void, re-issue). */
  update(
    id: string,
    patch: Partial<
      Pick<
        Invoice,
        | 'siatNumber'
        | 'cuf'
        | 'issuedOn'
        | 'pdfRef'
        | 'legalName'
        | 'nit'
        | 'status'
        | 'provider'
        | 'providerRef'
        | 'pdfSha256'
        | 'validatedAt'
        | 'voidedAt'
        | 'voidReasonCode'
        | 'voidCaseId'
        | 'jobId'
      >
    >,
  ): Promise<void>;
  getByChargeKind(chargeId: string, kind: Invoice['kind']): Promise<Invoice | null>;
  /** Newest first. */
  listForCustomer(customerId: string): Promise<Invoice[]>;
  /**
   * Backfills the billing-identity snapshot of the customer's documents: `legal_name` / `nit` are set only
   * where still null (a snapshot already taken is never overwritten). Returns the rows changed.
   */
  fillMissingBillingIdentity(
    customerId: string,
    identity: { legalName: string | null; nit: string | null },
  ): Promise<number>;
}

// ---------------------------------------------------------------- SIAT invoicing

/** Billing identity per order (who the tax invoice is issued to). Kept on erasure (fiscal record). */
export interface BillingIdentityRepo {
  get(orderId: string): Promise<BillingIdentity | null>;
  /** Insert or replace the order's identity (callers enforce the "not after the QR" rule). */
  upsert(b: BillingIdentity): Promise<void>;
  listForOrders(orderIds: string[]): Promise<BillingIdentity[]>;
  /** "Sin factura" identities (invoice_requested = false), most recently set first. */
  listNotRequested(limit: number): Promise<BillingIdentity[]>;
}

export type InvoiceSmokeJobPatch = Partial<
  Omit<InvoiceSmokeJob, 'id' | 'providerReference' | 'idempotencyKey' | 'createdBy' | 'createdAt'>
>;

/** Board smoke-test requests (no charge, no order, no customer). */
export interface InvoiceSmokeJobRepo {
  /** A duplicate reference throws a `conflict` DomainError (the caller draws another one). */
  insert(j: InvoiceSmokeJob): Promise<void>;
  get(id: string): Promise<InvoiceSmokeJob | null>;
  getByReference(providerReference: string): Promise<InvoiceSmokeJob | null>;
  findByMessageIds(messageIds: string[]): Promise<InvoiceSmokeJob[]>;
  findByOutboundEmailId(emailId: string): Promise<InvoiceSmokeJob | null>;
  update(id: string, patch: InvoiceSmokeJobPatch): Promise<void>;
  /** Compare-and-set on the status; false when it is no longer one of `from`. */
  transition(
    id: string,
    from: readonly InvoiceSmokeJob['status'][],
    patch: InvoiceSmokeJobPatch,
  ): Promise<boolean>;
}

export type InvoiceJobPatch = Partial<
  Omit<InvoiceJob, 'id' | 'chargeId' | 'orderId' | 'seq' | 'idempotencyKey' | 'createdBy' | 'createdAt'>
>;

/** Invoice-request outbox. One original job per paid charge (UNIQUE charge, seq). */
export interface InvoiceJobRepo {
  /** False when the (charge, seq) job already exists (exactly once per charge). */
  insertIfNew(j: InvoiceJob): Promise<boolean>;
  get(id: string): Promise<InvoiceJob | null>;
  getByReference(providerReference: string): Promise<InvoiceJob | null>;
  /** Jobs whose request, latest (re)send or void request carried one of these Message-IDs (normalized). */
  findByMessageIds(messageIds: string[]): Promise<InvoiceJob[]>;
  /** The job whose latest request or void request had this e-mail service id (delivery events). */
  findByOutboundEmailId(emailId: string): Promise<InvoiceJob | null>;
  /** Jobs of the charge, by seq. */
  listForCharge(chargeId: string): Promise<InvoiceJob[]>;
  /** Ids of jobs a worker may claim at `now` (oldest due first). */
  listDue(now: Date, limit: number): Promise<string[]>;
  /**
   * Atomically takes a lease on a claimable job (Postgres: FOR UPDATE SKIP LOCKED + one UPDATE):
   * queued/failed_retryable (not escalated) and due → `sending`, attempts + 1; `sending` whose lease
   * expired (crashed worker) → `sending` again, attempts + 1. Null when another worker holds it.
   */
  claim(id: string, now: Date, leaseUntil: Date, token: string): Promise<InvoiceJob | null>;
  /**
   * Applies `patch` only while `token` holds the lease, keeping it (reference assignment before the
   * send). False = lease lost; a duplicate provider reference throws a `conflict` DomainError.
   */
  patchLeased(id: string, token: string, patch: InvoiceJobPatch): Promise<boolean>;
  /** Applies `patch` and releases the lease only if `token` still holds it; false = lease lost. */
  finish(id: string, token: string, patch: InvoiceJobPatch): Promise<boolean>;
  /** Unconditional update (e-mail bookkeeping, escalation marks). */
  update(id: string, patch: InvoiceJobPatch): Promise<void>;
  /**
   * Compare-and-set on the status: applies `patch` only when the status is one of `from` and no worker
   * holds a live lease at `now`. False otherwise (another actor won the race).
   */
  transition(
    id: string,
    from: readonly InvoiceJobStatus[],
    patch: InvoiceJobPatch,
    now: Date,
  ): Promise<boolean>;
  /** `sent_to_provider`, not escalated, SLA deadline reached at `now` (oldest deadline first). */
  listSlaDue(now: Date, limit: number): Promise<InvoiceJob[]>;
  /** Validated jobs whose delivery e-mail was queued but not delivered yet. */
  listEmailPending(limit: number): Promise<InvoiceJob[]>;
  /** Counts by status (and how many of them were escalated to a human). */
  countByStatus(): Promise<Array<{ status: InvoiceJobStatus; count: number; escalated: number }>>;
  list(q: { status: InvoiceJobStatus | null; limit: number }): Promise<InvoiceJob[]>;
}

export type InboundEmailPatch = Partial<
  Omit<InboundEmail, 'id' | 'providerEmailId' | 'svixId' | 'receivedAt'>
>;

/** Received provider replies (metadata only) and replay protection of e-mail webhooks. */
export interface InboundEmailRepo {
  /** False when the received e-mail (or the webhook delivery) was already stored (replay/redelivery). */
  insertIfNew(e: InboundEmail): Promise<boolean>;
  /** Records a verified webhook delivery id; false when it was seen before (replay). */
  recordWebhookDelivery(svixId: string, eventType: string, at: Date): Promise<boolean>;
  get(id: string): Promise<InboundEmail | null>;
  /** Ids of e-mails waiting for processing at `now` (pending, or processing with an expired lease). */
  listPending(now: Date, limit: number): Promise<string[]>;
  /** Atomic lease (Postgres: FOR UPDATE SKIP LOCKED): pending/expired → processing. Null if taken. */
  claim(id: string, now: Date, leaseUntil: Date): Promise<InboundEmail | null>;
  update(id: string, patch: InboundEmailPatch): Promise<void>;
  /**
   * Compare-and-set: applies `patch` only while the row is in `expect.status` (and, when given, still holds the
   * lease `expect.lockedUntil`). False = another worker or board command took it.
   */
  updateIf(
    id: string,
    expect: { status: InboundStatus; lockedUntil?: Date | null },
    patch: InboundEmailPatch,
  ): Promise<boolean>;
  /** Newest first. */
  list(q: { status: InboundStatus | null; limit: number }): Promise<InboundEmail[]>;
  countByStatus(): Promise<Array<{ status: InboundStatus; count: number }>>;
  /**
   * Retention: deletes webhook delivery ids received before `webhookEventsBefore`, and inbound rows
   * received before `inboundBefore` that did not become a fiscal document. Returns rows deleted.
   */
  purge(o: { inboundBefore: Date; webhookEventsBefore: Date }): Promise<number>;
}

export interface CustomerOrderLinkRepo {
  /** Returns false when the order was already applied (exactly once). */
  insertIfNew(l: CustomerOrderLink): Promise<boolean>;
  get(orderId: string): Promise<CustomerOrderLink | null>;
  update(
    orderId: string,
    patch: Pick<CustomerOrderLink, 'subscriptionId' | 'effect' | 'appliedAt'>,
  ): Promise<void>;
  listForCustomer(customerId: string): Promise<CustomerOrderLink[]>;
  /** Orders with a verified payment (charge `paid`), no application record yet and a non-erased lead, oldest first. */
  listPaidOrdersWithoutLink(limit: number): Promise<string[]>;
}

export interface OtpChallengeRepo {
  /** Invalidates every open challenge of the e-mail; returns how many. */
  invalidateOpen(emailHash: string, at: Date): Promise<number>;
  /** Fails with `conflict` if another open challenge exists for the e-mail (race). */
  insert(c: OtpChallenge): Promise<void>;
  /** Challenges for the e-mail created strictly after `since` (send rate limit). */
  countCreatedSince(emailHash: string, since: Date): Promise<number>;
  /** Verification attempts on the e-mail's challenges created after `since` (per-e-mail failure brake). */
  sumAttemptsSince(emailHash: string, since: Date): Promise<number>;
  /** The open (unconsumed, not invalidated) challenge of the e-mail, if any. */
  findOpen(emailHash: string): Promise<OtpChallenge | null>;
  /**
   * Atomically counts one verification attempt: only while the challenge is open, unexpired at `at` and
   * below its attempt limit (Postgres: one conditional UPDATE … RETURNING). Null otherwise.
   */
  registerAttempt(id: string, at: Date): Promise<OtpChallenge | null>;
  /** Atomic single use: true only for the caller that consumed it (open + unexpired at `at`). */
  consume(id: string, at: Date): Promise<boolean>;
  /** Retention: deletes challenges created before `before`; returns the count. */
  deleteCreatedBefore(before: Date): Promise<number>;
  deleteForEmail(emailHash: string): Promise<void>;
}

export interface CustomerSessionRepo {
  insert(s: CustomerSession): Promise<void>;
  getByTokenHash(hash: string): Promise<CustomerSession | null>;
  touch(id: string, at: Date): Promise<void>;
  revoke(id: string, at: Date, reason: string): Promise<void>;
  revokeForCustomer(customerId: string, at: Date, reason: string): Promise<number>;
  /** Retention: deletes sessions that expired (or were revoked) before `before`; returns the count. */
  deleteEndedBefore(before: Date): Promise<number>;
  deleteForCustomer(customerId: string): Promise<void>;
  listForCustomer(customerId: string): Promise<CustomerSession[]>;
}

export interface RenewalReminderRepo {
  /** Returns false when the (subscription, cycle, milestone, channel, contact) row exists (idempotency). */
  insertIfNew(r: RenewalReminder): Promise<boolean>;
  setOutbox(id: string, outboxId: string): Promise<void>;
  listForSubscription(subscriptionId: string): Promise<RenewalReminder[]>;
  deleteForSubscription(subscriptionId: string): Promise<void>;
}

/** Contact details of a purchase (PII): one row per order, written before the QR. */
export interface OrderContactRepo {
  get(orderId: string): Promise<OrderContact | null>;
  /** Insert or replace the order's contact (callers enforce the "not after the QR" rule). */
  upsert(c: OrderContact): Promise<void>;
  /** Erasure: deletes the contacts of these orders. */
  deleteForOrders(orderIds: string[]): Promise<void>;
  /** Retention: deletes contacts last updated before `before`; returns the count. */
  deleteUpdatedBefore(before: Date): Promise<number>;
  /**
   * send_order_lookup_code: the most recent order created at or after `since` whose contact e-mail equals `email`
   * (normalized). Null when none.
   */
  findRecentOrderIdByEmail(email: string, since: Date): Promise<string | null>;
}

/** One-time codes of find_my_order (HMACs only). */
export interface OrderLookupCodeRepo {
  insert(c: OrderLookupCode): Promise<void>;
  /** Codes of the conversation not consumed, not expired at `now` and under the attempts cap, newest first. */
  listOpenForConversation(
    conversationKeyHash: string,
    now: Date,
    maxAttempts: number,
  ): Promise<OrderLookupCode[]>;
  /** One wrong attempt counted on each of these codes. */
  incrementAttempts(ids: string[]): Promise<void>;
  /** Marks the code used; false when it was already consumed (concurrent use). */
  consume(id: string, at: Date): Promise<boolean>;
  /** Purge: deletes codes that expired before `before`; returns the count. */
  deleteExpiredBefore(before: Date): Promise<number>;
  /** Erasure: deletes the codes of these orders. */
  deleteForOrders(orderIds: string[]): Promise<void>;
}

/**
 * Order notices (transactional outbox, one row per order and kind). Claimable: `pending` and due, or
 * `processing` with an expired lease (crash while sending).
 */
export interface OrderNoticeRepo {
  /** Returns false when the (order, kind) row exists (exactly once). */
  insertIfNew(n: OrderNotice): Promise<boolean>;
  get(orderId: string, kind: OrderNotice['kind']): Promise<OrderNotice | null>;
  /** Ids of claimable rows, oldest due first. */
  listDue(now: Date, limit: number): Promise<string[]>;
  /** Atomic claim with a lease (`processing`, attempts + 1); null when another worker holds it or it is done. */
  claim(id: string, now: Date, leaseUntil: Date, token: string): Promise<OrderNotice | null>;
  /** Updates the row only while this worker still holds the lease (same token). */
  patchLeased(
    id: string,
    token: string,
    patch: Partial<
      Pick<
        OrderNotice,
        | 'status'
        | 'nextAttemptAt'
        | 'lockedUntil'
        | 'lockToken'
        | 'emailOutcome'
        | 'whatsappOutcome'
        | 'lastErrorCode'
        | 'updatedAt'
        | 'completedAt'
      >
    >,
  ): Promise<boolean>;
}

/** Timestamps of a Workspace setup row that are set at most once (NULL → time). */
export type WorkspaceSetupOnceField =
  'reminder24hSentAt' | 'reminder72hSentAt' | 'escalatedAt' | 'dnsTxtFoundAt' | 'dnsMxFoundAt';

/**
 * Google Workspace admin setup (one row per order, docs/workspace-admin-setup.md). Claimable: status
 * `admin_pending` (admin call) or `admin_created` (account-created notice), due, and no live lease.
 */
export interface WorkspaceSetupRepo {
  /** Returns false when the order already has a row (exactly once). */
  insertIfNew(s: WorkspaceSetup): Promise<boolean>;
  get(orderId: string): Promise<WorkspaceSetup | null>;
  listForOrders(orderIds: readonly string[]): Promise<WorkspaceSetup[]>;
  /** Order ids of claimable rows, oldest due first. */
  listDue(now: Date, limit: number): Promise<string[]>;
  /**
   * Atomic claim with a lease; `attempts` + 1 for `admin_pending`, `noticeAttempts` + 1 for `admin_created`.
   * Null when another worker holds the row, it is not due or there is nothing to do.
   */
  claim(orderId: string, now: Date, leaseUntil: Date, token: string): Promise<WorkspaceSetup | null>;
  /** Updates the row only while this worker still holds the lease (same token). */
  patchLeased(
    orderId: string,
    token: string,
    patch: Partial<Omit<WorkspaceSetup, 'orderId' | 'rcOrderId' | 'createdAt'>>,
  ): Promise<boolean>;
  /** Rows in `awaiting_domain_verification`, oldest notice first. */
  listAwaitingDomain(limit: number): Promise<WorkspaceSetup[]>;
  /** Sets the timestamp only if it is still NULL; false when it was already set. */
  markOnce(orderId: string, field: WorkspaceSetupOnceField, at: Date): Promise<boolean>;
  /** Moves a row from `fromStatus` to `toStatus` (guarded); false when it was not in `fromStatus`. */
  transition(
    orderId: string,
    fromStatus: WorkspaceSetup['status'],
    toStatus: WorkspaceSetup['status'],
    at: Date,
    lastErrorCode?: string | null,
  ): Promise<boolean>;
}

// ---------------------------------------------------------------- wholesaler balance gate (reseller provider)

/**
 * Reservations, per-order gate decisions, alert throttling and the append-only reseller provider ledger.
 * Written only with OT_RC_ENABLED=true (docs/reseller-provider-balance.md).
 */
export interface RcBalanceRepo {
  /**
   * Inside a transaction: locks the single balance-state row until commit (Postgres: SELECT … FOR UPDATE),
   * serializing reservations, activation claims and release runs across replicas. The in-memory adapter
   * has no transactions; RcBalanceService serializes in-process instead.
   */
  lockState(): Promise<void>;

  /** Fails with `conflict` when the order already has a gate. */
  insertGate(g: RcOrderGate): Promise<void>;
  getGate(orderId: string): Promise<RcOrderGate | null>;
  updateGate(
    orderId: string,
    patch: Partial<
      Pick<
        RcOrderGate,
        | 'noticeAcceptedAt'
        | 'paidAt'
        | 'slaDueAt'
        | 'awaitingSince'
        | 'activatedAt'
        | 'releasedAt'
        | 'updatedAt'
      >
    >,
  ): Promise<void>;
  /** Sets sla_breached_at only if still null; true only for the caller that set it (once per order). */
  markSlaBreached(orderId: string, at: Date): Promise<boolean>;
  /** Sum of `required` of `currency` gates created in [from, to) that still count (released_at null). */
  sumRequiredCreatedBetween(from: Date, to: Date, currency: string): Promise<number>;
  /**
   * Gates of orders in `awaiting_balance`, FIFO by paid_at (then created_at). With `lock` (inside a
   * transaction) the order rows are locked with FOR UPDATE SKIP LOCKED.
   */
  listAwaitingBalance(limit: number, opts?: { lock?: boolean }): Promise<RcOrderGate[]>;
  /** awaiting_balance orders whose SLA passed and that were not notified yet, oldest due first. */
  listSlaBreached(now: Date, limit: number): Promise<RcOrderGate[]>;
  /** pending_balance gates still counting toward the daily cap whose unpaid order expired or was cancelled. */
  listLapsedPending(limit: number): Promise<RcOrderGate[]>;

  /** Fails with `conflict` when the order already has a reservation (one per order). */
  insertReservation(r: RcReservation): Promise<void>;
  getReservation(orderId: string): Promise<RcReservation | null>;
  /**
   * Conditional update: applies only while the reservation's status is in `onlyIf` (default: active).
   * Returns false when nothing was updated.
   */
  updateReservation(
    orderId: string,
    patch: Partial<Pick<RcReservation, 'status' | 'expiresAt' | 'amountMinor' | 'updatedAt'>>,
    onlyIf?: readonly ReservationStatus[],
  ): Promise<boolean>;
  /**
   * Sum of active reservations not expired at `at` (pinned ones included), optionally excluding one order.
   * A reservation has its gate's currency: reservations of gates in another currency than `currency` are
   * left out (amounts of different currencies are never added).
   */
  sumActiveReservations(at: Date, currency: string, excludeOrderId?: string | null): Promise<number>;
  /** Active reservations with expires_at <= at become `expired`; returns them. */
  expireDue(at: Date): Promise<RcReservation[]>;
  /** By status, leaving out reservations of gates in another currency (see sumActiveReservations). */
  reservationTotals(
    currency: string,
  ): Promise<Array<{ status: ReservationStatus; count: number; sumMinor: number }>>;
  /** awaiting_balance gates in `currency` only. */
  awaitingBalanceTotals(currency: string): Promise<{ count: number; sumRequiredMinor: number }>;

  /** True (and records `at`) when the alert was never sent or last sent at or before `at − minIntervalMs`. */
  claimAlert(kind: RcAlertKind, at: Date, minIntervalMs: number): Promise<boolean>;

  /** Append-only. `conflict` on a second rc_order_attempt / rc_debit for the same order. */
  appendLedger(e: RcLedgerEntryInput & { id: string }, at: Date): Promise<RcLedgerEntry>;
  hasLedgerEntry(orderId: string, kind: RcLedgerKind): Promise<boolean>;
  listLedgerForOrder(orderId: string): Promise<RcLedgerEntry[]>;
  ledgerTotals(): Promise<Array<{ kind: RcLedgerKind; currency: string; count: number; sumMinor: number }>>;
  sumLedgerBetween(kind: RcLedgerKind, from: Date, to: Date, currency: string): Promise<number>;

  // ---- caps and FX (migration 009); writes happen inside a transaction holding `lockState()`
  getLimits(): Promise<RcLimitsRow | null>;
  /** Insert-or-replace of the single caps row. */
  upsertLimits(row: RcLimitsRow): Promise<void>;
  /**
   * Restores the permanent caps of an expired temporary raise (effective_until <= at) and points the row at
   * `auditId`. True only for the caller that reverted it.
   */
  revertExpiredLimits(at: Date, auditId: string): Promise<boolean>;
  getFxRate(pair: string): Promise<RcFxRateRow | null>;
  upsertFxRate(row: RcFxRateRow): Promise<void>;
  /** Append-only. `conflict` when the request id already exists. */
  insertAdminAudit(e: RcAdminAuditEntry): Promise<void>;
  getAdminAuditByRequestId(requestId: string): Promise<RcAdminAuditEntry | null>;
  /** Newest first. */
  listAdminAudit(kinds: readonly RcAdminAuditKind[], limit: number): Promise<RcAdminAuditEntry[]>;
}

export interface AgentRepo {
  insert(a: AgentRecord): Promise<void>;
  findByTokenHash(hash: string): Promise<AgentRecord | null>;
  get(agentId: string): Promise<AgentRecord | null>;
  setActive(agentId: string, active: boolean): Promise<void>;
}

export interface AuditRepo {
  insert(r: AuditRecord): Promise<void>;
}

export interface KbStore {
  /** Returns the currently active version of `docId`, if any. */
  getActive(docId: string): Promise<KbDocument | null>;
  maxVersion(docId: string): Promise<number>;
  /**
   * Inserts `doc` with its chunks and, atomically, retires the previous active version
   * (status=retired, valid_to=doc.validFrom).
   */
  publish(doc: KbDocument, chunks: KbChunk[]): Promise<void>;
  retire(docId: string, at: Date): Promise<void>;
  listActive(filter?: { syncSource?: string }): Promise<KbDocument[]>;
  /** The version valid at `asOf` (valid_from <= asOf < valid_to), never drafts. */
  findValid(
    q: { docId?: string; policyKey?: string; kind?: KbDocument['kind'] } & KbSearchFilter,
  ): Promise<KbDocument[]>;
  search(
    queryEmbedding: number[],
    queryText: string,
    filter: KbSearchFilter,
    k: number,
  ): Promise<KbCandidate[]>;
}

/** Conversation outcomes recorded by agents (no free text). Erased with the lead. */
export interface ConversationInsightRepo {
  /**
   * Inserts unless a row with the same (lead, thread, intent, outcome, recorded day) exists; returns
   * the stored row and whether it was a duplicate.
   */
  insertOnce(i: ConversationInsight): Promise<{ insight: ConversationInsight; duplicate: boolean }>;
  listForLead(leadId: string): Promise<ConversationInsight[]>;
  /** Rows recorded in [from, to), oldest first, at most `limit`. */
  list(q: {
    from: Date;
    to: Date;
    channel?: string | null;
    intent?: string | null;
    limit: number;
  }): Promise<ConversationInsight[]>;
  deleteForLead(leadId: string): Promise<void>;
  /** Retention: deletes rows recorded before `before`; returns the count. */
  deleteRecordedBefore(before: Date): Promise<number>;
}

/** KB-gap list. Not linkable to a person. */
export interface UnansweredQuestionRepo {
  /**
   * Upsert by (questionHash, locale): a repeat increments `occurrences`, moves `lastSeenAt`, keeps the
   * best score and fills a missing intent/channel; a repeat of an `added_to_kb` question reopens it.
   */
  upsert(q: UnansweredQuestion): Promise<UnansweredQuestion>;
  get(id: string): Promise<UnansweredQuestion | null>;
  /** Newest-active first: occurrences desc, then lastSeenAt desc. */
  list(q: {
    status: UnansweredStatus | null;
    seenSince: Date | null;
    minOccurrences: number;
    limit: number;
  }): Promise<UnansweredQuestion[]>;
  setStatus(id: string, status: UnansweredStatus, by: string, at: Date): Promise<void>;
  /** Retention: deletes rows whose last occurrence is older than `before`; returns the count. */
  deleteNotSeenSince(before: Date): Promise<number>;
}

/** Read models for funnel/abandonment and the emission dedupe table (`analytics_emitted`). */
export interface AnalyticsRepo {
  /** Quotes created in [from, to) joined with order, lead and charge, oldest first. */
  quoteCohort(q: {
    from: Date;
    to: Date;
    productType?: string | null;
    channel?: string | null;
    limit: number;
  }): Promise<QuoteFactRow[]>;
  countLeadsCreated(q: { from: Date; to: Date; channel?: string | null }): Promise<number>;
  /**
   * Quotes abandoned per `isAbandonedQuote` whose validity ended in [expiredFrom, expiredTo)
   * (expiredTo must be ≤ now), oldest expiry first. `notEmitted` excludes quotes already in
   * `analytics_emitted` with kind `quote_abandoned`.
   */
  listAbandonedQuotes(q: {
    expiredFrom: Date;
    expiredTo: Date;
    stage?: AbandonmentStage | null;
    notEmitted?: boolean;
    limit: number;
  }): Promise<QuoteFactRow[]>;
  /** Charges abandoned per `isAbandonedCharge` whose QR expired in [expiredFrom, expiredTo). */
  listAbandonedCharges(q: {
    expiredFrom: Date;
    expiredTo: Date;
    notEmitted?: boolean;
    limit: number;
  }): Promise<QuoteFactRow[]>;
  /** Records an emission; false if (kind, refId) was already recorded (exactly-once dedupe). */
  markEmitted(kind: string, refId: string, at: Date): Promise<boolean>;
  purgeEmittedBefore(before: Date): Promise<number>;
}

/** One-time contact verification codes (HMACs only), bound to a lead and a conversation. */
export interface ContactVerificationRepo {
  insert(v: ContactVerification): Promise<void>;
  /** Supersedes the conversation's open (not verified, not invalidated) codes of this lead and channel. */
  invalidateOpen(
    leadId: string,
    conversationKeyHash: string,
    channel: ContactVerificationChannel,
    at: Date,
  ): Promise<void>;
  /** The newest code of the lead in the conversation that is neither verified nor invalidated (maybe expired). */
  latestPending(
    leadId: string,
    conversationKeyHash: string,
    channel: ContactVerificationChannel | null,
  ): Promise<ContactVerification | null>;
  /**
   * Counts one attempt atomically when the code is still open (not verified/invalidated, unexpired at `now`, under
   * its cap); returns the updated row, or null when it is not.
   */
  registerAttempt(id: string, now: Date): Promise<ContactVerification | null>;
  /** Marks the code verified; false when it was already verified or invalidated (concurrent use). */
  markVerified(id: string, at: Date, verifiedUntil: Date): Promise<boolean>;
  /** Live verifications (verifiedUntil > now) of the lead in the conversation, optionally of one value. */
  listVerified(
    leadId: string,
    conversationKeyHash: string,
    channel: ContactVerificationChannel,
    now: Date,
    valueHash?: string,
  ): Promise<ContactVerification[]>;
  /** Codes created since `since` for this value (any lead or conversation): per-address send limit. */
  countForValueSince(channel: ContactVerificationChannel, valueHash: string, since: Date): Promise<number>;
  /** Codes created since `since` in this conversation: per-conversation send limit. */
  countForConversationSince(conversationKeyHash: string, since: Date): Promise<number>;
  /** Codes entered (attempts) for this value since `since`: the daily brake across challenges. */
  sumAttemptsForValueSince(
    channel: ContactVerificationChannel,
    valueHash: string,
    since: Date,
  ): Promise<number>;
  /** Erasure: every row of the lead. */
  deleteForLead(leadId: string): Promise<void>;
  /** Purge: rows whose code and proof both ended before `before`; returns the count. */
  deleteExpiredBefore(before: Date): Promise<number>;
}

/** One-time discount codes (admin-created) and their append-only audit trail. */
export interface DiscountCodeRepo {
  /** Fails with `conflict` when the normalized code already exists. */
  insert(c: DiscountCode): Promise<void>;
  get(id: string): Promise<DiscountCode | null>;
  getByCode(code: string): Promise<DiscountCode | null>;
  /** The code currently reserved for this order, if any (at most one). */
  getReservedForOrder(orderId: string): Promise<DiscountCode | null>;
  /** Newest first; optional status filter. */
  list(q: { status?: DiscountCodeStatus; limit: number }): Promise<DiscountCode[]>;
  /** Atomic: `active` → `reserved` for this order/quote. Null when the code was not active (lost race, used…). */
  reserve(id: string, orderId: string, quoteId: string, at: Date): Promise<DiscountCode | null>;
  /** Atomic: `reserved` for `orderId` → `active` (reservation cleared). False when it was not reserved for it. */
  release(id: string, orderId: string, at: Date): Promise<boolean>;
  /**
   * Atomic, verified payment only: `reserved` for `orderId`, or `active` (released meanwhile, re-claimed), → `used` by
   * `orderId`. False otherwise (used, disabled, or reserved for another order).
   */
  markUsed(id: string, orderId: string, at: Date): Promise<boolean>;
  /** Atomic: `active` (or, with `force`, `reserved`) → `disabled`. False when it was used/disabled (or reserved). */
  disable(id: string, at: Date, force: boolean): Promise<boolean>;
  appendEvent(e: DiscountCodeEvent): Promise<void>;
  listEvents(codeId: string): Promise<DiscountCodeEvent[]>;
  /** Rejected attempts at or after `since` for this order, lead or conversation hash (rate limit). */
  countRejectedSince(
    by: { orderId?: string; leadId?: string; conversationKeyHash?: string },
    since: Date,
  ): Promise<number>;
}

export interface Repos {
  leads: LeadRepo;
  consents: ConsentRepo;
  threads: ThreadRepo;
  interactions: InteractionRepo;
  followUps: FollowUpRepo;
  cases: CaseRepo;
  boardTasks: BoardTaskRepo;
  orders: OrderRepo;
  quotes: QuoteRepo;
  charges: ChargeRepo;
  paymentEvents: PaymentEventRepo;
  ledger: LedgerWriter;
  ledgerReader: LedgerReader;
  outbox: OutboxRepo;
  whatsappEvents: WhatsAppEventRepo;
  whatsappMessages: WhatsAppMessageRepo;
  workItems: WorkItemRepo;
  whatsappUsage: WhatsAppUsageRepo;
  agents: AgentRepo;
  audit: AuditRepo;
  kb: KbStore;
  insights: ConversationInsightRepo;
  unansweredQuestions: UnansweredQuestionRepo;
  analytics: AnalyticsRepo;
  handoffs: HandoffRepo;
  webConversations: WebConversationRepo;
  customers: CustomerRepo;
  contacts: CustomerContactRepo;
  subscriptions: SubscriptionRepo;
  invoices: InvoiceRepo;
  orderLinks: CustomerOrderLinkRepo;
  otp: OtpChallengeRepo;
  sessions: CustomerSessionRepo;
  reminders: RenewalReminderRepo;
  rc: RcBalanceRepo;
  billingIdentities: BillingIdentityRepo;
  invoiceSmokeJobs: InvoiceSmokeJobRepo;
  invoiceJobs: InvoiceJobRepo;
  inboundEmails: InboundEmailRepo;
  orderNotices: OrderNoticeRepo;
  orderContacts: OrderContactRepo;
  orderLookupCodes: OrderLookupCodeRepo;
  workspaceSetups: WorkspaceSetupRepo;
  contactVerifications: ContactVerificationRepo;
  discountCodes: DiscountCodeRepo;
}

/** Runs `fn` atomically. The Postgres adapter binds all repos to one transaction. */
export interface TransactionRunner {
  run<T>(fn: (repos: Repos) => Promise<T>): Promise<T>;
}
