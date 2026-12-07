import { normalizeEmail, normalizeNit } from './accounts.js';
import { DomainError } from './errors.js';
import { boliviaDay, boliviaDayStart, boliviaParts, BOLIVIA_UTC_OFFSET_MINUTES } from './time.js';

/**
 * SIAT tax invoicing (facturación en línea through an authorized third-party system). Pure rules only:
 * billing identity (nominativity), the deterministic invoice draft (v2 VAT-included / v3 "IVA
 * transparente"), amount in Spanish words, the void window and the job state machine. No I/O.
 */

// ---------------------------------------------------------------- billing identity

/** SIAT catalogue "tipo de documento de identidad". */
export const SIAT_DOCUMENT_TYPES = { CI: 1, CEX: 2, PAS: 3, OD: 4, NIT: 5 } as const;
export type SiatDocumentTypeName = keyof typeof SIAT_DOCUMENT_TYPES;
export type SiatDocumentType = (typeof SIAT_DOCUMENT_TYPES)[SiatDocumentTypeName];
export const SIAT_DOCUMENT_TYPE_NAMES = Object.keys(SIAT_DOCUMENT_TYPES) as SiatDocumentTypeName[];

export function documentTypeName(t: SiatDocumentType): SiatDocumentTypeName {
  return SIAT_DOCUMENT_TYPE_NAMES.find((n) => SIAT_DOCUMENT_TYPES[n] === t) as SiatDocumentTypeName;
}

/**
 * Nominativity threshold (RND 102100000011): above Bs 1.000,00 the buyer must be identified. Compared
 * with the charged amount in BOB minor units. A constant of the tax rule, deliberately not configuration.
 */
export const NOMINATIVE_THRESHOLD_MINOR = 100_000;
/** Buyer who declines to identify (only up to the threshold): legal name `S/N`, number `0`. */
export const ANONYMOUS_LEGAL_NAME = 'S/N';
export const ANONYMOUS_DOCUMENT_NUMBER = '0';
/**
 * Document type sent with the anonymous `0` number. TO CONFIRM WITH THE PROVIDER: the usual SIAT practice
 * is CI (1); the authorized system may require another code from the synced catalogue.
 */
export const ANONYMOUS_DOCUMENT_TYPE: SiatDocumentType = SIAT_DOCUMENT_TYPES.CI;
/** Foreign entity not registered in the Bolivian taxpayer registry (e.g. a company abroad). */
export const FOREIGN_UNREGISTERED_NUMBER = '99001';
/** TO CONFIRM WITH THE PROVIDER: document type that accompanies 99001 (assumed "otro documento"). */
export const FOREIGN_UNREGISTERED_DOCUMENT_TYPE: SiatDocumentType = SIAT_DOCUMENT_TYPES.OD;
/** Reserved by the SIN (internal use / ventas menores): never used by this platform. */
export const RESERVED_DOCUMENT_NUMBERS: readonly string[] = ['99002', '99003'];

export type NitVerification = 'not_checked' | 'valid' | 'invalid' | 'unavailable';
export type BillingIdentitySource = 'agent' | 'portal' | 'board' | 'customer_record';

