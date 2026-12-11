import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionTokenHash } from '../../src/domain/accounts.js';
import { codeExpiryCopy, esc } from '../../src/http/portal-views.js';
import { createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { createHarness, paidCustomer, TEST_PORTAL_ORIGIN, type Harness } from '../helpers/harness.js';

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

/** GET that lets us set Host (fetch/undici ignores it). */
function rawGet(base: string, path: string, headers: Record<string, string> = {}) {
  const u = new URL(path, base);
  return new Promise<{ status: number; headers: Headers; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method: 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') h.set(k, v);
            else if (Array.isArray(v)) h.set(k, v.join(', '));
          }
          resolve({ status: res.statusCode ?? 0, headers: h, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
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

describe('Mi cuenta over HTTP', () => {
  it('serves a strict, non-cacheable login page and a __Host- login cookie', async () => {
    const h = await createHarness();
    const b = new Browser(await start(h));
    const { res, body } = await b.get('/cuenta');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/script-src/);
    expect(body).not.toMatch(/<script/i);
    const set = res.headers.getSetCookie().join('\n');
    expect(set).toMatch(/__Host-ot_login=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax/);
    const css = await b.get('/cuenta/estilo.css');
    expect(css.res.headers.get('content-type')).toContain('text/css');
  });

  it('signs in with an e-mail code; the session cookie is __Host-, HttpOnly, Secure, SameSite=Lax', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    const b = new Browser(await start(h));
    const login = await b.get('/cuenta');
    const sent = await b.post('/cuenta/ingresar', { csrf: csrfOf(login.body), email: 'cliente@example.com' });
    expect(sent.res.status).toBe(200);
    expect(sent.body).toContain('Si el correo está registrado, te enviamos un código de acceso.');
    await h.services.customerAuth.flush();
    const v = await b.post('/cuenta/verificar', {
      csrf: csrfOf(sent.body),
      email: 'cliente@example.com',
      code: codeOf(h),
    });
    expect(v.res.status).toBe(303);
    expect(v.res.headers.get('location')).toBe('/cuenta');
    expect(v.res.headers.getSetCookie().join('\n')).toMatch(
      /__Host-ot_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200/,
    );
    const dash = await b.get('/cuenta');
    expect(dash.body).toContain('example-customer.test');
    expect(dash.body).toContain('No se renueva automáticamente');
    expect(dash.body).toContain('cliente@example.com'); // the customer's own contact
  });

  it('answers the same page for unknown and known e-mails (no oracle)', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    const b = new Browser(await start(h));
    const login = await b.get('/cuenta');
    const known = await b.post('/cuenta/ingresar', {
      csrf: csrfOf(login.body),
      email: 'cliente@example.com',
    });
    const unknown = await b.post('/cuenta/ingresar', {
      csrf: csrfOf(login.body),
      email: 'nadie@example.com',
    });
    const norm = (s: string) => s.replace(/value="[^"]*@[^"]*"/, 'value="EMAIL"');
    expect(unknown.res.status).toBe(known.res.status);
    expect(norm(unknown.body)).toBe(norm(known.body));
  });

  it('rejects cross-origin and token-less POSTs (CSRF) before doing anything', async () => {
    const h = await createHarness();
    const c = await paidCustomer(h);
    const b = new Browser(await start(h));
    const login = await b.get('/cuenta');
    const csrf = csrfOf(login.body);
    expect(
      (
        await b.post(
          '/cuenta/ingresar',
          { csrf, email: 'cliente@example.com' },
          { origin: 'https://evil.example' },
        )
      ).res.status,
    ).toBe(403);
    expect(
      (await b.post('/cuenta/ingresar', { csrf, email: 'cliente@example.com' }, { origin: null })).res.status,
    ).toBe(403);
    expect((await b.post('/cuenta/ingresar', { email: 'cliente@example.com' })).res.status).toBe(403);
    await h.services.customerAuth.flush();
    expect(h.email.sent.filter((m) => m.tag === 'auth_otp')).toHaveLength(0);
    // Referer from our origin is accepted when a browser omits Origin.
    const ok = await b.post(
      '/cuenta/ingresar',
      { csrf, email: 'cliente@example.com' },
      { origin: null, referer: `${TEST_PORTAL_ORIGIN}/cuenta` },
    );
    expect(ok.res.status).toBe(200);

    const dash = await signIn(h, b);
    const before = (await h.repos.cases.listForLead(c.leadId)).length;
    expect((await b.post('/cuenta/solicitud', { kind: 'admin_email' })).res.status).toBe(403);
    expect(
      (
        await b.post(
          '/cuenta/solicitud',
          { kind: 'admin_email', csrf: csrfOf(dash.body) },
          { origin: 'https://evil.example' },
        )
      ).res.status,
    ).toBe(403);
    expect(
      (await b.post('/cuenta/solicitud', { kind: 'admin_email', csrf: csrfOf(login.body) })).res.status,
    ).toBe(403);
    expect((await h.repos.cases.listForLead(c.leadId)).length).toBe(before);
    const sent = await b.post('/cuenta/solicitud', {
      kind: 'admin_email',
      details: 'nuevo admin',
      csrf: csrfOf(dash.body),
    });
    expect(sent.res.status).toBe(303);
    expect(sent.res.headers.get('location')).toBe('/cuenta?aviso=solicitud');
    expect((await h.repos.cases.listForLead(c.leadId)).length).toBe(before + 1);
  });

  it('renewal: quote from the price table → exact terms + explicit acceptance → QR; other customers get 404', async () => {
    const h = await createHarness();
    const a = await paidCustomer(h);
    const other = await paidCustomer(h, { handle: 'otra@example.com', domain: 'other-customer.test' });
    const b = new Browser(await start(h));
    const dash = await signIn(h, b);
    const csrf = csrfOf(dash.body);
    const r = await b.post('/cuenta/renovar', {
      csrf,
      subscription_id: a.subscription!.id,
      seats: String(a.subscription!.seats + 1),
      term_months: '12',
    });
    expect(r.res.status).toBe(303);
    const loc = r.res.headers.get('location')!;
    expect(loc).toMatch(/^\/cuenta\/cotizacion\/quo_/);
    const page = await b.get(loc);
    const terms = (await h.repos.kb.getActive('policy.workspace.terms'))!;
    expect(page.body).toContain(esc(terms.content.slice(0, 120)));
    expect(page.body).toContain('He leído y acepto');
    const noAccept = await b.post(`${loc}/aceptar`, { csrf });
    expect(noAccept.res.status).toBe(400);
    expect(h.provider.calls).toHaveLength(2); // the two original purchases only: no QR without acceptance
    const acc = await b.post(`${loc}/aceptar`, { csrf, accept: 'yes' });
    expect(acc.res.status).toBe(303);
    const qr = await b.get(loc);
    expect(qr.body).toContain('Paga con QR');
    expect(qr.body).toContain('El pago se confirma solo cuando el proveedor de pagos nos lo notifica');
    // IDOR through URLs: another customer's quote, document and subscription.
    expect((await b.get(`/cuenta/cotizacion/${other.quoteId}`)).res.status).toBe(404);
    const otherDoc = (await h.repos.invoices.listForCustomer(other.customer.id))[0]!;
    expect((await b.get(`/cuenta/documentos/${otherDoc.id}`)).res.status).toBe(404);
    const steal = await b.post('/cuenta/renovar', {
      csrf,
      subscription_id: other.subscription!.id,
      seats: '5',
      term_months: '12',
    });
    expect(steal.res.status).toBe(404);
    // Own receipt renders.
    const myDoc = (await h.repos.invoices.listForCustomer(a.customer.id))[0]!;
    const rec = await b.get(`/cuenta/documentos/${myDoc.id}`);
    expect(rec.res.status).toBe(200);
    expect(rec.body).toContain('Comprobante de pago');
  });

  it('"Hablar con el asistente" redirects to the website with a single-use token and no personal data', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    const b = new Browser(await start(h));
    const dash = await signIn(h, b);
    const r = await b.post('/cuenta/agente', { csrf: csrfOf(dash.body) });
    expect(r.res.status).toBe(303);
    const url = new URL(r.res.headers.get('location')!);
    expect(url.origin).toBe('https://www.example.com');
    expect([...url.searchParams.keys()]).toEqual(['h']);
    expect(url.searchParams.get('h')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.res.headers.get('referrer-policy')).toBe('same-origin');
  });

  it('logout revokes the session; a stale cookie lands on the login page', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    const b = new Browser(await start(h));
    const dash = await signIn(h, b);
    const old = b.cookies.get('__Host-ot_session')!;
    const out = await b.post('/cuenta/salir', { csrf: csrfOf(dash.body) });
    expect(out.res.status).toBe(303);
    expect(out.res.headers.getSetCookie().join('\n')).toMatch(/__Host-ot_session=; .*Max-Age=0/);
    b.cookies.set('__Host-ot_session', old);
    const again = await b.get('/cuenta');
    expect(again.body).toContain('Tu sesión terminó');
    expect((await b.post('/cuenta/solicitud', { kind: 'other', csrf: csrfOf(dash.body) })).res.status).toBe(
      303,
    );
    expect(b.cookies.has('__Host-ot_session')).toBe(false);
  });

  it('does not exist when the portal is disabled', async () => {
    const h = await createHarness({ accounts: { portalEnabled: false } });
    const b = new Browser(await start(h));
    expect((await b.get('/cuenta')).res.status).toBe(404);
  });

  it('a legacy session without a contact (former hosted-domain sign-in) is revoked, never read-only', async () => {
    const h = await createHarness();
    const c = await paidCustomer(h);
    await h.services.accounts.activateSubscription(c.subscription!.id, 'rc-fixture-2', 'board:t');
    const token = 'T'.repeat(43);
    const now = h.clock.now();
    await h.repos.sessions.insert({
      id: 'ses_fixture_hd',
      tokenHash: sessionTokenHash(token),
      customerId: c.customer.id,
      contactId: null,
      method: 'google',
      googleHd: 'example-customer.test',
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
      revokedAt: null,
      revokedReason: null,
    });
    const b = new Browser(await start(h));
    b.cookies.set('__Host-ot_session', token);
    const dash = await b.get('/cuenta');
    expect(dash.res.status).toBe(200);
    expect(dash.body).toContain('Tu sesión terminó');
    expect(dash.body).not.toContain('cliente@example.com');
    expect(dash.body).not.toContain('c***@example.com');
    expect(dash.body.toLowerCase()).not.toContain('solo lectura');
    expect(b.cookies.has('__Host-ot_session')).toBe(false);
    const stored = await h.repos.sessions.getByTokenHash(sessionTokenHash(token));
    expect(stored).toMatchObject({ revokedReason: 'no_contact' });
    expect(stored!.revokedAt).not.toBeNull();
  });

  it('a signed-in contact can request erasure: a case is opened and nothing is cancelled', async () => {
    const h = await createHarness();
    const c = await paidCustomer(h);
    await h.services.accounts.activateSubscription(c.subscription!.id, 'rc-fixture-3', 'board:t');
    const b = new Browser(await start(h));
    const dash = await signIn(h, b);
    expect(dash.body).toContain('value="erasure"');
    const r = await b.post('/cuenta/solicitud', { kind: 'erasure', csrf: csrfOf(dash.body) });
    expect(r.res.status).toBe(303);
    expect((await h.repos.subscriptions.get(c.subscription!.id))!.status).toBe('active');
    expect(await h.repos.contacts.listForCustomer(c.customer.id)).not.toEqual([]);
    const tasks = (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === 'account_change:erasure');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.refs).toMatchObject({ customerId: c.customer.id, vendorOrderRefs: 'rc-fixture-3' });
  });

  it('the code page names the configured lifetime ("vence en 10 minutos")', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    const b = new Browser(await start(h));
    const login = await b.get('/cuenta');
    const sent = await b.post('/cuenta/ingresar', { csrf: csrfOf(login.body), email: 'cliente@example.com' });
    expect(sent.res.status).toBe(200);
    expect(sent.body).toContain('El código vence en 10 minutos y sirve una sola vez.');
    expect(sent.body).not.toContain('vence en minutos y');
  });

  it('the code page uses the singular when the lifetime is one minute', async () => {
    const h = await createHarness({ accounts: { otp: { ttlMinutes: 1 } } });
    await paidCustomer(h);
    const b = new Browser(await start(h));
    const login = await b.get('/cuenta');
    const sent = await b.post('/cuenta/ingresar', { csrf: csrfOf(login.body), email: 'cliente@example.com' });
    expect(sent.body).toContain('El código vence en 1 minuto y sirve una sola vez.');
    expect(codeExpiryCopy(1)).toBe('El código vence en 1 minuto y sirve una sola vez.');
    expect(codeExpiryCopy(10)).toBe('El código vence en 10 minutos y sirve una sola vez.');
  });

  it('GET / on the portal origin redirects to /cuenta; other hosts stay 404', async () => {
    const h = await createHarness();
    const base = await start(h);
    const portalHost = new URL(TEST_PORTAL_ORIGIN).host;
    const fromPortal = await rawGet(base, '/', { host: portalHost });
    expect(fromPortal.status).toBe(302);
    expect(fromPortal.headers.get('location')).toBe('/cuenta');
    expect(fromPortal.headers.get('cache-control')).toBe('no-store');
    const fromApi = await rawGet(base, '/', { host: 'api.example.com' });
    expect(fromApi.status).toBe(404);
    expect(JSON.parse(fromApi.body)).toEqual({ error: 'not_found' });
    const implicit = await rawGet(base, '/');
    expect(implicit.status).toBe(404);
    const health = await rawGet(base, '/healthz', { host: portalHost });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true });
  });

  it('GET / does not redirect when the portal is disabled', async () => {
    const h = await createHarness({ accounts: { portalEnabled: false } });
    const base = await start(h);
    const res = await rawGet(base, '/', { host: new URL(TEST_PORTAL_ORIGIN).host });
    expect(res.status).toBe(404);
  });
});
