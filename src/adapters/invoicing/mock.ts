import { createHash } from 'node:crypto';
import { documentTypeName, type InvoiceDraft } from '../../domain/invoicing.js';
import { minorToDecimalString } from '../../domain/money.js';
import type {
  FiscalDocumentResult,
  InvoicingHealth,
  InvoicingProvider,
  IssueResult,
  NitCheck,
  StatusResult,
  VoidResult,
} from '../../ports/invoicing.js';

/** What the sandbox does with the next issuance (tests switch it). */
export type MockInvoicingBehaviour =
  | 'validated'
  /** Issued offline (CUFD), validated after `contingencyPolls` status polls. */
  | 'contingency_then_validated'
  /** NIT buyers are rejected as invalid (SIN validation error). */
  | 'rejected_invalid_nit'
  /** Every call fails transiently (provider down). */
  | 'down';

interface MockDoc {
  key: string;
  doc: FiscalDocumentResult;
  status: 'validated' | 'pending_contingency' | 'voided';
  polls: number;
}

/** Literal PDF string in WinAnsi: Latin-1 letters as octal escapes, the em dash as 227, others `?`. */
const pdfText = (s: string) =>
  s
    .replace(/[\\()]/g, (c) => `\\${c}`)
    .replace(/[^\x20-\x7e]/g, (c) => {
      if (c === '—') return '\\227';
      const code = c.charCodeAt(0);
      return code >= 0xa0 && code <= 0xff ? `\\${code.toString(8)}` : '?';
    });

export const SANDBOX_STAMP = 'SIN VALIDEZ FISCAL — SANDBOX';

/** Minimal one-page PDF, visibly stamped as a sandbox document. */
export function sandboxPdf(lines: string[]): Buffer {
  const content = [
    `BT /F1 16 Tf 50 790 Td (${pdfText(SANDBOX_STAMP)}) Tj ET`,
    ...lines.map((l, i) => `BT /F1 10 Tf 50 ${760 - i * 16} Td (${pdfText(l)}) Tj ET`),
  ].join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const xmlEsc = (s: string) =>
  s.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c] ?? c,
  );

