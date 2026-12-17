import { randomBytes } from 'node:crypto';
import { documentTypeName, type SiatDocumentType, SIAT_DOCUMENT_TYPES, VOID_REASONS } from './invoicing.js';

/**
 * The invoice request e-mail sent to the invoicing provider (docs/siat-invoicing.md §3): reference,
 * product codes, request lines and the exact plain-text formats (request, REENVÍO, ANULACION). Pure and
 * deterministic: the same job always produces the same text. Amounts come only from the paid charge and
 * the quote snapshot of the order, never from the current price table.
 */

// ---------------------------------------------------------------- reference

/** Crockford base32 without I, L, O, U. */
export const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PROVIDER_REFERENCE_PREFIX = 'OT-FAC-';
export const PROVIDER_REFERENCE_RE = /^OT-FAC-[0-9A-HJKMNP-TV-Z]{6}$/;
/** Finds references in free text (subjects/bodies of replies), case-insensitively, as whole tokens. */
const REFERENCE_SEARCH_RE = /(?<![A-Z0-9])OT-FAC-([0-9A-HJKMNP-TV-Z]{6})(?![A-Z0-9])/gi;

/** `OT-FAC-` + 6 Crockford base32 characters from crypto randomness (32 divides 256: no modulo bias). */
export function newProviderReference(random: (n: number) => Uint8Array = randomBytes): string {
  const bytes = random(6);
  let out = PROVIDER_REFERENCE_PREFIX;
  for (let i = 0; i < 6; i++) out += CROCKFORD_ALPHABET[(bytes[i] as number) & 31];
  return out;
}

/** Distinct references found in `text`, uppercase, in order of appearance. */
export function referencesIn(text: string | null | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const m of text.slice(0, 200_000).matchAll(REFERENCE_SEARCH_RE)) {
    const ref = `${PROVIDER_REFERENCE_PREFIX}${(m[1] as string).toUpperCase()}`;
    if (!out.includes(ref)) out.push(ref);
  }
  return out;
}

/** `OT-FAC-7K3Q9X` → `7k3q9x` (Message-ID local part and idempotency keys). */
export const referenceSlug = (ref: string) => ref.slice(PROVIDER_REFERENCE_PREFIX.length).toLowerCase();

/** Resend idempotency key of one outbound provider e-mail: `ot-fac-<ref>-<kind>-<n>`. */
export const providerIdempotencyKey = (ref: string, kind: 'request' | 'void', n: number) =>
  `ot-fac-${referenceSlug(ref)}-${kind}-${n}`;

/** Our own Message-ID: `<ot-fac-xxxxxx.<random>@<domain of the sender>>`. */
export function providerMessageId(
  ref: string,
  domain: string,
  random: (n: number) => Uint8Array = randomBytes,
): string {
  return `<ot-fac-${referenceSlug(ref)}.${Buffer.from(random(9)).toString('hex')}@${domain.toLowerCase()}>`;
}

// ---------------------------------------------------------------- product codes

/** Provider product codes, one per catalogue SKU, for a one-year licence (new and renewal alike). */
export const DEFAULT_PROVIDER_PRODUCT_CODES: Readonly<Record<string, string>> = {
  'workspace/ws-starter': 'GWS-START-ANUAL',
  'workspace/ws-standard': 'GWS-STD-ANUAL',
  'workspace/ws-plus': 'GWS-PLUS-ANUAL',
  'workspace/ws-enterprise': 'GWS-ENT-ANUAL',
};
/** Provider product codes for a one-month licence (monthly workspace plan, one line per paid month). */
export const DEFAULT_MONTHLY_PROVIDER_PRODUCT_CODES: Readonly<Record<string, string>> = {
  'workspace/ws-starter': 'GWS-START-MO',
  'workspace/ws-standard': 'GWS-STD-MO',
  'workspace/ws-plus': 'GWS-PLUS-MO',
  'workspace/ws-enterprise': 'GWS-ENT-MO',
};
/** Mid-term additional users (explicit board line, see `invoice-add-users`). */
export const DEFAULT_ADD_USERS_PRODUCT_CODE = 'GWS-ADD-USR';
export const PRODUCT_CODE_RE = /^[A-Z0-9][A-Z0-9-]{1,39}$/;
/** The `-ANUAL` codes describe one year (keys `<type>/<sku>`). */
export const PROVIDER_CODE_TERM_MONTHS = 12;
/** The monthly codes describe one month (keys `<type>/<sku>@1`). */
export const MONTHLY_CODE_TERM_MONTHS = 1;
const MONTHLY_KEY_SUFFIX = `@${MONTHLY_CODE_TERM_MONTHS}`;

