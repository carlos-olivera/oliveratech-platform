import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { boliviaDay, boliviaDayStart, boliviaParts, BOLIVIA_UTC_OFFSET_MINUTES } from './time.js';

/**
 * Customer accounts: customers, contacts, subscriptions, invoices/receipts, passwordless auth and
 * renewal reminders. Entities and pure rules only (no I/O).
 */

// ---------------------------------------------------------------- entities

export const CUSTOMER_STATUSES = ['active', 'suspended', 'closed'] as const;
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];

export interface Customer {
  id: string;
  /** Razón social for SIAT invoices; null until the board records it. */
  legalName: string | null;
  /** NIT as normalized digits; null until the board records it. */
  nit: string | null;
  primaryDomain: string | null;
  /** Origin lead (one customer per lead). */
  leadId: string;
  createdFromOrderId: string;
  status: CustomerStatus;
  createdAt: Date;
  updatedAt: Date;
  erasedAt: Date | null;
}

export type ContactKind = 'email' | 'phone';
export const CONTACT_ROLES = ['admin', 'billing'] as const;
export type ContactRole = (typeof CONTACT_ROLES)[number];

/**
 * Where a contact came from, when it matters for notices. `order_contact`: the contact e-mail / mobile the
 * customer read back and confirmed before the QR (set_contact_details) — a valid target of order notices and
 * renewal reminders without an OTP (it was confirmed in the purchase conversation), unlike other unverified
 * contacts.
 */
export const CONTACT_SOURCES = ['order_contact'] as const;
export type ContactSource = (typeof CONTACT_SOURCES)[number];

export interface CustomerContact {
  id: string;
  customerId: string;
  kind: ContactKind;
  /** Normalized: e-mails lowercase, phones `+` and digits. PII — never logged. */
  value: string;
  role: ContactRole;
  verifiedAt: Date | null;
  createdAt: Date;
  removedAt: Date | null;
  /** Absent/null = no special origin (lead handle, Mi cuenta, provisioning). */
  source?: ContactSource | null;
}