/** Who the tax invoice of an order is issued to. Stored per order; part of the fiscal record. */
export interface BillingIdentity {
  orderId: string;
  documentType: SiatDocumentType;
  /** Normalized: NIT/CI digits; other documents uppercase alphanumerics (and `-`). PII — never logged. */
  documentNumber: string;
  /** CI complement (e.g. `1A`), CI only. */
  complement: string | null;
  /** Razón social / nombre, 1–200 chars, trimmed. PII for individuals — never logged. */
  legalName: string;
  /** Lowercase; null → the customer's verified billing/admin contact at delivery. */
  invoiceEmail: string | null;
  anonymous: boolean;
  nitVerification: NitVerification;
  /** SIAT `codigoExcepcion`: 1 only after a human confirmed an unverifiable/invalid NIT (board CLI). */
  exceptionCode: 0 | 1;
  exceptionApprovedBy: string | null;
  source: BillingIdentitySource;
  setBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface BillingIdentityInput {
  documentType?: SiatDocumentTypeName | null;
  documentNumber?: string | null;
  complement?: string | null;
  legalName?: string | null;
  invoiceEmail?: string | null;
  anonymous?: boolean;
}

/**
 * Snapshot for `invoices.legal_name` / `invoices.nit` (migration 006). The NIT column only accepts
 * 5–20 digits, so CI, `S/N`+`0` and `99001` store the name (or `S/N`) and leave `nit` null.
 */
export function fiscalBillingSnapshot(
  identity: BillingIdentity | null,
  fallback: { legalName: string | null; nit: string | null } | null = null,
): { legalName: string | null; nit: string | null } {
  if (identity) {
    const isNit =
      identity.documentType === SIAT_DOCUMENT_TYPES.NIT && /^[0-9]{5,20}$/.test(identity.documentNumber);
    return { legalName: identity.legalName, nit: isNit ? identity.documentNumber : null };
  }
  return { legalName: fallback?.legalName ?? null, nit: fallback?.nit ?? null };
}

/** Error codes (Spanish, stable) returned to agents and mapped to Spanish texts in the portal. */
export const BILLING_ERRORS = {
  missing: 'datos_facturacion_faltantes',
  invalid: 'datos_facturacion_invalidos',
  nitInvalid: 'datos_facturacion_nit_invalido',
} as const;

const invalid = (message: string, field: string) =>
  new DomainError(BILLING_ERRORS.invalid, message, { field });

/** Collapses whitespace and rejects control characters. */
function cleanText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Validates and normalizes a billing identity for an order whose charged total is `totalMinor` (BOB).
 * Anonymous (`S/N`, `0`) only when the customer explicitly chose it and the total is ≤ Bs 1.000.
 */
export function normalizeBillingIdentity(
  input: BillingIdentityInput,
  ctx: { totalMinor: number; currency: string },
): Pick<
  BillingIdentity,
  'documentType' | 'documentNumber' | 'complement' | 'legalName' | 'invoiceEmail' | 'anonymous'
> {
  let invoiceEmail: string | null = null;
  if (input.invoiceEmail !== undefined && input.invoiceEmail !== null && input.invoiceEmail.trim() !== '') {
    invoiceEmail = normalizeEmail(input.invoiceEmail);
    if (!invoiceEmail) throw invalid('El correo para la factura no es válido.', 'invoice_email');
  }
  if (input.anonymous) {
    if (ctx.currency !== 'BOB' || ctx.totalMinor > NOMINATIVE_THRESHOLD_MINOR) {
      throw invalid(
        'Por normativa del SIN, una factura por más de Bs 1.000 debe emitirse a nombre del comprador: pide NIT o CI y razón social.',
        'anonymous',
      );
    }
    return {
      documentType: ANONYMOUS_DOCUMENT_TYPE,
      documentNumber: ANONYMOUS_DOCUMENT_NUMBER,
      complement: null,
      legalName: ANONYMOUS_LEGAL_NAME,
      invoiceEmail,
      anonymous: true,
    };
  }
  const typeName = input.documentType ?? null;
  if (!typeName || !(typeName in SIAT_DOCUMENT_TYPES))
    throw invalid('Indica el tipo de documento (NIT, CI, CEX, PAS u OD).', 'document_type');
  const documentType = SIAT_DOCUMENT_TYPES[typeName];
  const rawNumber = cleanText(input.documentNumber ?? '');
  if (!rawNumber) throw invalid('Falta el número de documento.', 'document_number');
  let documentNumber: string;
  if (documentType === SIAT_DOCUMENT_TYPES.NIT) {
    const nit = normalizeNit(rawNumber);
    if (!nit) throw invalid('El NIT debe tener entre 5 y 20 dígitos.', 'document_number');
    documentNumber = nit;
  } else if (documentType === SIAT_DOCUMENT_TYPES.CI) {
    const ci = rawNumber.replace(/[\s.-]/g, '');
    if (!/^\d{4,12}$/.test(ci)) throw invalid('El CI debe tener solo dígitos (4 a 12).', 'document_number');
    documentNumber = ci;
  } else {
    const other = rawNumber.toUpperCase().replace(/\s/g, '');
    if (!/^[0-9A-Z-]{1,20}$/.test(other))
      throw invalid('El número de documento admite letras, dígitos y guion (hasta 20).', 'document_number');
    documentNumber = other;
  }
  if (documentNumber === ANONYMOUS_DOCUMENT_NUMBER)
    throw invalid(
      'Para una factura sin nombre usa la opción anónima (solo hasta Bs 1.000).',
      'document_number',
    );
  if (RESERVED_DOCUMENT_NUMBERS.includes(documentNumber))
    throw invalid('Ese número está reservado por el SIN y no se puede usar.', 'document_number');
  if (documentNumber === FOREIGN_UNREGISTERED_NUMBER && documentType !== FOREIGN_UNREGISTERED_DOCUMENT_TYPE)
    throw invalid(
      `El número ${FOREIGN_UNREGISTERED_NUMBER} (empresa extranjera sin registro en Bolivia) va con el tipo de documento OD.`,
      'document_type',
    );

  let complement: string | null = null;
  const rawComplement = cleanText(input.complement ?? '').toUpperCase();
  if (rawComplement) {
    if (documentType !== SIAT_DOCUMENT_TYPES.CI)
      throw invalid('El complemento solo aplica a un CI.', 'complement');
    if (!/^[0-9A-Z]{1,5}$/.test(rawComplement))
      throw invalid('El complemento del CI tiene hasta 5 letras o dígitos (por ejemplo 1A).', 'complement');
    complement = rawComplement;
  }

  const legalName = cleanText(input.legalName ?? '');
  // eslint-disable-next-line no-control-regex -- reject control characters in the fiscal name
  if (legalName.length < 1 || legalName.length > 200 || /[\u0000-\u001f\u007f]/.test(legalName))
    throw invalid('Indica la razón social o el nombre (1 a 200 caracteres).', 'legal_name');
  if (legalName.toUpperCase() === ANONYMOUS_LEGAL_NAME)
    throw invalid('Para una factura sin nombre usa la opción anónima (solo hasta Bs 1.000).', 'legal_name');

  return { documentType, documentNumber, complement, legalName, invoiceEmail, anonymous: false };
}

/** Whether the order may be charged with this identity (amount rule re-checked at charge time). */
export function billingIdentityProblem(
  b: Pick<BillingIdentity, 'anonymous' | 'nitVerification' | 'exceptionCode' | 'documentType'>,
  ctx: { totalMinor: number; currency: string },
): string | null {
  if (b.anonymous && (ctx.currency !== 'BOB' || ctx.totalMinor > NOMINATIVE_THRESHOLD_MINOR))
    return BILLING_ERRORS.invalid;
  if (b.documentType === SIAT_DOCUMENT_TYPES.NIT && b.nitVerification === 'invalid' && b.exceptionCode !== 1)
    return BILLING_ERRORS.nitInvalid;
  return null;
}

/** `1000000010` → `******0010`; short values fully masked. For agents (never the full value). */
export function maskDocumentNumber(n: string): string {
  if (n === ANONYMOUS_DOCUMENT_NUMBER) return n;
  return n.length <= 4 ? '*'.repeat(n.length) : `${'*'.repeat(n.length - 4)}${n.slice(-4)}`;
}

/** `EMPRESA FICTICIA S.R.L.` → `EMP***`. */
export function maskLegalName(n: string): string {
  if (n === ANONYMOUS_LEGAL_NAME) return n;
  return `${n.slice(0, 3)}***`;
}

// ---------------------------------------------------------------- amount in words (Spanish)

const UNITS = [
  'cero',
  'uno',
  'dos',
  'tres',
  'cuatro',
  'cinco',
  'seis',
  'siete',
  'ocho',
  'nueve',
  'diez',
  'once',
  'doce',
  'trece',
  'catorce',
  'quince',
  'dieciséis',
  'diecisiete',
  'dieciocho',
  'diecinueve',
  'veinte',
  'veintiuno',
  'veintidós',
  'veintitrés',
  'veinticuatro',
  'veinticinco',
  'veintiséis',
  'veintisiete',
  'veintiocho',
  'veintinueve',
];
const TENS = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const HUNDREDS = [
  '',
  'ciento',
  'doscientos',
  'trescientos',
  'cuatrocientos',
  'quinientos',
  'seiscientos',
  'setecientos',
  'ochocientos',
  'novecientos',
];

/** 0–999. `apocopate`: "uno" → "un" (before mil/millón: "veintiún mil", "un millón"). */
function under1000(n: number, apocopate: boolean): string {
  if (n === 100) return 'cien';
  const h = Math.floor(n / 100);
  const rest = n % 100;
  const parts: string[] = [];
  if (h > 0) parts.push(HUNDREDS[h] as string);
  if (rest > 0) {
    let w: string;
    if (rest < 30) w = UNITS[rest] as string;
    else {
      const t = Math.floor(rest / 10);
      const u = rest % 10;
      w = u === 0 ? (TENS[t] as string) : `${TENS[t]} y ${UNITS[u]}`;
    }
    if (apocopate) {
      if (w === 'uno') w = 'un';
      else if (w.endsWith('veintiuno')) w = w.replace(/veintiuno$/, 'veintiún');
      else if (w.endsWith(' y uno')) w = w.replace(/ y uno$/, ' y un');
    }
    parts.push(w);
  }
  return parts.join(' ');
}

/** Integer 0 … 999 999 999 999 in Spanish words (lowercase). */
export function integerToSpanishWords(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0 || n > 999_999_999_999) throw new RangeError('out of range');
  if (n === 0) return 'cero';
  const millions = Math.floor(n / 1_000_000);
  const thousands = Math.floor((n % 1_000_000) / 1000);
  const units = n % 1000;
  const parts: string[] = [];
  if (millions > 0) {
    if (millions === 1) parts.push('un millón');
    else {
      const m = millions >= 1000 ? integerToSpanishWords(millions) : under1000(millions, true);
      parts.push(`${m.replace(/uno$/, 'un')} millones`);
    }
  }
  if (thousands > 0) parts.push(thousands === 1 ? 'mil' : `${under1000(thousands, true)} mil`);
  if (units > 0) parts.push(under1000(units, false));
  return parts.join(' ');
}

