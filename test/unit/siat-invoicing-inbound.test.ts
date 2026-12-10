import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ResendEmailSender } from '../../src/adapters/email/index.js';
import {
  parseReceivedEmail,
  ResendInboundClient,
  safeDownloadUrl,
} from '../../src/adapters/email/resend-inbound.js';
import { signSvixPayload, SvixWebhookVerifier } from '../../src/adapters/email/resend-webhook.js';
import { EmailInvoicingProvider } from '../../src/adapters/invoicing/email.js';
import { sandboxPdf } from '../../src/adapters/invoicing/mock.js';
import {
  checkSender,
  decideMatch,
  messageIdsFromHeaders,
  parseEmailAddress,
  parseInvoiceNumber,
} from '../../src/domain/inbound-email.js';
import { checkPdf, MAX_PDF_BYTES, pdfContentCheck } from '../../src/domain/pdf.js';
import type { InvoicingSettings } from '../../src/application/context.js';
import { InboundFetchError } from '../../src/ports/invoicing.js';
import { createLogger } from '../../src/observability/logger.js';
import {
  createHarness,
  type Harness,
  TEST_PROVIDER_EMAIL,
  TEST_RESEND_WEBHOOK_SECRET,
} from '../helpers/harness.js';
import {
  flatePdf,
  invoicePdf,
  jobOf,
  providerReply,
  requested,
  signedResendEvent,
  TEST_BOB_PRICES,
} from '../helpers/invoicing.js';

const H = (inv: Partial<InvoicingSettings> = {}) =>
  createHarness({ invoicing: inv, prices: TEST_BOB_PRICES });
const openTasks = async (h: Harness) =>
  (await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'invoice_due');
const logger = createLogger({ sink: () => undefined });

describe('Resend webhook signature (Svix)', () => {
  const now = new Date('2026-03-10T12:00:00Z');
  const ts = Math.floor(now.getTime() / 1000);
  const body = Buffer.from('{"type":"email.received","data":{"email_id":"abc"}}');
  const v = new SvixWebhookVerifier(TEST_RESEND_WEBHOOK_SECRET);
  const sig = (t = ts, id = 'msg_1', b: Buffer = body) =>
    `v1,${signSvixPayload(TEST_RESEND_WEBHOOK_SECRET, id, t, b)}`;

  it('valid; any of several signatures; wrong body/id/secret/version rejected', () => {
    expect(v.verify(body, { id: 'msg_1', timestamp: String(ts), signature: sig() }, now)).toEqual({
      ok: true,
    });
    expect(
      v.verify(body, { id: 'msg_1', timestamp: String(ts), signature: `v1,AAAA ${sig()}` }, now),
    ).toEqual({ ok: true });
    const bad = (h: { id?: string; timestamp?: string; signature?: string }, b = body) =>
      v.verify(b, { id: 'msg_1', timestamp: String(ts), signature: sig(), ...h }, now);
    expect(bad({}, Buffer.from('{}'))).toEqual({ ok: false, reason: 'signature_mismatch' });
    expect(bad({ id: 'msg_2' })).toEqual({ ok: false, reason: 'signature_mismatch' });
    expect(bad({ signature: sig().replace('v1,', 'v2,') })).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    });
    expect(bad({ signature: undefined })).toEqual({ ok: false, reason: 'missing_signature' });
    expect(bad({ id: 'bad id!' })).toEqual({ ok: false, reason: 'malformed_signature' });
    const other = `whsec_${Buffer.from('another-fixture-key-not-real-000').toString('base64')}`;
    expect(
      new SvixWebhookVerifier(other).verify(
        body,
        { id: 'msg_1', timestamp: String(ts), signature: sig() },
        now,
      ).ok,
    ).toBe(false);
    expect(
      new SvixWebhookVerifier(null).verify(
        body,
        { id: 'msg_1', timestamp: String(ts), signature: sig() },
        now,
      ),
    ).toEqual({
      ok: false,
      reason: 'not_configured',
    });
  });

  it('timestamps outside ±5 min are rejected (expired or from the future)', () => {
    for (const t of [ts - 301, ts + 301])
      expect(v.verify(body, { id: 'msg_1', timestamp: String(t), signature: sig(t) }, now)).toEqual({
        ok: false,
        reason: 'timestamp_out_of_tolerance',
      });
    expect(
      v.verify(body, { id: 'msg_1', timestamp: String(ts - 299), signature: sig(ts - 299) }, now).ok,
    ).toBe(true);
  });
});