export const SUBSCRIPTION_STATUSES = ['pending', 'active', 'suspended', 'cancelled'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** A term product sold to a customer. Never renewed automatically (`autoRenew` is always false). */
export interface Subscription {
  id: string;
  customerId: string;
  domain: string | null;
  productType: string;
  /** SKU from the product catalogue (e.g. `ws-starter`). */
  productSku: string;
  seats: number;
  /** Term from the catalogue (`termsMonths`): 1 = monthly, 12 = annual. */
  termMonths: number;
  startsAt: Date;
  expiresAt: Date;
  /** Wholesaler (reseller provider) order id, when known. */
  vendorOrderRef: string | null;
  autoRenew: false;
  status: SubscriptionStatus;
  createdFromOrderId: string;
  lastRenewalOrderId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type InvoiceKind = 'invoice' | 'receipt';

export interface Invoice {
  id: string;
  customerId: string;
  orderId: string;
  chargeId: string;
  kind: InvoiceKind;
  siatNumber: string | null;
  cuf: string | null;
  /** La Paz calendar day of the payment, `YYYY-MM-DD`. */
  issuedOn: string;
  /** Opaque storage key of the PDF (DocumentStorage port); null for receipts rendered from charge data. */
  pdfRef: string | null;
  /**
   * Billing identity snapshot (razón social, NIT) taken when the row is created — receipts at the first
   * verified payment, SIAT invoices when recorded — or backfilled once the board records it (never
   * overwritten once set). Kept on subject erasure for about TAX_INVOICE_RETENTION_YEARS.
   */
  legalName: string | null;
  nit: string | null;
  createdBy: string;
  createdAt: Date;
  /** Automatic SIAT invoices (migration 007); absent/null for receipts and manually recorded invoices. */
  status?: InvoiceStatus | null;
  provider?: string | null;
  /** The provider reference (OT-FAC-XXXXXX) of the invoice job. */
  providerRef?: string | null;
  pdfSha256?: string | null;
  validatedAt?: Date | null;
  voidedAt?: Date | null;
  voidReasonCode?: number | null;
  voidCaseId?: string | null;
  jobId?: string | null;
}

export type InvoiceStatus = 'validated' | 'voided' | 'rejected';

/**
 * Intended retention of invoice/receipt rows and stored PDFs that carry NIT and razón social, counted
 * from `issued_on`. An operating assumption still to be confirmed with a lawyer (por confirmar con un
 * abogado); no statute is cited. Nothing deletes them automatically: a purge of invoice identity after
 * this period is a follow-up that waits for that confirmation. They are outside the RETENTION_DAYS purge.
 */
export const TAX_INVOICE_RETENTION_YEARS = 5;

export type OrderApplicationEffect =
  'customer_only' | 'subscription_created' | 'subscription_extended' | 'held_for_review';

/** What a paid order did to the customer's account. One row per order (exactly-once application). */
export interface CustomerOrderLink {
  orderId: string;
  customerId: string;
  subscriptionId: string | null;
  effect: OrderApplicationEffect;
  appliedAt: Date;
}

export interface OtpChallenge {
  id: string;
  emailHash: string;
  codeHash: string;
  ipHash: string | null;
  createdAt: Date;
  expiresAt: Date;
  attempts: number;
  maxAttempts: number;
  consumedAt: Date | null;
  invalidatedAt: Date | null;
}

export type SessionMethod = 'email_otp' | 'google';

export interface CustomerSession {
  id: string;
  tokenHash: string;
  customerId: string;
  /**
   * The contact that authenticated. Always set for sessions created by this code (there is no domain-wide
   * Google sign-in); null only on legacy rows, which `authenticate` revokes as invalid.
   */
  contactId: string | null;
  method: SessionMethod;
  googleHd: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
}

export const REMINDER_MILESTONES = [30, 15, 7, 1] as const;
export type ReminderMilestone = (typeof REMINDER_MILESTONES)[number];
export type ReminderChannel = 'email' | 'whatsapp';

export interface RenewalReminder {
  id: string;
  subscriptionId: string;
  /** The subscription's expires_at when the reminder was created (one reminder set per cycle). */
  cycleExpiresAt: Date;
  milestoneDays: ReminderMilestone;
  channel: ReminderChannel;
  contactId: string | null;
  outboxId: string | null;
  status: 'queued' | 'skipped';
  reason: string | null;
  createdAt: Date;
}

/** Changes a customer can only request; a human performs them (never automatic). */
export const ACCOUNT_CHANGE_KINDS = [
  'admin_email',
  'contact_add',
  'contact_remove',
  'contact_role',
  'legal_data',
  'domain_transfer',
  'seats_now',
  'erasure',
  'other',
] as const;
export type AccountChangeKind = (typeof ACCOUNT_CHANGE_KINDS)[number];

export const ACCOUNT_CHANGE_LABELS_ES: Readonly<Record<AccountChangeKind, string>> = {
  admin_email: 'Cambiar el correo de administración',
  contact_add: 'Agregar un contacto',
  contact_remove: 'Quitar un contacto',
  contact_role: 'Cambiar el rol de un contacto',
  legal_data: 'Corregir razón social o NIT',
  domain_transfer: 'Transferir un dominio',
  seats_now: 'Sumar usuarios antes del vencimiento',
  erasure: 'Dar de baja la cuenta y borrar mis datos',
  other: 'Otro cambio de la cuenta',
};

// ---------------------------------------------------------------- normalization

const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Lowercase, trimmed e-mail, or null when it is not a plausible address (≤ 254 chars). */
export function normalizeEmail(raw: string): string | null {
  const e = raw.trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

/** NIT as digits only (separators removed); null unless 5–20 digits remain. */
export function normalizeNit(raw: string): string | null {
  const digits = raw.replace(/[\s.-]/g, '');
  return /^\d{5,20}$/.test(digits) ? digits : null;
}

/** Phone as `+` and digits; null unless 7–15 digits. */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/[^\d]/g, '');
  return digits.length >= 7 && digits.length <= 15 ? `+${digits}` : null;
}

/** `cliente@example.com` → `c***@example.com` (for agents; the portal shows the customer's own data). */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

export function maskPhone(phone: string): string {
  return `${phone.slice(0, 3)}…${phone.slice(-2)}`;
}

// ---------------------------------------------------------------- subscription terms

/**
 * `start` + `months` calendar months in La Paz wall time (same time of day). A day that does not exist
 * in the target month is clamped to its last day (31 Jan + 1 month → 28/29 Feb).
 */
export function addMonthsLaPaz(start: Date, months: number): Date {
  const offset = BOLIVIA_UTC_OFFSET_MINUTES * 60_000;
  const local = new Date(start.getTime() + offset);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const day = Math.min(local.getUTCDate(), lastDay);
  const t = Date.UTC(
    y,
    m,
    day,
    local.getUTCHours(),
    local.getUTCMinutes(),
    local.getUTCSeconds(),
    local.getUTCMilliseconds(),
  );
  return new Date(t - offset);
}

/**
 * Renewal: the new term starts when the current one ends, or at payment time if it already ended
 * (no retroactive coverage), and lasts the paid term.
 */
export function extendedExpiry(currentExpiresAt: Date, paidAt: Date, termMonths: number): Date {
  const from = currentExpiresAt.getTime() > paidAt.getTime() ? currentExpiresAt : paidAt;
  return addMonthsLaPaz(from, termMonths);
}

/** Whole La Paz calendar days from `now` to `expiresAt` (0 = expires today, negative = expired). */
export function daysLeft(expiresAt: Date, now: Date): number {
  const a = boliviaDayStart(boliviaDay(now)).getTime();
  const b = boliviaDayStart(boliviaDay(expiresAt)).getTime();
  return Math.round((b - a) / 86_400_000);
}

/** Milestones of a subscription term: annual (≥ 12 months) 30/15/7/1 days; shorter terms (monthly) 7/1 only. */
export function reminderMilestones(termMonths: number): readonly ReminderMilestone[] {
  return termMonths >= 12 ? REMINDER_MILESTONES : [7, 1];
}

/**
 * The reminder milestone due today for a subscription, if any (La Paz calendar days). `termMonths` defaults to
 * the annual set; a subscription with a term under 12 months gets only the 7- and 1-day milestones.
 */
export function dueMilestone(expiresAt: Date, now: Date, termMonths = 12): ReminderMilestone | null {
  const d = daysLeft(expiresAt, now);
  return (reminderMilestones(termMonths) as readonly number[]).includes(d) ? (d as ReminderMilestone) : null;
}

/** WhatsApp reminders only for the last milestone (1 day); e-mail for all. */
export function reminderChannels(m: ReminderMilestone): ReminderChannel[] {
  return m === 1 ? ['email', 'whatsapp'] : ['email'];
}

/** `7 dic 2026` (La Paz calendar date). */
export function formatBoliviaDate(at: Date): string {
  const p = boliviaParts(at);
  const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  return `${p.day} ${months[p.month - 1]} ${p.year}`;
}

// ---------------------------------------------------------------- secrets: OTP codes, tokens, CSRF

export const OTP_CODE_RE = /^\d{6}$/;
export const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** HMAC-SHA256 hex with the server pepper. Used for e-mail/IP pseudonyms and OTP codes. */
export function pepperHash(pepper: string, purpose: string, value: string): string {
  return createHmac('sha256', pepper).update(`${purpose}:${value}`, 'utf8').digest('hex');
}

export const emailHash = (pepper: string, email: string) => pepperHash(pepper, 'email', email);
export const ipHash = (pepper: string, ip: string) => pepperHash(pepper, 'ip', ip);
/** Bound to the challenge id: the same digits in another challenge hash differently. */
export const otpCodeHash = (pepper: string, challengeId: string, code: string) =>
  pepperHash(pepper, `otp:${challengeId}`, code);

/** sha256 hex of a 256-bit session token (a fast hash is adequate for random tokens). */
export function sessionTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time equality of two hex/ASCII strings (false on length mismatch, without early exit on content). */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/** Synchronizer CSRF token bound to the session (or to the pre-login nonce): HMAC, base64url. */
export function csrfToken(key: string, binding: string): string {
  return createHmac('sha256', key).update(`csrf:${binding}`, 'utf8').digest('base64url');
}

// ---------------------------------------------------------------- pseudonymous audit actors

/** Audit actor for an unauthenticated e-mail: never the address itself. */
export const anonActor = (emailHashHex: string) => `email:${emailHashHex.slice(0, 16)}`;
export const customerActor = (customerId: string) => `customer:${customerId}`;