/** `125050` (minor units) → `Mil doscientos cincuenta 50/100 Bolivianos` (SIAT "son: …" literal). */
export function amountToSpanishWords(amountMinor: number): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new RangeError('invalid amount');
  const whole = Math.floor(amountMinor / 100);
  const cents = String(amountMinor % 100).padStart(2, '0');
  const w = integerToSpanishWords(whole);
  return `${w.charAt(0).toUpperCase()}${w.slice(1)} ${cents}/100 Bolivianos`;
}

// ---------------------------------------------------------------- tax model and draft

export const INVOICE_TAX_MODELS = ['v2_included', 'v3_transparent'] as const;
export type InvoiceTaxModel = (typeof INVOICE_TAX_MODELS)[number];
/** Bolivian VAT (IVA) rate, 13 % — in v2 included in the price, in v3 shown separately on the net. */
export const VAT_RATE_PERCENT = 13;

/** Issuer data: runtime configuration (never committed). Codes come from the SIN catalogues. */
export interface IssuerConfig {
  nit: string;
  legalName: string;
  /** Commercial name used in the delivery e-mail subject (defaults to the legal name). */
  tradeName?: string | null;
  municipality: string;
  address: string;
  phone: string | null;
  branchCode: number;
  pointOfSaleCode: number;
  activityCode: string;
  defaultSinProductCode: string;
  unitCode: number;
  paymentMethodCode: number;
  documentSectorCode: number;
  /** Leyenda from the SIN catalogue (ley 453) printed on the invoice; chosen by the issuer. */
  legend: string;
  /** Per catalogue product (`<productType>/<sku>`): activity / SIN product / unit code overrides. */
  skuOverrides: Record<string, { activityCode?: string; sinProductCode?: string; unitCode?: number }>;
}