/** Minimal XML in the shape of a SIAT compra-venta document (not schema-valid; sandbox only). */
export function sandboxXml(d: InvoiceDraft, number: string, cuf: string, emissionType: string): Buffer {
  const line = d.lines[0];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- SANDBOX: SIN VALIDEZ FISCAL -->
<facturaComputarizadaCompraVenta>
  <cabecera>
    <nitEmisor>${xmlEsc(d.issuer.nit)}</nitEmisor>
    <razonSocialEmisor>${xmlEsc(d.issuer.legalName)}</razonSocialEmisor>
    <numeroFactura>${number}</numeroFactura>
    <cuf>${cuf}</cuf>
    <codigoSucursal>${d.issuer.branchCode}</codigoSucursal>
    <codigoPuntoVenta>${d.issuer.pointOfSaleCode}</codigoPuntoVenta>
    <fechaEmision>${xmlEsc(d.emissionDateLaPaz)}</fechaEmision>
    <nombreRazonSocial>${xmlEsc(d.buyer.legalName)}</nombreRazonSocial>
    <codigoTipoDocumentoIdentidad>${d.buyer.documentType}</codigoTipoDocumentoIdentidad>
    <numeroDocumento>${xmlEsc(d.buyer.documentNumber)}</numeroDocumento>
    <complemento>${xmlEsc(d.buyer.complement ?? '')}</complemento>
    <codigoMetodoPago>${d.issuer.paymentMethodCode}</codigoMetodoPago>
    <montoTotal>${minorToDecimalString(d.totalMinor)}</montoTotal>
    <montoTotalSujetoIva>${minorToDecimalString(d.netTotalMinor)}</montoTotalSujetoIva>
    <codigoMoneda>BOB</codigoMoneda>
    <codigoExcepcion>${d.buyer.exceptionCode}</codigoExcepcion>
    <leyenda>${xmlEsc(d.legends[0] ?? '')}</leyenda>
    <tipoEmision>${emissionType}</tipoEmision>
  </cabecera>
  <detalle>
    <actividadEconomica>${xmlEsc(line?.activityCode ?? '')}</actividadEconomica>
    <codigoProductoSin>${xmlEsc(line?.sinProductCode ?? '')}</codigoProductoSin>
    <codigoProducto>${xmlEsc(line?.productCode ?? '')}</codigoProducto>
    <descripcion>${xmlEsc(line?.description ?? '')}</descripcion>
    <cantidad>${line?.quantity ?? 0}</cantidad>
    <unidadMedida>${line?.unitCode ?? 0}</unidadMedida>
    <precioUnitario>${minorToDecimalString(line?.unitPriceMinor ?? 0)}</precioUnitario>
    <subTotal>${minorToDecimalString(line?.subtotalMinor ?? 0)}</subTotal>
  </detalle>
</facturaComputarizadaCompraVenta>
`;
  return Buffer.from(xml, 'utf8');
}

/**
 * Deterministic sandbox provider (development, tests, pilots without fiscal validity). Same key → same
 * document (provider-side idempotency). Fake CUF = sha256 of the key; numbers are sequential per instance.
 * Production refuses this adapter at boot.
 */
export class MockInvoicingProvider implements InvoicingProvider {
  readonly name = 'mock';
  readonly configured = true;
  behaviour: MockInvoicingBehaviour = 'validated';
  /** Status polls needed before a contingency document becomes validated. */
  contingencyPolls = 1;
  /** The next N issue/getStatus calls fail with a transient error (before touching any document). */
  transientFailures = 0;
  /** The next N successful issuances are reported as transient (timeout after the provider issued). */
  failAfterIssue = 0;
  healthy = true;
  readonly nitResults = new Map<string, NitCheck>();
  readonly docs = new Map<string, MockDoc>();
  readonly calls: Array<{ op: 'issue' | 'status' | 'void' | 'verify_nit'; key: string }> = [];
  private seq = 0;

  private transient(): IssueResult | null {
    if (this.behaviour === 'down') return { status: 'transient_error', reasonCode: 'provider_unavailable' };
    if (this.transientFailures > 0) {
      this.transientFailures--;
      return { status: 'transient_error', reasonCode: 'provider_timeout' };
    }
    return null;
  }

  private result(d: MockDoc): IssueResult {
    if (d.status === 'pending_contingency') return { status: 'pending_contingency', document: d.doc };
    return { status: 'validated', document: d.doc };
  }

  async issue(draft: InvoiceDraft, idempotencyKey: string): Promise<IssueResult> {
    this.calls.push({ op: 'issue', key: idempotencyKey });
    const t = this.transient();
    if (t) return t;
    const existing = this.docs.get(idempotencyKey);
    if (existing) return this.result(existing);
    if (this.behaviour === 'rejected_invalid_nit' && draft.buyer.documentType === 5)
      return { status: 'rejected', reasonCode: 'sin_nit_invalido' };
    const number = String(++this.seq);
    const cuf = createHash('sha256').update(`cuf:${idempotencyKey}`).digest('hex').slice(0, 40).toUpperCase();
    const contingency = this.behaviour === 'contingency_then_validated';
    const emissionType = contingency ? 'contingency' : 'normal';
    const doc: FiscalDocumentResult = {
      providerRef: `mock_${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 16)}`,
      invoiceNumber: number,
      cuf,
      emissionType,
      pdf: sandboxPdf([
        `Factura N. ${number}`,
        `CUF ${cuf}`,
        `Emisor NIT ${draft.issuer.nit} - ${draft.issuer.legalName}`,
        `Cliente ${documentTypeName(draft.buyer.documentType)} ${draft.buyer.documentNumber} - ${draft.buyer.legalName}`,
        `Total Bs ${minorToDecimalString(draft.totalMinor)} - ${draft.amountInWords}`,
        ...draft.legends,
        ...(contingency ? ['Emitida fuera de linea (contingencia)'] : []),
      ]),
      xml: sandboxXml(draft, number, cuf, emissionType),
    };
    const d: MockDoc = {
      key: idempotencyKey,
      doc,
      status: contingency ? 'pending_contingency' : 'validated',
      polls: 0,
    };
    this.docs.set(idempotencyKey, d);
    if (this.failAfterIssue > 0) {
      this.failAfterIssue--;
      return { status: 'transient_error', reasonCode: 'timeout_after_send' };
    }
    return this.result(d);
  }

  async getStatus(ref: { idempotencyKey: string } | { providerRef: string }): Promise<StatusResult> {
    const key = 'idempotencyKey' in ref ? ref.idempotencyKey : ref.providerRef;
    this.calls.push({ op: 'status', key });
    const t = this.transient();
    if (t) return t;
    const d =
      'idempotencyKey' in ref
        ? this.docs.get(ref.idempotencyKey)
        : [...this.docs.values()].find((x) => x.doc.providerRef === ref.providerRef);
    if (!d) return { status: 'not_found' };
    if (d.status === 'pending_contingency' && ++d.polls >= this.contingencyPolls) d.status = 'validated';
    return this.result(d);
  }

  async void(ref: { providerRef: string; cuf: string }): Promise<VoidResult> {
    this.calls.push({ op: 'void', key: ref.providerRef });
    if (this.behaviour === 'down') return { status: 'transient_error', reasonCode: 'provider_unavailable' };
    const d = [...this.docs.values()].find((x) => x.doc.providerRef === ref.providerRef);
    if (!d || d.doc.cuf !== ref.cuf) return { status: 'rejected', reasonCode: 'document_not_found' };
    d.status = 'voided';
    return { status: 'voided' };
  }

  async verifyNit(nit: string): Promise<NitCheck> {
    this.calls.push({ op: 'verify_nit', key: 'nit' });
    return this.nitResults.get(nit) ?? 'valid';
  }

  async health(): Promise<InvoicingHealth> {
    return this.healthy && this.behaviour !== 'down'
      ? { ok: true, detail: 'ok' }
      : { ok: false, detail: 'provider_unreachable' };
  }
}