describe('inbound webhook: verify, persist, replay-safe, async', () => {
  it('401 on a bad signature; 200 + one pending row; replays (same svix id or same e-mail) are no-ops', async () => {
    const h = await H();
    const svc = h.services.invoiceInbound;
    const forged = signedResendEvent(
      { type: 'email.received', data: { email_id: 'rcv_x' } },
      {
        secret: `whsec_${Buffer.from('attacker-key-0000000000000000000').toString('base64')}`,
        at: h.clock.now(),
      },
    );
    expect((await svc.ingestWebhook(forged)).status).toBe(401);
    const ev = signedResendEvent(
      { type: 'email.received', data: { email_id: 'rcv_x' } },
      { at: h.clock.now() },
    );
    expect(await svc.ingestWebhook(ev)).toEqual({ status: 200, duplicate: false, queued: true });
    expect(await svc.ingestWebhook(ev)).toEqual({ status: 200, duplicate: true, queued: false });
    const again = signedResendEvent(
      { type: 'email.received', data: { email_id: 'rcv_x' } },
      { at: h.clock.now() },
    );
    expect(await svc.ingestWebhook(again)).toEqual({ status: 200, duplicate: true, queued: false });
    expect(await h.repos.inboundEmails.list({ status: null, limit: 10 })).toHaveLength(1);
    expect((await h.repos.inboundEmails.list({ status: null, limit: 1 }))[0]?.status).toBe('pending');
    const stale = signedResendEvent(
      { type: 'email.received', data: { email_id: 'rcv_y' } },
      { at: new Date(h.clock.now().getTime() - 10 * 60_000) },
    );
    expect((await svc.ingestWebhook(stale)).status).toBe(401);
    const badId = signedResendEvent(
      { type: 'email.received', data: { email_id: '../../x' } },
      { at: h.clock.now() },
    );
    expect((await svc.ingestWebhook(badId)).status).toBe(400);
  });

  it('transient inbound-service errors are retried later; the reply is then accepted', async () => {
    const h = await H({ emailDirectSend: true });
    const r = await requested(h);
    h.inbox.transientFailures = 1;
    await providerReply(h, r.job);
    expect((await jobOf(h, r.job.id)).status).toBe('sent_to_provider');
    expect((await h.repos.inboundEmails.list({ status: null, limit: 1 }))[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
    });
    h.clock.advanceMs(5 * 60_000);
    await h.services.invoicing.runOnce();
    expect((await jobOf(h, r.job.id)).status).toBe('validated');
  });

  it('bounce of a provider request → task provider_request_bounced; other e-mails ignored', async () => {
    const h = await H();
    const r = await requested(h);
    const job = await jobOf(h, r.job.id);
    expect(job.requestEmailId).toBe('mock-email-1');
    const ev = (type: string, id: string) =>
      h.services.invoiceInbound.ingestWebhook(
        signedResendEvent({ type, data: { email_id: id } }, { at: h.clock.now() }),
      );
    expect((await ev('email.delivery_delayed', 'mock-email-1')).status).toBe(200);
    expect(await openTasks(h)).toHaveLength(0);
    await ev('email.bounced', 'unrelated-otp-email');
    expect(await openTasks(h)).toHaveLength(0);
    await ev('email.bounced', 'mock-email-1');
    await ev('email.failed', 'mock-email-1');
    expect((await openTasks(h)).map((t) => t.reason)).toEqual(['provider_request_bounced']);
  });
});