/** Fixed graphic-representation legend for invoices issued in an "en línea" modality. */
export const GRAPHIC_REPRESENTATION_LEGEND =
  'Este documento es la Representación Gráfica de un Documento Fiscal Digital emitido en una modalidad de facturación en línea';

export interface InvoiceLine {
  description: string;
  activityCode: string;
  sinProductCode: string;
  /** Our catalogue reference (`productType/sku`). */
  productCode: string;
  unitCode: number;
  quantity: number;
  /** v2: VAT included; v3: net of VAT. Minor units (centavos). */
  unitPriceMinor: number;
  /** quantity × unitPriceMinor. */
  subtotalMinor: number;
  /** v3 only: VAT of this line (13 % of the net subtotal, with the documented rounding adjustment). */
  vatMinor: number | null;
}

/**
 * Deterministic draft sent to the invoicing provider. Built only from the charge, the quote/order, the
 * catalogue, the billing identity and issuer configuration. `totalMinor` always equals the charged amount.
 */
export interface InvoiceDraft {
  externalReference: string;
  taxModel: InvoiceTaxModel;
  currency: 'BOB';
  /** Payment confirmation instant, La Paz wall time `YYYY-MM-DDTHH:mm:ss.SSS`. */
  emissionDateLaPaz: string;
  issuer: Omit<IssuerConfig, 'skuOverrides' | 'activityCode' | 'defaultSinProductCode' | 'unitCode'>;
  buyer: {
    documentType: SiatDocumentType;
    documentNumber: string;
    complement: string | null;
    legalName: string;
    email: string | null;
    exceptionCode: 0 | 1;
  };
  lines: InvoiceLine[];
  /** Charged total (what the customer paid). */
  totalMinor: number;
  /** v2: total subject to VAT (= total, VAT included). v3: Σ net subtotals. */
  netTotalMinor: number;
  /** v2: IVA = 13 % of the VAT-included total (crédito fiscal, informational). v3: Σ line VAT. */
  vatTotalMinor: number;
  amountInWords: string;
  legends: string[];
}

