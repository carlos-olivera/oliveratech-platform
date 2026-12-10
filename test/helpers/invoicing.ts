import { deflateSync } from 'node:zlib';
import { sandboxPdf } from '../../src/adapters/invoicing/mock.js';
import { signSvixPayload } from '../../src/adapters/email/resend-webhook.js';
import { StaticPriceTable } from '../../src/domain/pricing/price-table.js';
import type { InvoiceJob } from '../../src/domain/invoicing.js';
import type { InboundEmailDetail } from '../../src/ports/invoicing.js';
import {
  type Harness,
  payQuote,
  quoteAndCharge,
  TEST_ISSUER,
  TEST_PROVIDER_EMAIL,
  TEST_RESEND_WEBHOOK_SECRET,
} from './harness.js';

/**
 * Invoicing test helpers: a BOB price table (FICTITIOUS figures, tests only), signed Resend webhooks,
 * simulated provider replies and PDF fixtures. No real e-mail, no network.
 */

/** FICTITIOUS BOB prices for tests: 8300/month → Bs 996,00 per user and year. */
export const TEST_BOB_PRICES = new StaticPriceTable({
  version: 'test-bob-1',
  chargeCurrency: 'BOB',
  fx: [],
  prices: [
    { productType: 'workspace', sku: 'ws-starter', currency: 'BOB', unitPriceMinor: 8300 },
    { productType: 'workspace', sku: 'ws-standard', currency: 'BOB', unitPriceMinor: 16600 },
  ],
});

let svixSeq = 0;
export function signedResendEvent(payload: unknown, o: { at?: Date; id?: string; secret?: string } = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  const id = o.id ?? `msg_fixture_${++svixSeq}`;
  const ts = Math.floor((o.at ?? new Date()).getTime() / 1000);
  const sig = signSvixPayload(o.secret ?? TEST_RESEND_WEBHOOK_SECRET, id, ts, body);
  return {
    rawBody: body,
    headers: { 'svix-id': id, 'svix-timestamp': String(ts), 'svix-signature': `v1,${sig}` },
  };
}

/** A sandbox PDF that prints the buyer document and issuer NIT (uncompressed). */
export const invoicePdf = (buyerDoc = '1000000010', issuerNit = TEST_ISSUER.nit) =>
  sandboxPdf([`Factura N. 77`, `NIT emisor ${issuerNit}`, `Cliente ${buyerDoc}`]);

/** A PDF whose only content stream is FlateDecode-compressed. */
export function flatePdf(text: string, raw?: Buffer): Buffer {
  const content = raw ?? deflateSync(Buffer.from(`BT /F1 10 Tf 50 700 Td (${text}) Tj ET`, 'latin1'));
  const head = Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n2 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`,
    'latin1',
  );
  const tail = Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1');
  return Buffer.concat([head, content, tail]);
}

let inboundSeq = 0;
/**
 * The provider answers: the e-mail is placed in the fake inbound service and announced by a signed
 * `email.received` webhook; the worker then processes it. Returns the webhook result.
 */
export async function providerReply(
  h: Harness,
  job: Pick<InvoiceJob, 'providerReference' | 'requestMessageId'> | null,
  o: {
    pdfs?: Buffer[];
    subject?: string;
    text?: string;
    from?: string;
    dkim?: string | null;
    dkimDomain?: string | null;
    dmarc?: string | null;
    inReplyTo?: string | null;
    run?: boolean;
    attachments?: InboundEmailDetail['attachments'];
  } = {},
) {
  const id = `rcv_fixture_${++inboundSeq}`;
  const pdfs = o.pdfs ?? [invoicePdf()];
  const files: Record<string, Buffer> = {};
  const attachments =
    o.attachments ??
    pdfs.map((p, i) => {
      files[`att${i}`] = p;
      return { id: `att${i}`, filename: `factura-${i}.pdf`, contentType: 'application/pdf', size: p.length };
    });
  h.inbox.add(
    {
      id,
      from: o.from ?? `Facturación <${TEST_PROVIDER_EMAIL}>`,
      subject: o.subject ?? `RE: Solicitud de factura ${job?.providerReference ?? ''}`,
      text: o.text ?? 'Adjuntamos la factura solicitada.',
      messageId: `<reply-${id}@provider.example>`,
      inReplyTo: o.inReplyTo === undefined ? (job?.requestMessageId ?? null) : o.inReplyTo,
      references: null,
      dkim: o.dkim === undefined ? 'pass' : o.dkim,
      dkimDomain: o.dkimDomain === undefined ? 'provider.example' : o.dkimDomain,
      dmarc: o.dmarc === undefined ? 'pass' : o.dmarc,
      attachments,
    },
    files,
  );
  const r = await h.services.invoiceInbound.ingestWebhook(
    signedResendEvent(
      { type: 'email.received', created_at: h.clock.now().toISOString(), data: { email_id: id } },
      { at: h.clock.now() },
    ),
  );
  if (o.run !== false) await h.services.invoicing.runOnce();
  return { id, webhook: r };
}

/** A paid order (default NIT buyer, BOB prices) whose request was sent by one worker pass. */
export async function requested(h: Harness, o: Parameters<typeof quoteAndCharge>[1] = {}) {
  const r = await quoteAndCharge(h, {
    lead: { channel: 'email', handle: 'cliente@example.com' },
    termMonths: 12,
    quantity: 3,
    ...o,
  });
  if (!r.charge.ok) throw new Error(JSON.stringify(r.charge.error));
  await payQuote(h, r.quoteId);
  await h.services.invoicing.runOnce();
  const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
  const job = (await h.repos.invoiceJobs.listForCharge(charge.id)).at(-1)!;
  return { ...r, charge, job };
}

export const jobOf = async (h: Harness, id: string) => (await h.repos.invoiceJobs.get(id))!;
