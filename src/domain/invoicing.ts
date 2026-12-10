import { normalizeEmail, normalizeNit } from './accounts.js';
import { DomainError } from './errors.js';
import { boliviaDay, boliviaDayStart, boliviaParts } from './time.js';

/**
 * SIAT tax invoicing through an authorized invoicing provider reached by e-mail (docs/siat-invoicing.md).
 * Pure rules only: billing identity (or the customer's "sin factura" choice), issuer data, the invoice-job model and state machine,
 * and the void window. The request e-mail format lives in invoice-request.ts. No I/O.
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

/** Foreign entity not registered in the Bolivian taxpayer registry (e.g. a company abroad). */
export const FOREIGN_UNREGISTERED_NUMBER = '99001';
/** TO CONFIRM WITH THE PROVIDER: document type that accompanies 99001 (assumed "otro documento"). */
export const FOREIGN_UNREGISTERED_DOCUMENT_TYPE: SiatDocumentType = SIAT_DOCUMENT_TYPES.OD;
/** Reserved by the SIN (internal use / ventas menores): never used by this platform. */
export const RESERVED_DOCUMENT_NUMBERS: readonly string[] = ['99002', '99003'];

export type NitVerification = 'not_checked' | 'valid' | 'invalid' | 'unavailable';
export type BillingIdentitySource = 'agent' | 'portal' | 'board' | 'customer_record';

/**
 * Who the tax invoice of an order is issued to, or the customer's explicit choice of no invoice. Stored
 * per order; part of the fiscal record. Tri-state for an order: no row (nothing recorded yet → the QR is
 * refused), a complete identity (`invoiceRequested: true`, document + razón social), or "sin factura"
 * (`invoiceRequested: false`, NIT/CI and razón social left blank by the customer → no invoice requested).
 */
export interface BillingIdentity {
  orderId: string;
  /** False = "sin factura": the customer left NIT/CI and razón social blank; no invoice is requested. */
  invoiceRequested: boolean;
  /** Null only when `invoiceRequested` is false (same for the number and the legal name). */
  documentType: SiatDocumentType | null;
  /** Normalized: NIT/CI digits; other documents uppercase alphanumerics (and `-`). PII — never logged. */
  documentNumber: string | null;
  /** CI complement (e.g. `1A`), CI only. */
  complement: string | null;
  /** Razón social / nombre, 1–200 chars, trimmed. PII for individuals — never logged. */
  legalName: string | null;
  /** Lowercase; null → the customer's verified billing/admin contact at delivery. */
  invoiceEmail: string | null;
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
  /**
   * `false` = the customer chose to leave NIT/CI and razón social blank ("sin factura"). Must be explicit:
   * blank fields without it are "nothing recorded yet" (`datos_facturacion_faltantes`), never a silent
   * "no invoice".
   */
  invoiceRequested?: boolean | null;
}

/** "Sin factura": the customer left NIT and razón social blank, so no invoice is requested. */
export const isSinFactura = (b: Pick<BillingIdentity, 'invoiceRequested'> | null | undefined): boolean =>
  !!b && !b.invoiceRequested;

/** Customer-facing label of an order without an invoice (Mi cuenta). */
export const SIN_FACTURA_LABEL_ES = 'Sin factura (no se proporcionó NIT ni razón social)';
/** The plain statement of the owner rule (agents and the portal say it once, without pressure). */
export const SIN_FACTURA_NOTICE_ES = 'Si no nos das NIT y razón social, no emitimos factura.';

/**
 * Snapshot for `invoices.legal_name` / `invoices.nit` (migration 006). The NIT column only accepts
 * 5–20 digits, so CI and `99001` store the name and leave `nit` null. "Sin factura" stores nothing (the
 * customer gave no fiscal data for the order; no fallback to the customer record).
 */
export function fiscalBillingSnapshot(
  identity: BillingIdentity | null,
  fallback: { legalName: string | null; nit: string | null } | null = null,
): { legalName: string | null; nit: string | null } {
  if (identity) {
    if (!identity.invoiceRequested) return { legalName: null, nit: null };
    const isNit =
      identity.documentType === SIAT_DOCUMENT_TYPES.NIT &&
      /^[0-9]{5,20}$/.test(identity.documentNumber ?? '');
    return { legalName: identity.legalName, nit: isNit ? identity.documentNumber : null };
  }
  return { legalName: fallback?.legalName ?? null, nit: fallback?.nit ?? null };
}

/** Error codes (Spanish, stable) returned to agents and mapped to Spanish texts in the portal. */
export const BILLING_ERRORS = {
  missing: 'datos_facturacion_faltantes',
  invalid: 'datos_facturacion_invalidos',
  /** Only one of NIT/CI and razón social was given: both, or neither ("sin factura"). */
  incomplete: 'datos_facturacion_incompletos',
  nitInvalid: 'datos_facturacion_nit_invalido',
} as const;