export class DraftRefused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Round-half-up of a / b for non-negative bigints. */
function divHalfUp(a: bigint, b: bigint): bigint {
  return (a * 2n + b) / (2n * b);
}

/** La Paz wall time with milliseconds, the SIAT `fechaEmision` shape. */
export function laPazIsoLocal(at: Date): string {
  return new Date(at.getTime() + BOLIVIA_UTC_OFFSET_MINUTES * 60_000).toISOString().replace('Z', '');
}

export interface DraftInput {
  externalReference: string;
  taxModel: InvoiceTaxModel;
  issuer: IssuerConfig;
  charge: { amountMinor: number; currency: string };
  quote: {
    productType: string;
    sku: string;
    quantity: number;
    termMonths: number | null;
    billableUnits: number;
    amountMinor: number;
    currency: string;
  };
  skuTitle: string;
  buyer: BillingIdentity;
  paidAt: Date;
}

/**
 * Builds the invoice draft. One line per order (one catalogue SKU). Quantity = billable units when the
 * charged amount divides evenly into them (2-decimal unit price); otherwise one service unit for the whole
 * amount (the description keeps the quantity). Any inconsistency → `DraftRefused` (a human handles it).
 */
export function buildInvoiceDraft(input: DraftInput): InvoiceDraft {
  const { charge, quote, issuer } = input;
  if (charge.currency !== 'BOB' || quote.currency !== 'BOB') throw new DraftRefused('currency_not_bob');
  if (!Number.isSafeInteger(charge.amountMinor) || charge.amountMinor <= 0)
    throw new DraftRefused('amount_invalid');
  if (quote.amountMinor !== charge.amountMinor) throw new DraftRefused('amount_mismatch');
  if (input.buyer.anonymous && charge.amountMinor > NOMINATIVE_THRESHOLD_MINOR)
    throw new DraftRefused('anonymous_over_threshold');
  if (
    input.buyer.documentType === SIAT_DOCUMENT_TYPES.NIT &&
    input.buyer.nitVerification === 'invalid' &&
    input.buyer.exceptionCode !== 1
  )
    throw new DraftRefused('nit_invalid_without_exception');

  const productCode = `${quote.productType}/${quote.sku}`;
  const o = issuer.skuOverrides[productCode] ?? {};
  const total = charge.amountMinor;
  const units = quote.billableUnits > 0 ? quote.billableUnits : 1;
  const even = total % units === 0;
  const quantity = even ? units : 1;
  const grossUnit = total / quantity;
  const detail = `${quote.quantity} ${quote.quantity === 1 ? 'unidad' : 'unidades'}${
    quote.termMonths ? `, ${quote.termMonths} ${quote.termMonths === 1 ? 'mes' : 'meses'}` : ''
  }`;
  const base = {
    description: `${input.skuTitle} (${detail})`.slice(0, 500),
    activityCode: o.activityCode ?? issuer.activityCode,
    sinProductCode: o.sinProductCode ?? issuer.defaultSinProductCode,
    productCode,
    unitCode: o.unitCode ?? issuer.unitCode,
    quantity,
  };

  let line: InvoiceLine;
  let netTotal: number;
  let vatTotal: number;
  if (input.taxModel === 'v2_included') {
    line = { ...base, unitPriceMinor: grossUnit, subtotalMinor: total, vatMinor: null };
    netTotal = total;
    // Bolivian IVA (v2): 13 % of the invoiced, VAT-included amount (the buyer's crédito fiscal).
    vatTotal = Number(divHalfUp(BigInt(total) * 13n, 100n));
  } else {
    // v3 "IVA transparente": the charged total is unchanged; it is split into net + 13 % VAT.
    // Net unit = round_half_up(gross unit × 100/113); line VAT = round_half_up(net subtotal × 13 %);
    // the rounding difference (net + VAT vs. charged total) is absorbed by the LAST line's VAT.
    let netUnit = Number(divHalfUp(BigInt(grossUnit) * 100n, 113n));
    let qty = quantity;
    let netSub = netUnit * qty;
    let vat = Number(divHalfUp(BigInt(netSub) * 13n, 100n));
    let diff = total - (netSub + vat);
    if (Math.abs(diff) > Math.max(1, Math.ceil(qty / 2))) {
      // Rounding over many units drifts too far: express the line as one service unit.
      qty = 1;
      netUnit = Number(divHalfUp(BigInt(total) * 100n, 113n));
      netSub = netUnit;
      vat = Number(divHalfUp(BigInt(netSub) * 13n, 100n));
      diff = total - (netSub + vat);
    }
    vat += diff;
    if (vat < 0) throw new DraftRefused('vat_rounding_out_of_range');
    line = { ...base, quantity: qty, unitPriceMinor: netUnit, subtotalMinor: netSub, vatMinor: vat };
    netTotal = netSub;
    vatTotal = vat;
  }
  const lineTotal = line.subtotalMinor + (line.vatMinor ?? 0);
  if (lineTotal !== total || line.unitPriceMinor * line.quantity !== line.subtotalMinor)
    throw new DraftRefused('totals_mismatch');

  const {
    skuOverrides: _o,
    activityCode: _a,
    defaultSinProductCode: _p,
    unitCode: _u,
    ...issuerOut
  } = issuer;
  return {
    externalReference: input.externalReference,
    taxModel: input.taxModel,
    currency: 'BOB',
    emissionDateLaPaz: laPazIsoLocal(input.paidAt),
    issuer: issuerOut,
    buyer: {
      documentType: input.buyer.documentType,
      documentNumber: input.buyer.documentNumber,
      complement: input.buyer.complement,
      legalName: input.buyer.legalName,
      email: input.buyer.invoiceEmail,
      exceptionCode: input.buyer.exceptionCode,
    },
    lines: [line],
    totalMinor: total,
    netTotalMinor: netTotal,
    vatTotalMinor: vatTotal,
    amountInWords: amountToSpanishWords(total),
    legends: [issuer.legend, GRAPHIC_REPRESENTATION_LEGEND],
  };
}

