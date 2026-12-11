import { createHmac } from 'node:crypto';

/**
 * One-time code of find_my_order for a customer who only remembers the contact e-mail (send_order_lookup_code):
 * 6 digits e-mailed to the order's confirmed contact e-mail, valid 10 minutes, 5 attempts, bound to the web
 * conversation that asked for it and to the order. Only HMACs are stored (never the code, the e-mail or the
 * conversation id); rows are purged once expired.
 */
export interface OrderLookupCode {
  id: string;
  orderId: string;
  /** HMAC of the conversation (client correlation id): a code works only in the conversation that asked for it. */
  conversationKeyHash: string;
  /** HMAC of the code, bound to this row id. */
  codeHash: string;
  expiresAt: Date;
  /** Wrong codes entered in the conversation while this code was live. */
  attempts: number;
  consumedAt: Date | null;
  createdAt: Date;
}

export const ORDER_LOOKUP_CODE_TTL_MS = 10 * 60_000;
export const ORDER_LOOKUP_CODE_MAX_ATTEMPTS = 5;

/** HMAC-SHA256 hex with the lookup-code key; `purpose` separates code, conversation and e-mail hashes. */
export function lookupHash(key: string, purpose: 'code' | 'conv' | 'email', value: string): string {
  return createHmac('sha256', key).update(`order_lookup:${purpose}:${value}`, 'utf8').digest('hex');
}

export const lookupCodeHash = (key: string, rowId: string, code: string) =>
  lookupHash(key, 'code', `${rowId}:${code}`);

/** Lookup-code key derived from the account pepper (AUTH_CODE_PEPPER) when ORDER_LOOKUP_CODE_KEY is not set. */
export function deriveLookupCodeKey(pepper: string): string {
  return createHmac('sha256', pepper).update('key:order_lookup_code', 'utf8').digest('hex');
}

/** «123 456» / «123-456» → `123456`; anything that is not 6 digits → null. */
export function normalizeLookupCode(raw: string): string | null {
  const d = raw.replace(/[\s.-]/g, '');
  return /^\d{6}$/.test(d) ? d : null;
}

/**
 * The order reference customers see (customerOrderRef: last 12 characters of the order id, in e-mails and the
 * payment description «Pedido …»), or a full order id (treated as its reference). Lowercase; null if not one.
 */
export function normalizeOrderRef(raw: string): string | null {
  const t = raw.trim().toLowerCase();
  if (/^ord_[a-z0-9-]{12,76}$/.test(t)) return t.slice(-12);
  return /^[a-z0-9-]{12}$/.test(t) ? t : null;
}
