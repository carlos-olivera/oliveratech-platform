import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import {
  createHarness,
  paidCustomer,
  payQuote,
  TEST_PORTAL_ORIGIN,
  type Harness,
} from '../helpers/harness.js';
import { providerReply, signedResendEvent, TEST_BOB_PRICES } from '../helpers/invoicing.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function start(h: Harness, emailInbound: { maxBodyBytes: number } | null = null) {
  const server = createHttpServer({
    services: h.services,
    executor: h.executor,
    authenticator: new AgentTokenAuthenticator(h.repos.agents),
    logger: h.logger,
    options: {
      mcpMaxBodyBytes: 100_000,
      webhookMaxBodyBytes: 100_000,
      webhookPath: '/webhooks/payments/kaia-pay',
      emailInbound,
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Minimal browser: keeps cookies, sends our Origin on POST, never follows redirects. */
class Browser {
  readonly cookies = new Map<string, string>();
  constructor(private readonly base: string) {}
  private store(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair!.indexOf('=');
      const k = pair!.slice(0, i);
      const v = pair!.slice(i + 1);
      if (v) this.cookies.set(k, v);
      else this.cookies.delete(k);
    }
  }
  private cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async get(path: string) {
    const res = await fetch(this.base + path, {
      redirect: 'manual',
      headers: { cookie: this.cookieHeader() },
    });
    this.store(res);
    return { res, body: await res.text() };
  }
  async post(
    path: string,
    form: Record<string, string>,
    o: { origin?: string | null; referer?: string } = {},
  ) {
    const headers: Record<string, string> = {
      cookie: this.cookieHeader(),
      'content-type': 'application/x-www-form-urlencoded',
    };
    if (o.origin !== null) headers.origin = o.origin ?? TEST_PORTAL_ORIGIN;
    if (o.referer) headers.referer = o.referer;
    const res = await fetch(this.base + path, {
      method: 'POST',
      redirect: 'manual',
      headers,
      body: new URLSearchParams(form),
    });
    this.store(res);
    return { res, body: await res.text() };
  }
}

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
const codeOf = (h: Harness) => /código de acceso es (\d{6})/.exec(h.email.sent.at(-1)?.text ?? '')?.[1] ?? '';

async function signIn(h: Harness, b: Browser, email = 'cliente@example.com') {
  const login = await b.get('/cuenta');
  const sent = await b.post('/cuenta/ingresar', { csrf: csrfOf(login.body), email });
  await h.services.customerAuth.flush();
  const v = await b.post('/cuenta/verificar', { csrf: csrfOf(sent.body), email, code: codeOf(h) });
  expect(v.res.status).toBe(303);
  return b.get('/cuenta');
}

describe('Mi cuenta: invoice PDF downloads (IDOR)', () => {
  it('the owner downloads the provider PDF; another customer gets 404; no XML route', async () => {
    const h = await createHarness({ invoicing: { emailDirectSend: true }, prices: TEST_BOB_PRICES });
    const a = await paidCustomer(h, { handle: 'cliente@example.com', quantity: 3 });
    await h.services.invoicing.runOnce();
    const job = (await h.repos.invoiceJobs.list({ status: 'sent_to_provider', limit: 1 }))[0]!;
    await providerReply(h, job, { subject: `Factura N° 31 ${job.providerReference}` });
    const b = await paidCustomer(h, { handle: 'otro@example.com', domain: 'other-customer.test' });
    const invA = (await h.repos.invoices.listForCustomer(a.customer.id)).find((i) => i.kind === 'invoice')!;
    expect(invA).toMatchObject({ siatNumber: '31', status: 'validated' });
    const base = await start(h);
    const owner = new Browser(base);
    const dash = await signIn(h, owner, 'cliente@example.com');
    expect(dash.body).toContain(`/cuenta/documentos/${invA.id}`);
    expect(dash.body).not.toContain('XML');
    const pdf = await owner.get(`/cuenta/documentos/${invA.id}`);
    expect(pdf.res.status).toBe(200);
    expect(pdf.res.headers.get('content-type')).toBe('application/pdf');
    expect(pdf.res.headers.get('content-disposition')).toBe('attachment; filename="factura-31.pdf"');
    expect(pdf.res.headers.get('cache-control')).toBe('no-store');
    expect((await owner.get(`/cuenta/documentos/${invA.id}/xml`)).res.status).toBe(404);
    const intruder = new Browser(base);
    await signIn(h, intruder, 'otro@example.com');
    const r = await intruder.get(`/cuenta/documentos/${invA.id}`);
    expect(r.res.status).toBe(404);
    expect(r.body).not.toContain('%PDF');
    expect(b.customer.id).not.toBe(a.customer.id);
  });

  it('renewal from the portal: billing fields on the acceptance form, QR only with them', async () => {
    const h = await createHarness({ invoicing: {} });
    await paidCustomer(h);
    const br = new Browser(await start(h));
    const dash = await signIn(h, br);
    const subId = /name="subscription_id" value="([^"]+)"/.exec(dash.body)![1]!;
    const q = await br.post('/cuenta/renovar', {
      csrf: csrfOf(dash.body),
      subscription_id: subId,
      seats: '2',
      term_months: '12',
    });
    const loc = q.res.headers.get('location')!;
    const page = await br.get(loc);
    expect(page.body).toContain('Datos para la factura');
    const csrf = csrfOf(page.body);
    expect(page.body).toContain('Si no nos das NIT y razón social, queda en blanco.');
    expect(page.body).toContain('name="billing_form" value="1"');
    // Without the billing fieldset nothing is recorded → refused (no QR).
    const bad = await br.post(`${loc}/aceptar`, { csrf, accept: 'yes' });
    expect(bad.res.status).toBe(400);
    expect(bad.body).toContain('datos de facturación');
    // Only one of the two → incomplete (no QR).
    const half = await br.post(`${loc}/aceptar`, {
      csrf,
      accept: 'yes',
      billing_form: '1',
      doc_type: 'NIT',
      doc_number: '1000000010',
    });
    expect(half.res.status).toBe(400);
    expect(half.body).toContain(
      'Indica NIT o CI y también la razón social. Si no nos das NIT y razón social, queda en blanco.',
    );
    const ok = await br.post(`${loc}/aceptar`, {
      csrf,
      accept: 'yes',
      billing_form: '1',
      doc_type: 'CI',
      doc_number: '1234567',
      complement: '1A',
      legal_name: 'Persona Ficticia',
      invoice_email: 'cliente@example.com',
    });
    expect(ok.res.status).toBe(303);
    expect((await br.get(loc)).body).toContain('Paga con QR');
  });
});