describe('sender checks and matching', () => {
  it('parses From and checks the allow-list plus DKIM or DMARC', () => {
    expect(parseEmailAddress('Facturación <Facturas@Provider.Example>')).toBe('facturas@provider.example');
    expect(parseEmailAddress('a@b')).toBeNull();
    expect(parseEmailAddress('x <a@b.example>, y <c@d.example>')).toBeNull();
    const base = {
      from: TEST_PROVIDER_EMAIL,
      allowedSenders: [TEST_PROVIDER_EMAIL],
      requireAuth: true,
      dkim: 'pass',
      dkimDomain: 'provider.example',
      dmarc: null,
    };
    expect(checkSender(base)).toEqual({ ok: true });
    expect(checkSender({ ...base, dkim: 'fail', dmarc: 'pass' })).toEqual({ ok: true });
    expect(checkSender({ ...base, dkim: 'fail', dmarc: 'fail' })).toEqual({
      ok: false,
      reason: 'sender_not_authenticated',
    });
    expect(checkSender({ ...base, dkim: null, requireAuth: false })).toEqual({ ok: true });
    expect(checkSender({ ...base, from: 'otro@provider.example' })).toEqual({
      ok: false,
      reason: 'sender_not_allowed',
    });
  });

  it('spoofed or unauthenticated senders are stored hashed (no address), ignored, no task', async () => {
    const h = await H({ emailDirectSend: true });
    const r = await requested(h);
    await providerReply(h, r.job, { from: 'Falso <falso@example.com>' });
    await providerReply(h, r.job, { dkim: 'fail', dmarc: 'fail' });
    const rows = await h.repos.inboundEmails.list({ status: null, limit: 10 });
    expect(rows.map((x) => [x.status, x.reason, x.fromAddress, x.subject]).sort()).toEqual([
      ['rejected_sender', 'sender_not_allowed', null, null],
      ['rejected_sender', 'sender_not_authenticated', null, null],
    ]);
    expect(rows.every((x) => x.fromHash?.length === 64)).toBe(true);
    expect((await jobOf(h, r.job.id)).status).toBe('sent_to_provider');
    expect(await openTasks(h)).toHaveLength(0);
    expect(h.inbox.downloads).toHaveLength(0);
  });

  it('decideMatch: header first, then subject, then body; conflicts and none', () => {
    const A = 'OT-FAC-AAAAAA';
    const B = 'OT-FAC-BBBBBB';
    expect(decideMatch({ headerRefs: [A], subject: `RE: ${A}`, text: B })).toEqual({ kind: 'conflict' });
    expect(decideMatch({ headerRefs: [A], subject: `RE: ${A}`, text: A })).toMatchObject({
      kind: 'match',
      via: 'header',
    });
    expect(decideMatch({ headerRefs: [A], subject: `RE: ${B}`, text: null })).toEqual({ kind: 'conflict' });
    expect(decideMatch({ headerRefs: [A, B], subject: null, text: null })).toEqual({ kind: 'conflict' });
    expect(decideMatch({ headerRefs: [], subject: `RE: ${B}`, text: A })).toEqual({ kind: 'conflict' });
    expect(decideMatch({ headerRefs: [], subject: `RE: ${B}`, text: null })).toMatchObject({
      kind: 'match',
      via: 'subject',
    });
    expect(decideMatch({ headerRefs: [], subject: `${A} ${B}`, text: null })).toEqual({ kind: 'conflict' });
    expect(decideMatch({ headerRefs: [], subject: 'Factura', text: `ref ${A}\n> ${A}` })).toEqual({
      kind: 'match',
      reference: A,
      via: 'body',
    });
    expect(decideMatch({ headerRefs: [], subject: 'Factura', text: `${A} ${B}` })).toEqual({
      kind: 'conflict',
    });
    expect(decideMatch({ headerRefs: [], subject: 'Hola', text: 'sin referencia' })).toEqual({
      kind: 'none',
    });
    expect(messageIdsFromHeaders('<A@X.example>', '<b@y.example> <a@x.example>')).toEqual([
      'a@x.example',
      'b@y.example',
    ]);
    expect(parseInvoiceNumber('Factura N° 123', null)).toBe('123');
    expect(parseInvoiceNumber('Re: Solicitud', 'Factura Nro. 77 emitida')).toBe('77');
    expect(parseInvoiceNumber('Factura N° 1 y Factura N° 2', null)).toBeNull();
    expect(parseInvoiceNumber('Número de documento: 1000000010', null)).toBeNull();
  });

  it('matches by In-Reply-To (case/brackets normalized), by References, by subject, by body', async () => {
    const h = await H();
    const jobs = [];
    for (let i = 0; i < 4; i++)
      jobs.push((await requested(h, { lead: { channel: 'email', handle: `c${i}@example.com` } })).job);
    const [a, b, c, d] = jobs as [(typeof jobs)[0], (typeof jobs)[0], (typeof jobs)[0], (typeof jobs)[0]];
    await providerReply(h, a, {
      subject: 'Factura',
      inReplyTo: a.requestMessageId!.toUpperCase().slice(1, -1),
    });
    h.inbox.emails.clear();
    await providerReply(h, null, { subject: 'Factura', inReplyTo: null, text: 'ok' });
    // References header only.
    const idRef = await providerReply(h, null, { subject: 'Factura', inReplyTo: null, run: false });
    h.inbox.emails.get(idRef.id)!.references = `<x@y.example> ${b.requestMessageId}`;
    await h.services.invoicing.runOnce();
    await providerReply(h, c, {
      inReplyTo: null,
      subject: `Re: Solicitud de factura ${c.providerReference}`,
    });
    await providerReply(h, d, {
      inReplyTo: null,
      subject: 'Su factura',
      text: `Referencia: ${d.providerReference}`,
    });
    for (const j of [a, b, c, d]) expect((await jobOf(h, j.id)).status).toBe('validated');
    const rows = await h.repos.inboundEmails.list({ status: 'needs_review', limit: 10 });
    expect(rows.map((x) => x.reason)).toEqual(['unmatched']);
    expect((await openTasks(h)).map((t) => [t.reason, t.orderId])).toEqual([
      ['invoice_inbound_unmatched', null],
    ]);
  });

  it('conflicting references → needs_review; board routes it with invoice-accept-inbound', async () => {
    const h = await H({ emailDirectSend: true });
    const a = (await requested(h)).job;
    const b = (await requested(h, { lead: { channel: 'email', handle: 'otro@example.com' } })).job;
    const { id } = await providerReply(h, null, {
      inReplyTo: null,
      subject: `Facturas ${a.providerReference} ${b.providerReference}`,
    });
    const row = (await h.repos.inboundEmails.list({ status: 'needs_review', limit: 5 }))[0]!;
    expect(row.reason).toBe('match_conflict');
    expect(row.matchedJobId).toBeNull();
    expect((await jobOf(h, a.id)).status).toBe('sent_to_provider');
    const listed = await h.services.invoiceInbound.list('needs_review');
    expect(JSON.stringify(listed)).not.toMatch(/provider\.example|OT-FAC|Facturas/);
    const ok = await h.services.invoiceInbound.acceptInbound({
      inboundId: row.id,
      jobId: a.id,
      boardActor: 'board:t',
    });
    expect(ok.status).toBe('validated');
    expect((await jobOf(h, a.id)).inboundEmailId).toBe(row.id);
    await expect(
      h.services.invoiceInbound.acceptInbound({ inboundId: row.id, jobId: b.id, boardActor: 'board:t' }),
    ).rejects.toThrow(/only replies that need review/);
    expect(id).toBeTruthy();
  });
});

