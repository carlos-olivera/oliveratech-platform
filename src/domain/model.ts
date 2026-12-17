import type { OrderState } from './order/state-machine.js';

/** Core entities shared by all adapters. Timestamps are `Date`; money is integer minor units. */

export type Channel = 'whatsapp' | 'web_chat' | 'web_voice' | 'email' | 'phone' | 'other';
export const CHANNELS: readonly Channel[] = ['whatsapp', 'web_chat', 'web_voice', 'email', 'phone', 'other'];

export const LEAD_STAGES = ['new', 'contacted', 'qualified', 'quoted', 'won', 'lost'] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];

export interface Lead {
  id: string;
  /** Minimal PII: a display name the customer chose to give (optional). */
  displayName: string | null;
  /** Channel handle used to reply (e.g. a WhatsApp number). PII — never logged. */
  contactChannel: Channel;
  contactHandle: string | null;
  stage: LeadStage;
  locale: string;
  createdAt: Date;
  lastActivityAt: Date;
  /** Set when the data subject was erased (pseudonymous row kept for order/ledger references). */
  erasedAt?: Date | null;
}

export const CONSENT_PURPOSES = ['transactional', 'marketing', 'data_processing'] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

export interface Consent {
  id: string;
  leadId: string;
  purpose: ConsentPurpose;
  granted: boolean;
  source: string;
  evidenceRef: string | null;
  recordedBy: string;
  recordedAt: Date;
}

export interface Thread {
  id: string;
  leadId: string;
  channel: Channel;
  initiatedBy: 'customer' | 'business';
  lastInboundAt: Date | null;
  createdAt: Date;
}

export interface Interaction {
  id: string;
  threadId: string;
  leadId: string;
  direction: 'inbound' | 'outbound' | 'internal_note';
  summary: string;
  agentId: string;
  at: Date;
  /**
   * True only for inbound messages logged by a trusted channel bridge. Agent-logged "inbound"
   * entries are kept as notes but never open reply windows or serve as consent evidence.
   */
  verified?: boolean;
}

export interface FollowUp {
  id: string;
  leadId: string;
  dueAt: Date;
  reason: string;
  status: 'pending' | 'done' | 'cancelled';
  createdBy: string;
  createdAt: Date;
}

