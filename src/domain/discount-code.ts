import { createHash } from 'node:crypto';
import { formatMoney } from './money.js';

/**
 * One-time discount codes (owner request, 16 Dec 2026): «Crea la funcionalidad de código de descuento, que debe
 * preguntar antes de cobrar. Los códigos serán de un solo uso, los generaré yo… alfanuméricos… asociados a una compra
 * específica.»
 *
 * A code is created by the owner (admin endpoint), bound to ONE purchase shape — product type, plan SKU, term and
 * seats, exact match — and replaces the quote total by a fixed final amount (BOB centavos, VAT included). The agent
 * applies it before the QR (`apply_discount_code`): the code is reserved for that order atomically and the quote is
 * repriced, so the QR, the webhook amount check, the invoice and the ledger all use the charged amount. Only the
 * verified payment marks it used; an order or charge that ends first releases it. Codes are never suggested,
 * revealed, logged or sent to analytics: only admins see them.
 */
export const DISCOUNT_CODE_STATUSES = ['active', 'reserved', 'used', 'disabled'] as const;
export type DiscountCodeStatus = (typeof DISCOUNT_CODE_STATUSES)[number];

export interface DiscountCode {
  id: string;
  /** Normalized value (trim + uppercase, alphanumeric). Admin-visible only. */
  code: string;
  productType: string;
  planSku: string;
  termMonths: number;
  seats: number;
  /** Fixed final total of the purchase, VAT included (same representation as `Quote.amountMinor`). */
  finalAmountMinor: number;
  currency: 'BOB';
  status: DiscountCodeStatus;
  reservedOrderId: string | null;
  reservedQuoteId: string | null;
  reservedAt: Date | null;
  usedOrderId: string | null;
  usedAt: Date | null;
  disabledAt: Date | null;
  note: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export const DISCOUNT_CODE_EVENT_KINDS = [
  'created',
  'reserved',
  'released',
  'used',
  'disabled',
  /** A failed apply attempt (malformed, unknown, disabled, used, wrong purchase): never the attempted value. */
  'rejected',
  /** A verified payment for an order whose code was taken by another order meanwhile: the charged amount stands. */
  'use_conflict',
] as const;
export type DiscountCodeEventKind = (typeof DISCOUNT_CODE_EVENT_KINDS)[number];

/** Append-only audit row (also the failed-attempt counter of the rate limit). */
export interface DiscountCodeEvent {
  id: string;
  /** Null for an attempt that matched no code. */
  codeId: string | null;
  kind: DiscountCodeEventKind;
  orderId: string | null;
  leadId: string | null;
  /** sha256 of the conversation key (rate limit); never the conversation id itself. */
  conversationKeyHash: string | null;
  reason: string | null;
  actor: string;
  at: Date;
}

/** Normalized codes: alphanumeric, 3–64 characters (owner: «de cualquier largo»; bounded for storage and abuse). */
export const DISCOUNT_CODE_RE = /^[A-Z0-9]{3,64}$/;

/**
 * Admin input: trim + uppercase, then it must be alphanumeric. Null when it is not a valid code.
 */
export function normalizeDiscountCode(raw: string): string | null {
  const v = raw.trim().toUpperCase();
  return DISCOUNT_CODE_RE.test(v) ? v : null;
}

/**
 * What the customer typed or dictated (via the agent): spaces, dots and dashes between characters are dropped
 * ("demo-123", "d e m o 1 2 3" → "DEMO123"), then the admin rule applies.
 */
export function normalizeTypedDiscountCode(raw: string): string | null {
  return normalizeDiscountCode(raw.replace(/[\s.\-_]+/g, ''));
}

/** Failed attempts before `discount_code_rate_limited`, inside DISCOUNT_ATTEMPT_WINDOW_MS. */
export const DISCOUNT_MAX_FAILURES_PER_ORDER = 5;
export const DISCOUNT_MAX_FAILURES_PER_CONVERSATION = 5;
/** Per lead (across its orders): a new quote does not reset the brake. */
export const DISCOUNT_MAX_FAILURES_PER_LEAD = 10;
export const DISCOUNT_ATTEMPT_WINDOW_MS = 24 * 3_600_000;

/**
 * Conversation key of the failed-attempt brake: the client's X-Correlation-Id (web conversation), else the agent
 * identity together with the lead (an orchestrated agent serves many customers). Stored as sha256 only.
 */
export function discountConversationKeyHash(
  ref: { agentId: string; clientCorrelationId: string | null },
  leadId: string,
): string {
  const key = ref.clientCorrelationId
    ? `cid:${ref.clientCorrelationId}`
    : `agent:${ref.agentId}:lead:${leadId}`;
  return createHash('sha256').update(`discount_code:conv:${key}`).digest('hex');
}

/** Whether `code` applies to this quote: product, plan, term and seats must all match exactly. */
export function discountMatchesQuote(
  code: Pick<DiscountCode, 'productType' | 'planSku' | 'termMonths' | 'seats' | 'currency'>,
  quote: { productType: string; sku: string; termMonths: number | null; quantity: number; currency: string },
): boolean {
  return (
    code.productType === quote.productType &&
    code.planSku === quote.sku &&
    code.termMonths === quote.termMonths &&
    code.seats === quote.quantity &&
    code.currency === quote.currency
  );
}

// ---------------------------------------------------------------- customer copy (neutral Spanish, «tú»)

/** The agent asks this right before issue_charge (after billing and contact details). */
export const DISCOUNT_QUESTION_ES = '¿Tienes un código de descuento?';

/**
 * The discount-code step of a quote (owner request, 17 Dec 2026: the question is guaranteed before the QR). An
 * agent's issue_charge refuses with `discount_step_required` while it is `pending`:
 *  - `applied`: the quote carries a code;
 *  - `declined`: settled without a code (decline_discount_code, remove_discount_code, or an apply that ended the
 *    step: rate limited / no saving);
 *  - `pending`: the question was not settled yet.
 */
export type DiscountStep = 'pending' | 'applied' | 'declined';

export function discountStepOf(q: {
  discountCodeId?: string | null;
  discountStepDoneAt?: Date | null;
}): DiscountStep {
  if (q.discountCodeId) return 'applied';
  return q.discountStepDoneAt ? 'declined' : 'pending';
}

/**
 * next_step text of the tools that lead to the QR (set_contact_details, accept_activation_notice, …): the discount
 * question first while the step is pending, else straight to issue_charge.
 */
export function discountStepNextStep(step: DiscountStep, quoteId: string): string {
  if (step !== 'pending') return `Call issue_charge with quote_id ${quoteId}.`;
  return (
    `Before the QR, in a NEW message ask the customer word for word: "${DISCOUNT_QUESTION_ES}" and WAIT for the ` +
    `answer (never call issue_charge in the same turn). If the customer gives a code: apply_discount_code (quote_id ` +
    `${quoteId}, code exactly as given), then issue_charge. If the customer says no or wants to continue without a ` +
    `code: decline_discount_code (quote_id ${quoteId}), then issue_charge with the same quote_id.`
  );
}

/** Same copy for unknown, malformed and disabled codes: nothing to enumerate. */
export const DISCOUNT_INVALID_ES =
  'Ese código no es válido. Revisa que esté bien escrito; si no tienes otro, seguimos con el total de tu cotización.';
export const DISCOUNT_USED_ES =
  'Ese código ya fue usado y es de un solo uso. Si no tienes otro, seguimos con el total de tu cotización.';
export const DISCOUNT_RATE_LIMITED_ES =
  'Hubo demasiados intentos con códigos que no funcionaron, así que por ahora no puedo probar más. Seguimos con el ' +
  'total de tu cotización.';
export const DISCOUNT_CHARGE_ALREADY_ISSUED_ES =
  'El código se aplica antes de generar el QR, y el QR de esta compra ya fue generado, así que mantiene su total.';
export const DISCOUNT_ALREADY_APPLIED_ES =
  'Tu compra ya tiene un código aplicado. Si quieres usar otro, primero quito el actual.';
export const DISCOUNT_NO_SAVING_ES =
  'Ese código no mejora el total de tu cotización actual, así que lo mantengo sin cambios.';
export const DISCOUNT_REMOVED_ES = 'Listo, quité el código. El total vuelve a ser el de tu cotización.';

/** «Listo, apliqué tu código. El total queda en Bs X (antes Bs Y), IVA incluido.» */
export function discountAppliedEs(discountedMinor: number, originalMinor: number, currency = 'BOB'): string {
  const fmt = (amountMinor: number) => formatMoney({ amountMinor, currency });
  return `Listo, apliqué tu código. El total queda en ${fmt(discountedMinor)} (antes ${fmt(originalMinor)}), IVA incluido.`;
}

/** Plan names in customer copy (the catalogue titles say «Google Workspace …»). */
const PLAN_NAMES_ES: Readonly<Record<string, string>> = {
  'ws-starter': 'Google Workspace Starter',
  'ws-standard': 'Google Workspace Standard',
  'ws-plus': 'Google Workspace Plus',
  'ws-enterprise': 'Google Workspace Enterprise',
};

const termEs = (m: number) => (m === 12 ? 'anual' : m === 1 ? 'mensual' : `de ${m} meses`);

/** «Ese código es válido solo para Google Workspace Starter anual de 3 usuarios.» */
export function discountDoesNotMatchEs(code: Pick<DiscountCode, 'planSku' | 'termMonths' | 'seats'>): string {
  const plan = PLAN_NAMES_ES[code.planSku] ?? code.planSku;
  const seats = code.seats === 1 ? '1 usuario' : `${code.seats} usuarios`;
  return `Ese código es válido solo para ${plan} ${termEs(code.termMonths)} de ${seats}.`;
}