describe('Mi cuenta: "sin factura" (blank NIT and razón social)', () => {
  it('blank fields on the form → QR issued, no invoice; Mi cuenta shows "Sin factura"', async () => {
    const h = await createHarness({ invoicing: {} });
    await paidCustomer(h);
    const br = new Browser(await start(h));
    const dash = await signIn(h, br);
    const subId = /name="subscription_id" value="([^"]+)"/.exec(dash.body)![1]!;
    const q = await br.post('/cuenta/renovar', {
      csrf: csrfOf(dash.body),
      subscription_id: subId,
      seats: '2',
      term_months: '12',
    });
    const loc = q.res.headers.get('location')!;
    const page = await br.get(loc);
    // An invoice e-mail with blank NIT and name is ambiguous: refused, never "sin factura".
    const withMail = await br.post(`${loc}/aceptar`, {
      csrf: csrfOf(page.body),
      accept: 'yes',
      billing_form: '1',
      doc_type: 'NIT',
      doc_number: '',
      legal_name: '',
      invoice_email: 'cliente@example.com',
    });
    expect(withMail.res.status).toBe(400);
    const ok = await br.post(`${loc}/aceptar`, {
      csrf: csrfOf(page.body),
      accept: 'yes',
      billing_form: '1',
      doc_type: 'NIT',
      doc_number: '',
      legal_name: '',
      invoice_email: '',
    });
    expect(ok.res.status).toBe(303);
    const after = await br.get(loc);
    expect(after.body).toContain('Paga con QR');
    const quoteId = loc.split('/').at(-1)!;
    const order = (await h.repos.quotes.get(quoteId))!;
    const b = (await h.repos.billingIdentities.get(order.orderId))!;
    expect(b).toMatchObject({ invoiceRequested: false, invoiceEmail: null, source: 'portal' });
    // Paid: the subscription shows "Sin factura" and no invoice job exists for that charge.
    await payQuote(h, quoteId);
    await h.services.invoicing.runOnce();
    const charge = (await h.repos.charges.getByQuote(quoteId))!;
    expect(await h.repos.invoiceJobs.listForCharge(charge.id)).toHaveLength(0);
    const dash2 = await br.get('/cuenta');
    expect(dash2.body).toContain('Factura en blanco (no se proporcionó NIT ni razón social)');
  });
});

describe('Resend Inbound webhook route', () => {
  it('404 when not enabled (the default), even with a valid signature', async () => {
    const h = await createHarness();
    const base = await start(h, { maxBodyBytes: 10_000 });
    const ev = signedResendEvent(
      { type: 'email.received', data: { email_id: 'rcv_1' } },
      { at: h.clock.now() },
    );
    const res = await fetch(`${base}/webhooks/email/resend`, {
      method: 'POST',
      headers: ev.headers,
      body: ev.rawBody,
    });
    expect(res.status).toBe(404);
    const h2 = await createHarness({ invoicing: {} });
    const base2 = await start(h2, null);
    expect(
      (
        await fetch(`${base2}/webhooks/email/resend`, {
          method: 'POST',
          headers: ev.headers,
          body: ev.rawBody,
        })
      ).status,
    ).toBe(404);
  });

  it('exists with INVOICE_INBOUND_ENABLED and INVOICING_ENABLED=false without issuer data (smoke test)', async () => {
    const h = await createHarness({ invoicing: { enabled: false, issuer: null } });
    const base = await start(h, { maxBodyBytes: 10_000 });
    const ev = signedResendEvent(
      { type: 'email.received', data: { email_id: 'rcv_smoke_1' } },
      { at: h.clock.now() },
    );
    const res = await fetch(`${base}/webhooks/email/resend`, {
      method: 'POST',
      headers: ev.headers,
      body: ev.rawBody,
    });
    expect(res.status).toBe(200);
  });

  it('401 on forgery, 413 over the size cap, 200 fast with async processing', async () => {
    const h = await createHarness({ invoicing: {} });
    const base = await start(h, { maxBodyBytes: 2_000 });
    const url = `${base}/webhooks/email/resend`;
    const ev = signedResendEvent(
      { type: 'email.received', data: { email_id: 'rcv_1' } },
      { at: h.clock.now() },
    );
    const forged = { ...ev.headers, 'svix-signature': 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
    expect((await fetch(url, { method: 'POST', headers: forged, body: ev.rawBody })).status).toBe(401);
    expect(
      (await fetch(url, { method: 'POST', headers: ev.headers, body: Buffer.alloc(5_000, 32) })).status,
    ).toBe(413);
    expect((await fetch(url, { method: 'GET' })).status).toBe(405);
    const ok = await fetch(url, { method: 'POST', headers: ev.headers, body: ev.rawBody });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect((await h.repos.inboundEmails.list({ status: null, limit: 5 })).length).toBe(1);
  });
});
