import { invoiceRequestEmail, voidRequestEmail } from '../../domain/invoice-request.js';
import type {
  InvoicingHealth,
  InvoicingProvider,
  NitCheck,
  ProviderRequestMessage,
  ProviderVoidMessage,
  SubmitResult,
} from '../../ports/invoicing.js';

/** What the sandbox does with the next sends (tests switch it). */
export type MockInvoicingBehaviour = 'ok' | 'down' | 'refused';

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

/** Minimal one-page PDF, visibly stamped as a sandbox document (tests and development replies). */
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

export interface MockSubmission {
  kind: 'request' | 'resend' | 'smoke' | 'void';
  reference: string;
  subject: string;
  text: string;
  messageId: string;
  idempotencyKey: string;
  attachment: Buffer | null;
}

/**
 * Deterministic sandbox provider (development, tests): records every request instead of e-mailing it.
 * The same idempotency key is accepted once (like the e-mail service), and returns the same outbound id.
 * Replies are simulated by tests through the inbound path. Production refuses this adapter at boot.
 */
export class MockInvoicingProvider implements InvoicingProvider {
  readonly name = 'mock';
  readonly configured = true;
  behaviour: MockInvoicingBehaviour = 'ok';
  /** The next N sends fail with a transient error. */
  transientFailures = 0;
  healthy = true;
  readonly nitResults = new Map<string, NitCheck>();
  readonly submissions: MockSubmission[] = [];
  /** Every submit/requestVoid call, by idempotency key (also the ones deduplicated). */
  readonly calls: string[] = [];
  private readonly byKey = new Map<string, string>();

  private gate(): SubmitResult | null {
    if (this.behaviour === 'down') return { status: 'transient_error', reasonCode: 'provider_unavailable' };
    if (this.behaviour === 'refused') return { status: 'rejected', reasonCode: 'http_422' };
    if (this.transientFailures > 0) {
      this.transientFailures--;
      return { status: 'transient_error', reasonCode: 'timeout' };
    }
    return null;
  }

  private record(s: MockSubmission): SubmitResult {
    const existing = this.byKey.get(s.idempotencyKey);
    if (existing) return { status: 'submitted', providerMessageId: s.messageId, outboundEmailId: existing };
    const id = `mock-email-${this.submissions.length + 1}`;
    this.byKey.set(s.idempotencyKey, id);
    this.submissions.push(s);
    return { status: 'submitted', providerMessageId: s.messageId, outboundEmailId: id };
  }

  async submit(m: ProviderRequestMessage): Promise<SubmitResult> {
    this.calls.push(m.idempotencyKey);
    const g = this.gate();
    if (g) return g;
    const e = invoiceRequestEmail(m.request, { resend: m.kind === 'resend', test: m.kind === 'smoke' });
    return this.record({
      kind: m.kind,
      reference: m.request.reference,
      subject: e.subject,
      text: e.text,
      messageId: m.messageId,
      idempotencyKey: m.idempotencyKey,
      attachment: null,
    });
  }

  async requestVoid(m: ProviderVoidMessage): Promise<SubmitResult> {
    this.calls.push(m.idempotencyKey);
    const g = this.gate();
    if (g) return g;
    const e = voidRequestEmail(m);
    return this.record({
      kind: 'void',
      reference: m.reference,
      subject: e.subject,
      text: e.text,
      messageId: m.messageId,
      idempotencyKey: m.idempotencyKey,
      attachment: Buffer.from(m.pdf),
    });
  }

  async verifyNit(nit: string): Promise<NitCheck> {
    return this.nitResults.get(nit) ?? 'valid';
  }

  async health(): Promise<InvoicingHealth> {
    return this.healthy && this.behaviour !== 'down'
      ? { ok: true, detail: 'ok' }
      : { ok: false, detail: 'provider_unreachable' };
  }
}
