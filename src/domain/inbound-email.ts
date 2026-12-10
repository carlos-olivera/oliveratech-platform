import { createHash } from 'node:crypto';
import { referencesIn } from './invoice-request.js';

/**
 * Replies of the invoicing provider (Resend Inbound): sender checks, matching a reply to an invoice
 * request, and the invoice number when it is stated unambiguously. Inbound content is untrusted data:
 * nothing in it is ever followed as an instruction. Pure.
 */

export const INBOUND_STATUSES = [
  /** Verified webhook stored; the message itself is fetched and processed asynchronously. */
  'pending',
  'processing',
  'accepted',
  'needs_review',
  'duplicate',
  'rejected_sender',
  'ignored',
] as const;
export type InboundStatus = (typeof INBOUND_STATUSES)[number];

/** A received e-mail (metadata only: never the body; the PDF goes to fiscal_documents when accepted). */
export interface InboundEmail {
  id: string;
  /** Resend's id of the received e-mail (unique: replay/redelivery protection). */
  providerEmailId: string;
  svixId: string | null;
  receivedAt: Date;
  /** Only when the sender is on the allow-list (a business address); otherwise only its sha256. */
  fromAddress: string | null;
  fromHash: string | null;
  /** Truncated to 200 characters; null for rejected senders. */
  subject: string | null;
  status: InboundStatus;
  reason: string | null;
  matchedJobId: string | null;
  /** A reply to a board smoke-test request (invoice_smoke_jobs); never also a real job. */
  smokeJobId: string | null;
  attachmentSha256: string | null;
  fiscalDocumentRef: string | null;
  attempts: number;
  lockedUntil: Date | null;
  processedAt: Date | null;
}

const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** `Facturación <Facturas@Provider.Example>` → `facturas@provider.example`; null if not one address. */
export function parseEmailAddress(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 500) return null;
  // Exactly one address (a list or a display name carrying another address fails closed).
  if ((raw.match(/@/g) ?? []).length !== 1) return null;
  const angle = /<([^<>\s]+)>\s*$/.exec(raw.trim());
  const candidate = (angle ? (angle[1] as string) : raw.trim()).toLowerCase();
  return EMAIL_RE.test(candidate) && candidate.length <= 254 ? candidate : null;
}

export const addressHash = (address: string) =>
  createHash('sha256').update(address.trim().toLowerCase()).digest('hex');

/** `<A@B>` / `a@b` → `a@b` (lowercase, no angle brackets). */
export const normalizeMessageId = (id: string) =>
  id
    .trim()
    .replace(/^<+|>+$/g, '')
    .toLowerCase();

/** Message-IDs listed in In-Reply-To / References (angle-bracketed tokens, or bare tokens). */
export function messageIdsFromHeaders(...values: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (!v) continue;
    const text = v.slice(0, 20_000);
    const bracketed = [...text.matchAll(/<([^<>\s]{3,300})>/g)].map((m) => m[1] as string);
    const tokens = bracketed.length ? bracketed : text.split(/\s+/).filter((t) => t.includes('@'));
    for (const t of tokens) {
      const id = normalizeMessageId(t);
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out.slice(0, 100);
}

/** SPF/DKIM/DMARC verdict as reported by the inbound service (string or `{ result | status }`). */
export function authVerdict(v: unknown): string | null {
  if (typeof v === 'string') return v.toLowerCase();
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const r = o.result ?? o.status ?? o.verdict;
    if (typeof r === 'string') return r.toLowerCase();
  }
  return null;
}

export type SenderCheck =
  { ok: true } | { ok: false; reason: 'sender_not_allowed' | 'sender_not_authenticated' };

/** Signing domain (`d=`) of a DKIM verdict reported as an object (`domain`, `d`, `header_d`); else null. */
export function authDomain(v: unknown): string | null {
  const one = Array.isArray(v) ? v.find((x) => authVerdict(x) === 'pass') : v;
  if (one && typeof one === 'object') {
    const o = one as Record<string, unknown>;
    const d = o.domain ?? o.d ?? o.header_d ?? o.signing_domain;
    if (typeof d === 'string' && /^[a-z0-9.-]{1,253}$/i.test(d)) return d.toLowerCase();
  }
  return null;
}

