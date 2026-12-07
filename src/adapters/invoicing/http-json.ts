import { z } from 'zod';
import type { InvoiceDraft } from '../../domain/invoicing.js';
import { minorToDecimalString } from '../../domain/money.js';
import type { Logger } from '../../observability/logger.js';
import type {
  FiscalDocumentResult,
  InvoicingHealth,
  InvoicingProvider,
  IssueResult,
  NitCheck,
  StatusResult,
  VoidResult,
} from '../../ports/invoicing.js';

/**
 * GENERIC SKELETON for an authorized invoicing system with a REST/JSON API. No real provider contract is
 * encoded here: the endpoint paths and the request/response mapping live in `HttpJsonMapping` and MUST be
 * adapted to (and validated in the sandbox of) the provider chosen by the business before production.
 *
 * Transport rules: https base URL from configuration, `Authorization: Bearer <INVOICING_API_KEY>` (never
 * logged), `Idempotency-Key` = our key, 15 s timeout, redirects refused. 5xx / 429 / network → transient;
 * other 4xx → rejected (permanent). Bodies are never logged.
 */
export interface HttpJsonMapping {
  issuePath: string;
  statusByKeyPath(key: string): string;
  statusByRefPath(ref: string): string;
  voidPath(ref: string): string;
  healthPath: string;
  nitPath: string;
  toRequest(draft: InvoiceDraft, idempotencyKey: string): unknown;
  /** Provider JSON → typed result; throws on an unrecognizable body (treated as transient). */
  fromResponse(body: unknown): IssueResult;
}

const docSchema = z.object({
  status: z.enum(['VALIDATED', 'PENDING_CONTINGENCY', 'REJECTED']),
  id: z.string().min(1).max(120).optional(),
  number: z.union([z.string(), z.number()]).optional(),
  cuf: z.string().optional(),
  emissionType: z.enum(['NORMAL', 'CONTINGENCY']).optional(),
  pdfBase64: z.string().optional(),
  xmlBase64: z.string().optional(),
  errorCode: z.string().max(80).optional(),
});

const b64 = (s: string | undefined) => (s ? Buffer.from(s, 'base64') : null);

/** Placeholder mapping (illustrative field names); replace with the chosen provider's contract. */
export const GENERIC_MAPPING: HttpJsonMapping = {
  issuePath: '/v1/invoices',
  statusByKeyPath: (k) => `/v1/invoices/by-reference/${encodeURIComponent(k)}`,
  statusByRefPath: (r) => `/v1/invoices/${encodeURIComponent(r)}`,
  voidPath: (r) => `/v1/invoices/${encodeURIComponent(r)}/void`,
  healthPath: '/v1/health',
  nitPath: '/v1/nit/verify',
  toRequest: (d, key) => ({
    externalReference: key,
    taxModel: d.taxModel,
    emissionDate: d.emissionDateLaPaz,
    branchCode: d.issuer.branchCode,
    pointOfSaleCode: d.issuer.pointOfSaleCode,
    documentSectorCode: d.issuer.documentSectorCode,
    paymentMethodCode: d.issuer.paymentMethodCode,
    currency: d.currency,
    customer: {
      documentType: d.buyer.documentType,
      documentNumber: d.buyer.documentNumber,
      complement: d.buyer.complement,
      name: d.buyer.legalName,
      email: d.buyer.email,
      exceptionCode: d.buyer.exceptionCode,
    },
    items: d.lines.map((l) => ({
      activityCode: l.activityCode,
      sinProductCode: l.sinProductCode,
      productCode: l.productCode,
      description: l.description,
      unitCode: l.unitCode,
      quantity: l.quantity,
      unitPrice: minorToDecimalString(l.unitPriceMinor),
      subtotal: minorToDecimalString(l.subtotalMinor),
      ...(l.vatMinor !== null ? { vat: minorToDecimalString(l.vatMinor) } : {}),
    })),
    total: minorToDecimalString(d.totalMinor),
    totalSubjectToVat: minorToDecimalString(d.netTotalMinor),
    amountInWords: d.amountInWords,
    legend: d.legends[0],
  }),
  fromResponse(body) {
    const r = docSchema.parse(body);
    if (r.status === 'REJECTED') return { status: 'rejected', reasonCode: r.errorCode ?? 'rejected' };
    if (!r.id || r.number === undefined || !r.cuf) throw new Error('incomplete document');
    const document: FiscalDocumentResult = {
      providerRef: r.id,
      invoiceNumber: String(r.number),
      cuf: r.cuf,
      emissionType: r.emissionType === 'CONTINGENCY' ? 'contingency' : 'normal',
      pdf: b64(r.pdfBase64),
      xml: b64(r.xmlBase64),
    };
    return r.status === 'VALIDATED'
      ? { status: 'validated', document }
      : { status: 'pending_contingency', document };
  },
};

