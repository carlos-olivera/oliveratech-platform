import type {
  AgentRecord,
  ChannelWorkItem,
  AuditRecord,
  BoardTask,
  Charge,
  Consent,
  FollowUp,
  HandoffLink,
  Interaction,
  Lead,
  LedgerEntry,
  LedgerEntryInput,
  Order,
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
import type { KbCandidate, KbChunk, KbDocument, KbSearchFilter } from '../domain/kb/model.js';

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
}

export interface QuoteRepo {
  insert(q: Quote): Promise<void>;
  get(id: string): Promise<Quote | null>;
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
   * replaces one without (the handoff identifies the customer authoritatively).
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
  /** Erasure: usage rows stay (no PII) but lose their lead/handoff link; links are deleted. */
  unlinkLead(leadId: string): Promise<void>;
  /** Retention: deletes usage rows started before `before`; returns the count. */
  deleteStartedBefore(before: Date): Promise<number>;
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
}

/** Runs `fn` atomically. The Postgres adapter binds all repos to one transaction. */
export interface TransactionRunner {
  run<T>(fn: (repos: Repos) => Promise<T>): Promise<T>;
}