/**
 * Key of a code in the runtime map (INVOICE_PRODUCT_CODES_JSON merged over the defaults): `<type>/<sku>` for
 * 12 months, `<type>/<sku>@1` for 1 month; null for any other term (never mapped: a human decides).
 */
export function productCodeKey(productType: string, sku: string, termMonths: number | null): string | null {
  if (termMonths === PROVIDER_CODE_TERM_MONTHS) return `${productType}/${sku}`;
  if (termMonths === MONTHLY_CODE_TERM_MONTHS) return `${productType}/${sku}${MONTHLY_KEY_SUFFIX}`;
  return null;
}

/** The default runtime map: the 12-month codes plus the 1-month codes under `@1` keys. */
export function defaultProductCodes(): Record<string, string> {
  const out: Record<string, string> = { ...DEFAULT_PROVIDER_PRODUCT_CODES };
  for (const [k, v] of Object.entries(DEFAULT_MONTHLY_PROVIDER_PRODUCT_CODES))
    out[`${k}${MONTHLY_KEY_SUFFIX}`] = v;
  return out;
}

/**
 * Provider product code of an order line by (type, SKU, term), or null (never guessed): 12 months → the
 * annual code, 1 month → the monthly code, any other term → null. Legacy `<sku>-renewal` ids map to the
 * code of their base SKU; the operation (new or renewal) does not change the code.
 */
export function providerProductCode(
  codes: Readonly<Record<string, string>>,
  productType: string,
  sku: string,
  termMonths: number | null,
): string | null {
  const own = productCodeKey(productType, sku, termMonths);
  if (own === null) return null;
  if (Object.hasOwn(codes, own)) return codes[own] ?? null;
  const base = sku.replace(/-renewal$/, '');
  const baseKey = base !== sku ? productCodeKey(productType, base, termMonths) : null;
  return baseKey !== null && Object.hasOwn(codes, baseKey) ? (codes[baseKey] ?? null) : null;
}

// ---------------------------------------------------------------- lines

export interface InvoiceRequestLine {
  productCode: string;
  quantity: number;
  /** VAT-included unit price in centavos (BOB). */
  unitPriceMinor: number;
  subtotalMinor: number;
}

export type RequestLinesResult =
  | { ok: true; lines: InvoiceRequestLine[]; totalMinor: number }
  | { ok: false; reason: 'no_provider_product_code' | 'amount_mismatch' };

interface ChargeAmount {
  amountMinor: number;
  currency: string;
}

/**
 * The order line: code by SKU and term (one year or one month), `Cantidad` = user licences (quote quantity)
 * for that term, unit price = charged amount / quantity, which must be exact to the centavo and reconcile
 * with the quote snapshot. A monthly order is one line for its one paid month.
 *
 * One-time discount code (the quote carries `originalAmountMinor`): the charged total is the code's fixed total, which
 * need not split by the seats. Then two lines with the same product code (`discountSplitLines`): quantity q − r at
 * ⌊total / q⌋ and r at ⌊total / q⌋ + 1 centavo — quantities add up to the seats, subtotals to the charged total
 * exactly. Without a code a non-exact unit price stays `amount_mismatch` (a person reviews it).
 */
export function orderRequestLines(o: {
  codes: Readonly<Record<string, string>>;
  quote: {
    productType: string;
    sku: string;
    quantity: number;
    termMonths: number | null;
    billableUnits: number;
    listUnitPriceMinor: number;
    listCurrency: string;
    fx: unknown;
    amountMinor: number;
    currency: string;
    /** Price-table total when a one-time discount code replaced it (amountMinor = the charged fixed total). */
    originalAmountMinor?: number | null;
  };
  charge: ChargeAmount;
}): RequestLinesResult {
  const { quote, charge } = o;
  const code = providerProductCode(o.codes, quote.productType, quote.sku, quote.termMonths);
  if (!code) return { ok: false, reason: 'no_provider_product_code' };
  if (!amountsAgree(charge) || quote.currency !== 'BOB' || quote.amountMinor !== charge.amountMinor)
    return { ok: false, reason: 'amount_mismatch' };
  const discounted = typeof quote.originalAmountMinor === 'number';
  const r = discounted
    ? discountSplitLines(code, quote.quantity, charge.amountMinor)
    : exactLine(code, quote.quantity, charge.amountMinor);
  if (!r.ok) return r;
  // Without FX conversion the quote's list price must explain the quote's price-table total exactly (priced unit ×
  // term): the charge itself, or — with a discount code — the original total the code replaced. The line then carries
  // the amount actually charged (seats × discounted unit price, VAT included): no separate discount line.
  if (
    quote.fx === null &&
    quote.listCurrency === 'BOB' &&
    quote.listUnitPriceMinor * quote.billableUnits !== (quote.originalAmountMinor ?? charge.amountMinor)
  )
    return { ok: false, reason: 'amount_mismatch' };
  return r;
}