export const CASE_CATEGORIES = [
  'technical',
  'billing',
  'refund_request',
  'legal',
  'complaint',
  /** A change of account data requested by the customer (contacts, legal data, domain): humans only. */
  'account_change',
  'other',
] as const;
export type CaseCategory = (typeof CASE_CATEGORIES)[number];
export const CASE_STATUSES = ['open', 'pending_customer', 'resolved', 'escalated'] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export interface SupportCase {
  id: string;
  leadId: string;
  orderId: string | null;
  category: CaseCategory;
  status: CaseStatus;
  summary: string;
  involvesMoneyOrLegal: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export const BOARD_TASK_KINDS = [
  'escalation',
  'invoice_due',
  'draft_approval',
  'cap_review',
  'payment_review',
  'provisioning_failure',
  'settlement_alert',
  'merchant_status',
  'channel_alert',
  /** Customer accounts: billing data to complete, subscription conflicts, account change requests. */
  'account_review',
  /**
   * Wholesaler balance gate: a paid order missed its activation SLA; the board decides whether to offer
   * the customer a refund (manual, outside the system — nothing moves money here).
   */
  'refund_option',
] as const;
export type BoardTaskKind = (typeof BOARD_TASK_KINDS)[number];

/** Work items for the human board: escalations, invoice-due alerts, approvals, reviews. */
export interface BoardTask {
  id: string;
  kind: BoardTaskKind;
  reason: string;
  orderId: string | null;
  leadId: string | null;
  refs: Record<string, string>;
  status: 'open' | 'resolved';
  createdBy: string;
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedBy: string | null;
}

export interface PolicyRef {
  docId: string;
  version: number;
  contentHash: string;
}

export interface Order {
  id: string;
  leadId: string;
  productType: string;
  sku: string;
  operation: 'new' | 'renewal';
  quantity: number;
  termMonths: number | null;
  /** Customer-provided facts validated by the product plugin schema (e.g. domain). */
  facts: Record<string, unknown>;
  state: OrderState;
  holdReason: string | null;
  currentQuoteId: string | null;
  /** Policy versions the customer explicitly accepted before charging. */
  acceptedPolicies: PolicyRef[] | null;
  acceptedAt: Date | null;
  confirmation: ProvisioningConfirmation | null;
  provisioningResult: ProvisioningResultRecord | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProvisioningConfirmation {
  values: Record<string, string>;
  confirmedAt: Date;
  recordedBy: string;
  threadId: string | null;
}

export interface ProvisioningResultRecord {
  status: 'succeeded' | 'failed';
  externalRef: string | null;
  reason: string | null;
  at: Date;
}

export interface FxApplied {
  from: string;
  to: string;
  rateMicros: string;
  bufferBps: number;
}

export interface Quote {
  id: string;
  orderId: string;
  productType: string;
  sku: string;
  quantity: number;
  termMonths: number | null;
  /** Billable units = quantity × term (if priced per month) — computed by code. */
  billableUnits: number;
  listUnitPriceMinor: number;
  listCurrency: string;
  fx: FxApplied | null;
  amountMinor: number;
  currency: string;
  priceTableVersion: string;
  policyRefs: PolicyRef[];
  validUntil: Date;
  createdAt: Date;
  /**
   * One-time discount code applied before the QR (apply_discount_code): `amountMinor` is then the code's fixed final
   * total (what the QR charges, the webhook checks and the invoice uses) and `originalAmountMinor` the price-table
   * total. Both null (or absent) without a code.
   */
  discountCodeId?: string | null;
  originalAmountMinor?: number | null;
  /**
   * When the discount-code step («¿Tienes un código de descuento?») was settled for this quote: a code applied or
   * removed, or the customer declined (decline_discount_code). Null (or absent) = not settled; an agent's
   * issue_charge then refuses with `discount_step_required` (owner request, 17 Dec 2026). Set once, never cleared.
   */
  discountStepDoneAt?: Date | null;
}

export type ChargeStatus =
  | 'creating'
  | 'qr_issued'
  | 'paid'
  | 'expired'
  | 'cancel_requested'
  | 'cancelled'
  | 'failed'
  | 'rejected_mismatch';

export interface Charge {
  id: string;
  quoteId: string;
  orderId: string;
  provider: string;
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  status: ChargeStatus;
  providerChargeId: string | null;
  providerReference: string | null;
  expiresAt: Date | null;
  /** Exactly as returned by the provider — never constructed or rewritten by us. */
  qr: ChargeQr | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChargeQr {
  payload: string | null;
  imagePngBase64: string | null;
  imageUrl: string | null;
  pageUrl: string | null;
}

export type PaymentEventStatus = 'pending' | 'processed' | 'ignored' | 'rejected';

export interface PaymentEventRecord {
  id: string;
  provider: string;
  eventId: string;
  eventType: string;
  /** Minimized projection of the provider payload (no payer data). */
  data: Record<string, unknown>;
  signedAt: Date;
  receivedAt: Date;
  status: PaymentEventStatus;
  outcome: string | null;
  processedAt: Date | null;
}

/**
 * - payment_received: GROSS amount of a verified `charge.paid` event (no commission, no net).
 * - extra_payment_received: GROSS amount of a verified, REAL extra payment that must be refunded (refs.refundDue =
 *   true, refs.extraReason): a second payment of an already-paid charge (another provider payment reference), a
 *   payment of a charge whose order was already paid by another charge, or a payment for a cancelled order. Never
 *   order revenue (no invoice, no order transition); counted as received money in the settlement reconciliation.
 *   The refund itself is manual (a person, refund case); once refunded the board writes a `reversal` of it.
 * - settlement_reported: provider-reported dispersion (gross/commission/net/count in refs); amount = net.
 * - reversal: correcting entry written by code (board CLI), referencing the reversed entry.
 */
export type LedgerEntryKind =
  'payment_received' | 'extra_payment_received' | 'settlement_reported' | 'reversal';

export interface LedgerEntryInput {
  kind: LedgerEntryKind;
  orderId: string | null;
  amountMinor: number;
  currency: string;
  /** Provider and reference fields, event id, paid timestamp, late flag … (no PII). */
  refs: Record<string, string | number | boolean | null>;
  reversesEntryId: string | null;
  memo: string;
  createdBy: string;
}

export interface LedgerEntry extends LedgerEntryInput {
  id: string;
  seq: number;
  at: Date;
  prevHash: string;
  entryHash: string;
}

export type OutboundKind = 'reply' | 'transactional' | 'marketing' | 'first_contact' | 'paid_ad';
/** `failed`: approved, but the channel refused or could not deliver it (see the channel record). */
export type OutboxStatus = 'sent' | 'pending_approval' | 'approved' | 'rejected' | 'blocked' | 'failed';

export interface OutboxMessage {
  id: string;
  leadId: string;
  threadId: string | null;
  channel: Channel;
  kind: OutboundKind;
  templateId: string | null;
  orderId: string | null;
  body: string;
  band: 'auto' | 'draft_for_approval' | 'never';
  reasons: string[];
  status: OutboxStatus;
  createdBy: string;
  createdAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  /** Customer contact the message is addressed to (e-mail delivery); null = the lead's own handle. */
  contactId?: string | null;
  /** Subscription the message is about (renewal reminders; rendered from it at delivery). */
  subscriptionId?: string | null;
  /** Invoice job whose fiscal documents this e-mail delivers (or whose void it announces). */
  invoiceJobId?: string | null;
}

/**
 * Durable customer notice tied to an order event (transactional outbox, `order_notices`): written in the
 * transaction that made the order `active`, processed after the commit, retried by a sweep. Exactly one
 * per (order, kind). Holds reason codes only — never addresses, names or message text.
 */
export interface OrderNotice {
  id: string;
  orderId: string;
  kind: 'license_active';
  status: 'pending' | 'processing' | 'done' | 'failed';
  attempts: number;
  nextAttemptAt: Date;
  lockedUntil: Date | null;
  lockToken: string | null;
  /** Per-channel outcome (`sent`, a skip/failure reason code); null = still to do. */
  emailOutcome: string | null;
  whatsappOutcome: string | null;
  lastErrorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}

// ---------------------------------------------------------------- WhatsApp channel

/**
 * Verified WhatsApp webhook delivery, stored before processing so that a crash cannot lose it.
 * `data` is the minimized, normalized batch; it is cleared once processed (or finally failed).
 */
export interface WhatsAppEventRecord {
  id: string;
  /** sha256 of the raw body: Meta retries resend the same bytes. */
  eventKey: string;
  data: Record<string, unknown> | null;
  receivedAt: Date;
  status: 'pending' | 'processed' | 'failed';
  attempts: number;
  outcome: string | null;
  processedAt: Date | null;
}

/**
 * One WhatsApp message (inbound or outbound). Content lives in interactions (inbound) and the outbox
 * (outbound); this record holds the channel facts: wamid, type, delivery status, error code.
 */
export interface WhatsAppMessageRecord {
  id: string;
  /** Meta message id. Unique: inbound idempotency key and status-webhook join key. Never logged. */
  wamid: string | null;
  direction: 'inbound' | 'outbound';
  leadId: string;
  threadId: string | null;
  outboxId: string | null;
  /** Inbound: Meta message type (text, audio, image …). Outbound: text | template. */
  msgType: string;
  templateName: string | null;
  /** Set on automatic notices (e.g. `unsupported_type_notice`), used for throttling. */
  purpose: string | null;
  status: 'received' | 'accepted' | 'sent' | 'delivered' | 'read' | 'failed';
  statusAt: Date;
  errorCode: number | null;
  errorTitle: string | null;
  /** From status webhooks: Meta pricing category (service, utility …) and billable flag. */
  pricingCategory: string | null;
  billable: boolean | null;
  /** Inbound: the customer's send time (Meta timestamp). Outbound: when we called the API. */
  at: Date;
  createdAt: Date;
}

/** Queue item for the attention agent: one open item per thread, refreshed by new inbound messages. */
export interface ChannelWorkItem {
  id: string;
  channel: Channel;
  leadId: string;
  threadId: string;
  status: 'open' | 'handled';
  pendingCount: number;
  lastMessageType: string;
  lastInboundAt: Date;
  createdAt: Date;
  updatedAt: Date;
  handledAt: Date | null;
  handledBy: string | null;
  note: string | null;
}

export interface WhatsAppUsageMonth {
  month: string;
  serviceSent: number;
  templateSent: number;
  warnedAt: Date | null;
  exceededAt: Date | null;
}

// ---------------------------------------------------------------- WhatsApp → web handoff, web conversations

export const HANDOFF_REASONS = [
  'quote',
  'purchase',
  'long_support',
  'voice_note',
  'other',
  'account',
  'web_resume',
] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];
/**
 * Reasons a WhatsApp agent may give. `account` is only used by links minted from "Mi cuenta" and
 * `web_resume` only by the public web resume endpoint (code, never an agent).
 */
export const WHATSAPP_HANDOFF_REASONS = ['quote', 'purchase', 'long_support', 'voice_note', 'other'] as const;

/**
 * Single-use link that moves a WhatsApp conversation (or a signed-in "Mi cuenta" customer) to the web
 * agent. Only sha256(token) is stored; the token itself exists only in the URL handed to the customer.
 */
export interface HandoffLink {
  id: string;
  tokenHash: string;
  leadId: string;
  /** The WhatsApp thread the customer came from; null for customer-scoped and web-resume links. */
  threadId: string | null;
  /** Customer-scoped link (opened from "Mi cuenta"): the agent's customer tools act on it only. */
  customerId?: string | null;
  reason: HandoffReason;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  consumedBy: string | null;
  revokedAt: Date | null;
}

/** Correlation id of a web-agent conversation (sent as X-Correlation-Id) → the lead it was about. */
export interface WebConversationLink {
  correlationId: string;
  leadId: string;
  handoffId: string | null;
  /** Set when the conversation was opened with a customer-scoped handoff (binds customer tools). */
  customerId?: string | null;
  firstSeenAt: Date;
}

export type WebChannel = 'web_voice' | 'web_chat';
export const CALL_SUCCESS_VALUES = ['success', 'failure', 'unknown'] as const;
export type CallSuccess = (typeof CALL_SUCCESS_VALUES)[number];

/**
 * Usage record of one finished web-agent conversation (from the post-call webhook). Deliberately no
 * transcript, audio or summary: the summary goes to the CRM only when a lead is linked.
 */
export interface WebConversationRecord {
  conversationId: string;
  channel: WebChannel;
  startedAt: Date;
  durationSecs: number;
  leadId: string | null;
  handoffId: string | null;
  /** HMAC of the opaque browser id (`ot_sid`); never the id itself. */
  subjectKey: string | null;
  callSuccessful: CallSuccess | null;
  recordedAt: Date;
}

/** Per La Paz day and channel: conversation count and total seconds. */
export interface WebUsageDay {
  day: string;
  channel: WebChannel;
  conversations: number;
  seconds: number;
}

/**
 * `channel_gateway` is NOT an LLM agent: it is the deterministic channel bridge (e.g. the WhatsApp or
 * web-chat webhook receiver) and the only identity whose inbound messages count as verified.
 */
export type AgentRole =
  | 'attention'
  | 'web_attention'
  | 'sales'
  | 'support'
  | 'marketing'
  | 'finance_supervisor'
  | 'ceo'
  | 'qa'
  | 'channel_gateway';
export const AGENT_ROLES: readonly AgentRole[] = [
  'attention',
  'web_attention',
  'sales',
  'support',
  'marketing',
  'finance_supervisor',
  'ceo',
  'qa',
  'channel_gateway',
];

/** Roles whose identity is a trusted, non-LLM channel bridge. */
export const TRUSTED_CHANNEL_ROLES: readonly AgentRole[] = ['channel_gateway'];

export interface AgentIdentity {
  agentId: string;
  role: AgentRole;
}

export interface AgentRecord extends AgentIdentity {
  name: string;
  tokenHash: string;
  active: boolean;
  createdAt: Date;
}

export interface AuditRecord {
  at: Date;
  agentId: string;
  role: string;
  tool: string;
  outcome: 'ok' | 'denied' | 'invalid' | 'error' | 'rate_limited';
  errorCode: string | null;
  correlationId: string;
  durationMs: number;
}
