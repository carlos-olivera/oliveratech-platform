import type { InvoiceDraft } from '../domain/invoicing.js';

/**
 * Authorized third-party invoicing system ("prestación de servicio", modalidad en línea) reached over its
 * REST API. The platform never talks to the SIN directly. Adapters: not-configured (fail closed → human
 * task), mock (deterministic sandbox) and a generic HTTP/JSON skeleton; the real provider is a deployment
 * decision. Results are typed; thrown errors are classified transient (retry, same key) or permanent.
 */

/** A fiscal document as returned by the provider. Binary bodies are the provider's own renderings. */
export interface FiscalDocumentResult {
  /** Provider's id of the document (opaque, ≤ 120 chars). */
  providerRef: string;
  /** SIAT invoice number (digits). */
  invoiceNumber: string;
  /** Código Único de Factura. */
  cuf: string;
  emissionType: 'normal' | 'contingency';
  /** Graphic representation (PDF) and the XML fiscal document, when the provider returns them. */
  pdf: Buffer | null;
  xml: Buffer | null;
}

export type IssueResult =
  | { status: 'validated'; document: FiscalDocumentResult }
  /** Issued offline with a CUFD; the provider sends the package to the SIN later (48–72 h rule). */
  | { status: 'pending_contingency'; document: FiscalDocumentResult }
  /** Definitive rejection (provider or SIN validation): never retried automatically. */
  | { status: 'rejected'; reasonCode: string }
  /** The provider could not answer (down, timeout, 5xx): retry with the same idempotency key. */
  | { status: 'transient_error'; reasonCode: string };

export type StatusResult = IssueResult | { status: 'not_found' };

export type VoidResult =
  | { status: 'voided' }
  | { status: 'rejected'; reasonCode: string }
  | { status: 'transient_error'; reasonCode: string };

export type NitCheck = 'valid' | 'invalid' | 'unavailable';

export interface InvoicingHealth {
  ok: boolean;
  /** Short code (e.g. `ok`, `provider_unreachable`, `sin_offline`); never provider payloads. */
  detail: string;
}

export interface InvoicingProvider {
  readonly name: string;
  readonly configured: boolean;
  /**
   * Issues (or returns the document already issued for) `idempotencyKey`. The key is our charge id (or
   * `<chargeId>-r<n>` after a void) and is sent as the external/idempotency reference.
   */
  issue(draft: InvoiceDraft, idempotencyKey: string): Promise<IssueResult>;
  /** Looks a document up by our idempotency key or by the provider's reference. */
  getStatus(ref: { idempotencyKey: string } | { providerRef: string }): Promise<StatusResult>;
  /** Anulación (SIN reason code). Only reachable from the board CLI. */
  void(ref: { providerRef: string; cuf: string }, reasonCode: number): Promise<VoidResult>;
  /** Optional NIT check against the SIN registry, when the provider offers it. */
  verifyNit?(nit: string): Promise<NitCheck>;
  health(): Promise<InvoicingHealth>;
}

/** Outcome unknown or provider unavailable: retry later with the SAME idempotency key. */
export class InvoicingTransientError extends Error {
  constructor(readonly code: string) {
    super(`invoicing transient error: ${code}`);
    this.name = 'InvoicingTransientError';
  }
}

/** Definitive refusal (bad request, auth, not configured): a human must look at it. */
export class InvoicingPermanentError extends Error {
  constructor(readonly code: string) {
    super(`invoicing permanent error: ${code}`);
    this.name = 'InvoicingPermanentError';
  }
}