/** Board `invoice-add-users`: one explicit line for `quantity` users totalling the charged amount. */
export function addUsersRequestLines(
  code: string,
  quantity: number,
  charge: ChargeAmount,
): RequestLinesResult {
  if (!amountsAgree(charge)) return { ok: false, reason: 'amount_mismatch' };
  return exactLine(code, quantity, charge.amountMinor);
}

const amountsAgree = (c: ChargeAmount) =>
  c.currency === 'BOB' && Number.isSafeInteger(c.amountMinor) && c.amountMinor > 0;

function exactLine(code: string, quantity: number, totalMinor: number): RequestLinesResult {
  if (!Number.isSafeInteger(quantity) || quantity < 1 || totalMinor % quantity !== 0)
    return { ok: false, reason: 'amount_mismatch' };
  const unit = totalMinor / quantity;
  const line = { productCode: code, quantity, unitPriceMinor: unit, subtotalMinor: unit * quantity };
  if (line.subtotalMinor !== totalMinor) return { ok: false, reason: 'amount_mismatch' };
  return { ok: true, lines: [line], totalMinor };
}

/**
 * Lines of a discounted order: one line when the total splits exactly by the seats (as `exactLine`); otherwise
 * base = ⌊total / q⌋, r = total − base × q (0 < r < q): q − r units at base and r units at base + 1 centavo. Every unit
 * price is at least 1 centavo.
 */
export function discountSplitLines(code: string, quantity: number, totalMinor: number): RequestLinesResult {
  if (!Number.isSafeInteger(quantity) || quantity < 1 || !Number.isSafeInteger(totalMinor))
    return { ok: false, reason: 'amount_mismatch' };
  if (totalMinor % quantity === 0) return exactLine(code, quantity, totalMinor);
  const base = Math.floor(totalMinor / quantity);
  const rest = totalMinor - base * quantity;
  if (base < 1 || rest <= 0 || rest >= quantity) return { ok: false, reason: 'amount_mismatch' };
  const lines: InvoiceRequestLine[] = [
    {
      productCode: code,
      quantity: quantity - rest,
      unitPriceMinor: base,
      subtotalMinor: base * (quantity - rest),
    },
    { productCode: code, quantity: rest, unitPriceMinor: base + 1, subtotalMinor: (base + 1) * rest },
  ];
  const sum = lines.reduce((n, l) => n + l.subtotalMinor, 0);
  const units = lines.reduce((n, l) => n + l.quantity, 0);
  if (sum !== totalMinor || units !== quantity) return { ok: false, reason: 'amount_mismatch' };
  return { ok: true, lines, totalMinor };
}

// ---------------------------------------------------------------- formats

/** `123450` → `Bs 1.234,50` (Bolivian format: `.` thousands, `,` decimals, always two decimals). */
export function formatBs(amountMinor: number): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new RangeError('invalid amount');
  const whole = Math.floor(amountMinor / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `Bs ${whole},${String(amountMinor % 100).padStart(2, '0')}`;
}

export interface InvoiceRequestBuyer {
  documentType: SiatDocumentType;
  documentNumber: string;
  complement: string | null;
  legalName: string;
}

export interface InvoiceRequest {
  reference: string;
  lines: InvoiceRequestLine[];
  totalMinor: number;
  buyer: InvoiceRequestBuyer;
  /** Where the customer receives the invoice (also delivered by us); null → line omitted. */
  customerEmail: string | null;
  /** Signature line (issuer trade name). */
  signature: string;
}

function buyerLines(b: InvoiceRequestBuyer): string[] {
  return [
    `Tipo de documento: ${documentTypeName(b.documentType)}`,
    `Número de documento: ${b.documentNumber}`,
    ...(b.complement && b.documentType === SIAT_DOCUMENT_TYPES.CI ? [`Complemento: ${b.complement}`] : []),
    `Razón social: ${b.legalName}`,
  ];
}

