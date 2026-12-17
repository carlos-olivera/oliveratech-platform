import type pg from 'pg';
import type { ConversationInsight, QuoteFactRow, UnansweredQuestion } from '../../domain/analytics.js';
import { DomainError } from '../../domain/errors.js';
import type { KbCandidate, KbChunk, KbDocument, KbSearchFilter } from '../../domain/kb/model.js';
import { GENESIS_HASH, ledgerEntryHash } from '../../domain/ledger.js';
import type {
  BoardTask,
  ChannelWorkItem,
  Charge,
  HandoffLink,
  Lead,
  LedgerEntry,
  LedgerEntryInput,
  Order,
  OrderNotice,
  OutboxMessage,
  PaymentEventRecord,
  Quote,
  SupportCase,
  WebConversationLink,
  WebConversationRecord,
  WhatsAppEventRecord,
  WhatsAppMessageRecord,
  WhatsAppUsageMonth,
} from '../../domain/model.js';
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
import type { RcLedgerEntry, RcOrderGate, RcReservation } from '../../domain/rc-balance.js';
import {
  type RcAdminAuditEntry,
  type RcFxRateRow,
  type RcLimitsRow,
  parseRateMicros6,
  rateToFixed6,
} from '../../domain/rc-limits.js';
import type { BillingIdentity, InvoiceJob, InvoiceSmokeJob } from '../../domain/invoicing.js';
import { normalizeMessageId, type InboundEmail } from '../../domain/inbound-email.js';
import type { WorkspaceSetup } from '../../domain/workspace-setup.js';
import type { InvoiceJobPatch, Repos, TransactionRunner } from '../../ports/repositories.js';
import type { OrderContact } from '../../domain/order-contact.js';
import type { OrderLookupCode } from '../../domain/order-lookup-code.js';
import type { ContactVerification } from '../../domain/contact-verification.js';
import type { DiscountCode, DiscountCodeEvent } from '../../domain/discount-code.js';
import type { Queryable } from './db.js';

/* eslint-disable @typescript-eslint/no-explicit-any -- row mappers convert untyped pg rows */
type Row = Record<string, any>;

const d = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
const dn = (v: unknown): Date | null => (v === null || v === undefined ? null : d(v));
const num = (v: unknown): number => Number(v);
const j = (v: unknown) => JSON.stringify(v);
/** pgvector returns NaN cosine distance for zero-norm vectors; never let NaN reach scoring. */
const finite = (n: number) => (Number.isFinite(n) ? n : 0);

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}

const toLead = (r: Row): Lead => ({
  id: r.id,
  displayName: r.display_name,
  contactChannel: r.contact_channel,
  contactHandle: r.contact_handle,
  stage: r.stage,
  locale: r.locale,
  createdAt: d(r.created_at),
  lastActivityAt: d(r.last_activity_at),
  erasedAt: dn(r.erased_at),
});

const toHandoff = (r: Row): HandoffLink => ({
  id: r.id,
  tokenHash: r.token_hash,
  leadId: r.lead_id,
  threadId: r.thread_id,
  reason: r.reason,
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  expiresAt: d(r.expires_at),
  consumedAt: dn(r.consumed_at),
  consumedBy: r.consumed_by,
  revokedAt: dn(r.revoked_at),
  customerId: r.customer_id ?? null,
});

const toWebLink = (r: Row): WebConversationLink => ({
  correlationId: r.correlation_id,
  leadId: r.lead_id,
  handoffId: r.handoff_id,
  customerId: r.customer_id ?? null,
  firstSeenAt: d(r.first_seen_at),
});

const toCustomer = (r: Row): Customer => ({
  id: r.id,
  legalName: r.legal_name,
  nit: r.nit,
  primaryDomain: r.primary_domain,
  leadId: r.lead_id,
  createdFromOrderId: r.created_from_order_id,
  status: r.status,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
  erasedAt: dn(r.erased_at),
});

const toContact = (r: Row): CustomerContact => ({
  id: r.id,
  customerId: r.customer_id,
  kind: r.kind,
  value: r.value,
  role: r.role,
  verifiedAt: dn(r.verified_at),
  createdAt: d(r.created_at),
  removedAt: dn(r.removed_at),
  source: r.source ?? null,
});