export class HttpJsonInvoicingProvider implements InvoicingProvider {
  readonly name = 'http';
  readonly configured = true;
  constructor(
    private readonly opts: {
      baseUrl: string;
      apiKey: string;
      logger: Logger;
      mapping?: HttpJsonMapping;
      fetchImpl?: typeof fetch;
      timeoutMs?: number;
    },
  ) {
    if (!opts.baseUrl.startsWith('https://')) throw new Error('INVOICING_API_BASE_URL must be https');
  }

  private get m() {
    return this.opts.mapping ?? GENERIC_MAPPING;
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    idempotencyKey?: string,
  ): Promise<{ status: number; json: unknown }> {
    const f = this.opts.fetchImpl ?? fetch;
    try {
      const res = await f(`${this.opts.baseUrl.replace(/\/$/, '')}${path}`, {
        method,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${this.opts.apiKey}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, json };
    } catch {
      this.opts.logger.warn('invoicing provider unreachable', {
        path: path.split('/').slice(0, 3).join('/'),
      });
      return { status: 0, json: null };
    }
  }

  private toIssue(r: { status: number; json: unknown }): IssueResult {
    if (r.status === 0) return { status: 'transient_error', reasonCode: 'network' };
    // Unknown outcome: server errors, throttling, auth problems (e.g. key rotation) and idempotency conflicts
    // (a request with the same key still in flight) — retried with the same key, never "rejected".
    if (r.status >= 500 || [401, 403, 409, 423, 425, 429].includes(r.status))
      return { status: 'transient_error', reasonCode: `http_${r.status}` };
    if (r.status >= 400) {
      const code = z.object({ errorCode: z.string().max(80) }).safeParse(r.json);
      return { status: 'rejected', reasonCode: code.success ? code.data.errorCode : `http_${r.status}` };
    }
    try {
      return this.m.fromResponse(r.json);
    } catch {
      // A 2xx we cannot read: outcome unknown → retry with the same key (and query first).
      return { status: 'transient_error', reasonCode: 'invalid_response' };
    }
  }

  async issue(draft: InvoiceDraft, idempotencyKey: string): Promise<IssueResult> {
    return this.toIssue(
      await this.call('POST', this.m.issuePath, this.m.toRequest(draft, idempotencyKey), idempotencyKey),
    );
  }

  async getStatus(ref: { idempotencyKey: string } | { providerRef: string }): Promise<StatusResult> {
    const path =
      'idempotencyKey' in ref
        ? this.m.statusByKeyPath(ref.idempotencyKey)
        : this.m.statusByRefPath(ref.providerRef);
    const r = await this.call('GET', path, undefined);
    if (r.status === 404) return { status: 'not_found' };
    // A lookup never rejects a document: any other 4xx is an unknown outcome.
    if (r.status >= 400 && r.status < 500)
      return { status: 'transient_error', reasonCode: `http_${r.status}` };
    return this.toIssue(r);
  }

  async void(ref: { providerRef: string; cuf: string }, reasonCode: number): Promise<VoidResult> {
    const r = await this.call('POST', this.m.voidPath(ref.providerRef), { cuf: ref.cuf, reasonCode });
    if (r.status === 0 || r.status >= 500 || r.status === 429)
      return { status: 'transient_error', reasonCode: r.status === 0 ? 'network' : `http_${r.status}` };
    if (r.status >= 400) return { status: 'rejected', reasonCode: `http_${r.status}` };
    return { status: 'voided' };
  }

  async verifyNit(nit: string): Promise<NitCheck> {
    const r = await this.call('POST', this.m.nitPath, { nit });
    if (r.status !== 200) return 'unavailable';
    const p = z.object({ valid: z.boolean() }).safeParse(r.json);
    return p.success ? (p.data.valid ? 'valid' : 'invalid') : 'unavailable';
  }

  async health(): Promise<InvoicingHealth> {
    const r = await this.call('GET', this.m.healthPath, undefined);
    return r.status === 200 ? { ok: true, detail: 'ok' } : { ok: false, detail: 'provider_unreachable' };
  }
}