/** Defence in depth: one labeled field per line, whatever reaches the formatter. */
// eslint-disable-next-line no-control-regex -- strip control characters (header/line injection)
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/**
 * Request e-mail (exact format, golden-tested). A REENVÍO keeps the same reference and says so in the
 * subject and the first line, so the provider never issues twice. A smoke test (`test`, board only) is
 * marked `PRUEBA` in the subject and the first line: the provider must not issue a real invoice.
 */
export function invoiceRequestEmail(
  r: InvoiceRequest,
  o: { resend: boolean; test?: boolean },
): { subject: string; text: string } {
  if (!PROVIDER_REFERENCE_RE.test(r.reference)) throw new RangeError('invalid reference');
  const sum = r.lines.reduce((n, l) => n + l.subtotalMinor, 0);
  if (r.lines.length === 0 || sum !== r.totalMinor) throw new RangeError('lines do not add up to the total');
  const items = r.lines.flatMap((l, i) => [
    `Ítem ${i + 1}`,
    `Código de producto: ${oneLine(l.productCode)}`,
    `Cantidad: ${l.quantity}`,
    `Precio unitario: ${formatBs(l.unitPriceMinor)}`,
    `Subtotal: ${formatBs(l.subtotalMinor)}`,
    '',
  ]);
  const lines = [
    ...(o.test ? [SMOKE_FIRST_LINE, ''] : []),
    ...(o.resend ? ['REENVÍO (misma solicitud, no emitir dos veces)', ''] : []),
    'Solicitud de factura',
    '',
    `Referencia: ${r.reference}`,
    '',
    ...items,
    `Total factura: ${formatBs(r.totalMinor)}`,
    '',
    ...buyerLines(r.buyer).map(oneLine),
    ...(r.customerEmail ? [`Correo del cliente: ${oneLine(r.customerEmail)}`] : []),
    '',
    'Gracias.',
    oneLine(r.signature),
  ];
  const subject = `${o.test ? SMOKE_SUBJECT_PREFIX : ''}${o.resend ? 'REENVÍO - ' : ''}Solicitud de factura ${r.reference}`;
  return { subject, text: `${lines.join('\n')}\n` };
}

// ---------------------------------------------------------------- smoke test (board only)

/** Marks of a smoke-test request (docs/siat-invoicing.md §16): never a real invoice. */
export const SMOKE_SUBJECT_PREFIX = 'PRUEBA - ';
export const SMOKE_FIRST_LINE = 'PRUEBA: no emitir factura';
/** Synthetic line and buyer of the smoke test: Bs 1,00, no customer data. */
export const SMOKE_PRODUCT_CODE = 'TEST-SMOKE';
export const SMOKE_BUYER: InvoiceRequestBuyer = {
  documentType: SIAT_DOCUMENT_TYPES.CI,
  documentNumber: '0000000',
  complement: null,
  legalName: 'PRUEBA',
};

/** The smoke-test request: one `TEST-SMOKE` line (1 × Bs 1,00), buyer `PRUEBA`, no customer e-mail. */
export function smokeRequest(reference: string, signature: string): InvoiceRequest {
  const line = { productCode: SMOKE_PRODUCT_CODE, quantity: 1, unitPriceMinor: 100, subtotalMinor: 100 };
  return {
    reference,
    lines: [line],
    totalMinor: 100,
    buyer: SMOKE_BUYER,
    customerEmail: null,
    signature,
  };
}

/** ANULACION request (the original PDF travels as an attachment). */
export function voidRequestEmail(v: {
  reference: string;
  invoiceNumber: string | null;
  reasonCode: number;
  signature: string;
}): { subject: string; text: string } {
  if (!PROVIDER_REFERENCE_RE.test(v.reference)) throw new RangeError('invalid reference');
  const label = VOID_REASONS[v.reasonCode];
  if (!label) throw new RangeError('unknown void reason');
  const lines = [
    'Solicitud de anulación de factura',
    '',
    `Referencia: ${v.reference}`,
    ...(v.invoiceNumber ? [`Número de factura: ${v.invoiceNumber}`] : []),
    `Motivo: ${v.reasonCode} - ${label}`,
    '',
    'Adjuntamos la factura original (PDF).',
    '',
    'Gracias.',
    oneLine(v.signature),
  ];
  return { subject: `ANULACION factura ${v.reference}`, text: `${lines.join('\n')}\n` };
}