const toSubscription = (r: Row): Subscription => ({
  id: r.id,
  customerId: r.customer_id,
  domain: r.domain,
  productType: r.product_type,
  productSku: r.product_sku,
  seats: num(r.seats),
  termMonths: num(r.term_months),
  startsAt: d(r.starts_at),
  expiresAt: d(r.expires_at),
  vendorOrderRef: r.vendor_order_ref,
  autoRenew: false,
  status: r.status,
  createdFromOrderId: r.created_from_order_id,
  lastRenewalOrderId: r.last_renewal_order_id,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

/** `issued_on` is selected as text (`YYYY-MM-DD`): a pg `date` would be parsed at local midnight. */
const INVOICE_COLS = `id, customer_id, order_id, charge_id, kind, siat_number, cuf, issued_on::text AS issued_on, pdf_ref, legal_name, nit, created_by, created_at,
  status, provider, provider_ref, pdf_sha256, validated_at, voided_at, void_reason_code, void_case_id, job_id`;
const toInvoice = (r: Row): Invoice => ({
  id: r.id,
  customerId: r.customer_id,
  orderId: r.order_id,
  chargeId: r.charge_id,
  kind: r.kind,
  siatNumber: r.siat_number,
  cuf: r.cuf,
  issuedOn: String(r.issued_on),
  pdfRef: r.pdf_ref,
  legalName: r.legal_name,
  nit: r.nit,
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  status: r.status ?? null,
  provider: r.provider ?? null,
  providerRef: r.provider_ref ?? null,
  pdfSha256: r.pdf_sha256 ?? null,
  validatedAt: dn(r.validated_at),
  voidedAt: dn(r.voided_at),
  voidReasonCode:
    r.void_reason_code === null || r.void_reason_code === undefined ? null : num(r.void_reason_code),
  voidCaseId: r.void_case_id ?? null,
  jobId: r.job_id ?? null,
});

const toBilling = (r: Row): BillingIdentity => ({
  orderId: r.order_id,
  invoiceRequested: r.invoice_requested,
  documentType:
    r.document_type === null ? null : (num(r.document_type) as NonNullable<BillingIdentity['documentType']>),
  documentNumber: r.document_number,
  complement: r.complement,
  legalName: r.legal_name,
  invoiceEmail: r.invoice_email,
  nitVerification: r.nit_verification,
  exceptionCode: num(r.exception_code) as 0 | 1,
  exceptionApprovedBy: r.exception_approved_by,
  source: r.source,
  setBy: r.set_by,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toJob = (r: Row): InvoiceJob => ({
  id: r.id,
  chargeId: r.charge_id,
  orderId: r.order_id,
  seq: num(r.seq),
  idempotencyKey: r.idempotency_key,
  status: r.status,
  attempts: num(r.attempts),
  nextAttemptAt: d(r.next_attempt_at),
  lockedUntil: dn(r.locked_until),
  lockToken: r.lock_token,
  paidAt: d(r.paid_at),
  lastErrorCode: r.last_error_code,
  provider: r.provider,
  providerReference: r.provider_reference,
  requestMessageId: r.request_message_id,
  lastMessageId: r.last_message_id,
  requestEmailId: r.request_email_id,
  sentAt: dn(r.sent_at),
  sendOutcomeUnknownAt: dn(r.send_outcome_unknown_at),
  slaDueAt: dn(r.sla_due_at),
  resendCount: num(r.resend_count),
  addUsersQuantity:
    r.add_users_quantity === null || r.add_users_quantity === undefined ? null : num(r.add_users_quantity),
  needsReviewReason: r.needs_review_reason,
  invoiceNumber: r.invoice_number,
  pdfRef: r.pdf_ref,
  pdfSha256: r.pdf_sha256,
  pdfContentCheck: r.pdf_content_check,
  inboundEmailId: r.inbound_email_id,
  validatedAt: dn(r.validated_at),
  escalatedAt: dn(r.escalated_at),
  escalationReason: r.escalation_reason,
  emailQueuedAt: dn(r.email_queued_at),
  emailedAt: dn(r.emailed_at),
  emailAttempts: num(r.email_attempts),
  voidRequestedAt: dn(r.void_requested_at),
  voidMessageId: r.void_message_id,
  voidEmailId: r.void_email_id,
  voidedAt: dn(r.voided_at),
  voidReasonCode:
    r.void_reason_code === null || r.void_reason_code === undefined ? null : num(r.void_reason_code),
  voidCaseId: r.void_case_id,
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

/** camelCase patch keys → columns (whitelist: nothing else can be written through a patch). */
const JOB_COLUMNS: Record<keyof InvoiceJobPatch, string> = {
  status: 'status',
  attempts: 'attempts',
  nextAttemptAt: 'next_attempt_at',
  lockedUntil: 'locked_until',
  lockToken: 'lock_token',
  paidAt: 'paid_at',
  lastErrorCode: 'last_error_code',
  provider: 'provider',
  providerReference: 'provider_reference',
  requestMessageId: 'request_message_id',
  lastMessageId: 'last_message_id',
  requestEmailId: 'request_email_id',
  sentAt: 'sent_at',
  sendOutcomeUnknownAt: 'send_outcome_unknown_at',
  slaDueAt: 'sla_due_at',
  resendCount: 'resend_count',
  addUsersQuantity: 'add_users_quantity',
  needsReviewReason: 'needs_review_reason',
  invoiceNumber: 'invoice_number',
  pdfRef: 'pdf_ref',
  pdfSha256: 'pdf_sha256',
  pdfContentCheck: 'pdf_content_check',
  inboundEmailId: 'inbound_email_id',
  validatedAt: 'validated_at',
  escalatedAt: 'escalated_at',
  escalationReason: 'escalation_reason',
  emailQueuedAt: 'email_queued_at',
  emailedAt: 'emailed_at',
  emailAttempts: 'email_attempts',
  voidRequestedAt: 'void_requested_at',
  voidMessageId: 'void_message_id',
  voidEmailId: 'void_email_id',
  voidedAt: 'voided_at',
  voidReasonCode: 'void_reason_code',
  voidCaseId: 'void_case_id',
  updatedAt: 'updated_at',
};

const INVOICE_PATCH_COLUMNS: Record<string, string> = {
  siatNumber: 'siat_number',
  cuf: 'cuf',
  issuedOn: 'issued_on',
  pdfRef: 'pdf_ref',
  legalName: 'legal_name',
  nit: 'nit',
  status: 'status',
  provider: 'provider',
  providerRef: 'provider_ref',
  pdfSha256: 'pdf_sha256',
  validatedAt: 'validated_at',
  voidedAt: 'voided_at',
  voidReasonCode: 'void_reason_code',
  voidCaseId: 'void_case_id',
  jobId: 'job_id',
};

/** `SET a = $2, b = $3 …` from a whitelisted patch; values follow `offset`. */
function setClause(patch: Record<string, unknown>, columns: Record<string, string>, offset: number) {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const col = columns[k];
    if (!col) throw new Error(`unknown patch field ${k}`);
    values.push(v);
    sets.push(`${col} = $${offset + values.length}${col === 'issued_on' ? '::date' : ''}`);
  }
  return { sets, values };
}

/** Claimable at $2 (= now): the same predicate as the memory adapter. */
const JOB_CLAIMABLE_SQL = `escalated_at IS NULL AND (
  (status IN ('queued','failed_retryable') AND next_attempt_at <= $2)
  OR (status = 'sending' AND (locked_until IS NULL OR locked_until < $2)))`;

/** Same predicate as the memory adapter (pending with a back-off in locked_until, or an expired lease). */
const INBOUND_CLAIMABLE_SQL = `((status = 'pending' AND (locked_until IS NULL OR locked_until <= $2))
  OR (status = 'processing' AND (locked_until IS NULL OR locked_until < $2)))`;

const toInbound = (r: Row): InboundEmail => ({
  id: r.id,
  providerEmailId: r.provider_email_id,
  svixId: r.svix_id,
  receivedAt: d(r.received_at),
  fromAddress: r.from_address,
  fromHash: r.from_hash,
  subject: r.subject,
  status: r.status,
  reason: r.reason,
  matchedJobId: r.matched_job_id,
  smokeJobId: r.smoke_job_id ?? null,
  attachmentSha256: r.attachment_sha256,
  fiscalDocumentRef: r.fiscal_document_ref,
  attempts: num(r.attempts),
  lockedUntil: dn(r.locked_until),
  processedAt: dn(r.processed_at),
});

const INBOUND_COLUMNS: Record<string, string> = {
  fromAddress: 'from_address',
  fromHash: 'from_hash',
  subject: 'subject',
  status: 'status',
  reason: 'reason',
  matchedJobId: 'matched_job_id',
  smokeJobId: 'smoke_job_id',
  attachmentSha256: 'attachment_sha256',
  fiscalDocumentRef: 'fiscal_document_ref',
  attempts: 'attempts',
  lockedUntil: 'locked_until',
  processedAt: 'processed_at',
};

const toSmokeJob = (r: Row): InvoiceSmokeJob => ({
  id: r.id,
  providerReference: r.provider_reference,
  idempotencyKey: r.idempotency_key,
  requestMessageId: r.request_message_id,
  requestEmailId: r.request_email_id,
  status: r.status,
  lastErrorCode: r.last_error_code,
  deliveryEmail: r.delivery_email,
  sentAt: dn(r.sent_at),
  matchMethod: r.match_method,
  needsReviewReason: r.needs_review_reason,
  pdfRef: r.pdf_ref,
  pdfSha256: r.pdf_sha256,
  inboundEmailId: r.inbound_email_id,
  validatedAt: dn(r.validated_at),
  deliveryStatus: r.delivery_status,
  deliveryEmailId: r.delivery_email_id,
  deliveredAt: dn(r.delivered_at),
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const SMOKE_COLUMNS: Record<string, string> = {
  requestMessageId: 'request_message_id',
  requestEmailId: 'request_email_id',
  status: 'status',
  lastErrorCode: 'last_error_code',
  deliveryEmail: 'delivery_email',
  sentAt: 'sent_at',
  matchMethod: 'match_method',
  needsReviewReason: 'needs_review_reason',
  pdfRef: 'pdf_ref',
  pdfSha256: 'pdf_sha256',
  inboundEmailId: 'inbound_email_id',
  validatedAt: 'validated_at',
  deliveryStatus: 'delivery_status',
  deliveryEmailId: 'delivery_email_id',
  deliveredAt: 'delivered_at',
  updatedAt: 'updated_at',
};

const toOrderLink = (r: Row): CustomerOrderLink => ({
  orderId: r.order_id,
  customerId: r.customer_id,
  subscriptionId: r.subscription_id,
  effect: r.effect,
  appliedAt: d(r.applied_at),
});

const toOtp = (r: Row): OtpChallenge => ({
  id: r.id,
  emailHash: r.email_hash,
  codeHash: r.code_hash,
  ipHash: r.ip_hash,
  createdAt: d(r.created_at),
  expiresAt: d(r.expires_at),
  attempts: num(r.attempts),
  maxAttempts: num(r.max_attempts),
  consumedAt: dn(r.consumed_at),
  invalidatedAt: dn(r.invalidated_at),
});

const toSession = (r: Row): CustomerSession => ({
  id: r.id,
  tokenHash: r.token_hash,
  customerId: r.customer_id,
  contactId: r.contact_id,
  method: r.method,
  googleHd: r.google_hd,
  createdAt: d(r.created_at),
  lastSeenAt: d(r.last_seen_at),
  expiresAt: d(r.expires_at),
  revokedAt: dn(r.revoked_at),
  revokedReason: r.revoked_reason,
});

const toOrderNotice = (r: Row): OrderNotice => ({
  id: r.id,
  orderId: r.order_id,
  kind: r.kind,
  status: r.status,
  attempts: num(r.attempts),
  nextAttemptAt: d(r.next_attempt_at),
  lockedUntil: dn(r.locked_until),
  lockToken: r.lock_token,
  emailOutcome: r.email_outcome,
  whatsappOutcome: r.whatsapp_outcome,
  lastErrorCode: r.last_error_code,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
  completedAt: dn(r.completed_at),
});

const NOTICE_COLUMNS: Record<string, string> = {
  status: 'status',
  nextAttemptAt: 'next_attempt_at',
  lockedUntil: 'locked_until',
  lockToken: 'lock_token',
  emailOutcome: 'email_outcome',
  whatsappOutcome: 'whatsapp_outcome',
  lastErrorCode: 'last_error_code',
  updatedAt: 'updated_at',
  completedAt: 'completed_at',
};

/** Same predicate as the memory adapter: pending and due, or processing with an expired lease. */
const NOTICE_CLAIMABLE_SQL = `((status = 'pending' AND next_attempt_at <= $2)
  OR (status = 'processing' AND (locked_until IS NULL OR locked_until < $2)))`;

const toOrderContact = (r: Row): OrderContact => ({
  orderId: r.order_id,
  email: r.email,
  phone: r.phone,
  phoneSource: r.phone_source,
  confirmedAt: d(r.confirmed_at),
  emailVerifiedAt: dn(r.email_verified_at),
  phoneVerifiedAt: dn(r.phone_verified_at),
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toContactVerification = (r: Row): ContactVerification => ({
  id: r.id,
  leadId: r.lead_id,
  conversationKeyHash: r.conversation_key_hash,
  channel: r.channel,
  valueHash: r.value_hash,
  codeHash: r.code_hash,
  createdAt: d(r.created_at),
  expiresAt: d(r.expires_at),
  attempts: Number(r.attempts),
  maxAttempts: Number(r.max_attempts),
  verifiedAt: dn(r.verified_at),
  verifiedUntil: dn(r.verified_until),
  invalidatedAt: dn(r.invalidated_at),
});

const toWorkspaceSetup = (r: Row): WorkspaceSetup => ({
  orderId: r.order_id,
  rcOrderId: r.rc_order_id,
  status: r.status,
  attempts: num(r.attempts),
  noticeAttempts: num(r.notice_attempts),
  nextAttemptAt: dn(r.next_attempt_at),
  lockedUntil: dn(r.locked_until),
  lockToken: r.lock_token,
  lastErrorCode: r.last_error_code,
  providerCurrentStatus: r.provider_currentstatus,
  providerOrderStatus: r.provider_orderstatus,
  adminCreatedAt: dn(r.admin_created_at),
  noticeSentAt: dn(r.notice_sent_at),
  reminder24hSentAt: dn(r.reminder_24h_sent_at),
  reminder72hSentAt: dn(r.reminder_72h_sent_at),
  escalatedAt: dn(r.escalated_at),
  dnsTxtFoundAt: dn(r.dns_txt_found_at),
  dnsMxFoundAt: dn(r.dns_mx_found_at),
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toLookupCode = (r: Row): OrderLookupCode => ({
  id: r.id,
  orderId: r.order_id,
  conversationKeyHash: r.conversation_key_hash,
  codeHash: r.code_hash,
  expiresAt: d(r.expires_at),
  attempts: Number(r.attempts),
  consumedAt: dn(r.consumed_at),
  createdAt: d(r.created_at),
});

/** Every writable column of `workspace_setups` (camelCase field → column). */
const SETUP_COLUMNS: Record<string, string> = {
  status: 'status',
  attempts: 'attempts',
  noticeAttempts: 'notice_attempts',
  nextAttemptAt: 'next_attempt_at',
  lockedUntil: 'locked_until',
  lockToken: 'lock_token',
  lastErrorCode: 'last_error_code',
  providerCurrentStatus: 'provider_currentstatus',
  providerOrderStatus: 'provider_orderstatus',
  adminCreatedAt: 'admin_created_at',
  noticeSentAt: 'notice_sent_at',
  reminder24hSentAt: 'reminder_24h_sent_at',
  reminder72hSentAt: 'reminder_72h_sent_at',
  escalatedAt: 'escalated_at',
  dnsTxtFoundAt: 'dns_txt_found_at',
  dnsMxFoundAt: 'dns_mx_found_at',
  updatedAt: 'updated_at',
};

/** Same predicate as the memory adapter: admin call or notice to do, due, no live lease. */
const SETUP_CLAIMABLE_SQL = `(status IN ('admin_pending','admin_created')
  AND (next_attempt_at IS NULL OR next_attempt_at <= $2)
  AND (locked_until IS NULL OR locked_until < $2))`;

const toReminder = (r: Row): RenewalReminder => ({
  id: r.id,
  subscriptionId: r.subscription_id,
  cycleExpiresAt: d(r.cycle_expires_at),
  milestoneDays: num(r.milestone_days) as RenewalReminder['milestoneDays'],
  channel: r.channel,
  contactId: r.contact_id,
  outboxId: r.outbox_id,
  status: r.status,
  reason: r.reason,
  createdAt: d(r.created_at),
});

const toWebConversation = (r: Row): WebConversationRecord => ({
  conversationId: r.conversation_id,
  channel: r.channel,
  startedAt: d(r.started_at),
  durationSecs: num(r.duration_secs),
  leadId: r.lead_id,
  handoffId: r.handoff_id,
  subjectKey: r.subject_key,
  callSuccessful: r.call_successful,
  recordedAt: d(r.recorded_at),
});

/** La Paz calendar day of a timestamptz (fixed UTC−4, same rule as domain/time.ts). */
const toGate = (r: Row): RcOrderGate => ({
  orderId: r.order_id,
  mode: r.mode,
  currency: r.currency,
  costMinor: num(r.cost_minor),
  requiredMinor: num(r.required_minor),
  costSource: r.cost_source,
  eta: r.eta,
  noticeAcceptedAt: dn(r.notice_accepted_at),
  paidAt: dn(r.paid_at),
  slaDueAt: dn(r.sla_due_at),
  awaitingSince: dn(r.awaiting_since),
  slaBreachedAt: dn(r.sla_breached_at),
  activatedAt: dn(r.activated_at),
  releasedAt: dn(r.released_at),
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toReservation = (r: Row): RcReservation => ({
  id: r.id,
  orderId: r.order_id,
  amountMinor: num(r.amount_minor),
  status: r.status,
  expiresAt: dn(r.expires_at),
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const nn = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const toRcLedger = (r: Row): RcLedgerEntry => ({
  id: r.id,
  orderId: r.order_id,
  kind: r.kind,
  currency: r.currency,
  amountMinor: num(r.amount_minor),
  rcOrderId: r.rc_order_id,
  balanceBeforeMinor: nn(r.balance_before_minor),
  balanceAfterMinor: nn(r.balance_after_minor),
  detail: r.detail,
  createdBy: r.created_by,
  createdAt: d(r.created_at),
});

/** Gate columns that `updateGate` may set (allow-list; keys are never taken from input). */
const GATE_PATCH_COLUMNS: Record<string, string> = {
  noticeAcceptedAt: 'notice_accepted_at',
  paidAt: 'paid_at',
  slaDueAt: 'sla_due_at',
  awaitingSince: 'awaiting_since',
  activatedAt: 'activated_at',
  releasedAt: 'released_at',
  updatedAt: 'updated_at',
};
/**
 * SQL predicate on `rc_reservations r`: the reservation's gate is in currency `param` (a reservation has its
 * gate's currency); one whose gate is missing still counts (conservative).
 */
const RESERVATION_IN_CURRENCY = (param: string) =>
  `NOT EXISTS (SELECT 1 FROM rc_order_gates g WHERE g.order_id = r.order_id AND g.currency <> ${param}::text)`;

const RESERVATION_PATCH_COLUMNS: Record<string, string> = {
  status: 'status',
  expiresAt: 'expires_at',
  amountMinor: 'amount_minor',
  updatedAt: 'updated_at',
};

const toLimits = (r: Row): RcLimitsRow => ({
  maxOrderUsdMinor: num(r.max_order_usd_minor),
  maxDayUsdMinor: num(r.max_day_usd_minor),
  effectiveUntil: dn(r.effective_until),
  previousOrderUsdMinor: nn(r.previous_order_usd_minor),
  previousDayUsdMinor: nn(r.previous_day_usd_minor),
  updatedAt: d(r.updated_at),
  auditId: r.audit_id,
});

const toFxRate = (r: Row): RcFxRateRow => {
  const micros = parseRateMicros6(String(r.rate));
  if (micros === null) throw new Error('rc_fx_rate.rate is not a positive 6-decimal number');
  return {
    pair: r.pair,
    rateMicros: micros,
    sourceUrl: r.source_url,
    rateDate: r.rate_date_text,
    updatedAt: d(r.updated_at),
    auditId: r.audit_id,
  };
};

const toAdminAudit = (r: Row): RcAdminAuditEntry => ({
  id: r.id,
  requestId: r.request_id,
  kind: r.kind,
  oldValue: r.old_value,
  newValue: r.new_value,
  forced: r.forced,
  effectiveUntil: dn(r.effective_until),
  requestedBy: r.requested_by,
  reason: r.reason,
  actor: r.actor,
  requestHash: r.request_hash,
  createdAt: d(r.created_at),
});

/**
 * `SET a = $2, b = $3` for an allow-listed reseller provider patch (unknown keys skipped); params start after
 * `offset`.
 */
function rcSetClause(patch: Record<string, unknown>, columns: Record<string, string>, offset: number) {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const col = columns[k];
    if (!col || v === undefined) continue;
    params.push(v);
    sets.push(`${col} = $${offset + params.length}`);
  }
  return { sql: sets.join(', '), params };
}

const LA_PAZ_DAY_SQL = (col: string) => `to_char(timezone('America/La_Paz', ${col}), 'YYYY-MM-DD')`;

function reviveConfirmation(v: any): Order['confirmation'] {
  return v ? { ...v, confirmedAt: d(v.confirmedAt) } : null;
}
function reviveProvisioning(v: any): Order['provisioningResult'] {
  return v ? { ...v, at: d(v.at) } : null;
}

const toOrder = (r: Row): Order => ({
  id: r.id,
  leadId: r.lead_id,
  productType: r.product_type,
  sku: r.sku,
  operation: r.operation,
  quantity: r.quantity,
  termMonths: r.term_months,
  facts: r.facts,
  state: r.state,
  holdReason: r.hold_reason,
  currentQuoteId: r.current_quote_id,
  acceptedPolicies: r.accepted_policies,
  acceptedAt: dn(r.accepted_at),
  confirmation: reviveConfirmation(r.confirmation),
  provisioningResult: reviveProvisioning(r.provisioning_result),
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toQuote = (r: Row): Quote => ({
  id: r.id,
  orderId: r.order_id,
  productType: r.product_type,
  sku: r.sku,
  quantity: r.quantity,
  termMonths: r.term_months,
  billableUnits: r.billable_units,
  listUnitPriceMinor: num(r.list_unit_price_minor),
  listCurrency: r.list_currency,
  fx: r.fx,
  amountMinor: num(r.amount_minor),
  currency: r.currency,
  priceTableVersion: r.price_table_version,
  policyRefs: r.policy_refs,
  validUntil: d(r.valid_until),
  createdAt: d(r.created_at),
  discountCodeId: r.discount_code_id ?? null,
  originalAmountMinor:
    r.original_amount_minor === null || r.original_amount_minor === undefined
      ? null
      : num(r.original_amount_minor),
  discountStepDoneAt: r.discount_step_done_at ? d(r.discount_step_done_at) : null,
});

const toDiscountCode = (r: Row): DiscountCode => ({
  id: r.id,
  code: r.code,
  productType: r.product_type,
  planSku: r.plan_sku,
  termMonths: num(r.term_months),
  seats: num(r.seats),
  finalAmountMinor: num(r.final_amount_minor),
  currency: r.currency,
  status: r.status,
  reservedOrderId: r.reserved_order_id,
  reservedQuoteId: r.reserved_quote_id,
  reservedAt: dn(r.reserved_at),
  usedOrderId: r.used_order_id,
  usedAt: dn(r.used_at),
  disabledAt: dn(r.disabled_at),
  note: r.note,
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toDiscountEvent = (r: Row): DiscountCodeEvent => ({
  id: r.id,
  codeId: r.code_id,
  kind: r.kind,
  orderId: r.order_id,
  leadId: r.lead_id,
  conversationKeyHash: r.conversation_key_hash,
  reason: r.reason,
  actor: r.actor,
  at: d(r.at),
});

const toCharge = (r: Row): Charge => ({
  id: r.id,
  quoteId: r.quote_id,
  orderId: r.order_id,
  provider: r.provider,
  idempotencyKey: r.idempotency_key,
  amountMinor: num(r.amount_minor),
  currency: r.currency,
  status: r.status,
  providerChargeId: r.provider_charge_id,
  providerReference: r.provider_reference,
  expiresAt: dn(r.expires_at),
  qr: r.qr,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toLedger = (r: Row): LedgerEntry => ({
  id: r.id,
  seq: num(r.seq),
  at: d(r.at),
  kind: r.kind,
  orderId: r.order_id,
  amountMinor: num(r.amount_minor),
  currency: r.currency,
  refs: r.refs,
  reversesEntryId: r.reverses_entry_id,
  memo: r.memo,
  createdBy: r.created_by,
  prevHash: r.prev_hash,
  entryHash: r.entry_hash,
});

const toTask = (r: Row): BoardTask => ({
  id: r.id,
  kind: r.kind,
  reason: r.reason,
  orderId: r.order_id,
  leadId: r.lead_id,
  refs: r.refs,
  status: r.status,
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  resolvedAt: dn(r.resolved_at),
  resolvedBy: r.resolved_by,
});

const toWaEvent = (r: Row): WhatsAppEventRecord => ({
  id: r.id,
  eventKey: r.event_key,
  data: r.data,
  receivedAt: d(r.received_at),
  status: r.status,
  attempts: r.attempts,
  outcome: r.outcome,
  processedAt: dn(r.processed_at),
});

const toWaMessage = (r: Row): WhatsAppMessageRecord => ({
  id: r.id,
  wamid: r.wamid,
  direction: r.direction,
  leadId: r.lead_id,
  threadId: r.thread_id,
  outboxId: r.outbox_id,
  msgType: r.msg_type,
  templateName: r.template_name,
  purpose: r.purpose,
  status: r.status,
  statusAt: d(r.status_at),
  errorCode: r.error_code,
  errorTitle: r.error_title,
  pricingCategory: r.pricing_category,
  billable: r.billable,
  at: d(r.at),
  createdAt: d(r.created_at),
});

const toWorkItem = (r: Row): ChannelWorkItem => ({
  id: r.id,
  channel: r.channel,
  leadId: r.lead_id,
  threadId: r.thread_id,
  status: r.status,
  pendingCount: r.pending_count,
  lastMessageType: r.last_message_type,
  lastInboundAt: d(r.last_inbound_at),
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
  handledAt: dn(r.handled_at),
  handledBy: r.handled_by,
  note: r.note,
});

const toUsage = (r: Row): WhatsAppUsageMonth => ({
  month: r.month,
  serviceSent: r.service_sent,
  templateSent: r.template_sent,
  warnedAt: dn(r.warned_at),
  exceededAt: dn(r.exceeded_at),
});

const toCase = (r: Row): SupportCase => ({
  id: r.id,
  leadId: r.lead_id,
  orderId: r.order_id,
  category: r.category,
  status: r.status,
  summary: r.summary,
  involvesMoneyOrLegal: r.involves_money_or_legal,
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  updatedAt: d(r.updated_at),
});

const toOutbox = (r: Row): OutboxMessage => ({
  id: r.id,
  leadId: r.lead_id,
  threadId: r.thread_id,
  channel: r.channel,
  kind: r.kind,
  templateId: r.template_id,
  orderId: r.order_id,
  body: r.body,
  band: r.band,
  reasons: r.reasons,
  status: r.status,
  createdBy: r.created_by,
  createdAt: d(r.created_at),
  decidedBy: r.decided_by,
  decidedAt: dn(r.decided_at),
  contactId: r.contact_id ?? null,
  subscriptionId: r.subscription_id ?? null,
  invoiceJobId: r.invoice_job_id ?? null,
});

const toEvent = (r: Row): PaymentEventRecord => ({
  id: r.id,
  provider: r.provider,
  eventId: r.event_id,
  eventType: r.event_type,
  data: r.data,
  signedAt: d(r.signed_at),
  receivedAt: d(r.received_at),
  status: r.status,
  outcome: r.outcome,
  processedAt: dn(r.processed_at),
});

const toKbDoc = (r: Row): KbDocument => ({
  id: r.id,
  docId: r.doc_id,
  version: r.version,
  kind: r.kind,
  title: r.title,
  locale: r.locale,
  productType: r.product_type,
  policyKey: r.policy_key,
  sourceRef: r.source_ref,
  facts: r.facts,
  content: r.content,
  status: r.status,
  validFrom: d(r.valid_from),
  validTo: dn(r.valid_to),
  publishedBy: r.published_by,
  contentHash: r.content_hash,
  embeddingModel: r.embedding_model,
  syncSource: r.sync_source,
  createdAt: d(r.created_at),
});

const toInsight = (r: Row): ConversationInsight => ({
  id: r.id,
  threadId: r.thread_id,
  leadId: r.lead_id,
  channel: r.channel,
  locale: r.locale,
  intent: r.intent,
  outcome: r.outcome,
  kbGap: r.kb_gap,
  recordedBy: r.recorded_by,
  recordedAt: d(r.recorded_at),
  recordedDay: r.recorded_day_text,
});

const toQuestion = (r: Row): UnansweredQuestion => ({
  id: r.id,
  questionHash: r.question_hash,
  question: r.question,
  locale: r.locale,
  channel: r.channel,
  intent: r.intent,
  status: r.status,
  occurrences: num(r.occurrences),
  firstSeenAt: d(r.first_seen_at),
  lastSeenAt: d(r.last_seen_at),
  bestScore: r.best_score === null ? null : num(r.best_score),
  resolvedBy: r.resolved_by,
  resolvedAt: dn(r.resolved_at),
});

const toQuoteFact = (r: Row): QuoteFactRow => ({
  quoteId: r.quote_id,
  orderId: r.order_id,
  leadId: r.lead_id,
  productType: r.product_type,
  sku: r.sku,
  quantity: r.quantity,
  amountMinor: num(r.amount_minor),
  currency: r.currency,
  quoteCreatedAt: d(r.quote_created_at),
  validUntil: d(r.valid_until),
  orderState: r.order_state,
  termsAccepted: r.terms_accepted,
  leadStage: r.lead_stage,
  channel: r.channel,
  chargeId: r.charge_id,
  chargeProvider: r.charge_provider,
  chargeStatus: r.charge_status,
  chargeExpiresAt: dn(r.charge_expires_at),
  chargeUpdatedAt: dn(r.charge_updated_at),
});

/** Read model shared by every analytics query (same join as the in-memory adapter). */
const QUOTE_FACTS_SQL = `SELECT q.id AS quote_id, q.order_id, o.lead_id, q.product_type, q.sku, q.quantity, q.amount_minor,
    q.currency, q.created_at AS quote_created_at, q.valid_until, o.state AS order_state,
    (o.accepted_at IS NOT NULL) AS terms_accepted, l.stage AS lead_stage, l.contact_channel AS channel,
    c.id AS charge_id, c.provider AS charge_provider, c.status AS charge_status, c.expires_at AS charge_expires_at,
    c.updated_at AS charge_updated_at
  FROM quotes q
  JOIN orders o ON o.id = q.order_id
  JOIN leads l ON l.id = o.lead_id
  LEFT JOIN charges c ON c.quote_id = q.id`;

/** SQL twin of `isAbandonedQuote` / `abandonmentStage` (domain/analytics.ts); `$2` is "now". */
const ABANDONED_QUOTE_SQL = `q.valid_until < $2 AND o.state IN ('quoted','charge_issued','expired')
  AND (c.status IS NULL OR c.status <> 'paid')`;
const STAGE_SQL = `(CASE WHEN c.status IN ('qr_issued','expired') THEN 'qr_issued' ELSE 'quoted_only' END)`;
/** SQL twin of `isAbandonedCharge`. */
const ABANDONED_CHARGE_SQL = `c.status IN ('qr_issued','expired') AND c.expires_at IS NOT NULL AND c.expires_at < $2
  AND o.state IN ('charge_issued','expired')`;

/** Builds a sanitized OR-tsquery from free text (letters/digits only → safe for to_tsquery). */
export function toOrTsQuery(text: string): string | null {
  const toks = [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length > 2),
    ),
  ].slice(0, 16);
  return toks.length ? toks.join(' | ') : null;
}

const vecLiteral = (v: number[]) => `[${v.map((x) => (Number.isFinite(x) ? x.toFixed(7) : '0')).join(',')}]`;

const KB_VALID_SQL = `d.status <> 'draft' AND d.valid_from <= $1 AND (d.valid_to IS NULL OR d.valid_to > $1)
  AND ($2::text IS NULL OR d.product_type IS NULL OR d.product_type = $2)
  AND ($3::text IS NULL OR d.locale = $3)`;

/**
 * Postgres repositories bound to a Queryable (pool or a transaction client). `inTx` tells the
 * ledger whether it must open its own transaction for the serialized append.
 */
export function createPgRepos(db: Queryable, opts: { pool: pg.Pool; inTx: boolean }): Repos {
  // Unique violations surface as a safe `conflict` (constraint name only, no row data) instead of an
  // opaque internal error.
  const q = async <T extends Row = Row>(sql: string, params: unknown[] = []) => {
    try {
      return await db.query<T>(sql, params);
    } catch (e) {
      if (isUniqueViolation(e)) {
        const constraint = (e as { constraint?: string }).constraint ?? 'unique';
        throw new DomainError('conflict', `Duplicate record (${constraint})`);
      }
      throw e;
    }
  };
  const one = async <T>(sql: string, params: unknown[], map: (r: Row) => T): Promise<T | null> => {
    const r = await q(sql, params);
    return r.rows[0] ? map(r.rows[0]) : null;
  };
  const many = async <T>(sql: string, params: unknown[], map: (r: Row) => T): Promise<T[]> =>
    (await q(sql, params)).rows.map(map);

  async function appendLedger(client: Queryable, e: LedgerEntryInput, at: Date): Promise<LedgerEntry> {
    if (!Number.isSafeInteger(e.amountMinor))
      throw new DomainError('invalid_input', 'Ledger amount must be integer');
    // Serialize appends so seq and the hash chain are gap-free and linear.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('ledger_entries'))`);
    const prev = (await client.query('SELECT seq, entry_hash FROM ledger_entries ORDER BY seq DESC LIMIT 1'))
      .rows[0];
    const seq = prev ? Number(prev.seq) + 1 : 1;
    const prevHash: string = prev?.entry_hash ?? GENESIS_HASH;
    const entryHash = ledgerEntryHash(prevHash, seq, at, e);
    const id = `led_${String(seq).padStart(8, '0')}`;
    try {
      const r = await client.query(
        `INSERT INTO ledger_entries (id, seq, at, kind, order_id, amount_minor, currency, refs, reverses_entry_id, memo, created_by, prev_hash, entry_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          id,
          seq,
          at,
          e.kind,
          e.orderId,
          e.amountMinor,
          e.currency,
          j(e.refs),
          e.reversesEntryId,
          e.memo,
          e.createdBy,
          prevHash,
          entryHash,
        ],
      );
      return toLedger(r.rows[0] as Row);
    } catch (err) {
      if (isUniqueViolation(err)) throw new DomainError('conflict', 'Ledger entry already recorded');
      throw err;
    }
  }

  const ledger = {
    async append(e: LedgerEntryInput, at: Date) {
      if (opts.inTx) return appendLedger(db, e, at);
      const client = await opts.pool.connect();
      try {
        await client.query('BEGIN');
        const r = await appendLedger(client, e, at);
        await client.query('COMMIT');
        return r;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };

  const ledgerReader: Repos['ledgerReader'] = {
    get: (id) => one('SELECT * FROM ledger_entries WHERE id = $1', [id], toLedger),
    findPaymentForCharge: (p, c) =>
      one(
        `SELECT * FROM ledger_entries WHERE kind = 'payment_received' AND refs->>'paymentProvider' = $1 AND refs->>'chargeId' = $2`,
        [p, c],
        toLedger,
      ),
    findExtraPayment: (p, c, ref) =>
      one(
        `SELECT * FROM ledger_entries WHERE kind = 'extra_payment_received' AND refs->>'paymentProvider' = $1
           AND refs->>'chargeId' = $2 AND refs->>'paymentRef' = $3`,
        [p, c, ref],
        toLedger,
      ),
    listPaymentsForOrder: (orderId) =>
      many(
        `SELECT * FROM ledger_entries WHERE kind = 'payment_received' AND order_id = $1 ORDER BY seq`,
        [orderId],
        toLedger,
      ),
    findSettlement: (p, id) =>
      one(
        `SELECT * FROM ledger_entries WHERE kind = 'settlement_reported' AND refs->>'paymentProvider' = $1 AND refs->>'dispersionId' = $2`,
        [p, id],
        toLedger,
      ),
    findReversalOf: (id) => one('SELECT * FROM ledger_entries WHERE reverses_entry_id = $1', [id], toLedger),
    list: (o) =>
      many(
        'SELECT * FROM ledger_entries WHERE ($1::timestamptz IS NULL OR at >= $1) AND ($2::timestamptz IS NULL OR at < $2) ORDER BY seq LIMIT $3',
        [o.from ?? null, o.to ?? null, o.limit ?? 1000],
        toLedger,
      ),
    async summarize(o) {
      const r = await q(
        `SELECT kind, currency, COUNT(*) AS n, COALESCE(SUM(amount_minor), 0) AS s FROM ledger_entries
         WHERE ($1::timestamptz IS NULL OR at >= $1) AND ($2::timestamptz IS NULL OR at < $2)
         GROUP BY kind, currency ORDER BY kind, currency`,
        [o.from ?? null, o.to ?? null],
      );
      return r.rows.map((x) => ({ kind: x.kind, currency: x.currency, count: num(x.n), sumMinor: num(x.s) }));
    },
    listRecentByKind: (kind, limit) =>
      many(
        'SELECT * FROM ledger_entries WHERE kind = $1 ORDER BY seq DESC LIMIT $2',
        [kind, limit],
        toLedger,
      ),
    async reconciliationTotals(provider, currency) {
      const r = (
        await q(
          `SELECT
             COALESCE(SUM(amount_minor) FILTER (WHERE kind IN ('payment_received','extra_payment_received')), 0) AS pg,
             COUNT(*) FILTER (WHERE kind IN ('payment_received','extra_payment_received')) AS pc,
             COALESCE(SUM((refs->>'grossMinor')::bigint) FILTER (WHERE kind = 'settlement_reported'), 0) AS sg,
             COALESCE(SUM((refs->>'count')::bigint) FILTER (WHERE kind = 'settlement_reported'), 0) AS sc
           FROM ledger_entries l
           WHERE refs->>'paymentProvider' = $1 AND currency = $2
             AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses_entry_id = l.id)`,
          [provider, currency],
        )
      ).rows[0] as Row;
      return {
        paymentsGrossMinor: num(r.pg),
        paymentsCount: num(r.pc),
        settledGrossMinor: num(r.sg),
        settledCount: num(r.sc),
      };
    },
  };

  const kb: Repos['kb'] = {
    getActive: (docId) =>
      one(`SELECT * FROM kb_documents WHERE doc_id = $1 AND status = 'active'`, [docId], toKbDoc),
    async maxVersion(docId) {
      const r = await q('SELECT COALESCE(MAX(version), 0) AS v FROM kb_documents WHERE doc_id = $1', [docId]);
      return num(r.rows[0]?.v ?? 0);
    },
    async publish(doc: KbDocument, chunks: KbChunk[]) {
      const run = async (c: Queryable) => {
        await c.query(
          `UPDATE kb_documents SET status = 'retired', valid_to = GREATEST(valid_from, $2) WHERE doc_id = $1 AND status = 'active'`,
          [doc.docId, doc.validFrom],
        );
        await c.query(
          `INSERT INTO kb_documents (id, doc_id, version, kind, title, locale, product_type, policy_key, source_ref, facts, content, status,
             valid_from, valid_to, published_by, content_hash, embedding_model, sync_source, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [
            doc.id,
            doc.docId,
            doc.version,
            doc.kind,
            doc.title,
            doc.locale,
            doc.productType,
            doc.policyKey,
            doc.sourceRef,
            j(doc.facts),
            doc.content,
            doc.status,
            doc.validFrom,
            doc.validTo,
            doc.publishedBy,
            doc.contentHash,
            doc.embeddingModel,
            doc.syncSource,
            doc.createdAt,
          ],
        );
        for (const ch of chunks) {
          await c.query(
            'INSERT INTO kb_chunks (id, document_id, chunk_index, text, embedding, embedding_model) VALUES ($1,$2,$3,$4,$5::public.vector,$6)',
            [ch.id, ch.documentId, ch.chunkIndex, ch.text, vecLiteral(ch.embedding), ch.embeddingModel],
          );
        }
      };
      if (opts.inTx) return run(db);
      const client = await opts.pool.connect();
      try {
        await client.query('BEGIN');
        await run(client);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
    async retire(docId, at) {
      await q(
        `UPDATE kb_documents SET status = 'retired', valid_to = GREATEST(valid_from, $2) WHERE doc_id = $1 AND status = 'active'`,
        [docId, at],
      );
    },
    listActive: (f) =>
      many(
        `SELECT * FROM kb_documents WHERE status = 'active' AND ($1::text IS NULL OR sync_source = $1)`,
        [f?.syncSource ?? null],
        toKbDoc,
      ),
    findValid: (f) =>
      many(
        `SELECT d.* FROM kb_documents d WHERE ${KB_VALID_SQL}
           AND ($4::text IS NULL OR d.doc_id = $4) AND ($5::text IS NULL OR d.policy_key = $5) AND ($6::text IS NULL OR d.kind = $6)
         ORDER BY d.doc_id, d.version DESC`,
        [f.asOf, f.productType, f.locale, f.docId ?? null, f.policyKey ?? null, f.kind ?? null],
        toKbDoc,
      ),
    async search(embedding: number[], text: string, f: KbSearchFilter, k: number): Promise<KbCandidate[]> {
      const tsq = toOrTsQuery(text);
      const r = await q(
        `WITH valid AS (SELECT d.* FROM kb_documents d WHERE ${KB_VALID_SQL}),
         vec AS (SELECT c.id FROM kb_chunks c JOIN valid v ON v.id = c.document_id ORDER BY c.embedding <=> $4::public.vector LIMIT $6),
         txt AS (SELECT c.id FROM kb_chunks c JOIN valid v ON v.id = c.document_id
                 WHERE $5::text IS NOT NULL AND c.tsv @@ to_tsquery('simple', $5)
                 ORDER BY ts_rank(c.tsv, to_tsquery('simple', $5)) DESC LIMIT $6)
         SELECT c.id AS chunk_id, c.document_id, c.chunk_index, c.text, c.embedding_model,
                1 - (c.embedding <=> $4::public.vector) AS vector_score,
                CASE WHEN $5::text IS NULL THEN 0 ELSE ts_rank(c.tsv, to_tsquery('simple', $5)) END AS text_rank,
                row_to_json(v.*) AS doc
         FROM kb_chunks c JOIN valid v ON v.id = c.document_id
         WHERE c.id IN (SELECT id FROM vec UNION SELECT id FROM txt)`,
        [f.asOf, f.productType, f.locale, vecLiteral(embedding), tsq, k],
      );
      return r.rows.map((row) => ({
        chunk: {
          id: row.chunk_id,
          documentId: row.document_id,
          chunkIndex: row.chunk_index,
          text: row.text,
          embeddingModel: row.embedding_model,
        },
        document: toKbDoc(row.doc),
        vectorScore: finite(Number(row.vector_score)),
        textRank: finite(Number(row.text_rank)),
      }));
    },
  };

  return {
    leads: {
      async insert(l) {
        await q(
          `INSERT INTO leads (id, display_name, contact_channel, contact_handle, stage, locale, created_at, last_activity_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            l.id,
            l.displayName,
            l.contactChannel,
            l.contactHandle,
            l.stage,
            l.locale,
            l.createdAt,
            l.lastActivityAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM leads WHERE id = $1', [id], toLead),
      lockForUpdate: (id) => one('SELECT * FROM leads WHERE id = $1 FOR UPDATE', [id], toLead),
      findByContact: (ch, h) =>
        one('SELECT * FROM leads WHERE contact_channel = $1 AND contact_handle = $2', [ch, h], toLead),
      async update(id, p) {
        await q(
          `UPDATE leads SET
             display_name = CASE WHEN $2 THEN $3 ELSE display_name END,
             stage = COALESCE($4, stage), locale = COALESCE($5, locale),
             last_activity_at = COALESCE($6, last_activity_at),
             contact_handle = CASE WHEN $7 THEN $8 ELSE contact_handle END
           WHERE id = $1`,
          [
            id,
            'displayName' in p,
            p.displayName ?? null,
            p.stage ?? null,
            p.locale ?? null,
            p.lastActivityAt ?? null,
            'contactHandle' in p,
            p.contactHandle ?? null,
          ],
        );
      },
      listInactiveSince: (before) =>
        many('SELECT * FROM leads WHERE last_activity_at < $1 AND erased_at IS NULL', [before], toLead),
      async markErased(id, at) {
        await q('UPDATE leads SET erased_at = $2 WHERE id = $1', [id, at]);
      },
      async delete(id) {
        await q('DELETE FROM leads WHERE id = $1', [id]);
      },
    },
    consents: {
      async insert(c) {
        await q(
          'INSERT INTO consents (id, lead_id, purpose, granted, source, evidence_ref, recorded_by, recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [c.id, c.leadId, c.purpose, c.granted, c.source, c.evidenceRef, c.recordedBy, c.recordedAt],
        );
      },
      listForLead: (id) =>
        many('SELECT * FROM consents WHERE lead_id = $1 ORDER BY recorded_at', [id], (r) => ({
          id: r.id,
          leadId: r.lead_id,
          purpose: r.purpose,
          granted: r.granted,
          source: r.source,
          evidenceRef: r.evidence_ref,
          recordedBy: r.recorded_by,
          recordedAt: d(r.recorded_at),
        })),
      async deleteForLead(id) {
        await q('DELETE FROM consents WHERE lead_id = $1', [id]);
      },
    },
    threads: {
      async insert(t) {
        await q(
          'INSERT INTO threads (id, lead_id, channel, initiated_by, last_inbound_at, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
          [t.id, t.leadId, t.channel, t.initiatedBy, t.lastInboundAt, t.createdAt],
        );
      },
      get: (id) =>
        one('SELECT * FROM threads WHERE id = $1', [id], (r) => ({
          id: r.id,
          leadId: r.lead_id,
          channel: r.channel,
          initiatedBy: r.initiated_by,
          lastInboundAt: dn(r.last_inbound_at),
          createdAt: d(r.created_at),
        })),
      async touchInbound(id, at) {
        await q(
          'UPDATE threads SET last_inbound_at = GREATEST(COALESCE(last_inbound_at, $2), $2) WHERE id = $1',
          [id, at],
        );
      },
      listForLead: (id) =>
        many('SELECT * FROM threads WHERE lead_id = $1 ORDER BY created_at DESC', [id], (r) => ({
          id: r.id,
          leadId: r.lead_id,
          channel: r.channel,
          initiatedBy: r.initiated_by,
          lastInboundAt: dn(r.last_inbound_at),
          createdAt: d(r.created_at),
        })),
      async deleteForLead(id) {
        await q('DELETE FROM threads WHERE lead_id = $1', [id]);
      },
    },
    interactions: {
      async insert(i) {
        await q(
          'INSERT INTO interactions (id, thread_id, lead_id, direction, summary, agent_id, at, verified) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [i.id, i.threadId, i.leadId, i.direction, i.summary, i.agentId, i.at, i.verified === true],
        );
      },
      listForLead: (id) =>
        many('SELECT * FROM interactions WHERE lead_id = $1 ORDER BY at', [id], (r) => ({
          id: r.id,
          threadId: r.thread_id,
          leadId: r.lead_id,
          direction: r.direction,
          summary: r.summary,
          agentId: r.agent_id,
          at: d(r.at),
          verified: r.verified === true,
        })),
      async deleteForLead(id) {
        await q('DELETE FROM interactions WHERE lead_id = $1', [id]);
      },
    },
    followUps: {
      async insert(f) {
        await q(
          'INSERT INTO follow_ups (id, lead_id, due_at, reason, status, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [f.id, f.leadId, f.dueAt, f.reason, f.status, f.createdBy, f.createdAt],
        );
      },
      listForLead: (id) =>
        many('SELECT * FROM follow_ups WHERE lead_id = $1 ORDER BY due_at', [id], (r) => ({
          id: r.id,
          leadId: r.lead_id,
          dueAt: d(r.due_at),
          reason: r.reason,
          status: r.status,
          createdBy: r.created_by,
          createdAt: d(r.created_at),
        })),
      async deleteForLead(id) {
        await q('DELETE FROM follow_ups WHERE lead_id = $1', [id]);
      },
    },
    cases: {
      async insert(c) {
        await q(
          `INSERT INTO cases (id, lead_id, order_id, category, status, summary, involves_money_or_legal, created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            c.id,
            c.leadId,
            c.orderId,
            c.category,
            c.status,
            c.summary,
            c.involvesMoneyOrLegal,
            c.createdBy,
            c.createdAt,
            c.updatedAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM cases WHERE id = $1', [id], toCase),
      async update(id, p) {
        await q(
          'UPDATE cases SET status = COALESCE($2, status), summary = COALESCE($3, summary), updated_at = COALESCE($4, updated_at) WHERE id = $1',
          [id, p.status ?? null, p.summary ?? null, p.updatedAt ?? null],
        );
      },
      listOpenForLead: (id) =>
        many(`SELECT * FROM cases WHERE lead_id = $1 AND status <> 'resolved'`, [id], toCase),
      listForLead: (id) => many('SELECT * FROM cases WHERE lead_id = $1', [id], toCase),
      async deleteForLead(id) {
        await q('DELETE FROM cases WHERE lead_id = $1', [id]);
      },
    },
    boardTasks: {
      async insert(t) {
        await q(
          `INSERT INTO board_tasks (id, kind, reason, order_id, lead_id, refs, status, created_by, created_at, resolved_at, resolved_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            t.id,
            t.kind,
            t.reason,
            t.orderId,
            t.leadId,
            j(t.refs),
            t.status,
            t.createdBy,
            t.createdAt,
            t.resolvedAt,
            t.resolvedBy,
          ],
        );
      },
      get: (id) => one('SELECT * FROM board_tasks WHERE id = $1', [id], toTask),
      listOpen: () => many(`SELECT * FROM board_tasks WHERE status = 'open' ORDER BY created_at`, [], toTask),
      async resolve(id, by, at) {
        await q(
          `UPDATE board_tasks SET status = 'resolved', resolved_by = $2, resolved_at = $3 WHERE id = $1`,
          [id, by, at],
        );
      },
      async redactForLead(leadId) {
        // Only escalations carry agent-written free text; system task reasons are fixed codes.
        await q(
          `UPDATE board_tasks SET reason = '[erased]'
           WHERE kind = 'escalation'
             AND (lead_id = $1
                  OR order_id IN (SELECT id FROM orders WHERE lead_id = $1)
                  OR refs->>'caseId' IN (SELECT id FROM cases WHERE lead_id = $1))`,
          [leadId],
        );
      },
    },
    orders: {
      async insert(o) {
        await q(
          `INSERT INTO orders (id, lead_id, product_type, sku, operation, quantity, term_months, facts, state, hold_reason, current_quote_id,
             accepted_policies, accepted_at, confirmation, provisioning_result, created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
          [
            o.id,
            o.leadId,
            o.productType,
            o.sku,
            o.operation,
            o.quantity,
            o.termMonths,
            j(o.facts),
            o.state,
            o.holdReason,
            o.currentQuoteId,
            o.acceptedPolicies ? j(o.acceptedPolicies) : null,
            o.acceptedAt,
            o.confirmation ? j(o.confirmation) : null,
            o.provisioningResult ? j(o.provisioningResult) : null,
            o.createdBy,
            o.createdAt,
            o.updatedAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM orders WHERE id = $1', [id], toOrder),
      listForLead: (id) => many('SELECT * FROM orders WHERE lead_id = $1 ORDER BY created_at', [id], toOrder),
      async listStalledForAdvance(before, limit) {
        const r = await q(
          `SELECT id FROM orders
           WHERE (state = 'data_confirmed' OR (state = 'paid' AND confirmation IS NOT NULL)) AND updated_at < $1
           ORDER BY updated_at, id LIMIT $2`,
          [before, limit],
        );
        return r.rows.map((x) => String(x.id));
      },
      // Uses orders_domain_recent_idx (011): expression on lower(facts->>'domain'), newest first.
      findRecentByDomain: (domain, since) =>
        one(
          `SELECT * FROM orders WHERE lower(facts->>'domain') = $1 AND created_at >= $2
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          [domain, since],
          toOrder,
        ),
      // Uses orders_ref_idx (011): expression on right(id, 12).
      findRecentByRef: (ref, since) =>
        one(
          `SELECT * FROM orders WHERE right(id, 12) = $1 AND created_at >= $2
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          [ref, since],
          toOrder,
        ),
      async transition(id, from, to, at, holdReason) {
        const r = await q(
          'UPDATE orders SET state = $3, hold_reason = $5, updated_at = $4 WHERE id = $1 AND state = $2',
          [id, from, to, at, holdReason ?? null],
        );
        return r.rowCount === 1;
      },
      async setCurrentQuote(id, quoteId, at) {
        await q('UPDATE orders SET current_quote_id = $2, updated_at = $3 WHERE id = $1', [id, quoteId, at]);
      },
      async setAcceptedPolicies(id, refs, at) {
        await q('UPDATE orders SET accepted_policies = $2, accepted_at = $3, updated_at = $3 WHERE id = $1', [
          id,
          refs ? j(refs) : null,
          at,
        ]);
      },
      async setConfirmation(id, c, at) {
        await q('UPDATE orders SET confirmation = $2, updated_at = $3 WHERE id = $1', [
          id,
          c ? j(c) : null,
          at,
        ]);
      },
      async setProvisioningResult(id, r, at) {
        await q('UPDATE orders SET provisioning_result = $2, updated_at = $3 WHERE id = $1', [
          id,
          r ? j(r) : null,
          at,
        ]);
      },
      async redactPersonalData(id, at) {
        await q(
          `UPDATE orders SET facts = '{"redacted": true}'::jsonb,
             confirmation = CASE WHEN confirmation IS NULL THEN NULL ELSE jsonb_set(confirmation, '{values}',
               COALESCE((SELECT jsonb_object_agg(k, '[erased]') FROM jsonb_object_keys(confirmation->'values') AS k), '{}'::jsonb)) END,
             updated_at = $2
           WHERE id = $1`,
          [id, at],
        );
      },
    },
    quotes: {
      async insert(x) {
        await q(
          `INSERT INTO quotes (id, order_id, product_type, sku, quantity, term_months, billable_units, list_unit_price_minor, list_currency, fx,
             amount_minor, currency, price_table_version, policy_refs, valid_until, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [
            x.id,
            x.orderId,
            x.productType,
            x.sku,
            x.quantity,
            x.termMonths,
            x.billableUnits,
            x.listUnitPriceMinor,
            x.listCurrency,
            x.fx ? j(x.fx) : null,
            x.amountMinor,
            x.currency,
            x.priceTableVersion,
            j(x.policyRefs),
            x.validUntil,
            x.createdAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM quotes WHERE id = $1', [id], toQuote),
      async applyDiscount(id, codeId, amountMinor, originalAmountMinor) {
        // FOR UPDATE conflicts with the FOR KEY SHARE lock a charge INSERT takes on its quote: a concurrent
        // issue_charge waits for this transaction and then re-reads the amount (ChargeService.issueCharge).
        await q('SELECT id FROM quotes WHERE id = $1 FOR UPDATE', [id]);
        const r = await q(
          `UPDATE quotes SET amount_minor = $3, discount_code_id = $2, original_amount_minor = $4
           WHERE id = $1 AND discount_code_id IS NULL AND amount_minor = $4
             AND NOT EXISTS (SELECT 1 FROM charges c WHERE c.quote_id = $1)`,
          [id, codeId, amountMinor, originalAmountMinor],
        );
        return (r.rowCount ?? 0) === 1;
      },
      async removeDiscount(id, codeId) {
        await q('SELECT id FROM quotes WHERE id = $1 FOR UPDATE', [id]);
        const r = await q(
          `UPDATE quotes SET amount_minor = original_amount_minor, discount_code_id = NULL, original_amount_minor = NULL
           WHERE id = $1 AND discount_code_id = $2 AND original_amount_minor IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM charges c WHERE c.quote_id = $1)`,
          [id, codeId],
        );
        return (r.rowCount ?? 0) === 1;
      },
      async markDiscountStepDone(id, at) {
        await q(
          'UPDATE quotes SET discount_step_done_at = $2 WHERE id = $1 AND discount_step_done_at IS NULL',
          [id, at],
        );
      },
    },
    charges: {
      // A second charge for the same quote violates `charges.quote_id UNIQUE`; `q()` maps it to `conflict`.
      async insert(c) {
        await q(
          `INSERT INTO charges (id, quote_id, order_id, provider, idempotency_key, amount_minor, currency, status, provider_charge_id,
             provider_reference, expires_at, qr, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            c.id,
            c.quoteId,
            c.orderId,
            c.provider,
            c.idempotencyKey,
            c.amountMinor,
            c.currency,
            c.status,
            c.providerChargeId,
            c.providerReference,
            c.expiresAt,
            c.qr ? j(c.qr) : null,
            c.createdAt,
            c.updatedAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM charges WHERE id = $1', [id], toCharge),
      getByQuote: (id) => one('SELECT * FROM charges WHERE quote_id = $1', [id], toCharge),
      getByProviderChargeId: (p, id) =>
        one('SELECT * FROM charges WHERE provider = $1 AND provider_charge_id = $2', [p, id], toCharge),
      getByProviderReference: (p, r) =>
        one('SELECT * FROM charges WHERE provider = $1 AND provider_reference = $2', [p, r], toCharge),
      async update(id, p) {
        await q(
          `UPDATE charges SET status = COALESCE($2, status), provider_charge_id = COALESCE($3, provider_charge_id),
             provider_reference = COALESCE($4, provider_reference), expires_at = COALESCE($5, expires_at),
             qr = COALESCE($6, qr), updated_at = COALESCE($7, updated_at)
           WHERE id = $1`,
          [
            id,
            p.status ?? null,
            p.providerChargeId ?? null,
            p.providerReference ?? null,
            p.expiresAt ?? null,
            p.qr ? j(p.qr) : null,
            p.updatedAt ?? null,
          ],
        );
      },
      async reopenFailed(id, expectedKey, nextKey, at) {
        const r = await q(
          `UPDATE charges SET status = 'creating', idempotency_key = $3, updated_at = $4
           WHERE id = $1 AND status = 'failed' AND idempotency_key = $2`,
          [id, expectedKey, nextKey, at],
        );
        return (r.rowCount ?? 0) === 1;
      },
      async repriceCreating(id, amountMinor, at) {
        const r = await q(
          `UPDATE charges SET amount_minor = $2, updated_at = $3
           WHERE id = $1 AND status = 'creating' AND provider_charge_id IS NULL`,
          [id, amountMinor, at],
        );
        return (r.rowCount ?? 0) === 1;
      },
      // Same key as qrLinkKey(): trailing `.png` removed, otherwise exact (expression indexes in 011).
      findByQrLink: (key) =>
        one(
          `SELECT * FROM charges
           WHERE regexp_replace(qr->>'pageUrl', '\\.png$', '') = $1 OR regexp_replace(qr->>'imageUrl', '\\.png$', '') = $1
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          [key],
          toCharge,
        ),
    },
    paymentEvents: {
      async insertIfNew(e) {
        const r = await q(
          `INSERT INTO payment_events (id, provider, event_id, event_type, data, signed_at, received_at, status, outcome, processed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (provider, event_id) DO NOTHING`,
          [
            e.id,
            e.provider,
            e.eventId,
            e.eventType,
            j(e.data),
            e.signedAt,
            e.receivedAt,
            e.status,
            e.outcome,
            e.processedAt,
          ],
        );
        return r.rowCount === 1;
      },
      listPending: (limit) =>
        many(
          `SELECT * FROM payment_events WHERE status = 'pending' ORDER BY received_at LIMIT $1`,
          [limit],
          toEvent,
        ),
      async claim(id) {
        const r = await q(
          `SELECT id FROM payment_events WHERE id = $1 AND status = 'pending' FOR UPDATE SKIP LOCKED`,
          [id],
        );
        return r.rows.length === 1;
      },
      async markDone(id, status, outcome, at) {
        await q('UPDATE payment_events SET status = $2, outcome = $3, processed_at = $4 WHERE id = $1', [
          id,
          status,
          outcome,
          at,
        ]);
      },
    },
    ledger,
    ledgerReader,
    outbox: {
      async insert(m) {
        await q(
          `INSERT INTO outbox (id, lead_id, thread_id, channel, kind, template_id, order_id, body, band, reasons, status, created_by, created_at, decided_by, decided_at, contact_id, subscription_id, invoice_job_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
          [
            m.id,
            m.leadId,
            m.threadId,
            m.channel,
            m.kind,
            m.templateId,
            m.orderId,
            m.body,
            m.band,
            j(m.reasons),
            m.status,
            m.createdBy,
            m.createdAt,
            m.decidedBy,
            m.decidedAt,
            m.contactId ?? null,
            m.subscriptionId ?? null,
            m.invoiceJobId ?? null,
          ],
        );
      },
      get: (id) => one('SELECT * FROM outbox WHERE id = $1', [id], toOutbox),
      listForInvoiceJob: (jobId) =>
        many('SELECT * FROM outbox WHERE invoice_job_id = $1 ORDER BY created_at, id', [jobId], toOutbox),
      async decide(id, status, by, at) {
        await q('UPDATE outbox SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1', [
          id,
          status,
          by,
          at,
        ]);
      },
      listPendingApproval: () =>
        many(`SELECT * FROM outbox WHERE status = 'pending_approval' ORDER BY created_at`, [], toOutbox),
      async deleteForLead(id) {
        await q('DELETE FROM outbox WHERE lead_id = $1', [id]);
      },
      async deleteForCustomer(customerId) {
        await q(
          `DELETE FROM outbox WHERE contact_id IN (SELECT id FROM customer_contacts WHERE customer_id = $1)
              OR subscription_id IN (SELECT id FROM subscriptions WHERE customer_id = $1)`,
          [customerId],
        );
      },
      async countMarketingSentWithoutBoard(from, to) {
        const r = await q(
          `SELECT COUNT(*) AS n FROM outbox
           WHERE kind = 'marketing' AND status = 'sent' AND decided_at >= $1 AND decided_at < $2
             AND (decided_by IS NULL OR decided_by NOT LIKE 'board:%')`,
          [from, to],
        );
        return num(r.rows[0]?.n ?? 0);
      },
    },
    whatsappEvents: {
      async insertIfNew(e) {
        const r = await q(
          `INSERT INTO whatsapp_events (id, event_key, data, received_at, status, attempts, outcome, processed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (event_key) DO NOTHING`,
          [
            e.id,
            e.eventKey,
            e.data === null ? null : j(e.data),
            e.receivedAt,
            e.status,
            e.attempts,
            e.outcome,
            e.processedAt,
          ],
        );
        return r.rowCount === 1;
      },
      listPending: (limit) =>
        many(
          `SELECT * FROM whatsapp_events WHERE status = 'pending' ORDER BY received_at LIMIT $1`,
          [limit],
          toWaEvent,
        ),
      async claim(id) {
        const r = await q(
          `SELECT id FROM whatsapp_events WHERE id = $1 AND status = 'pending' FOR UPDATE SKIP LOCKED`,
          [id],
        );
        return r.rows.length === 1;
      },
      async markDone(id, status, outcome, at) {
        await q(
          'UPDATE whatsapp_events SET status = $2, outcome = $3, processed_at = $4, data = NULL WHERE id = $1',
          [id, status, outcome, at],
        );
      },
      async recordAttempt(id, outcome) {
        await q('UPDATE whatsapp_events SET attempts = attempts + 1, outcome = $2 WHERE id = $1', [
          id,
          outcome,
        ]);
      },
      async deletePendingMentioning(waId) {
        const r = await q(
          `DELETE FROM whatsapp_events WHERE status = 'pending' AND strpos(data::text, $1) > 0`,
          [waId],
        );
        return r.rowCount ?? 0;
      },
    },
    whatsappMessages: {
      async insert(m) {
        await q(
          `INSERT INTO whatsapp_messages (id, wamid, direction, lead_id, thread_id, outbox_id, msg_type, template_name, purpose,
             status, status_at, error_code, error_title, pricing_category, billable, at, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            m.id,
            m.wamid,
            m.direction,
            m.leadId,
            m.threadId,
            m.outboxId,
            m.msgType,
            m.templateName,
            m.purpose,
            m.status,
            m.statusAt,
            m.errorCode,
            m.errorTitle,
            m.pricingCategory,
            m.billable,
            m.at,
            m.createdAt,
          ],
        );
      },
      getByWamid: (w) => one('SELECT * FROM whatsapp_messages WHERE wamid = $1', [w], toWaMessage),
      getByOutbox: (o) => one('SELECT * FROM whatsapp_messages WHERE outbox_id = $1', [o], toWaMessage),
      async update(id, p) {
        await q(
          `UPDATE whatsapp_messages SET
             wamid = COALESCE($2, wamid), status = COALESCE($3, status), status_at = COALESCE($4, status_at),
             error_code = CASE WHEN $5 THEN $6 ELSE error_code END,
             error_title = CASE WHEN $7 THEN $8 ELSE error_title END,
             pricing_category = COALESCE($9, pricing_category), billable = COALESCE($10, billable)
           WHERE id = $1`,
          [
            id,
            p.wamid ?? null,
            p.status ?? null,
            p.statusAt ?? null,
            'errorCode' in p,
            p.errorCode ?? null,
            'errorTitle' in p,
            p.errorTitle ?? null,
            p.pricingCategory ?? null,
            p.billable ?? null,
          ],
        );
      },
      listForThread: (t, limit) =>
        many(
          'SELECT * FROM whatsapp_messages WHERE thread_id = $1 ORDER BY at DESC LIMIT $2',
          [t, limit],
          toWaMessage,
        ),
      lastWithPurpose: (t, purpose) =>
        one(
          'SELECT * FROM whatsapp_messages WHERE thread_id = $1 AND purpose = $2 ORDER BY created_at DESC LIMIT 1',
          [t, purpose],
          toWaMessage,
        ),
      listForLead: (id) =>
        many('SELECT * FROM whatsapp_messages WHERE lead_id = $1 ORDER BY at', [id], toWaMessage),
      async deleteForLead(id) {
        await q('DELETE FROM whatsapp_messages WHERE lead_id = $1', [id]);
      },
      async countBilledAsMarketing(from, to) {
        const r = await q(
          `SELECT COUNT(*) AS n FROM whatsapp_messages
           WHERE direction = 'outbound' AND pricing_category = 'marketing' AND at >= $1 AND at < $2`,
          [from, to],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      async countInboundThreads(from, to) {
        const r = await q(
          `SELECT COUNT(DISTINCT thread_id) AS n FROM whatsapp_messages
           WHERE direction = 'inbound' AND thread_id IS NOT NULL AND at >= $1 AND at < $2`,
          [from, to],
        );
        return num(r.rows[0]?.n ?? 0);
      },
    },
    workItems: {
      getOpenForThread: (t) =>
        one(`SELECT * FROM channel_work_items WHERE thread_id = $1 AND status = 'open'`, [t], toWorkItem),
      get: (id) => one('SELECT * FROM channel_work_items WHERE id = $1', [id], toWorkItem),
      async insert(w) {
        await q(
          `INSERT INTO channel_work_items (id, channel, lead_id, thread_id, status, pending_count, last_message_type,
             last_inbound_at, created_at, updated_at, handled_at, handled_by, note)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            w.id,
            w.channel,
            w.leadId,
            w.threadId,
            w.status,
            w.pendingCount,
            w.lastMessageType,
            w.lastInboundAt,
            w.createdAt,
            w.updatedAt,
            w.handledAt,
            w.handledBy,
            w.note,
          ],
        );
      },
      async bump(id, type, lastInboundAt, at) {
        await q(
          `UPDATE channel_work_items SET pending_count = pending_count + 1, last_message_type = $2,
             last_inbound_at = GREATEST(last_inbound_at, $3), updated_at = $4
           WHERE id = $1 AND status = 'open'`,
          [id, type, lastInboundAt, at],
        );
      },
      async markHandled(id, by, note, at) {
        const r = await q(
          `UPDATE channel_work_items SET status = 'handled', handled_by = $2, note = $3, handled_at = $4, updated_at = $4
           WHERE id = $1 AND status = 'open'`,
          [id, by, note, at],
        );
        return r.rowCount === 1;
      },
      listOpen: (channel, limit) =>
        many(
          `SELECT * FROM channel_work_items WHERE status = 'open' AND ($1::text IS NULL OR channel = $1)
           ORDER BY last_inbound_at LIMIT $2`,
          [channel, limit],
          toWorkItem,
        ),
      listForLead: (id) =>
        many('SELECT * FROM channel_work_items WHERE lead_id = $1 ORDER BY created_at', [id], toWorkItem),
      async deleteForLead(id) {
        await q('DELETE FROM channel_work_items WHERE lead_id = $1', [id]);
      },
    },
    whatsappUsage: {
      async increment(month, kind) {
        const col = kind === 'service' ? 'service_sent' : 'template_sent';
        const r = await q(
          `INSERT INTO whatsapp_usage_monthly (month, ${col}) VALUES ($1, 1)
           ON CONFLICT (month) DO UPDATE SET ${col} = whatsapp_usage_monthly.${col} + 1
           RETURNING *`,
          [month],
        );
        return toUsage(r.rows[0] as Row);
      },
      get: (month) => one('SELECT * FROM whatsapp_usage_monthly WHERE month = $1', [month], toUsage),
      async flag(month, flag, at) {
        const col = flag === 'warned' ? 'warned_at' : 'exceeded_at';
        const r = await q(
          `UPDATE whatsapp_usage_monthly SET ${col} = $2 WHERE month = $1 AND ${col} IS NULL`,
          [month, at],
        );
        return r.rowCount === 1;
      },
    },
    agents: {
      async insert(a) {
        await q(
          'INSERT INTO agents (agent_id, name, role, token_hash, active, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
          [a.agentId, a.name, a.role, a.tokenHash, a.active, a.createdAt],
        );
      },
      findByTokenHash: (h) =>
        one('SELECT * FROM agents WHERE token_hash = $1', [h], (r) => ({
          agentId: r.agent_id,
          name: r.name,
          role: r.role,
          tokenHash: r.token_hash,
          active: r.active,
          createdAt: d(r.created_at),
        })),
      get: (id) =>
        one('SELECT * FROM agents WHERE agent_id = $1', [id], (r) => ({
          agentId: r.agent_id,
          name: r.name,
          role: r.role,
          tokenHash: r.token_hash,
          active: r.active,
          createdAt: d(r.created_at),
        })),
      async setActive(id, active) {
        await q('UPDATE agents SET active = $2 WHERE agent_id = $1', [id, active]);
      },
    },
    audit: {
      async insert(r) {
        await q(
          'INSERT INTO audit_log (at, agent_id, role, tool, outcome, error_code, correlation_id, duration_ms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [r.at, r.agentId, r.role, r.tool, r.outcome, r.errorCode, r.correlationId, r.durationMs],
        );
      },
    },
    kb,
    insights: {
      async insertOnce(i) {
        const r = await q(
          `INSERT INTO conversation_insights (id, thread_id, lead_id, channel, locale, intent, outcome, kb_gap, recorded_by, recorded_at, recorded_day)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date)
           ON CONFLICT (lead_id, (COALESCE(thread_id, '')), intent, outcome, recorded_day) DO NOTHING
           RETURNING *, to_char(recorded_day, 'YYYY-MM-DD') AS recorded_day_text`,
          [
            i.id,
            i.threadId,
            i.leadId,
            i.channel,
            i.locale,
            i.intent,
            i.outcome,
            i.kbGap,
            i.recordedBy,
            i.recordedAt,
            i.recordedDay,
          ],
        );
        if (r.rows[0]) return { insight: toInsight(r.rows[0]), duplicate: false };
        const existing = await one(
          `SELECT *, to_char(recorded_day, 'YYYY-MM-DD') AS recorded_day_text FROM conversation_insights
           WHERE lead_id = $1 AND COALESCE(thread_id, '') = COALESCE($2::text, '') AND intent = $3 AND outcome = $4
             AND recorded_day = $5::date`,
          [i.leadId, i.threadId, i.intent, i.outcome, i.recordedDay],
          toInsight,
        );
        if (!existing) throw new DomainError('conflict', 'Conversation outcome could not be recorded');
        return { insight: existing, duplicate: true };
      },
      listForLead: (id) =>
        many(
          `SELECT *, to_char(recorded_day, 'YYYY-MM-DD') AS recorded_day_text FROM conversation_insights
           WHERE lead_id = $1 ORDER BY recorded_at, id`,
          [id],
          toInsight,
        ),
      list: (f) =>
        many(
          `SELECT *, to_char(recorded_day, 'YYYY-MM-DD') AS recorded_day_text FROM conversation_insights
           WHERE recorded_at >= $1 AND recorded_at < $2 AND ($3::text IS NULL OR channel = $3) AND ($4::text IS NULL OR intent = $4)
           ORDER BY recorded_at, id LIMIT $5`,
          [f.from, f.to, f.channel ?? null, f.intent ?? null, f.limit],
          toInsight,
        ),
      async deleteForLead(id) {
        await q('DELETE FROM conversation_insights WHERE lead_id = $1', [id]);
      },
      async deleteRecordedBefore(before) {
        return (await q('DELETE FROM conversation_insights WHERE recorded_at < $1', [before])).rowCount ?? 0;
      },
    },
    unansweredQuestions: {
      async upsert(x) {
        const r = await q(
          `INSERT INTO unanswered_questions (id, question_hash, question, locale, channel, intent, status, occurrences,
             first_seen_at, last_seen_at, best_score, resolved_by, resolved_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (question_hash, locale) DO UPDATE SET
             occurrences = unanswered_questions.occurrences + 1,
             last_seen_at = GREATEST(unanswered_questions.last_seen_at, EXCLUDED.last_seen_at),
             best_score = CASE WHEN unanswered_questions.best_score IS NULL THEN EXCLUDED.best_score
                               WHEN EXCLUDED.best_score IS NULL THEN unanswered_questions.best_score
                               ELSE GREATEST(unanswered_questions.best_score, EXCLUDED.best_score) END,
             intent = COALESCE(unanswered_questions.intent, EXCLUDED.intent),
             channel = COALESCE(unanswered_questions.channel, EXCLUDED.channel),
             status = CASE WHEN unanswered_questions.status = 'added_to_kb' THEN 'open' ELSE unanswered_questions.status END,
             resolved_by = CASE WHEN unanswered_questions.status = 'added_to_kb' THEN NULL ELSE unanswered_questions.resolved_by END,
             resolved_at = CASE WHEN unanswered_questions.status = 'added_to_kb' THEN NULL ELSE unanswered_questions.resolved_at END
           RETURNING *`,
          [
            x.id,
            x.questionHash,
            x.question,
            x.locale,
            x.channel,
            x.intent,
            x.status,
            x.occurrences,
            x.firstSeenAt,
            x.lastSeenAt,
            x.bestScore,
            x.resolvedBy,
            x.resolvedAt,
          ],
        );
        return toQuestion(r.rows[0] as Row);
      },
      get: (id) => one('SELECT * FROM unanswered_questions WHERE id = $1', [id], toQuestion),
      list: (f) =>
        many(
          `SELECT * FROM unanswered_questions
           WHERE ($1::text IS NULL OR status = $1) AND ($2::timestamptz IS NULL OR last_seen_at >= $2) AND occurrences >= $3
           ORDER BY occurrences DESC, last_seen_at DESC, id LIMIT $4`,
          [f.status, f.seenSince, f.minOccurrences, f.limit],
          toQuestion,
        ),
      async setStatus(id, status, by, at) {
        await q(
          'UPDATE unanswered_questions SET status = $2, resolved_by = $3, resolved_at = $4 WHERE id = $1',
          [id, status, by, at],
        );
      },
      async deleteNotSeenSince(before) {
        return (await q('DELETE FROM unanswered_questions WHERE last_seen_at < $1', [before])).rowCount ?? 0;
      },
    },
    handoffs: {
      async insert(h) {
        await q(
          `INSERT INTO handoff_links (id, token_hash, lead_id, thread_id, reason, created_by, created_at, expires_at, consumed_at, consumed_by, revoked_at, customer_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            h.id,
            h.tokenHash,
            h.leadId,
            h.threadId,
            h.reason,
            h.createdBy,
            h.createdAt,
            h.expiresAt,
            h.consumedAt,
            h.consumedBy,
            h.revokedAt,
            h.customerId ?? null,
          ],
        );
      },
      get: (id) => one('SELECT * FROM handoff_links WHERE id = $1', [id], toHandoff),
      async countCreatedForThreadSince(threadId, since) {
        const r = await q(
          'SELECT COUNT(*) AS n FROM handoff_links WHERE thread_id = $1 AND created_at > $2',
          [threadId, since],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      async revokeOpenForThread(threadId, at) {
        const r = await q(
          `UPDATE handoff_links SET revoked_at = $2
           WHERE thread_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`,
          [threadId, at],
        );
        return r.rowCount ?? 0;
      },
      async countCreatedForCustomerSince(customerId, since) {
        const r = await q(
          'SELECT COUNT(*) AS n FROM handoff_links WHERE customer_id = $1 AND created_at > $2',
          [customerId, since],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      async revokeOpenForCustomer(customerId, at) {
        const r = await q(
          `UPDATE handoff_links SET revoked_at = $2
           WHERE customer_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`,
          [customerId, at],
        );
        return r.rowCount ?? 0;
      },
      async countCreatedForLeadSince(leadId, reason, since) {
        const r = await q(
          'SELECT COUNT(*) AS n FROM handoff_links WHERE lead_id = $1 AND reason = $2 AND created_at > $3',
          [leadId, reason, since],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      async revokeOpenForLead(leadId, reason, at) {
        const r = await q(
          `UPDATE handoff_links SET revoked_at = $3
           WHERE lead_id = $1 AND reason = $2 AND consumed_at IS NULL AND revoked_at IS NULL`,
          [leadId, reason, at],
        );
        return r.rowCount ?? 0;
      },
      // One conditional UPDATE: concurrent consumers race on the row lock and only one sees it unconsumed.
      consume: (tokenHash, agentId, at) =>
        one(
          `UPDATE handoff_links SET consumed_at = $3, consumed_by = $2
           WHERE token_hash = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $3
           RETURNING *`,
          [tokenHash, agentId, at],
          toHandoff,
        ),
      async countCreated(from, to) {
        const r = await q(
          'SELECT COUNT(*) AS n FROM handoff_links WHERE created_at >= $1 AND created_at < $2',
          [from, to],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      async countConsumed(from, to) {
        const r = await q(
          'SELECT COUNT(*) AS n FROM handoff_links WHERE consumed_at >= $1 AND consumed_at < $2',
          [from, to],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      listForLead: (id) =>
        many('SELECT * FROM handoff_links WHERE lead_id = $1 ORDER BY created_at', [id], toHandoff),
      async deleteForLead(id) {
        await q('DELETE FROM handoff_links WHERE lead_id = $1', [id]);
      },
    },
    webConversations: {
      async upsertLink(l) {
        await q(
          `INSERT INTO web_conversation_links (correlation_id, lead_id, handoff_id, first_seen_at, customer_id)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (correlation_id) DO UPDATE SET lead_id = EXCLUDED.lead_id, handoff_id = EXCLUDED.handoff_id,
             customer_id = EXCLUDED.customer_id, first_seen_at = EXCLUDED.first_seen_at
           WHERE (web_conversation_links.handoff_id IS NULL AND EXCLUDED.handoff_id IS NOT NULL)
              OR (web_conversation_links.customer_id IS NULL AND EXCLUDED.customer_id IS NOT NULL)`,
          [l.correlationId, l.leadId, l.handoffId, l.firstSeenAt, l.customerId ?? null],
        );
      },
      getLink: (id) => one('SELECT * FROM web_conversation_links WHERE correlation_id = $1', [id], toWebLink),
      async insertIfNew(c) {
        const r = await q(
          `INSERT INTO web_conversations (conversation_id, channel, started_at, duration_secs, lead_id, handoff_id, subject_key, call_successful, recorded_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (conversation_id) DO NOTHING`,
          [
            c.conversationId,
            c.channel,
            c.startedAt,
            c.durationSecs,
            c.leadId,
            c.handoffId,
            c.subjectKey,
            c.callSuccessful,
            c.recordedAt,
          ],
        );
        return r.rowCount === 1;
      },
      get: (id) => one('SELECT * FROM web_conversations WHERE conversation_id = $1', [id], toWebConversation),
      list: (f) =>
        many(
          `SELECT * FROM web_conversations WHERE started_at >= $1 AND started_at < $2
           ORDER BY started_at, conversation_id LIMIT $3`,
          [f.from, f.to, f.limit],
          toWebConversation,
        ),
      usageByDay: (from, to) =>
        many(
          `SELECT ${LA_PAZ_DAY_SQL('started_at')} AS day, channel, COUNT(*) AS conversations,
                  COALESCE(SUM(duration_secs), 0) AS seconds
           FROM web_conversations WHERE started_at >= $1 AND started_at < $2
           GROUP BY 1, 2 ORDER BY 1, 2`,
          [from, to],
          (r) => ({
            day: r.day,
            channel: r.channel,
            conversations: num(r.conversations),
            seconds: num(r.seconds),
          }),
        ),
      async firstStartedAt(channel) {
        const r = await q('SELECT MIN(started_at) AS m FROM web_conversations WHERE channel = $1', [channel]);
        return dn(r.rows[0]?.m);
      },
      async countForSubject(f) {
        const r = await q(
          `SELECT COUNT(*) AS n FROM web_conversations
           WHERE subject_key = $1 AND channel = $2 AND started_at >= $3 AND started_at < $4`,
          [f.subjectKey, f.channel, f.from, f.to],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      listForLead: (id) =>
        many(
          'SELECT * FROM web_conversations WHERE lead_id = $1 ORDER BY started_at',
          [id],
          toWebConversation,
        ),
      async deleteLinksForCustomer(customerId) {
        await q('DELETE FROM web_conversation_links WHERE customer_id = $1', [customerId]);
      },
      async unlinkLead(id) {
        await q('UPDATE web_conversations SET lead_id = NULL, handoff_id = NULL WHERE lead_id = $1', [id]);
        await q('DELETE FROM web_conversation_links WHERE lead_id = $1', [id]);
      },
      async deleteStartedBefore(before) {
        return (await q('DELETE FROM web_conversations WHERE started_at < $1', [before])).rowCount ?? 0;
      },
    },
    analytics: {
      quoteCohort: (f) =>
        many(
          `${QUOTE_FACTS_SQL}
           WHERE q.created_at >= $1 AND q.created_at < $2 AND ($3::text IS NULL OR q.product_type = $3)
             AND ($4::text IS NULL OR l.contact_channel = $4)
           ORDER BY q.created_at, q.id LIMIT $5`,
          [f.from, f.to, f.productType ?? null, f.channel ?? null, f.limit],
          toQuoteFact,
        ),
      async countLeadsCreated(f) {
        const r = await q(
          `SELECT COUNT(*) AS n FROM leads WHERE created_at >= $1 AND created_at < $2 AND ($3::text IS NULL OR contact_channel = $3)`,
          [f.from, f.to, f.channel ?? null],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      listAbandonedQuotes: (f) =>
        many(
          `${QUOTE_FACTS_SQL}
           WHERE q.valid_until >= $1 AND ${ABANDONED_QUOTE_SQL}
             AND ($3::text IS NULL OR ${STAGE_SQL} = $3)
             AND (NOT $4 OR NOT EXISTS (SELECT 1 FROM analytics_emitted e WHERE e.kind = 'quote_abandoned' AND e.ref_id = q.id))
           ORDER BY q.valid_until, q.id LIMIT $5`,
          [f.expiredFrom, f.expiredTo, f.stage ?? null, f.notEmitted === true, f.limit],
          toQuoteFact,
        ),
      listAbandonedCharges: (f) =>
        many(
          `${QUOTE_FACTS_SQL}
           WHERE c.expires_at >= $1 AND ${ABANDONED_CHARGE_SQL}
             AND (NOT $3 OR NOT EXISTS (SELECT 1 FROM analytics_emitted e WHERE e.kind = 'qr_abandoned' AND e.ref_id = c.id))
           ORDER BY c.expires_at, c.id LIMIT $4`,
          [f.expiredFrom, f.expiredTo, f.notEmitted === true, f.limit],
          toQuoteFact,
        ),
      async markEmitted(kind, refId, at) {
        const r = await q(
          'INSERT INTO analytics_emitted (kind, ref_id, emitted_at) VALUES ($1,$2,$3) ON CONFLICT (kind, ref_id) DO NOTHING',
          [kind, refId, at],
        );
        return r.rowCount === 1;
      },
      async purgeEmittedBefore(before) {
        return (await q('DELETE FROM analytics_emitted WHERE emitted_at < $1', [before])).rowCount ?? 0;
      },
    },
    customers: {
      async insert(c) {
        await q(
          `INSERT INTO customers (id, legal_name, nit, primary_domain, lead_id, created_from_order_id, status, created_at, updated_at, erased_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            c.id,
            c.legalName,
            c.nit,
            c.primaryDomain,
            c.leadId,
            c.createdFromOrderId,
            c.status,
            c.createdAt,
            c.updatedAt,
            c.erasedAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM customers WHERE id = $1', [id], toCustomer),
      getByLead: (leadId) => one('SELECT * FROM customers WHERE lead_id = $1', [leadId], toCustomer),
      lockForUpdate: (id) => one('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [id], toCustomer),
      async update(id, p) {
        await q(
          `UPDATE customers SET
             legal_name = CASE WHEN $2 THEN $3 ELSE legal_name END,
             nit = CASE WHEN $4 THEN $5 ELSE nit END,
             primary_domain = CASE WHEN $6 THEN $7 ELSE primary_domain END,
             status = COALESCE($8, status),
             updated_at = COALESCE($9, updated_at)
           WHERE id = $1`,
          [
            id,
            'legalName' in p,
            p.legalName ?? null,
            'nit' in p,
            p.nit ?? null,
            'primaryDomain' in p,
            p.primaryDomain ?? null,
            p.status ?? null,
            p.updatedAt ?? null,
          ],
        );
      },
      async markErased(id, at) {
        await q(
          `UPDATE customers SET legal_name = NULL, nit = NULL, primary_domain = NULL, status = 'closed',
             erased_at = $2, updated_at = $2 WHERE id = $1`,
          [id, at],
        );
      },
    },
    contacts: {
      async insert(c) {
        await q(
          `INSERT INTO customer_contacts (id, customer_id, kind, value, role, verified_at, created_at, removed_at, source)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            c.id,
            c.customerId,
            c.kind,
            c.value,
            c.role,
            c.verifiedAt,
            c.createdAt,
            c.removedAt,
            c.source ?? null,
          ],
        );
      },
      get: (id) => one('SELECT * FROM customer_contacts WHERE id = $1', [id], toContact),
      listForCustomer: (customerId) =>
        many(
          `SELECT * FROM customer_contacts WHERE customer_id = $1 AND removed_at IS NULL ORDER BY created_at, id`,
          [customerId],
          toContact,
        ),
      findActiveByValue: (kind, value) =>
        many(
          `SELECT * FROM customer_contacts WHERE kind = $1 AND value = $2 AND removed_at IS NULL ORDER BY created_at, id`,
          [kind, value],
          toContact,
        ),
      async markVerified(id, at) {
        await q('UPDATE customer_contacts SET verified_at = $2 WHERE id = $1', [id, at]);
      },
      async markSource(id, source) {
        await q('UPDATE customer_contacts SET source = $2 WHERE id = $1', [id, source]);
      },
      async markRemoved(id, at) {
        await q('UPDATE customer_contacts SET removed_at = $2 WHERE id = $1 AND removed_at IS NULL', [
          id,
          at,
        ]);
      },
      async deleteForCustomer(customerId) {
        await q('DELETE FROM customer_contacts WHERE customer_id = $1', [customerId]);
      },
    },
    subscriptions: {
      async insert(x) {
        await q(
          `INSERT INTO subscriptions (id, customer_id, domain, product_type, product_sku, seats, term_months, starts_at, expires_at,
             vendor_order_ref, auto_renew, status, created_from_order_id, last_renewal_order_id, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11,$12,$13,$14,$15)`,
          [
            x.id,
            x.customerId,
            x.domain,
            x.productType,
            x.productSku,
            x.seats,
            x.termMonths,
            x.startsAt,
            x.expiresAt,
            x.vendorOrderRef,
            x.status,
            x.createdFromOrderId,
            x.lastRenewalOrderId,
            x.createdAt,
            x.updatedAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM subscriptions WHERE id = $1', [id], toSubscription),
      listForCustomer: (customerId) =>
        many(
          'SELECT * FROM subscriptions WHERE customer_id = $1 ORDER BY expires_at DESC, id',
          [customerId],
          toSubscription,
        ),
      listByDomain: (domain) =>
        many(
          `SELECT * FROM subscriptions WHERE domain = $1 AND status <> 'cancelled' ORDER BY created_at, id`,
          [domain],
          toSubscription,
        ),
      async update(id, p) {
        await q(
          `UPDATE subscriptions SET
             product_sku = COALESCE($2, product_sku), seats = COALESCE($3, seats),
             term_months = COALESCE($4, term_months), expires_at = COALESCE($5, expires_at),
             status = COALESCE($6, status),
             vendor_order_ref = CASE WHEN $7 THEN $8 ELSE vendor_order_ref END,
             last_renewal_order_id = COALESCE($9, last_renewal_order_id),
             domain = CASE WHEN $10 THEN $11 ELSE domain END,
             updated_at = COALESCE($12, updated_at)
           WHERE id = $1`,
          [
            id,
            p.productSku ?? null,
            p.seats ?? null,
            p.termMonths ?? null,
            p.expiresAt ?? null,
            p.status ?? null,
            'vendorOrderRef' in p,
            p.vendorOrderRef ?? null,
            p.lastRenewalOrderId ?? null,
            'domain' in p,
            p.domain ?? null,
            p.updatedAt ?? null,
          ],
        );
      },
      listExpiringBetween: (from, to, limit) =>
        many(
          `SELECT * FROM subscriptions WHERE status IN ('active','pending') AND expires_at >= $1 AND expires_at < $2
           ORDER BY expires_at, id LIMIT $3`,
          [from, to, limit],
          toSubscription,
        ),
      listPendingWithActiveOrder: (limit) =>
        many(
          `SELECT s.* FROM subscriptions s JOIN orders o ON o.id = s.created_from_order_id
           WHERE s.status = 'pending' AND o.state = 'active' ORDER BY s.created_at, s.id LIMIT $1`,
          [limit],
          toSubscription,
        ),
    },
    invoices: {
      async insert(i) {
        await q(
          `INSERT INTO invoices (id, customer_id, order_id, charge_id, kind, siat_number, cuf, issued_on, pdf_ref, legal_name, nit, created_by, created_at,
             status, provider, provider_ref, pdf_sha256, validated_at, voided_at, void_reason_code, void_case_id, job_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
          [
            i.id,
            i.customerId,
            i.orderId,
            i.chargeId,
            i.kind,
            i.siatNumber,
            i.cuf,
            i.issuedOn,
            i.pdfRef,
            i.legalName,
            i.nit,
            i.createdBy,
            i.createdAt,
            i.status ?? null,
            i.provider ?? null,
            i.providerRef ?? null,
            i.pdfSha256 ?? null,
            i.validatedAt ?? null,
            i.voidedAt ?? null,
            i.voidReasonCode ?? null,
            i.voidCaseId ?? null,
            i.jobId ?? null,
          ],
        );
      },
      get: (id) => one(`SELECT ${INVOICE_COLS} FROM invoices WHERE id = $1`, [id], toInvoice),
      async update(id, patch) {
        const { sets, values } = setClause(patch, INVOICE_PATCH_COLUMNS, 1);
        if (sets.length === 0) return;
        await q(`UPDATE invoices SET ${sets.join(', ')} WHERE id = $1`, [id, ...values]);
      },
      getByChargeKind: (chargeId, kind) =>
        one(
          `SELECT ${INVOICE_COLS} FROM invoices WHERE charge_id = $1 AND kind = $2`,
          [chargeId, kind],
          toInvoice,
        ),
      listForCustomer: (customerId) =>
        many(
          `SELECT ${INVOICE_COLS} FROM invoices WHERE customer_id = $1 ORDER BY issued_on DESC, created_at DESC`,
          [customerId],
          toInvoice,
        ),
      async fillMissingBillingIdentity(customerId, identity) {
        const r = await q(
          `UPDATE invoices SET legal_name = COALESCE(legal_name, $2), nit = COALESCE(nit, $3)
            WHERE customer_id = $1
              AND (($2::text IS NOT NULL AND legal_name IS NULL) OR ($3::text IS NOT NULL AND nit IS NULL))
              AND NOT EXISTS (SELECT 1 FROM billing_identities b
                              WHERE b.order_id = invoices.order_id AND NOT b.invoice_requested)`,
          [customerId, identity.legalName, identity.nit],
        );
        return r.rowCount ?? 0;
      },
    },
    orderLinks: {
      async insertIfNew(l) {
        const r = await q(
          `INSERT INTO customer_order_links (order_id, customer_id, subscription_id, effect, applied_at)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (order_id) DO NOTHING`,
          [l.orderId, l.customerId, l.subscriptionId, l.effect, l.appliedAt],
        );
        return r.rowCount === 1;
      },
      get: (orderId) => one('SELECT * FROM customer_order_links WHERE order_id = $1', [orderId], toOrderLink),
      async update(orderId, p) {
        await q(
          'UPDATE customer_order_links SET subscription_id = $2, effect = $3, applied_at = $4 WHERE order_id = $1',
          [orderId, p.subscriptionId, p.effect, p.appliedAt],
        );
      },
      listForCustomer: (customerId) =>
        many('SELECT * FROM customer_order_links WHERE customer_id = $1', [customerId], toOrderLink),
      async listPaidOrdersWithoutLink(limit) {
        const r = await q(
          `SELECT c.order_id, MIN(c.updated_at) AS paid_at FROM charges c
           JOIN orders o ON o.id = c.order_id JOIN leads ld ON ld.id = o.lead_id
           LEFT JOIN customer_order_links l ON l.order_id = c.order_id
           WHERE c.status = 'paid' AND l.order_id IS NULL AND ld.erased_at IS NULL
           GROUP BY c.order_id ORDER BY paid_at, c.order_id LIMIT $1`,
          [limit],
        );
        return r.rows.map((x) => String(x.order_id));
      },
    },
    otp: {
      async invalidateOpen(emailHash, at) {
        const r = await q(
          `UPDATE auth_otp_challenges SET invalidated_at = $2
           WHERE email_hash = $1 AND consumed_at IS NULL AND invalidated_at IS NULL`,
          [emailHash, at],
        );
        return r.rowCount ?? 0;
      },
      async insert(c) {
        await q(
          `INSERT INTO auth_otp_challenges (id, email_hash, code_hash, ip_hash, created_at, expires_at, attempts, max_attempts, consumed_at, invalidated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            c.id,
            c.emailHash,
            c.codeHash,
            c.ipHash,
            c.createdAt,
            c.expiresAt,
            c.attempts,
            c.maxAttempts,
            c.consumedAt,
            c.invalidatedAt,
          ],
        );
      },
      async countCreatedSince(emailHash, since) {
        const r = await q(
          'SELECT COUNT(*) AS n FROM auth_otp_challenges WHERE email_hash = $1 AND created_at > $2',
          [emailHash, since],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      async sumAttemptsSince(emailHash, since) {
        const r = await q(
          'SELECT COALESCE(SUM(attempts), 0) AS n FROM auth_otp_challenges WHERE email_hash = $1 AND created_at > $2',
          [emailHash, since],
        );
        return num(r.rows[0]?.n ?? 0);
      },
      findOpen: (emailHash) =>
        one(
          `SELECT * FROM auth_otp_challenges WHERE email_hash = $1 AND consumed_at IS NULL AND invalidated_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
          [emailHash],
          toOtp,
        ),
      // One conditional UPDATE: concurrent verifications each count, none can exceed max_attempts.
      registerAttempt: (id, at) =>
        one(
          `UPDATE auth_otp_challenges SET attempts = attempts + 1
           WHERE id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > $2
             AND attempts < max_attempts
           RETURNING *`,
          [id, at],
          toOtp,
        ),
      async consume(id, at) {
        const r = await q(
          `UPDATE auth_otp_challenges SET consumed_at = $2
           WHERE id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > $2`,
          [id, at],
        );
        return r.rowCount === 1;
      },
      async deleteCreatedBefore(before) {
        return (await q('DELETE FROM auth_otp_challenges WHERE created_at < $1', [before])).rowCount ?? 0;
      },
      async deleteForEmail(emailHash) {
        await q('DELETE FROM auth_otp_challenges WHERE email_hash = $1', [emailHash]);
      },
    },
    sessions: {
      async insert(x) {
        await q(
          `INSERT INTO customer_sessions (id, token_hash, customer_id, contact_id, method, google_hd, created_at, last_seen_at, expires_at, revoked_at, revoked_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            x.id,
            x.tokenHash,
            x.customerId,
            x.contactId,
            x.method,
            x.googleHd,
            x.createdAt,
            x.lastSeenAt,
            x.expiresAt,
            x.revokedAt,
            x.revokedReason,
          ],
        );
      },
      getByTokenHash: (h) => one('SELECT * FROM customer_sessions WHERE token_hash = $1', [h], toSession),
      async touch(id, at) {
        await q('UPDATE customer_sessions SET last_seen_at = GREATEST(last_seen_at, $2) WHERE id = $1', [
          id,
          at,
        ]);
      },
      async revoke(id, at, reason) {
        await q(
          'UPDATE customer_sessions SET revoked_at = $2, revoked_reason = $3 WHERE id = $1 AND revoked_at IS NULL',
          [id, at, reason],
        );
      },
      async revokeForCustomer(customerId, at, reason) {
        const r = await q(
          `UPDATE customer_sessions SET revoked_at = $2, revoked_reason = $3
           WHERE customer_id = $1 AND revoked_at IS NULL`,
          [customerId, at, reason],
        );
        return r.rowCount ?? 0;
      },
      async deleteEndedBefore(before) {
        return (
          (
            await q(
              'DELETE FROM customer_sessions WHERE expires_at < $1 OR (revoked_at IS NOT NULL AND revoked_at < $1)',
              [before],
            )
          ).rowCount ?? 0
        );
      },
      async deleteForCustomer(customerId) {
        await q('DELETE FROM customer_sessions WHERE customer_id = $1', [customerId]);
      },
      listForCustomer: (customerId) =>
        many(
          'SELECT * FROM customer_sessions WHERE customer_id = $1 ORDER BY created_at',
          [customerId],
          toSession,
        ),
    },
    billingIdentities: {
      get: (orderId) => one('SELECT * FROM billing_identities WHERE order_id = $1', [orderId], toBilling),
      async upsert(b) {
        await q(
          `INSERT INTO billing_identities (order_id, invoice_requested, document_type, document_number, complement, legal_name,
             invoice_email, nit_verification, exception_code, exception_approved_by, source, set_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT (order_id) DO UPDATE SET invoice_requested = EXCLUDED.invoice_requested,
             document_type = EXCLUDED.document_type,
             document_number = EXCLUDED.document_number, complement = EXCLUDED.complement,
             legal_name = EXCLUDED.legal_name, invoice_email = EXCLUDED.invoice_email,
             nit_verification = EXCLUDED.nit_verification, exception_code = EXCLUDED.exception_code,
             exception_approved_by = EXCLUDED.exception_approved_by, source = EXCLUDED.source,
             set_by = EXCLUDED.set_by, updated_at = EXCLUDED.updated_at`,
          [
            b.orderId,
            b.invoiceRequested,
            b.documentType,
            b.documentNumber,
            b.complement,
            b.legalName,
            b.invoiceEmail,
            b.nitVerification,
            b.exceptionCode,
            b.exceptionApprovedBy,
            b.source,
            b.setBy,
            b.createdAt,
            b.updatedAt,
          ],
        );
      },
      listForOrders: (ids) =>
        ids.length === 0
          ? Promise.resolve([])
          : many(
              'SELECT * FROM billing_identities WHERE order_id = ANY($1::text[]) ORDER BY order_id',
              [ids],
              toBilling,
            ),
      listNotRequested: (limit) =>
        many(
          'SELECT * FROM billing_identities WHERE NOT invoice_requested ORDER BY updated_at DESC, order_id LIMIT $1',
          [limit],
          toBilling,
        ),
    },
    invoiceSmokeJobs: {
      async insert(x) {
        await q(
          `INSERT INTO invoice_smoke_jobs (id, is_test, provider_reference, idempotency_key, request_message_id, request_email_id,
             status, last_error_code, delivery_email, sent_at, match_method, needs_review_reason, pdf_ref, pdf_sha256,
             inbound_email_id, validated_at, delivery_status, delivery_email_id, delivered_at, created_by, created_at, updated_at)
           VALUES ($1,true,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
          [
            x.id,
            x.providerReference,
            x.idempotencyKey,
            x.requestMessageId,
            x.requestEmailId,
            x.status,
            x.lastErrorCode,
            x.deliveryEmail,
            x.sentAt,
            x.matchMethod,
            x.needsReviewReason,
            x.pdfRef,
            x.pdfSha256,
            x.inboundEmailId,
            x.validatedAt,
            x.deliveryStatus,
            x.deliveryEmailId,
            x.deliveredAt,
            x.createdBy,
            x.createdAt,
            x.updatedAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM invoice_smoke_jobs WHERE id = $1', [id], toSmokeJob),
      getByReference: (ref) =>
        one('SELECT * FROM invoice_smoke_jobs WHERE provider_reference = $1', [ref], toSmokeJob),
      findByMessageIds: (ids) => {
        const wanted = [...new Set(ids.map(normalizeMessageId))];
        if (wanted.length === 0) return Promise.resolve([]);
        return many(
          `SELECT * FROM invoice_smoke_jobs WHERE lower(btrim(request_message_id, '<>')) = ANY($1::text[]) ORDER BY id`,
          [wanted],
          toSmokeJob,
        );
      },
      findByOutboundEmailId: (emailId) =>
        one(
          'SELECT * FROM invoice_smoke_jobs WHERE request_email_id = $1 ORDER BY id LIMIT 1',
          [emailId],
          toSmokeJob,
        ),
      async update(id, patch) {
        const { sets, values } = setClause(patch, SMOKE_COLUMNS, 1);
        if (sets.length === 0) return;
        await q(`UPDATE invoice_smoke_jobs SET ${sets.join(', ')} WHERE id = $1`, [id, ...values]);
      },
      async transition(id, from, patch) {
        const { sets, values } = setClause(patch, SMOKE_COLUMNS, 2);
        if (sets.length === 0) return false;
        const r = await q(
          `UPDATE invoice_smoke_jobs SET ${sets.join(', ')} WHERE id = $1 AND status = ANY($2::text[])`,
          [id, [...from], ...values],
        );
        return r.rowCount === 1;
      },
    },
    invoiceJobs: {
      async insertIfNew(x) {
        const r = await q(
          `INSERT INTO invoice_jobs (id, charge_id, order_id, seq, idempotency_key, status, attempts, next_attempt_at, locked_until, lock_token, paid_at, last_error_code, provider, provider_reference, request_message_id, last_message_id, request_email_id, sent_at, send_outcome_unknown_at, sla_due_at, resend_count, add_users_quantity, needs_review_reason, invoice_number, pdf_ref, pdf_sha256, pdf_content_check, inbound_email_id, validated_at, escalated_at, escalation_reason, email_queued_at, emailed_at, email_attempts, void_requested_at, void_message_id, void_email_id, voided_at, void_reason_code, void_case_id, created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43)
           ON CONFLICT (charge_id, seq) DO NOTHING`,
          [
            x.id,
            x.chargeId,
            x.orderId,
            x.seq,
            x.idempotencyKey,
            x.status,
            x.attempts,
            x.nextAttemptAt,
            x.lockedUntil,
            x.lockToken,
            x.paidAt,
            x.lastErrorCode,
            x.provider,
            x.providerReference,
            x.requestMessageId,
            x.lastMessageId,
            x.requestEmailId,
            x.sentAt,
            x.sendOutcomeUnknownAt,
            x.slaDueAt,
            x.resendCount,
            x.addUsersQuantity,
            x.needsReviewReason,
            x.invoiceNumber,
            x.pdfRef,
            x.pdfSha256,
            x.pdfContentCheck,
            x.inboundEmailId,
            x.validatedAt,
            x.escalatedAt,
            x.escalationReason,
            x.emailQueuedAt,
            x.emailedAt,
            x.emailAttempts,
            x.voidRequestedAt,
            x.voidMessageId,
            x.voidEmailId,
            x.voidedAt,
            x.voidReasonCode,
            x.voidCaseId,
            x.createdBy,
            x.createdAt,
            x.updatedAt,
          ],
        );
        return r.rowCount === 1;
      },
      get: (id) => one('SELECT * FROM invoice_jobs WHERE id = $1', [id], toJob),
      getByReference: (ref) => one('SELECT * FROM invoice_jobs WHERE provider_reference = $1', [ref], toJob),
      findByMessageIds: (ids) => {
        const wanted = [...new Set(ids.map(normalizeMessageId))];
        if (wanted.length === 0) return Promise.resolve([]);
        // Stored with angle brackets as sent; compared normalized (lowercase, no brackets).
        const norm = (c: string) => `lower(btrim(${c}, '<>'))`;
        return many(
          `SELECT * FROM invoice_jobs WHERE ${norm('request_message_id')} = ANY($1::text[])
             OR ${norm('last_message_id')} = ANY($1::text[]) OR ${norm('void_message_id')} = ANY($1::text[])
           ORDER BY id`,
          [wanted],
          toJob,
        );
      },
      findByOutboundEmailId: (emailId) =>
        one(
          'SELECT * FROM invoice_jobs WHERE request_email_id = $1 OR void_email_id = $1 ORDER BY id LIMIT 1',
          [emailId],
          toJob,
        ),
      listForCharge: (chargeId) =>
        many('SELECT * FROM invoice_jobs WHERE charge_id = $1 ORDER BY seq', [chargeId], toJob),
      async listDue(now, limit) {
        const r = await q(
          `SELECT id FROM invoice_jobs WHERE status IN ('queued','sending','failed_retryable')
             AND ${JOB_CLAIMABLE_SQL.replaceAll('$2', '$1')} ORDER BY next_attempt_at, id LIMIT $2`,
          [now, limit],
        );
        return r.rows.map((x) => String(x.id));
      },
      // One statement: the row is locked with SKIP LOCKED (a concurrent worker gets nothing) and leased.
      claim: (id, now, leaseUntil, token) =>
        one(
          `UPDATE invoice_jobs SET status = 'sending', attempts = attempts + 1,
             locked_until = $3, lock_token = $4, updated_at = $2
           WHERE id = (SELECT id FROM invoice_jobs WHERE id = $1 AND ${JOB_CLAIMABLE_SQL} FOR UPDATE SKIP LOCKED)
           RETURNING *`,
          [id, now, leaseUntil, token],
          toJob,
        ),
      async patchLeased(id, token, patch) {
        const { sets, values } = setClause(
          { ...patch, lockToken: undefined, lockedUntil: undefined },
          JOB_COLUMNS,
          2,
        );
        if (sets.length === 0) return true;
        const r = await q(`UPDATE invoice_jobs SET ${sets.join(', ')} WHERE id = $1 AND lock_token = $2`, [
          id,
          token,
          ...values,
        ]);
        return r.rowCount === 1;
      },
      async finish(id, token, patch) {
        const { sets, values } = setClause(
          { ...patch, lockToken: undefined, lockedUntil: undefined },
          JOB_COLUMNS,
          2,
        );
        const r = await q(
          `UPDATE invoice_jobs SET ${[...sets, 'lock_token = NULL', 'locked_until = NULL'].join(', ')}
           WHERE id = $1 AND lock_token = $2`,
          [id, token, ...values],
        );
        return r.rowCount === 1;
      },
      async update(id, patch) {
        const { sets, values } = setClause(patch, JOB_COLUMNS, 1);
        if (sets.length === 0) return;
        await q(`UPDATE invoice_jobs SET ${sets.join(', ')} WHERE id = $1`, [id, ...values]);
      },
      async transition(id, from, patch, now) {
        const { sets, values } = setClause(
          { ...patch, lockToken: undefined, lockedUntil: undefined },
          JOB_COLUMNS,
          2,
        );
        const r = await q(
          `UPDATE invoice_jobs SET ${[...sets, 'lock_token = NULL', 'locked_until = NULL'].join(', ')}
           WHERE id = $1 AND status = ANY($2::text[]) AND (locked_until IS NULL OR locked_until < $${values.length + 3})`,
          [id, [...from], ...values, now],
        );
        return r.rowCount === 1;
      },
      listSlaDue: (now, limit) =>
        many(
          `SELECT * FROM invoice_jobs WHERE status = 'sent_to_provider' AND escalated_at IS NULL
             AND sla_due_at <= $1 ORDER BY sla_due_at, id LIMIT $2`,
          [now, limit],
          toJob,
        ),
      listEmailPending: (limit) =>
        many(
          `SELECT * FROM invoice_jobs WHERE status = 'validated'
             AND email_queued_at IS NOT NULL AND emailed_at IS NULL
           ORDER BY paid_at, id LIMIT $1`,
          [limit],
          toJob,
        ),
      async countByStatus() {
        const r = await q(
          `SELECT status, COUNT(*) AS n, COUNT(escalated_at) AS e FROM invoice_jobs GROUP BY status ORDER BY status`,
        );
        return r.rows.map((x) => ({ status: x.status, count: num(x.n), escalated: num(x.e) }));
      },
      list: (qq) =>
        many(
          `SELECT * FROM invoice_jobs WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC, id DESC LIMIT $2`,
          [qq.status, qq.limit],
          toJob,
        ),
    },
    inboundEmails: {
      async insertIfNew(x) {
        const r = await q(
          `INSERT INTO inbound_emails (id, provider_email_id, svix_id, received_at, from_address, from_hash, subject, status,
             reason, matched_job_id, attachment_sha256, fiscal_document_ref, attempts, locked_until, processed_at, smoke_job_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT DO NOTHING`,
          [
            x.id,
            x.providerEmailId,
            x.svixId,
            x.receivedAt,
            x.fromAddress,
            x.fromHash,
            x.subject,
            x.status,
            x.reason,
            x.matchedJobId,
            x.attachmentSha256,
            x.fiscalDocumentRef,
            x.attempts,
            x.lockedUntil,
            x.processedAt,
            x.smokeJobId,
          ],
        );
        return r.rowCount === 1;
      },
      async recordWebhookDelivery(svixId, eventType, at) {
        const r = await q(
          `INSERT INTO email_webhook_events (svix_id, event_type, received_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [svixId, eventType.slice(0, 60), at],
        );
        return r.rowCount === 1;
      },
      get: (id) => one('SELECT * FROM inbound_emails WHERE id = $1', [id], toInbound),
      async listPending(now, limit) {
        const r = await q(
          `SELECT id FROM inbound_emails WHERE ${INBOUND_CLAIMABLE_SQL.replaceAll('$2', '$1')}
           ORDER BY received_at, id LIMIT $2`,
          [now, limit],
        );
        return r.rows.map((x) => String(x.id));
      },
      claim: (id, now, leaseUntil) =>
        one(
          `UPDATE inbound_emails SET status = 'processing', locked_until = $3
           WHERE id = (SELECT id FROM inbound_emails WHERE id = $1 AND ${INBOUND_CLAIMABLE_SQL} FOR UPDATE SKIP LOCKED)
           RETURNING *`,
          [id, now, leaseUntil],
          toInbound,
        ),
      async update(id, patch) {
        const { sets, values } = setClause(patch, INBOUND_COLUMNS, 1);
        if (sets.length === 0) return;
        await q(`UPDATE inbound_emails SET ${sets.join(', ')} WHERE id = $1`, [id, ...values]);
      },
      async updateIf(id, expect, patch) {
        const withLease = expect.lockedUntil !== undefined;
        const { sets, values } = setClause(patch, INBOUND_COLUMNS, withLease ? 3 : 2);
        if (sets.length === 0) return false;
        const r = await q(
          `UPDATE inbound_emails SET ${sets.join(', ')} WHERE id = $1 AND status = $2${
            withLease ? ' AND locked_until IS NOT DISTINCT FROM $3::timestamptz' : ''
          }`,
          withLease ? [id, expect.status, expect.lockedUntil, ...values] : [id, expect.status, ...values],
        );
        return r.rowCount === 1;
      },
      list: (qq) =>
        many(
          `SELECT * FROM inbound_emails WHERE ($1::text IS NULL OR status = $1) ORDER BY received_at DESC, id DESC LIMIT $2`,
          [qq.status, qq.limit],
          toInbound,
        ),
      async countByStatus() {
        const r = await q('SELECT status, COUNT(*) AS n FROM inbound_emails GROUP BY status ORDER BY status');
        return r.rows.map((x) => ({ status: x.status, count: num(x.n) }));
      },
      async purge(o) {
        const a = await q('DELETE FROM email_webhook_events WHERE received_at < $1', [o.webhookEventsBefore]);
        const b = await q(
          `DELETE FROM inbound_emails i WHERE i.received_at < $1 AND i.fiscal_document_ref IS NULL
             AND NOT EXISTS (SELECT 1 FROM invoice_jobs j WHERE j.inbound_email_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM invoice_smoke_jobs s WHERE s.inbound_email_id = i.id)`,
          [o.inboundBefore],
        );
        return (a.rowCount ?? 0) + (b.rowCount ?? 0);
      },
    },
    reminders: {
      async insertIfNew(x) {
        const r = await q(
          `INSERT INTO renewal_reminders (id, subscription_id, cycle_expires_at, milestone_days, channel, contact_id, outbox_id, status, reason, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
          [
            x.id,
            x.subscriptionId,
            x.cycleExpiresAt,
            x.milestoneDays,
            x.channel,
            x.contactId,
            x.outboxId,
            x.status,
            x.reason,
            x.createdAt,
          ],
        );
        return r.rowCount === 1;
      },
      async setOutbox(id, outboxId) {
        await q('UPDATE renewal_reminders SET outbox_id = $2 WHERE id = $1', [id, outboxId]);
      },
      listForSubscription: (id) =>
        many(
          'SELECT * FROM renewal_reminders WHERE subscription_id = $1 ORDER BY created_at, id',
          [id],
          toReminder,
        ),
      async deleteForSubscription(id) {
        await q('DELETE FROM renewal_reminders WHERE subscription_id = $1', [id]);
      },
    },
    orderContacts: {
      get: (orderId) => one('SELECT * FROM order_contacts WHERE order_id = $1', [orderId], toOrderContact),
      async upsert(c) {
        await q(
          `INSERT INTO order_contacts (order_id, email, phone, phone_source, confirmed_at, email_verified_at,
             phone_verified_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (order_id) DO UPDATE SET email = EXCLUDED.email, phone = EXCLUDED.phone,
             phone_source = EXCLUDED.phone_source, confirmed_at = EXCLUDED.confirmed_at,
             email_verified_at = EXCLUDED.email_verified_at, phone_verified_at = EXCLUDED.phone_verified_at,
             updated_at = EXCLUDED.updated_at`,
          [
            c.orderId,
            c.email,
            c.phone,
            c.phoneSource,
            c.confirmedAt,
            c.emailVerifiedAt,
            c.phoneVerifiedAt,
            c.createdAt,
            c.updatedAt,
          ],
        );
      },
      async deleteForOrders(ids) {
        if (ids.length === 0) return;
        await q('DELETE FROM order_contacts WHERE order_id = ANY($1::text[])', [ids]);
      },
      async deleteUpdatedBefore(before) {
        const r = await q('DELETE FROM order_contacts WHERE updated_at < $1', [before]);
        return r.rowCount ?? 0;
      },
      async findRecentOrderIdByEmail(email, since) {
        const r = await q(
          `SELECT o.id FROM order_contacts c JOIN orders o ON o.id = c.order_id
           WHERE c.email = $1 AND o.created_at >= $2 ORDER BY o.created_at DESC, o.id DESC LIMIT 1`,
          [email, since],
        );
        return r.rows[0] ? String(r.rows[0].id) : null;
      },
    },
    // Every state change is one conditional UPDATE (row lock + re-check under READ COMMITTED): concurrent applies of
    // one code have exactly one winner, and a reservation is never taken over by another order.
    discountCodes: {
      async insert(c) {
        await q(
          `INSERT INTO discount_codes (id, code, product_type, plan_sku, term_months, seats, final_amount_minor, currency,
             status, reserved_order_id, reserved_quote_id, reserved_at, used_order_id, used_at, disabled_at, note,
             created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [
            c.id,
            c.code,
            c.productType,
            c.planSku,
            c.termMonths,
            c.seats,
            c.finalAmountMinor,
            c.currency,
            c.status,
            c.reservedOrderId,
            c.reservedQuoteId,
            c.reservedAt,
            c.usedOrderId,
            c.usedAt,
            c.disabledAt,
            c.note,
            c.createdBy,
            c.createdAt,
            c.updatedAt,
          ],
        );
      },
      get: (id) => one('SELECT * FROM discount_codes WHERE id = $1', [id], toDiscountCode),
      getByCode: (code) => one('SELECT * FROM discount_codes WHERE code = $1', [code], toDiscountCode),
      getReservedForOrder: (orderId) =>
        one(
          `SELECT * FROM discount_codes WHERE status = 'reserved' AND reserved_order_id = $1`,
          [orderId],
          toDiscountCode,
        ),
      list: ({ status, limit }) =>
        many(
          `SELECT * FROM discount_codes WHERE ($1::text IS NULL OR status = $1)
           ORDER BY created_at DESC, id DESC LIMIT $2`,
          [status ?? null, limit],
          toDiscountCode,
        ),
      reserve: (id, orderId, quoteId, at) =>
        one(
          `UPDATE discount_codes SET status = 'reserved', reserved_order_id = $2, reserved_quote_id = $3,
             reserved_at = $4, updated_at = $4
           WHERE id = $1 AND status = 'active' RETURNING *`,
          [id, orderId, quoteId, at],
          toDiscountCode,
        ),
      async release(id, orderId, at) {
        const r = await q(
          `UPDATE discount_codes SET status = 'active', reserved_order_id = NULL, reserved_quote_id = NULL,
             reserved_at = NULL, updated_at = $3
           WHERE id = $1 AND status = 'reserved' AND reserved_order_id = $2`,
          [id, orderId, at],
        );
        return (r.rowCount ?? 0) === 1;
      },
      async markUsed(id, orderId, at) {
        const r = await q(
          `UPDATE discount_codes SET status = 'used', used_order_id = $2, used_at = $3, reserved_order_id = NULL,
             reserved_quote_id = NULL, reserved_at = NULL, updated_at = $3
           WHERE id = $1 AND (status = 'active' OR (status = 'reserved' AND reserved_order_id = $2))`,
          [id, orderId, at],
        );
        return (r.rowCount ?? 0) === 1;
      },
      async disable(id, at, force) {
        const r = await q(
          `UPDATE discount_codes SET status = 'disabled', disabled_at = $2, reserved_order_id = NULL,
             reserved_quote_id = NULL, reserved_at = NULL, updated_at = $2
           WHERE id = $1 AND (status = 'active' OR ($3::boolean AND status = 'reserved'))`,
          [id, at, force],
        );
        return (r.rowCount ?? 0) === 1;
      },
      async appendEvent(e) {
        await q(
          `INSERT INTO discount_code_events (id, code_id, kind, order_id, lead_id, conversation_key_hash, reason, actor, at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [e.id, e.codeId, e.kind, e.orderId, e.leadId, e.conversationKeyHash, e.reason, e.actor, e.at],
        );
      },
      listEvents: (codeId) =>
        many(
          'SELECT * FROM discount_code_events WHERE code_id = $1 ORDER BY at, id',
          [codeId],
          toDiscountEvent,
        ),
      async countRejectedSince(by, since) {
        const r = await q<{ n: string }>(
          `SELECT count(*) AS n FROM discount_code_events
           WHERE kind = 'rejected' AND at >= $1
             AND ($2::text IS NULL OR order_id = $2)
             AND ($3::text IS NULL OR lead_id = $3)
             AND ($4::text IS NULL OR conversation_key_hash = $4)`,
          [since, by.orderId ?? null, by.leadId ?? null, by.conversationKeyHash ?? null],
        );
        return num(r.rows[0]?.n ?? 0);
      },
    },
    contactVerifications: {
      async insert(v) {
        try {
          await q(
            `INSERT INTO contact_verifications (id, lead_id, conversation_key_hash, channel, value_hash, code_hash,
               created_at, expires_at, attempts, max_attempts, verified_at, verified_until, invalidated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [
              v.id,
              v.leadId,
              v.conversationKeyHash,
              v.channel,
              v.valueHash,
              v.codeHash,
              v.createdAt,
              v.expiresAt,
              v.attempts,
              v.maxAttempts,
              v.verifiedAt,
              v.verifiedUntil,
              v.invalidatedAt,
            ],
          );
        } catch (e) {
          if (isUniqueViolation(e)) throw new DomainError('conflict', 'Duplicate record (contact code)');
          throw e;
        }
      },
      async invalidateOpen(leadId, conv, channel, at) {
        await q(
          `UPDATE contact_verifications SET invalidated_at = $4
           WHERE lead_id = $1 AND conversation_key_hash = $2 AND channel = $3
             AND verified_at IS NULL AND invalidated_at IS NULL`,
          [leadId, conv, channel, at],
        );
      },
      latestPending: (leadId, conv, channel) =>
        one(
          `SELECT * FROM contact_verifications
           WHERE lead_id = $1 AND conversation_key_hash = $2 AND ($3::text IS NULL OR channel = $3::text)
             AND verified_at IS NULL AND invalidated_at IS NULL
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          [leadId, conv, channel],
          toContactVerification,
        ),
      registerAttempt: (id, now) =>
        one(
          `UPDATE contact_verifications SET attempts = attempts + 1
           WHERE id = $1 AND verified_at IS NULL AND invalidated_at IS NULL AND expires_at > $2
             AND attempts < max_attempts
           RETURNING *`,
          [id, now],
          toContactVerification,
        ),
      async markVerified(id, at, until) {
        const r = await q(
          `UPDATE contact_verifications SET verified_at = $2, verified_until = $3
           WHERE id = $1 AND verified_at IS NULL AND invalidated_at IS NULL`,
          [id, at, until],
        );
        return (r.rowCount ?? 0) === 1;
      },
      listVerified: (leadId, conv, channel, now, valueHash) =>
        many(
          `SELECT * FROM contact_verifications
           WHERE lead_id = $1 AND conversation_key_hash = $2 AND channel = $3 AND verified_until > $4
             AND ($5::text IS NULL OR value_hash = $5::text)
           ORDER BY created_at DESC, id DESC`,
          [leadId, conv, channel, now, valueHash ?? null],
          toContactVerification,
        ),
      async countForValueSince(channel, valueHash, since) {
        const r = await q(
          `SELECT count(*)::int AS n FROM contact_verifications
           WHERE channel = $1 AND value_hash = $2 AND created_at >= $3`,
          [channel, valueHash, since],
        );
        return Number(r.rows[0]?.n ?? 0);
      },
      async countForConversationSince(conv, since) {
        const r = await q(
          `SELECT count(*)::int AS n FROM contact_verifications
           WHERE conversation_key_hash = $1 AND created_at >= $2`,
          [conv, since],
        );
        return Number(r.rows[0]?.n ?? 0);
      },
      async sumAttemptsForValueSince(channel, valueHash, since) {
        const r = await q(
          `SELECT coalesce(sum(attempts), 0)::int AS n FROM contact_verifications
           WHERE channel = $1 AND value_hash = $2 AND created_at >= $3`,
          [channel, valueHash, since],
        );
        return Number(r.rows[0]?.n ?? 0);
      },
      async deleteForLead(leadId) {
        await q('DELETE FROM contact_verifications WHERE lead_id = $1', [leadId]);
      },
      async deleteExpiredBefore(before) {
        const r = await q(
          `DELETE FROM contact_verifications
           WHERE expires_at < $1 AND (verified_until IS NULL OR verified_until < $1)`,
          [before],
        );
        return r.rowCount ?? 0;
      },
    },
    orderLookupCodes: {
      async insert(c) {
        await q(
          `INSERT INTO order_lookup_codes (id, order_id, conversation_key_hash, code_hash, expires_at, attempts,
             consumed_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            c.id,
            c.orderId,
            c.conversationKeyHash,
            c.codeHash,
            c.expiresAt,
            c.attempts,
            c.consumedAt,
            c.createdAt,
          ],
        );
      },
      listOpenForConversation: (conv, now, maxAttempts) =>
        many(
          `SELECT * FROM order_lookup_codes WHERE conversation_key_hash = $1 AND consumed_at IS NULL
             AND expires_at > $2 AND attempts < $3 ORDER BY created_at DESC, id DESC`,
          [conv, now, maxAttempts],
          toLookupCode,
        ),
      async incrementAttempts(ids) {
        if (ids.length === 0) return;
        await q('UPDATE order_lookup_codes SET attempts = attempts + 1 WHERE id = ANY($1::text[])', [ids]);
      },
      async consume(id, at) {
        const r = await q(
          'UPDATE order_lookup_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL',
          [id, at],
        );
        return (r.rowCount ?? 0) === 1;
      },
      async deleteExpiredBefore(before) {
        const r = await q('DELETE FROM order_lookup_codes WHERE expires_at < $1', [before]);
        return r.rowCount ?? 0;
      },
      async deleteForOrders(ids) {
        if (ids.length === 0) return;
        await q('DELETE FROM order_lookup_codes WHERE order_id = ANY($1::text[])', [ids]);
      },
    },
    orderNotices: {
      async insertIfNew(x) {
        const r = await q(
          `INSERT INTO order_notices (id, order_id, kind, status, attempts, next_attempt_at, locked_until, lock_token, email_outcome, whatsapp_outcome, last_error_code, created_at, updated_at, completed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (order_id, kind) DO NOTHING`,
          [
            x.id,
            x.orderId,
            x.kind,
            x.status,
            x.attempts,
            x.nextAttemptAt,
            x.lockedUntil,
            x.lockToken,
            x.emailOutcome,
            x.whatsappOutcome,
            x.lastErrorCode,
            x.createdAt,
            x.updatedAt,
            x.completedAt,
          ],
        );
        return r.rowCount === 1;
      },
      get: (orderId, kind) =>
        one('SELECT * FROM order_notices WHERE order_id = $1 AND kind = $2', [orderId, kind], toOrderNotice),
      async listDue(now, limit) {
        const r = await q(
          `SELECT id FROM order_notices WHERE status IN ('pending','processing')
             AND ${NOTICE_CLAIMABLE_SQL.replaceAll('$2', '$1')} ORDER BY next_attempt_at, id LIMIT $2`,
          [now, limit],
        );
        return r.rows.map((x) => String(x.id));
      },
      // One statement: the row is locked with SKIP LOCKED (a concurrent worker gets nothing) and leased.
      claim: (id, now, leaseUntil, token) =>
        one(
          `UPDATE order_notices SET status = 'processing', attempts = attempts + 1,
             locked_until = $3, lock_token = $4, updated_at = $2
           WHERE id = (SELECT id FROM order_notices WHERE id = $1 AND ${NOTICE_CLAIMABLE_SQL} FOR UPDATE SKIP LOCKED)
           RETURNING *`,
          [id, now, leaseUntil, token],
          toOrderNotice,
        ),
      async patchLeased(id, token, patch) {
        const { sets, values } = setClause(patch, NOTICE_COLUMNS, 2);
        if (sets.length === 0) return true;
        const r = await q(`UPDATE order_notices SET ${sets.join(', ')} WHERE id = $1 AND lock_token = $2`, [
          id,
          token,
          ...values,
        ]);
        return r.rowCount === 1;
      },
    },
    workspaceSetups: {
      async insertIfNew(x) {
        const cols = ['order_id', 'rc_order_id', 'created_at', ...Object.values(SETUP_COLUMNS)];
        const vals: unknown[] = [
          x.orderId,
          x.rcOrderId,
          x.createdAt,
          ...Object.keys(SETUP_COLUMNS).map((k) => x[k as keyof WorkspaceSetup]),
        ];
        const r = await q(
          `INSERT INTO workspace_setups (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})
           ON CONFLICT (order_id) DO NOTHING`,
          vals,
        );
        return r.rowCount === 1;
      },
      get: (orderId) =>
        one('SELECT * FROM workspace_setups WHERE order_id = $1', [orderId], toWorkspaceSetup),
      listForOrders: (ids) =>
        ids.length === 0
          ? Promise.resolve([])
          : many('SELECT * FROM workspace_setups WHERE order_id = ANY($1)', [ids], toWorkspaceSetup),
      async listDue(now, limit) {
        const r = await q(
          `SELECT order_id FROM workspace_setups WHERE ${SETUP_CLAIMABLE_SQL.replaceAll('$2', '$1')}
           ORDER BY next_attempt_at NULLS FIRST, order_id LIMIT $2`,
          [now, limit],
        );
        return r.rows.map((x) => String(x.order_id));
      },
      // One statement: the row is locked with SKIP LOCKED (a concurrent worker gets nothing) and leased.
      claim: (orderId, now, leaseUntil, token) =>
        one(
          `UPDATE workspace_setups SET
             attempts = attempts + CASE WHEN status = 'admin_pending' THEN 1 ELSE 0 END,
             notice_attempts = notice_attempts + CASE WHEN status = 'admin_created' THEN 1 ELSE 0 END,
             locked_until = $3, lock_token = $4, updated_at = $2
           WHERE order_id = (SELECT order_id FROM workspace_setups WHERE order_id = $1 AND ${SETUP_CLAIMABLE_SQL}
             FOR UPDATE SKIP LOCKED)
           RETURNING *`,
          [orderId, now, leaseUntil, token],
          toWorkspaceSetup,
        ),
      async patchLeased(orderId, token, patch) {
        const { sets, values } = setClause(patch, SETUP_COLUMNS, 2);
        if (sets.length === 0) return true;
        const r = await q(
          `UPDATE workspace_setups SET ${sets.join(', ')} WHERE order_id = $1 AND lock_token = $2`,
          [orderId, token, ...values],
        );
        return r.rowCount === 1;
      },
      listAwaitingDomain: (limit) =>
        many(
          `SELECT * FROM workspace_setups WHERE status = 'awaiting_domain_verification'
           ORDER BY COALESCE(notice_sent_at, created_at), order_id LIMIT $1`,
          [limit],
          toWorkspaceSetup,
        ),
      async markOnce(orderId, field, at) {
        const col = SETUP_COLUMNS[field];
        if (!col) throw new Error(`unknown field ${field}`);
        const r = await q(
          `UPDATE workspace_setups SET ${col} = $2, updated_at = $2 WHERE order_id = $1 AND ${col} IS NULL`,
          [orderId, at],
        );
        return r.rowCount === 1;
      },
      async transition(orderId, from, to, at, lastErrorCode) {
        const r = await q(
          `UPDATE workspace_setups SET status = $3, updated_at = $4${lastErrorCode !== undefined ? ', last_error_code = $5' : ''}
           WHERE order_id = $1 AND status = $2`,
          lastErrorCode !== undefined ? [orderId, from, to, at, lastErrorCode] : [orderId, from, to, at],
        );
        return r.rowCount === 1;
      },
    },
    rc: {
      async lockState() {
        await q('SELECT id FROM rc_balance_state WHERE id = 1 FOR UPDATE');
      },
      async insertGate(g) {
        await q(
          `INSERT INTO rc_order_gates (order_id, mode, currency, cost_minor, required_minor, cost_source, eta,
             notice_accepted_at, paid_at, sla_due_at, awaiting_since, sla_breached_at, activated_at, released_at,
             created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [
            g.orderId,
            g.mode,
            g.currency,
            g.costMinor,
            g.requiredMinor,
            g.costSource,
            g.eta,
            g.noticeAcceptedAt,
            g.paidAt,
            g.slaDueAt,
            g.awaitingSince,
            g.slaBreachedAt,
            g.activatedAt,
            g.releasedAt,
            g.createdAt,
            g.updatedAt,
          ],
        );
      },
      getGate: (id) => one('SELECT * FROM rc_order_gates WHERE order_id = $1', [id], toGate),
      async updateGate(id, patch) {
        const set = rcSetClause(patch, GATE_PATCH_COLUMNS, 1);
        if (set.params.length === 0) return;
        await q(`UPDATE rc_order_gates SET ${set.sql} WHERE order_id = $1`, [id, ...set.params]);
      },
      async markSlaBreached(id, at) {
        const r = await q(
          'UPDATE rc_order_gates SET sla_breached_at = $2, updated_at = $2 WHERE order_id = $1 AND sla_breached_at IS NULL',
          [id, at],
        );
        return r.rowCount === 1;
      },
      async sumRequiredCreatedBetween(from, to, currency) {
        const r = await q(
          `SELECT COALESCE(SUM(required_minor), 0) AS s FROM rc_order_gates
           WHERE released_at IS NULL AND created_at >= $1 AND created_at < $2 AND currency = $3`,
          [from, to, currency],
        );
        return num(r.rows[0]?.s ?? 0);
      },
      listAwaitingBalance: (limit, opts = {}) =>
        many(
          `SELECT g.* FROM rc_order_gates g JOIN orders o ON o.id = g.order_id
           WHERE o.state = 'awaiting_balance'
           ORDER BY g.paid_at ASC NULLS LAST, g.created_at, g.order_id
           LIMIT $1${opts.lock ? ' FOR UPDATE OF o SKIP LOCKED' : ''}`,
          [limit],
          toGate,
        ),
      listSlaBreached: (now, limit) =>
        many(
          `SELECT g.* FROM rc_order_gates g JOIN orders o ON o.id = g.order_id
           WHERE o.state = 'awaiting_balance' AND g.sla_due_at IS NOT NULL AND g.sla_due_at <= $1
             AND g.sla_breached_at IS NULL
           ORDER BY g.sla_due_at, g.order_id LIMIT $2`,
          [now, limit],
          toGate,
        ),
      listLapsedPending: (limit) =>
        many(
          `SELECT g.* FROM rc_order_gates g JOIN orders o ON o.id = g.order_id
           WHERE g.mode = 'pending_balance' AND g.released_at IS NULL AND g.paid_at IS NULL
             AND o.state IN ('expired','cancelled')
           ORDER BY g.created_at LIMIT $1`,
          [limit],
          toGate,
        ),
      async insertReservation(r) {
        await q(
          `INSERT INTO rc_reservations (id, order_id, amount_minor, status, expires_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [r.id, r.orderId, r.amountMinor, r.status, r.expiresAt, r.createdAt, r.updatedAt],
        );
      },
      getReservation: (id) => one('SELECT * FROM rc_reservations WHERE order_id = $1', [id], toReservation),
      async updateReservation(id, patch, onlyIf = ['active']) {
        const set = rcSetClause(patch, RESERVATION_PATCH_COLUMNS, 2);
        if (set.params.length === 0) return false;
        const r = await q(
          `UPDATE rc_reservations SET ${set.sql} WHERE order_id = $1 AND status = ANY($2::text[])`,
          [id, [...onlyIf], ...set.params],
        );
        return r.rowCount === 1;
      },
      async sumActiveReservations(at, currency, exclude = null) {
        const r = await q(
          `SELECT COALESCE(SUM(r.amount_minor), 0) AS s FROM rc_reservations r
           WHERE r.status = 'active' AND (r.expires_at IS NULL OR r.expires_at > $1)
             AND ($2::text IS NULL OR r.order_id <> $2) AND ${RESERVATION_IN_CURRENCY('$3')}`,
          [at, exclude, currency],
        );
        return num(r.rows[0]?.s ?? 0);
      },
      expireDue: (at) =>
        many(
          `UPDATE rc_reservations SET status = 'expired', updated_at = $1
           WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= $1 RETURNING *`,
          [at],
          toReservation,
        ),
      reservationTotals: async (currency) =>
        (
          await q(
            `SELECT r.status, COUNT(*) AS n, COALESCE(SUM(r.amount_minor), 0) AS s
             FROM rc_reservations r WHERE ${RESERVATION_IN_CURRENCY('$1')}
             GROUP BY r.status ORDER BY r.status`,
            [currency],
          )
        ).rows.map((r) => ({ status: r.status, count: num(r.n), sumMinor: num(r.s) })),
      async awaitingBalanceTotals(currency) {
        const r = await q(
          `SELECT COUNT(*) AS n, COALESCE(SUM(g.required_minor), 0) AS s
           FROM rc_order_gates g JOIN orders o ON o.id = g.order_id
           WHERE o.state = 'awaiting_balance' AND g.currency = $1`,
          [currency],
        );
        return { count: num(r.rows[0]?.n ?? 0), sumRequiredMinor: num(r.rows[0]?.s ?? 0) };
      },
      async claimAlert(kind, at, minIntervalMs) {
        const r = await q(
          `INSERT INTO rc_alert_state (kind, last_sent_at) VALUES ($1, $2)
           ON CONFLICT (kind) DO UPDATE SET last_sent_at = EXCLUDED.last_sent_at
             WHERE rc_alert_state.last_sent_at <= $3
           RETURNING kind`,
          [kind, at, new Date(at.getTime() - minIntervalMs)],
        );
        return r.rowCount === 1;
      },
      appendLedger: async (e, at) => {
        if (!Number.isSafeInteger(e.amountMinor))
          throw new DomainError('invalid_input', 'Reseller provider ledger amount must be integer');
        const r = await q(
          `INSERT INTO rc_ledger (id, order_id, kind, currency, amount_minor, rc_order_id, balance_before_minor,
             balance_after_minor, detail, created_by, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [
            e.id,
            e.orderId,
            e.kind,
            e.currency,
            e.amountMinor,
            e.rcOrderId,
            e.balanceBeforeMinor,
            e.balanceAfterMinor,
            e.detail,
            e.createdBy,
            at,
          ],
        );
        return toRcLedger(r.rows[0] as Row);
      },
      async hasLedgerEntry(id, kind) {
        const r = await q('SELECT 1 FROM rc_ledger WHERE order_id = $1 AND kind = $2 LIMIT 1', [id, kind]);
        return (r.rowCount ?? 0) > 0;
      },
      listLedgerForOrder: (id) =>
        many('SELECT * FROM rc_ledger WHERE order_id = $1 ORDER BY seq', [id], toRcLedger),
      ledgerTotals: async () =>
        (
          await q(
            `SELECT kind, currency, COUNT(*) AS n, COALESCE(SUM(amount_minor), 0) AS s FROM rc_ledger
             GROUP BY kind, currency ORDER BY kind, currency`,
          )
        ).rows.map((r) => ({ kind: r.kind, currency: r.currency, count: num(r.n), sumMinor: num(r.s) })),
      async sumLedgerBetween(kind, from, to, currency) {
        const r = await q(
          `SELECT COALESCE(SUM(amount_minor), 0) AS s FROM rc_ledger
           WHERE kind = $1 AND created_at >= $2 AND created_at < $3 AND currency = $4`,
          [kind, from, to, currency],
        );
        return num(r.rows[0]?.s ?? 0);
      },
      getLimits: () => one('SELECT * FROM rc_limits WHERE id = 1', [], toLimits),
      async upsertLimits(l) {
        await q(
          `INSERT INTO rc_limits (id, max_order_usd_minor, max_day_usd_minor, effective_until,
             previous_order_usd_minor, previous_day_usd_minor, updated_at, audit_id)
           VALUES (1, $1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO UPDATE SET max_order_usd_minor = EXCLUDED.max_order_usd_minor,
             max_day_usd_minor = EXCLUDED.max_day_usd_minor, effective_until = EXCLUDED.effective_until,
             previous_order_usd_minor = EXCLUDED.previous_order_usd_minor,
             previous_day_usd_minor = EXCLUDED.previous_day_usd_minor, updated_at = EXCLUDED.updated_at,
             audit_id = EXCLUDED.audit_id`,
          [
            l.maxOrderUsdMinor,
            l.maxDayUsdMinor,
            l.effectiveUntil,
            l.previousOrderUsdMinor,
            l.previousDayUsdMinor,
            l.updatedAt,
            l.auditId,
          ],
        );
      },
      async revertExpiredLimits(at, auditId) {
        const r = await q(
          `UPDATE rc_limits SET max_order_usd_minor = previous_order_usd_minor,
             max_day_usd_minor = previous_day_usd_minor, effective_until = NULL, previous_order_usd_minor = NULL,
             previous_day_usd_minor = NULL, updated_at = $1, audit_id = $2
           WHERE id = 1 AND effective_until IS NOT NULL AND effective_until <= $1
             AND previous_order_usd_minor IS NOT NULL AND previous_day_usd_minor IS NOT NULL`,
          [at, auditId],
        );
        return r.rowCount === 1;
      },
      getFxRate: (pair) =>
        one(
          `SELECT pair, rate::text AS rate, source_url, to_char(rate_date, 'YYYY-MM-DD') AS rate_date_text,
             updated_at, audit_id FROM rc_fx_rate WHERE pair = $1`,
          [pair],
          toFxRate,
        ),
      async upsertFxRate(f) {
        await q(
          `INSERT INTO rc_fx_rate (pair, rate, source_url, rate_date, updated_at, audit_id)
           VALUES ($1, $2::numeric, $3, $4::date, $5, $6)
           ON CONFLICT (pair) DO UPDATE SET rate = EXCLUDED.rate, source_url = EXCLUDED.source_url,
             rate_date = EXCLUDED.rate_date, updated_at = EXCLUDED.updated_at, audit_id = EXCLUDED.audit_id`,
          [f.pair, rateToFixed6(f.rateMicros), f.sourceUrl, f.rateDate, f.updatedAt, f.auditId],
        );
      },
      async insertAdminAudit(e) {
        await q(
          `INSERT INTO rc_admin_audit (id, request_id, kind, old_value, new_value, forced, effective_until,
             requested_by, reason, actor, request_hash, created_at)
           VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11,$12)`,
          [
            e.id,
            e.requestId,
            e.kind,
            e.oldValue === null ? null : JSON.stringify(e.oldValue),
            JSON.stringify(e.newValue),
            e.forced,
            e.effectiveUntil,
            e.requestedBy,
            e.reason,
            e.actor,
            e.requestHash,
            e.createdAt,
          ],
        );
      },
      getAdminAuditByRequestId: (requestId) =>
        one('SELECT * FROM rc_admin_audit WHERE request_id = $1', [requestId], toAdminAudit),
      listAdminAudit: (kinds, limit) =>
        many(
          'SELECT * FROM rc_admin_audit WHERE kind = ANY($1::text[]) ORDER BY seq DESC LIMIT $2',
          [[...kinds], limit],
          toAdminAudit,
        ),
    },
  };
}

export function pgTx(pool: pg.Pool): TransactionRunner {
  return {
    async run(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await fn(createPgRepos(client, { pool, inTx: true }));
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
  };
}