const invalid = (message: string, field: string) =>
  new DomainError(BILLING_ERRORS.invalid, message, { field });
const incomplete = (message: string, field: string) =>
  new DomainError(BILLING_ERRORS.incomplete, message, { field });

/** Collapses whitespace and rejects control characters. */
function cleanText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

type NormalizedBilling = Pick<
  BillingIdentity,
  'invoiceRequested' | 'documentType' | 'documentNumber' | 'complement' | 'legalName' | 'invoiceEmail'
>;

/**
 * Validates and normalizes a billing identity. Both NIT/CI and razón social are optional for the
 * customer, but the choice is explicit (tri-state):
 * - both given → a complete identity, validated (document type, number, complement, legal name);
 * - both blank AND `invoiceRequested: false` → "sin factura" (no invoice is requested for the order);
 * - both blank without that explicit choice → `datos_facturacion_faltantes` (ask the customer);
 * - only one of the two → `datos_facturacion_incompletos`.
 * The invoice e-mail is optional (and only kept with a complete identity: no invoice, no invoice e-mail).
 */
export function normalizeBillingIdentity(input: BillingIdentityInput): NormalizedBilling {
  const rawNumber = cleanText(input.documentNumber ?? '');
  const rawName = cleanText(input.legalName ?? '');
  const rawComplement = cleanText(input.complement ?? '').toUpperCase();
  if (!rawNumber && !rawName) {
    if (input.invoiceRequested !== false)
      throw new DomainError(
        BILLING_ERRORS.missing,
        'Faltan NIT o CI y razón social. Si el cliente prefiere dejarlos en blanco, no se emite factura: regístralo explícitamente como "sin factura".',
        { field: 'document_number' },
      );
    if (rawComplement) throw incomplete('Sin NIT ni CI no corresponde un complemento.', 'complement');
    // A correo para la factura shows the customer wants one: never "sin factura" with it.
    if (cleanText(input.invoiceEmail ?? ''))
      throw incomplete(
        'Se indicó un correo para la factura: pide NIT o CI y razón social, o confirma que no quiere factura (sin correo).',
        'invoice_email',
      );
    return {
      invoiceRequested: false,
      documentType: null,
      documentNumber: null,
      complement: null,
      legalName: null,
      invoiceEmail: null,
    };
  }
  if (!rawNumber || !rawName)
    throw incomplete(
      'Indica NIT o CI y razón social, o deja ambos en blanco (entonces no se emite factura).',
      rawNumber ? 'legal_name' : 'document_number',
    );
  if (input.invoiceRequested === false)
    throw invalid(
      'Se indicó "sin factura" pero también NIT/CI y razón social: confirma con el cliente si quiere factura.',
      'invoice_requested',
    );

  let invoiceEmail: string | null = null;
  if (input.invoiceEmail !== undefined && input.invoiceEmail !== null && input.invoiceEmail.trim() !== '') {
    invoiceEmail = normalizeEmail(input.invoiceEmail);
    if (!invoiceEmail) throw invalid('El correo para la factura no es válido.', 'invoice_email');
  }
  const typeName = input.documentType ?? null;
  if (!typeName || !(typeName in SIAT_DOCUMENT_TYPES))
    throw invalid('Indica el tipo de documento (NIT, CI, CEX, PAS u OD).', 'document_type');
  const documentType = SIAT_DOCUMENT_TYPES[typeName];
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
  if (/^0+$/.test(documentNumber))
    throw invalid(
      'El número de documento no puede ser 0. Si el cliente no da NIT ni razón social, no se emite factura (deja ambos en blanco).',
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
  if (rawComplement) {
    if (documentType !== SIAT_DOCUMENT_TYPES.CI)
      throw invalid('El complemento solo aplica a un CI.', 'complement');
    if (!/^[0-9A-Z]{1,5}$/.test(rawComplement))
      throw invalid('El complemento del CI tiene hasta 5 letras o dígitos (por ejemplo 1A).', 'complement');
    complement = rawComplement;
  }

  const legalName = rawName;
  // eslint-disable-next-line no-control-regex -- reject control characters in the fiscal name
  if (legalName.length < 1 || legalName.length > 200 || /[\u0000-\u001f\u007f]/.test(legalName))
    throw invalid('Indica la razón social o el nombre (1 a 200 caracteres).', 'legal_name');
  // "S/N" is not a name: without NIT and razón social there is no invoice (both blank).
  if (/^S\s*\/?\s*N$/i.test(legalName))
    throw invalid(
      'S/N no es una razón social. Si el cliente no da NIT ni razón social, no se emite factura (deja ambos en blanco).',
      'legal_name',
    );

  return { invoiceRequested: true, documentType, documentNumber, complement, legalName, invoiceEmail };
}

/** Whether the order may be charged with this identity ("sin factura" is a valid choice). */
export function billingIdentityProblem(
  b: Pick<BillingIdentity, 'invoiceRequested' | 'nitVerification' | 'exceptionCode' | 'documentType'>,
): string | null {
  if (!b.invoiceRequested) return null;
  if (b.documentType === SIAT_DOCUMENT_TYPES.NIT && b.nitVerification === 'invalid' && b.exceptionCode !== 1)
    return BILLING_ERRORS.nitInvalid;
  return null;
}

/** `1000000010` → `******0010`; short values fully masked. For agents (never the full value). */
export function maskDocumentNumber(n: string): string {
  return n.length <= 4 ? '*'.repeat(n.length) : `${'*'.repeat(n.length - 4)}${n.slice(-4)}`;
}

/** `EMPRESA FICTICIA S.R.L.` → `EMP***`. */
export function maskLegalName(n: string): string {
  return `${n.slice(0, 3)}***`;
}

// ---------------------------------------------------------------- issuer

/**
 * Issuer data: runtime configuration (INVOICE_ISSUER_CONFIG_JSON, never committed or logged). The provider
 * holds the SIN catalogue codes; the platform needs the NIT (PDF content check) and the names (e-mails).
 */
export interface IssuerConfig {
  nit: string;
  legalName: string;
  /** Commercial name: delivery e-mail subject and the signature of provider requests (defaults to legalName). */
  tradeName?: string | null;
}

export const issuerDisplayName = (i: IssuerConfig | null | undefined): string =>
  i?.tradeName ?? i?.legalName ?? 'nuestra empresa';

// ---------------------------------------------------------------- jobs

export const INVOICE_JOB_STATUSES = [
  'queued',
  /** A worker holds the lease and is sending the request e-mail to the provider. */
  'sending',
  /** The request left (Resend accepted it); waiting for the provider's reply with the PDF. */
  'sent_to_provider',
  /** A human must look at it (no product code, amount mismatch, reply without/with an invalid PDF …). */
  'needs_review',
  'validated',
  /** The request could not be sent (refused by the e-mail service) or the board rejected the job. */
  'rejected',
  'failed_retryable',
  /** A human took over (manual record-invoice) before any document existed. */
  'cancelled',
  /** The board sent an ANULACION request to the provider; waiting for a human to confirm the void. */
  'void_requested',
  'voided',
] as const;
export type InvoiceJobStatus = (typeof INVOICE_JOB_STATUSES)[number];

/** Final states that do not hold the charge's single "live" job slot. */
export const INVOICE_JOB_DEAD_STATUSES: readonly InvoiceJobStatus[] = ['rejected', 'cancelled', 'voided'];
export const isLiveJob = (j: Pick<InvoiceJob, 'status'>) => !INVOICE_JOB_DEAD_STATUSES.includes(j.status);

export type PdfContentCheck = 'verified' | 'not_found' | 'unreadable';

/** One invoice request series for a charge. `seq` 0 = original; > 0 = re-issue after a void. */
export interface InvoiceJob {
  id: string;
  chargeId: string;
  orderId: string;
  seq: number;
  /** Charge id (seq 0) or `<chargeId>-r<seq>`: one job per charge and sequence. */
  idempotencyKey: string;
  status: InvoiceJobStatus;
  attempts: number;
  nextAttemptAt: Date;
  lockedUntil: Date | null;
  lockToken: string | null;
  /** Payment confirmation instant (seq 0) or when the board requested the re-issue. */
  paidAt: Date;
  lastErrorCode: string | null;
  provider: string | null;
  /** `OT-FAC-XXXXXX` (Crockford base32), assigned before the first send and never changed. */
  providerReference: string | null;
  /** Our Message-ID of the first request, and of the latest request/resend (reply matching). */
  requestMessageId: string | null;
  lastMessageId: string | null;
  /** E-mail service id of the latest request (delivery events: bounces). */
  requestEmailId: string | null;
  sentAt: Date | null;
  /**
   * First send attempt whose outcome is unknown (timeout, network, 5xx after the e-mail service may have
   * accepted it). The e-mail service deduplicates the same idempotency key for about 24 h only: after that a
   * repeat must be a REENVÍO (board), never a second plain request.
   */
  sendOutcomeUnknownAt: Date | null;
  /** Provider SLA deadline counted in its business hours from the (re)send. */
  slaDueAt: Date | null;
  resendCount: number;
  /** Board `invoice-add-users`: one GWS-ADD-USR line for this many users instead of the order line. */
  addUsersQuantity: number | null;
  /** Reason code while (or since) the job needed a human. */
  needsReviewReason: string | null;
  /** Parsed from the provider reply when unambiguous; null otherwise (never blocks). */
  invoiceNumber: string | null;
  pdfRef: string | null;
  pdfSha256: string | null;
  pdfContentCheck: PdfContentCheck | null;
  /** The accepted provider reply (inbound_emails.id). */
  inboundEmailId: string | null;
  validatedAt: Date | null;
  /** Set when the job was handed to a human; automatic sending stops until the board resumes it. */
  escalatedAt: Date | null;
  escalationReason: string | null;
  emailQueuedAt: Date | null;
  emailedAt: Date | null;
  emailAttempts: number;
  voidRequestedAt: Date | null;
  voidMessageId: string | null;
  voidEmailId: string | null;
  voidedAt: Date | null;
  voidReasonCode: number | null;
  voidCaseId: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export const invoiceIdempotencyKey = (chargeId: string, seq: number) =>
  seq === 0 ? chargeId : `${chargeId}-r${seq}`;

/** A new queued job (original: seq 0 inside the payment transaction; re-issue / add-users: by the board). */
export function newInvoiceJob(o: {
  id: string;
  chargeId: string;
  orderId: string;
  seq: number;
  paidAt: Date;
  createdBy: string;
  now: Date;
  addUsersQuantity?: number | null;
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
    providerReference: null,
    requestMessageId: null,
    lastMessageId: null,
    requestEmailId: null,
    sentAt: null,
    sendOutcomeUnknownAt: null,
    slaDueAt: null,
    resendCount: 0,
    addUsersQuantity: o.addUsersQuantity ?? null,
    needsReviewReason: null,
    invoiceNumber: null,
    pdfRef: null,
    pdfSha256: null,
    pdfContentCheck: null,
    inboundEmailId: null,
    validatedAt: null,
    escalatedAt: null,
    escalationReason: null,
    emailQueuedAt: null,
    emailedAt: null,
    emailAttempts: 0,
    voidRequestedAt: null,
    voidMessageId: null,
    voidEmailId: null,
    voidedAt: null,
    voidReasonCode: null,
    voidCaseId: null,
    createdBy: o.createdBy,
    createdAt: o.now,
    updatedAt: o.now,
  };
}

// ---------------------------------------------------------------- smoke test (board only)

export const INVOICE_SMOKE_STATUSES = [
  'sending',
  'sent_to_provider',
  /** The e-mail service did not accept the request (reason code); run the command again. */
  'send_failed',
  /** A reply needs a human (no PDF, invalid PDF …); a later valid reply can still validate the test. */
  'needs_review',
  'validated',
] as const;
export type InvoiceSmokeStatus = (typeof INVOICE_SMOKE_STATUSES)[number];
export type SmokeMatchMethod = 'header' | 'subject' | 'body' | 'board';

/**
 * A smoke-test request (docs/siat-invoicing.md §16): a live round-trip with the provider, without a
 * charge, an order or a customer. Kept apart from `InvoiceJob` so nothing of it can reach real orders.
 */
export interface InvoiceSmokeJob {
  id: string;
  providerReference: string;
  idempotencyKey: string;
  requestMessageId: string;
  requestEmailId: string | null;
  status: InvoiceSmokeStatus;
  lastErrorCode: string | null;
  /** The operator's test address (`--customer-email`): the accepted PDF goes there. Never printed. */
  deliveryEmail: string;
  sentAt: Date | null;
  matchMethod: SmokeMatchMethod | null;
  needsReviewReason: string | null;
  pdfRef: string | null;
  pdfSha256: string | null;
  inboundEmailId: string | null;
  validatedAt: Date | null;
  deliveryStatus: 'sent' | 'failed' | null;
  deliveryEmailId: string | null;
  deliveredAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Exponential backoff with ±20 % jitter: 30 s, 60 s, 120 s … capped at 30 min. */
export function retryDelayMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000);
  return Math.round(base * (0.8 + 0.4 * random()));
}

// ---------------------------------------------------------------- void (anulación)

/**
 * SIN "motivo de anulación" catalogue as printed in the ANULACION request (TO CONFIRM with the provider's
 * synced catalogue before go-live).
 */
export const VOID_REASONS: Readonly<Record<number, string>> = {
  1: 'Factura mal emitida',
  2: 'Nota de crédito-débito mal emitida',
  3: 'Datos de emisión incorrectos',
  4: 'Factura o nota de crédito-débito devuelta',
};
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