describe('PDF validation (bounded, never rendered)', () => {
  const good = sandboxPdf(['NIT 1000000010', 'Cliente 0000000']);

  it('magic bytes, %%EOF, encryption, size cap, sha256', () => {
    expect(checkPdf(good)).toMatchObject({ ok: true, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(checkPdf(Buffer.from('<html>%PDF-1.4 %%EOF</html>'))).toEqual({
      ok: false,
      reason: 'invalid_pdf',
    });
    expect(checkPdf(Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'))).toEqual({
      ok: false,
      reason: 'invalid_pdf',
    });
    const enc = Buffer.from(
      good.toString('latin1').replace('/Root 1 0 R', '/Root 1 0 R /Encrypt 9 0 R'),
      'latin1',
    );
    expect(checkPdf(enc)).toEqual({ ok: false, reason: 'encrypted_pdf' });
    expect(checkPdf(Buffer.concat([good, Buffer.alloc(MAX_PDF_BYTES)]))).toEqual({
      ok: false,
      reason: 'pdf_too_large',
    });
  });

  it('content check: verified / not_found / unreadable, through FlateDecode, split TJ strings', () => {
    expect(pdfContentCheck(good, ['1000000010', '0000000'])).toBe('verified');
    expect(pdfContentCheck(good, ['1000000010', '7777777'])).toBe('not_found');
    expect(pdfContentCheck(flatePdf('Cliente 1234567 NIT 1000000010'), ['1234567', '1000000010'])).toBe(
      'verified',
    );
    expect(pdfContentCheck(flatePdf('', deflateSync(Buffer.from('[(12)(34)(567)] TJ'))), ['1234567'])).toBe(
      'verified',
    );
    expect(pdfContentCheck(flatePdf('nada'), ['1234567'])).toBe('not_found');
    expect(pdfContentCheck(flatePdf('', Buffer.from('not zlib at all')), ['1234567'])).toBe('unreadable');
  });

  it('zip bomb: inflation stops at the output bound', () => {
    const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024)); // ~64 KB compressed → 64 MB
    expect(bomb.length).toBeLessThan(200_000);
    const t0 = Date.now();
    expect(pdfContentCheck(flatePdf('', bomb), ['1234567'])).toBe('unreadable');
    expect(pdfContentCheck(flatePdf('', bomb), ['1234567'], { maxInflatedBytes: 1024 })).toBe('unreadable');
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('flows: no PDF, two PDFs, wrong magic, encrypted, oversize → needs_review with reason codes', async () => {
    const h = await H();
    const cases: Array<[string, Parameters<typeof providerReply>[2]]> = [
      ['reply_without_pdf', { pdfs: [] }],
      ['multiple_pdfs', { pdfs: [invoicePdf(), invoicePdf()] }],
      ['invalid_pdf', { pdfs: [Buffer.from('MZ not a pdf %%EOF')] }],
      [
        'encrypted_pdf',
        {
          pdfs: [
            Buffer.from(invoicePdf().toString('latin1').replace('/Size', '/Encrypt 3 0 R /Size'), 'latin1'),
          ],
        },
      ],
      [
        'pdf_too_large',
        {
          attachments: [
            { id: 'big', filename: 'f.pdf', contentType: 'application/pdf', size: MAX_PDF_BYTES + 1 },
          ],
        },
      ],
    ];
    for (const [reason, o] of cases) {
      const r = await requested(h, { lead: { channel: 'email', handle: `${reason}@example.com` } });
      await providerReply(h, r.job, o);
      expect(await jobOf(h, r.job.id), reason).toMatchObject({
        status: 'needs_review',
        needsReviewReason: reason,
      });
    }
    // Declared size over the cap: never downloaded.
    expect(h.inbox.downloads.some((d) => d.endsWith('/big'))).toBe(false);
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(0);
  });
});

describe('Resend Inbound client (injected fetch; SSRF guard)', () => {
  it('download URLs: https, default port, allow-listed host suffix, no IPs or credentials', () => {
    const s = ['resend.app', 'resend.com'];
    expect(safeDownloadUrl('https://inbound-cdn.resend.app/a?sig=x', s)?.hostname).toBe(
      'inbound-cdn.resend.app',
    );
    expect(safeDownloadUrl('https://resend.com/a', s)).not.toBeNull();
    for (const bad of [
      'http://x.resend.app/a',
      'https://evilresend.app/a',
      'https://resend.app.evil.example/a',
      'https://169.254.169.254/latest',
      'https://[::1]/a',
      'https://user:pw@x.resend.app/a',
      'https://x.resend.app:8443/a',
      'file:///etc/passwd',
      42,
    ])
      expect(safeDownloadUrl(bad, s), String(bad)).toBeNull();
  });

  it('fetches the e-mail and the attachment; never sends the API key to the download host', async () => {
    const calls: Array<{ url: string; auth: string | null; redirect: string | undefined }> = [];
    const pdf = invoicePdf();
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, auth: new Headers(init.headers).get('authorization'), redirect: init.redirect });
      if (url.endsWith('/emails/receiving/rcv_1'))
        return Response.json({
          from: 'Facturación <facturas@provider.example>',
          subject: 'RE: Solicitud de factura OT-FAC-AAAAAA',
          text: 'adjunto',
          headers: [{ name: 'In-Reply-To', value: '<ot-fac-aaaaaa.1@facturas.example.com>' }],
          authentication: { dkim: { result: 'pass' }, dmarc: 'fail' },
          attachments: [
            { id: 'att_1', filename: 'f.pdf', content_type: 'application/pdf', size: pdf.length },
          ],
        });
      if (url.endsWith('/emails/receiving/rcv_1/attachments/att_1'))
        return Response.json({ download_url: 'https://cdn.resend.app/att_1?sig=fixture' });
      if (url.endsWith('/emails/receiving/rcv_2/attachments/att_1'))
        return Response.json({ download_url: 'https://metadata.internal.example/x' });
      if (url.startsWith('https://cdn.resend.app/')) return new Response(pdf);
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const c = new ResendInboundClient({
      apiKey: 're_REPLACE_ME_fixture',
      baseUrl: 'https://api.resend.test',
      downloadHostSuffixes: ['resend.app'],
      logger,
      fetchImpl,
    });
    const e = await c.getEmail('rcv_1');
    expect(e).toMatchObject({
      from: 'Facturación <facturas@provider.example>',
      inReplyTo: '<ot-fac-aaaaaa.1@facturas.example.com>',
      dkim: 'pass',
      dmarc: 'fail',
      attachments: [{ id: 'att_1', filename: 'f.pdf', contentType: 'application/pdf', size: pdf.length }],
    });
    expect((await c.downloadAttachment('rcv_1', 'att_1', MAX_PDF_BYTES)).equals(pdf)).toBe(true);
    const dl = calls.find((x) => new URL(x.url).hostname === 'cdn.resend.app')!;
    expect(dl.auth).toBeNull();
    expect(dl.redirect).toBe('error');
    expect(
      calls
        .filter((x) => new URL(x.url).hostname === 'api.resend.test')
        .every((x) => x.auth === 'Bearer re_REPLACE_ME_fixture'),
    ).toBe(true);
    await expect(c.downloadAttachment('rcv_2', 'att_1', MAX_PDF_BYTES)).rejects.toMatchObject({
      code: 'download_url_refused',
    });
    expect(calls.some((x) => new URL(x.url).hostname.startsWith('metadata.internal'))).toBe(false);
    await expect(c.downloadAttachment('rcv_1', 'att_1', 100)).rejects.toMatchObject({
      code: 'attachment_too_large',
    });
    expect(await c.getEmail('rcv_404')).toBeNull();
    expect(await c.getEmail('../admin')).toBeNull();
    const down = new ResendInboundClient({
      apiKey: 're_REPLACE_ME_fixture',
      downloadHostSuffixes: ['resend.app'],
      logger,
      fetchImpl: (async () => new Response('x', { status: 503 })) as unknown as typeof fetch,
    });
    await expect(down.getEmail('rcv_1')).rejects.toEqual(new InboundFetchError('http_503', true));
    expect(parseReceivedEmail('x', { headers: { References: '<a@b.example>' } }).references).toBe(
      '<a@b.example>',
    );
  });
});