// ---------------------------------------------------------------- jobs

export const INVOICE_JOB_STATUSES = [
  'queued',
  'issuing',
  'validated',
  'contingency',
  'rejected',
  'failed_retryable',
  /** A human took over (manual record-invoice) before any fiscal document existed. */
  'cancelled',
] as const;
export type InvoiceJobStatus = (typeof INVOICE_JOB_STATUSES)[number];

/** One fiscal issuance attempt series for a charge. `seq` 0 = original; > 0 = re-issue after a void. */
export interface InvoiceJob {
  id: string;
  chargeId: string;
  orderId: string;
  seq: number;
  /** Sent to the provider: charge id (seq 0) or `<chargeId>-r<seq>`. */
  idempotencyKey: string;
  status: InvoiceJobStatus;
  attempts: number;
  nextAttemptAt: Date;
  lockedUntil: Date | null;
  lockToken: string | null;
  /** Payment confirmation instant (emission date, SLA and same-day cutoff). */
  paidAt: Date;
  lastErrorCode: string | null;
  provider: string | null;
  providerRef: string | null;
  invoiceNumber: string | null;
  cuf: string | null;
  emissionType: 'normal' | 'contingency' | null;
  pdfRef: string | null;
  xmlRef: string | null;
  pdfSha256: string | null;
  xmlSha256: string | null;
  validatedAt: Date | null;
  contingencyAt: Date | null;
  /** Set when the job was handed to a human (no further automatic issuance until `invoice-retry`). */
  escalatedAt: Date | null;
  escalationReason: string | null;
  emailQueuedAt: Date | null;
  emailedAt: Date | null;
  emailAttempts: number;
  voidedAt: Date | null;
  voidReasonCode: number | null;
  voidCaseId: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export const invoiceIdempotencyKey = (chargeId: string, seq: number) =>
  seq === 0 ? chargeId : `${chargeId}-r${seq}`;

/** A new queued job (original: seq 0 inside the payment transaction; re-issue: seq n by the board). */
export function newInvoiceJob(o: {
  id: string;
  chargeId: string;
  orderId: string;
  seq: number;
  paidAt: Date;
  createdBy: string;
  now: Date;
}): InvoiceJob {
  return {
    id: o.id,
    chargeId: o.chargeId,
    orderId: o.orderId,
    seq: o.seq,
    idempotencyKey: invoiceIdempotencyKey(o.chargeId, o.seq),
    status: 'queued',
    attempts: 0,
    nextAttemptAt: o.now,
    lockedUntil: null,
    lockToken: null,
    paidAt: o.paidAt,
    lastErrorCode: null,
    provider: null,
    providerRef: null,
    invoiceNumber: null,
    cuf: null,
    emissionType: null,
    pdfRef: null,
    xmlRef: null,
    pdfSha256: null,
    xmlSha256: null,
    validatedAt: null,
    contingencyAt: null,
    escalatedAt: null,
    escalationReason: null,
    emailQueuedAt: null,
    emailedAt: null,
    emailAttempts: 0,
    voidedAt: null,
    voidReasonCode: null,
    voidCaseId: null,
    createdBy: o.createdBy,
    createdAt: o.now,
    updatedAt: o.now,
  };
}

/** Exponential backoff with ±20 % jitter: 30 s, 60 s, 120 s … capped at 30 min. */
export function retryDelayMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000);
  return Math.round(base * (0.8 + 0.4 * random()));
}

