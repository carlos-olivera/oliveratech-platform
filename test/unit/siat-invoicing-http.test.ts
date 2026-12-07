import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { createLogger } from '../../src/observability/logger.js';
import { createHarness, paidCustomer, TEST_PORTAL_ORIGIN, type Harness } from '../helpers/harness.js';
import { HttpJsonInvoicingProvider } from '../../src/adapters/invoicing/http-json.js';
import { buildInvoiceDraft } from '../../src/domain/invoicing.js';
import { TEST_ISSUER } from '../helpers/harness.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function start(h: Harness) {
  const server = createHttpServer({
    services: h.services,
    executor: h.executor,
    authenticator: new AgentTokenAuthenticator(h.repos.agents),
    logger: h.logger,
    options: {
      mcpMaxBodyBytes: 100_000,
      webhookMaxBodyBytes: 100_000,
      webhookPath: '/webhooks/payments/kaia-pay',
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

describe('Mi cuenta: invoice PDF/XML downloads (IDOR)', () => {
  it('the owner downloads PDF and XML; another customer gets 404 for the same ids', async () => {
    const h = await createHarness({ invoicing: { emailDirectSend: true } });
    const a = await paidCustomer(h, { handle: 'cliente@example.com' });
    await h.services.invoicing.runOnce();
    const b = await paidCustomer(h, { handle: 'otro@example.com', domain: 'other-customer.test' });
    await h.services.invoicing.runOnce();
    const invA = (await h.repos.invoices.listForCustomer(a.customer.id)).find((i) => i.kind === 'invoice')!;
    expect(invA.xmlRef).toBeTruthy();
    const base = await start(h);
    const owner = new Browser(base);
    const dash = await signIn(h, owner, 'cliente@example.com');
    expect(dash.body).toContain(`/cuenta/documentos/${invA.id}/xml`);
    const pdf = await owner.get(`/cuenta/documentos/${invA.id}`);
    expect(pdf.res.status).toBe(200);
    expect(pdf.res.headers.get('content-type')).toBe('application/pdf');
    expect(pdf.res.headers.get('cache-control')).toBe('no-store');
    const xml = await owner.get(`/cuenta/documentos/${invA.id}/xml`);
    expect(xml.res.headers.get('content-type')).toBe('application/xml');
    expect(xml.body).toContain('<cuf>');
    const intruder = new Browser(base);
    await signIn(h, intruder, 'otro@example.com');
    for (const path of [`/cuenta/documentos/${invA.id}`, `/cuenta/documentos/${invA.id}/xml`]) {
      const r = await intruder.get(path);
      expect(r.res.status).toBe(404);
      expect(r.body).not.toContain('%PDF');
      expect(r.body).not.toContain('<cuf>');
    }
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
    // The customer record has no NIT yet → nothing prefilled; an empty form is refused (no QR).
    const bad = await br.post(`${loc}/aceptar`, { csrf, accept: 'yes' });
    expect(bad.res.status).toBe(400);
    expect(bad.body).toContain('datos de facturación');
    const ok = await br.post(`${loc}/aceptar`, {
      csrf,
      accept: 'yes',
      doc_type: 'CI',
      doc_number: '0000000',
      complement: '1A',
      legal_name: 'Persona Ficticia',
      invoice_email: 'cliente@example.com',
    });
    expect(ok.res.status).toBe(303);
    expect((await br.get(loc)).body).toContain('Paga con QR');
  });
});

describe('generic HTTP/JSON invoicing adapter (fake fetch)', () => {
  const draft = buildInvoiceDraft({
    externalReference: 'chg_fixture_0001',
    taxModel: 'v2_included',
    issuer: TEST_ISSUER,
    charge: { amountMinor: 1000, currency: 'BOB' },
    quote: {
      productType: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      termMonths: 1,
      billableUnits: 1,
      amountMinor: 1000,
      currency: 'BOB',
    },
    skuTitle: 'Plan',
    buyer: {
      orderId: 'ord_1',
      documentType: 5,
      documentNumber: '1000000010',
      complement: null,
      legalName: 'Empresa',
      invoiceEmail: null,
      anonymous: false,
      nitVerification: 'not_checked',
      exceptionCode: 0,
      exceptionApprovedBy: null,
      source: 'agent',
      setBy: 'a',
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
    paidAt: new Date('2026-12-06T12:00:00Z'),
  });
  const lines: string[] = [];
  const make = (respond: (url: string, init: RequestInit) => Response | Promise<Response>) => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const p = new HttpJsonInvoicingProvider({
      baseUrl: 'https://invoicing.example.bo',
      apiKey: 'invk_fixture_secret_0000000000',
      logger: createLogger({ sink: (l) => lines.push(l) }),
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        return respond(url, init);
      }) as typeof fetch,
    });
    return { p, seen };
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('maps validated / contingency / rejected / transient and sends the idempotency key', async () => {
    const { p, seen } = make(() =>
      json(201, {
        status: 'VALIDATED',
        id: 'doc_1',
        number: 7,
        cuf: 'ABCDEF1234567890',
        pdfBase64: Buffer.from('%PDF-1').toString('base64'),
      }),
    );
    const r = await p.issue(draft, 'chg_fixture_0001');
    expect(r).toMatchObject({
      status: 'validated',
      document: { invoiceNumber: '7', cuf: 'ABCDEF1234567890', emissionType: 'normal' },
    });
    expect((seen[0]!.init.headers as Record<string, string>)['idempotency-key']).toBe('chg_fixture_0001');
    expect(seen[0]!.init.redirect).toBe('error');
    const body = JSON.parse(String(seen[0]!.init.body));
    expect(body).toMatchObject({ externalReference: 'chg_fixture_0001', total: '10.00' });
    expect(
      (
        await make(() =>
          json(200, {
            status: 'PENDING_CONTINGENCY',
            id: 'd',
            number: '1',
            cuf: 'ABCDEF1234567890',
            emissionType: 'CONTINGENCY',
          }),
        ).p.issue(draft, 'k_000001')
      ).status,
    ).toBe('pending_contingency');
    expect(await make(() => json(422, { errorCode: 'nit_invalido' })).p.issue(draft, 'k_000001')).toEqual({
      status: 'rejected',
      reasonCode: 'nit_invalido',
    });
    expect((await make(() => json(503, {})).p.issue(draft, 'k_000001')).status).toBe('transient_error');
    for (const st of [401, 403, 409, 429])
      expect((await make(() => json(st, { errorCode: 'x' })).p.issue(draft, 'k_000001')).status).toBe(
        'transient_error',
      );
    expect((await make(() => json(200, { weird: true })).p.issue(draft, 'k_000001')).status).toBe(
      'transient_error',
    );
    expect(
      (
        await make(() => {
          throw new Error('ECONNRESET');
        }).p.issue(draft, 'k_000001')
      ).status,
    ).toBe('transient_error');
    expect(await make(() => json(404, {})).p.getStatus({ idempotencyKey: 'k_000001' })).toEqual({
      status: 'not_found',
    });
    expect(await make(() => json(200, { valid: false })).p.verifyNit('1000000010')).toBe('invalid');
    expect(lines.join('\n')).not.toContain('invk_fixture');
  });
});

describe('generic HTTP/JSON adapter: unknown outcomes are never rejections', () => {
  const resp = (status: number) => async () =>
    new Response(JSON.stringify({ errorCode: 'idempotency_in_progress' }), { status });
  const make = (status: number) =>
    new HttpJsonInvoicingProvider({
      baseUrl: 'https://invoicing.example.bo',
      apiKey: 'invk_fixture_secret_0000000000',
      logger: createLogger({ sink: () => undefined }),
      fetchImpl: resp(status) as unknown as typeof fetch,
    });

  it.each([400, 401, 403, 409, 422])(
    'getStatus %i → transient (only 404 means not found)',
    async (status) => {
      expect((await make(status).getStatus({ idempotencyKey: 'k_00000001' })).status).toBe('transient_error');
    },
  );
});