describe('e-mail provider adapter over the Resend sender (injected fetch)', () => {
  it('from/to/reply_to, our Message-ID header, idempotency key, tag; failures classified', async () => {
    const reqs: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    let status = 200;
    const sender = new ResendEmailSender({
      apiKey: 're_REPLACE_ME_fixture',
      authFrom: 'Cuenta <cuenta@example.com>',
      noticesFrom: 'Avisos <avisos@example.com>',
      logger,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        reqs.push({
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return status === 200 ? Response.json({ id: 'email_123' }) : new Response('{}', { status });
      }) as unknown as typeof fetch,
    });
    const p = new EmailInvoicingProvider({
      sender,
      from: 'Olivera Tech Facturación <facturacion@facturas.example.com>',
      to: 'facturas@provider.example',
      logger,
    });
    const request = {
      reference: 'OT-FAC-7K3Q9X',
      lines: [{ productCode: 'GWS-START-ANUAL', quantity: 1, unitPriceMinor: 99_600, subtotalMinor: 99_600 }],
      totalMinor: 99_600,
      buyer: {
        documentType: 5 as const,
        documentNumber: '1000000010',
        complement: null,
        legalName: 'EMPRESA FICTICIA S.R.L.',
        anonymous: false,
      },
      customerEmail: 'cliente@example.com',
      signature: 'Olivera Tech',
    };
    const r = await p.submit({
      kind: 'request',
      request,
      messageId: '<ot-fac-7k3q9x.ab@facturas.example.com>',
      idempotencyKey: 'ot-fac-7k3q9x-request-0',
    });
    expect(r).toEqual({
      status: 'submitted',
      providerMessageId: '<ot-fac-7k3q9x.ab@facturas.example.com>',
      outboundEmailId: 'email_123',
    });
    expect(reqs[0]!.headers.get('idempotency-key')).toBe('ot-fac-7k3q9x-request-0');
    expect(reqs[0]!.body).toMatchObject({
      from: 'Olivera Tech Facturación <facturacion@facturas.example.com>',
      to: ['facturas@provider.example'],
      reply_to: 'Olivera Tech Facturación <facturacion@facturas.example.com>',
      subject: 'Solicitud de factura OT-FAC-7K3Q9X',
      headers: { 'Message-ID': '<ot-fac-7k3q9x.ab@facturas.example.com>' },
      tags: [{ name: 'category', value: 'invoice_request' }],
    });
    const v = await p.requestVoid({
      reference: 'OT-FAC-7K3Q9X',
      invoiceNumber: '1',
      reasonCode: 1,
      signature: 'Olivera Tech',
      pdf: invoicePdf(),
      messageId: '<m@x.example>',
      idempotencyKey: 'ot-fac-7k3q9x-void-0',
    });
    expect(v.status).toBe('submitted');
    expect(reqs[1]!.body.attachments).toEqual([
      expect.objectContaining({ filename: 'factura-OT-FAC-7K3Q9X.pdf', content_type: 'application/pdf' }),
    ]);
    status = 503;
    expect(
      (await p.submit({ kind: 'request', request, messageId: '<m@x.example>', idempotencyKey: 'k' })).status,
    ).toBe('transient_error');
    status = 422;
    expect(
      (await p.submit({ kind: 'request', request, messageId: '<m@x.example>', idempotencyKey: 'k' })).status,
    ).toBe('rejected');
    // Existing callers: no reply_to/headers/idempotency key unless asked.
    status = 200;
    await sender.send({ to: 'a@example.com', subject: 's', text: 't', tag: 'auth_otp', from: 'auth' });
    expect(reqs.at(-1)!.body).not.toHaveProperty('reply_to');
    expect(reqs.at(-1)!.body).not.toHaveProperty('headers');
    expect(reqs.at(-1)!.headers.get('idempotency-key')).toBeNull();
    expect(reqs.at(-1)!.body.from).toBe('Cuenta <cuenta@example.com>');
  });
});