/**
 * Same-day rule: a job not validated `slaMinutes` after the payment, or (for payments before the cutoff)
 * at the cutoff hour of the payment's La Paz day, goes to a human so the invoice is issued that day.
 */
export function slaBreach(
  paidAt: Date,
  now: Date,
  o: { slaMinutes: number; cutoffHour: number },
): 'sla_exceeded' | 'same_day_cutoff' | null {
  if (now.getTime() - paidAt.getTime() >= o.slaMinutes * 60_000) return 'sla_exceeded';
  const cutoff = new Date(boliviaDayStart(boliviaDay(paidAt)).getTime() + o.cutoffHour * 3_600_000);
  if (paidAt.getTime() < cutoff.getTime() && now.getTime() >= cutoff.getTime()) return 'same_day_cutoff';
  return null;
}

// ---------------------------------------------------------------- void (anulación)

/** SIN "motivo de anulación" codes accepted by the board CLI (to confirm against the provider's catalogue). */
export const VOID_REASON_CODES = [1, 2, 3, 4] as const;

/**
 * Last La Paz day on which an invoice issued on `issuedOn` (`YYYY-MM-DD`) can be voided: the 5th business
 * day (Monday–Friday) of the following month. LIMITATION: public holidays are not considered, so the real
 * deadline can be later than computed (never earlier) — the platform refuses on the safe side.
 */
export function voidDeadlineDay(issuedOn: string): string {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(issuedOn);
  if (!m) throw new RangeError('Invalid day');
  let y = Number(m[1]);
  let mo = Number(m[2]) + 1;
  if (mo > 12) {
    mo = 1;
    y += 1;
  }
  let count = 0;
  for (let d = 1; d <= 31; d++) {
    const day = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const wd = boliviaParts(boliviaDayStart(day)).weekday;
    if (wd >= 1 && wd <= 5) count++;
    if (count === 5) return day;
  }
  throw new RangeError('unreachable');
}

export function canVoid(issuedOn: string, now: Date): boolean {
  return boliviaDay(now) <= voidDeadlineDay(issuedOn);
}