/** Relaxed DMARC-style alignment: the same organisational tree (equal, or one a subdomain of the other). */
export const domainsAligned = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

/**
 * Allow-listed From address AND (unless disabled) authentication of THAT domain: DMARC pass, or DKIM pass with
 * a signing domain aligned with the From domain. A DKIM pass for some other domain proves nothing about the
 * From address and is not enough.
 */
export function checkSender(o: {
  from: string | null;
  allowedSenders: readonly string[];
  requireAuth: boolean;
  dkim: string | null;
  dkimDomain?: string | null;
  dmarc: string | null;
}): SenderCheck {
  if (!o.from || !o.allowedSenders.includes(o.from)) return { ok: false, reason: 'sender_not_allowed' };
  if (!o.requireAuth) return { ok: true };
  const fromDomain = o.from.split('@')[1] as string;
  const dkimAligned = o.dkim === 'pass' && !!o.dkimDomain && domainsAligned(o.dkimDomain, fromDomain);
  if (o.dmarc !== 'pass' && !dkimAligned) return { ok: false, reason: 'sender_not_authenticated' };
  return { ok: true };
}

export type MatchDecision =
  | { kind: 'match'; reference: string; via: 'header' | 'subject' | 'body' }
  | { kind: 'conflict' }
  | { kind: 'none' };

/**
 * Order: (1) a stored Message-ID in In-Reply-To/References (`headerRefs` = references of the jobs found
 * that way); (2) `OT-FAC-XXXXXX` in the subject; (3) in the text body. More than one candidate at the
 * deciding level, or a subject or body that names another reference → conflict (a human).
 */
export function decideMatch(o: {
  headerRefs: string[];
  subject: string | null;
  text: string | null;
}): MatchDecision {
  const header = [...new Set(o.headerRefs)];
  const subject = referencesIn(o.subject);
  if (header.length > 1) return { kind: 'conflict' };
  const body = referencesIn(o.text);
  // Any other reference in the subject or the body contradicts the match: a human decides.
  const consistent = (ref: string) => [...subject, ...body].every((r) => r === ref);
  if (header.length === 1) {
    const ref = header[0] as string;
    return consistent(ref) ? { kind: 'match', reference: ref, via: 'header' } : { kind: 'conflict' };
  }
  if (subject.length > 1) return { kind: 'conflict' };
  if (subject.length === 1) {
    const ref = subject[0] as string;
    return consistent(ref) ? { kind: 'match', reference: ref, via: 'subject' } : { kind: 'conflict' };
  }
  if (body.length > 1) return { kind: 'conflict' };
  if (body.length === 1) return { kind: 'match', reference: body[0] as string, via: 'body' };
  return { kind: 'none' };
}

const INVOICE_NUMBER_RE = /\bfactura\s*(?:n\s*[°º.]|nro\.?|no\.|n[uú]mero|#)\s*:?\s*(\d{1,20})\b/giu;

/** `Factura N° 123` (subject first, then body) when exactly one number is stated; otherwise null. */
export function parseInvoiceNumber(subject: string | null, text: string | null): string | null {
  for (const source of [subject, text]) {
    if (!source) continue;
    const found = new Set(
      [...source.slice(0, 100_000).matchAll(INVOICE_NUMBER_RE)].map((m) => m[1] as string),
    );
    if (found.size === 1) return [...found][0] as string;
    if (found.size > 1) return null;
  }
  return null;
}

/** A PDF candidate among the attachments: `application/pdf` or a `.pdf` file name. */
export const isPdfAttachment = (a: { filename: string | null; contentType: string | null }) =>
  (a.contentType ?? '').toLowerCase().split(';')[0]?.trim() === 'application/pdf' ||
  /\.pdf$/i.test(a.filename ?? '');