describe('review regressions (sender alignment, conflicts, atomic webhook, leases, unknown sends)', () => {
  it('DKIM pass for another domain is not proof of the From address; DMARC pass or aligned DKIM is', async () => {
    const base = {
      from: TEST_PROVIDER_EMAIL,
      allowedSenders: [TEST_PROVIDER_EMAIL],
      requireAuth: true,
      dmarc: 'fail',
    };
    expect(checkSender({ ...base, dkim: 'pass', dkimDomain: 'evil.example' }).ok).toBe(false);
    expect(checkSender({ ...base, dkim: 'pass', dkimDomain: null }).ok).toBe(false);
    expect(checkSender({ ...base, dkim: 'pass', dkimDomain: 'mail.provider.example' }).ok).toBe(true);
    expect(checkSender({ ...base, dkim: 'fail', dkimDomain: null, dmarc: 'pass' }).ok).toBe(true);
    const h = await H({ emailDirectSend: true });
    const r = await requested(h);
    await providerReply(h, r.job, { dkimDomain: 'evil.example', dmarc: 'fail' });
    expect((await jobOf(h, r.job.id)).status).toBe('sent_to_provider');
    expect((await h.repos.inboundEmails.list({ status: null, limit: 1 }))[0]?.reason).toBe(
      'sender_not_authenticated',
    );
    expect(
      parseReceivedEmail('x', {
        authentication: { dkim: [{ result: 'pass', domain: 'Provider.Example' }], dmarc: 'none' },
      }),
    ).toMatchObject({ dkim: 'pass', dkimDomain: 'provider.example' });
  });

  it('a body naming another reference than the thread is a conflict (never the wrong customer)', async () => {
    const h = await H({ emailDirectSend: true });
    const a = (await requested(h)).job;
    const b = (await requested(h, { lead: { channel: 'email', handle: 'otro@example.com' } })).job;
    await providerReply(h, a, {
      subject: 'RE: factura',
      text: `Adjunto la factura de ${b.providerReference}`,
    });
    expect((await jobOf(h, a.id)).status).toBe('sent_to_provider');
    expect((await h.repos.inboundEmails.list({ status: 'needs_review', limit: 1 }))[0]?.reason).toBe(
      'match_conflict',
    );
    expect(
      decideMatch({
        headerRefs: [],
        subject: `RE: ${a.providerReference}`,
        text: `> ${a.providerReference}`,
      }),
    ).toMatchObject({
      kind: 'match',
    });
  });

  it('content check reads text strings with digit boundaries, not PDF structure', () => {
    const pdf = sandboxPdf(['Cliente 9999999']);
    // The CI 12345 appears only inside the cross-reference offsets / lengths of a padded PDF.
    const structural = Buffer.from(
      pdf.toString('latin1').replace('0000000000 65535 f', '0000012345 65535 f'),
      'latin1',
    );
    expect(pdfContentCheck(structural, ['12345'])).toBe('not_found');
    expect(pdfContentCheck(sandboxPdf(['Cliente 123456']), ['12345'])).toBe('not_found');
    expect(pdfContentCheck(sandboxPdf(['Cliente 12345, NIT']), ['12345'])).toBe('verified');
  });

  it('webhook: the delivery id is committed with the inbound row; a failure records nothing', async () => {
    const h = await H();
    // A transaction runner with rollback semantics for the two inbound writes (as Postgres does).
    const repos = h.repos;
    const real = repos.inboundEmails;
    let failInsert = true;
    h.services.ctx.tx.run = async (fn) => {
      const pending: Array<() => Promise<unknown>> = [];
      const seen = new Set<string>();
      const staged = {
        ...repos,
        inboundEmails: {
          ...real,
          recordWebhookDelivery: async (id: string, t: string, at: Date) => {
            seen.add(id);
            pending.push(() => real.recordWebhookDelivery(id, t, at));
            return true;
          },
          insertIfNew: async (e: Parameters<typeof real.insertIfNew>[0]) => {
            if (failInsert) {
              failInsert = false;
              throw new Error('db blip');
            }
            pending.push(() => real.insertIfNew(e));
            return true;
          },
        },
      };
      const out = await fn(staged as typeof repos);
      for (const p of pending) await p();
      return out;
    };
    const ev = signedResendEvent(
      { type: 'email.received', data: { email_id: 'rcv_blip' } },
      { at: h.clock.now() },
    );
    await expect(h.services.invoiceInbound.ingestWebhook(ev)).rejects.toThrow(/db blip/);
    expect(await real.recordWebhookDelivery('probe', 'x', h.clock.now())).toBe(true);
    // Nothing was committed: Resend's retry of the same delivery is processed.
    expect(await h.services.invoiceInbound.ingestWebhook(ev)).toEqual({
      status: 200,
      duplicate: false,
      queued: true,
    });
    expect((await real.list({ status: 'pending', limit: 5 })).map((x) => x.providerEmailId)).toEqual([
      'rcv_blip',
    ]);
  });

  it('two concurrent board routings of one reply: exactly one succeeds', async () => {
    const h = await H({ emailDirectSend: true });
    const a = (await requested(h)).job;
    const b = (await requested(h, { lead: { channel: 'email', handle: 'otro@example.com' } })).job;
    await providerReply(h, null, {
      inReplyTo: null,
      subject: `Facturas ${a.providerReference} ${b.providerReference}`,
    });
    const row = (await h.repos.inboundEmails.list({ status: 'needs_review', limit: 1 }))[0]!;
    const results = await Promise.allSettled([
      h.services.invoiceInbound.acceptInbound({ inboundId: row.id, jobId: a.id, boardActor: 'board:t' }),
      h.services.invoiceInbound.acceptInbound({ inboundId: row.id, jobId: b.id, boardActor: 'board:t' }),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const statuses = [(await jobOf(h, a.id)).status, (await jobOf(h, b.id)).status].sort();
    expect(statuses).toEqual(['sent_to_provider', 'validated']);
    expect((await h.repos.inboundEmails.get(row.id))?.status).toBe('accepted');
  });

  it('a worker whose inbound lease was taken over cannot overwrite the final state', async () => {
    const h = await H();
    const now = h.clock.now();
    await providerReply(h, null, { run: false });
    const [id] = await h.repos.inboundEmails.listPending(now, 1);
    const first = (await h.repos.inboundEmails.claim(id!, now, new Date(now.getTime() + 1000)))!;
    const later = new Date(now.getTime() + 5000);
    const second = (await h.repos.inboundEmails.claim(id!, later, new Date(later.getTime() + 1000)))!;
    expect(second).not.toBeNull();
    expect(
      await h.repos.inboundEmails.updateIf(
        id!,
        { status: 'processing', lockedUntil: first.lockedUntil },
        { status: 'duplicate' },
      ),
    ).toBe(false);
    expect(
      await h.repos.inboundEmails.updateIf(
        id!,
        { status: 'processing', lockedUntil: second.lockedUntil },
        { status: 'needs_review' },
      ),
    ).toBe(true);
  });

  it('a send with unknown outcome is never repeated as a plain request after the idempotency window', async () => {
    const h = await H({ maxAttempts: 1 });
    h.invoicer.transientFailures = 1; // timeout: the e-mail service may have accepted it
    const r = await requested(h);
    const j = await jobOf(h, r.job.id);
    expect(j).toMatchObject({ status: 'failed_retryable', escalationReason: 'max_attempts' });
    expect(j.sendOutcomeUnknownAt).not.toBeNull();
    await expect(
      h.services.accounts.recordInvoice({
        orderId: r.orderId,
        siatNumber: '1',
        cuf: 'ABCDEF0123456789',
        pdfRef: null,
        boardActor: 'board:t',
      }),
    ).resolves.toBeTruthy(); // escalated: the human confirmed with the provider
    const h2 = await H({ maxAttempts: 1 });
    h2.invoicer.transientFailures = 1;
    const r2 = await requested(h2);
    h2.clock.advanceHours(30);
    await expect(h2.services.invoicing.retry(r2.job.id, 'board:t')).rejects.toThrow(/invoice-resend/);
    const res = await h2.services.invoicing.resend(r2.job.id, 'board:t');
    expect(res.status).toBe('sent_to_provider');
    expect(h2.invoicer.submissions.at(-1)!.subject).toMatch(/^REENVÍO - Solicitud de factura OT-FAC-/);
    expect((await jobOf(h2, r2.job.id)).sentAt).not.toBeNull();
    // A known non-send (rate limited / provider down) is not marked.
    const h3 = await H({ maxAttempts: 1 });
    h3.invoicer.behaviour = 'down';
    const r3 = await requested(h3);
    expect((await jobOf(h3, r3.job.id)).sendOutcomeUnknownAt).toBeNull();
  });
});
