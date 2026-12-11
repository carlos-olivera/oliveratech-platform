import { createServer, request as httpRequest, type Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HttpResellerProviderClient,
  parseRcAdminAdd,
  parseRcOrderDetails,
  RC_PROXY_NOT_CONFIGURED,
} from '../../src/adapters/reseller-provider/http-client.js';
import { createLogger } from '../../src/observability/logger.js';
import type { RcWorkspaceAdminRequest } from '../../src/ports/reseller-provider.js';

/**
 * Reseller provider admin-add and order-details calls of the HTTP adapter (docs/workspace-admin-setup.md):
 * exact form fields, outcome classification, no request body or provider message in logs, and the forward
 * proxy path. Fake fetch and local servers only — never the real API. Fixture data only.
 */

const RC_KEY = 'rc-api-key-fixture-not-real-000';
const RC_USER = '123456';
const PROXY_PASS = 'proxy-pass-fixture-S3CRET';

const ADMIN: RcWorkspaceAdminRequest = {
  orderId: 'ord_fixture_1',
  rcOrderId: '98765',
  email: 'admin@example-customer.test',
  firstName: 'Ana María',
  lastName: 'Pérez Ficticia',
  alternateEmail: 'ana.contacto@example.com',
  customerName: 'Empresa Cliente Ficticia S.R.L.',
  company: 'Empresa Cliente Ficticia S.R.L.',
  zip: '0000',
};
const PII = [ADMIN.email, ADMIN.firstName, ADMIN.lastName, ADMIN.alternateEmail, ADMIN.company, RC_KEY];

function recordingLogger() {
  const lines: string[] = [];
  return { lines, logger: createLogger({ level: 'debug', sink: (l) => lines.push(l) }) };
}

type Call = { url: string; init: RequestInit };
function fakeFetch(responses: Array<() => Response | Promise<Response>>) {
  const calls: Call[] = [];
  let i = 0;
  const impl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const r = responses[Math.min(i++, responses.length - 1)];
    return (r as () => Response)();
  }) as typeof fetch;
  return { calls, impl };
}
const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const client = (impl: typeof fetch, logger = recordingLogger().logger, o: { requireProxy?: boolean } = {}) =>
  new HttpResellerProviderClient({
    baseUrl: 'https://rc-sim.example.test/',
    authUserId: RC_USER,
    apiKey: RC_KEY,
    region: 'gbl',
    logger,
    fetchImpl: impl,
    ...o,
  });

describe('admin add (POST /api/gapps/gbl/admin/add.json)', () => {
  it('sends exactly the documented form fields (no password, no transfer token) and logs no body', async () => {
    const { lines, logger } = recordingLogger();
    const f = fakeFetch([() => jsonRes(200, { status: 'success' })]);
    expect(await client(f.impl, logger).addWorkspaceAdmin(ADMIN)).toEqual({ ok: true });
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0] as Call;
    expect(call.url).toBe('https://rc-sim.example.test/api/gapps/gbl/admin/add.json');
    expect(call.init.method).toBe('POST');
    expect((call.init.headers as Record<string, string>)['content-type']).toBe(
      'application/x-www-form-urlencoded',
    );
    const form = new URLSearchParams(String(call.init.body));
    expect([...form.keys()]).toEqual([
      'auth-userid',
      'api-key',
      'order-id',
      'email-address',
      'first-name',
      'last-name',
      'alternate-email-address',
      'name',
      'company',
      'zip',
    ]);
    expect(Object.fromEntries(form)).toEqual({
      'auth-userid': RC_USER,
      'api-key': RC_KEY,
      'order-id': '98765',
      'email-address': ADMIN.email,
      'first-name': ADMIN.firstName,
      'last-name': ADMIN.lastName,
      'alternate-email-address': ADMIN.alternateEmail,
      name: ADMIN.customerName,
      company: ADMIN.company,
      zip: '0000',
    });
    expect(form.has('password')).toBe(false);
    expect(form.has('transfer-token')).toBe(false);
    const log = lines.join('\n');
    for (const secret of PII) expect(log).not.toContain(secret);
    expect(log).toContain('reseller provider admin call');
  });

  it('classifies outcomes: ERROR is permanent, temporary wording / 5xx / 429 / no answer / unreadable are transient', async () => {
    expect(parseRcAdminAdd(200, { status: 'success' })).toEqual({ ok: true });
    expect(parseRcAdminAdd(200, { status: 'Success' })).toEqual({ ok: true });
    expect(parseRcAdminAdd(200, { status: 'ERROR', message: 'Invalid email address' })).toEqual({
      ok: false,
      kind: 'permanent',
      reason: 'rc_admin_rejected',
    });
    expect(
      parseRcAdminAdd(200, { status: 'ERROR', message: 'Service temporarily unavailable' }),
    ).toMatchObject({
      kind: 'transient',
      reason: 'rc_admin_temporary_error',
    });
    expect(parseRcAdminAdd(503, null)).toMatchObject({ kind: 'transient', reason: 'http_503' });
    expect(parseRcAdminAdd(429, null)).toMatchObject({ kind: 'transient', reason: 'http_429' });
    expect(parseRcAdminAdd(200, null)).toMatchObject({ kind: 'transient', reason: 'rc_admin_unreadable' });
    expect(parseRcAdminAdd(200, { status: 'weird' })).toMatchObject({ kind: 'transient' });
    expect(parseRcAdminAdd(400, null)).toMatchObject({ kind: 'permanent', reason: 'http_400' });

    const { lines, logger } = recordingLogger();
    const echo = `Admin ${ADMIN.email} could not be added for ${ADMIN.firstName}`;
    const f = fakeFetch([
      () => jsonRes(200, { status: 'ERROR', message: echo }),
      () => new Response('<html>Bad gateway</html>', { status: 502 }),
      () => Promise.reject(new TypeError(`fetch failed ${RC_KEY}`)),
    ]);
    const c = client(f.impl, logger);
    expect(await c.addWorkspaceAdmin(ADMIN)).toMatchObject({ ok: false, kind: 'permanent' });
    expect(await c.addWorkspaceAdmin(ADMIN)).toMatchObject({
      ok: false,
      kind: 'transient',
      reason: 'http_502',
    });
    expect(await c.addWorkspaceAdmin(ADMIN)).toMatchObject({
      ok: false,
      kind: 'transient',
      reason: 'rc_unavailable',
    });
    // The provider message (which may echo personal data) never reaches the logs or the result.
    const log = lines.join('\n');
    expect(log).not.toContain('could not be added');
    for (const secret of PII) expect(log).not.toContain(secret);
  });

  it('production without the proxy sends nothing (transient, so a fixed configuration is retried)', async () => {
    const f = fakeFetch([() => jsonRes(200, { status: 'success' })]);
    const c = new HttpResellerProviderClient({
      baseUrl: 'https://rc-sim.example.test',
      authUserId: RC_USER,
      apiKey: RC_KEY,
      region: 'gbl',
      logger: recordingLogger().logger,
      fetchImpl: f.impl,
      requireProxy: true,
    });
    expect(await c.addWorkspaceAdmin(ADMIN)).toEqual({
      ok: false,
      kind: 'transient',
      reason: RC_PROXY_NOT_CONFIGURED,
    });
    expect(await c.getWorkspaceOrderDetails('98765')).toEqual({ ok: false, reason: RC_PROXY_NOT_CONFIGURED });
    expect(f.calls).toHaveLength(0);
  });
});

describe('order details (GET /api/gapps/gbl/details.json)', () => {
  it('reads currentstatus / orderstatus and whether the order still waits for its admin', async () => {
    const f = fakeFetch([
      () => jsonRes(200, { currentstatus: 'InActive', orderstatus: ['WAITING_FOR_ADMIN_DETAILS'] }),
      () => jsonRes(200, { currentstatus: 'Active', orderstatus: 'FETCHING_TOKEN', is_tos_accepted: false }),
      () => jsonRes(500, {}),
      () => jsonRes(200, { status: 'ERROR', message: 'x' }),
    ]);
    const c = client(f.impl);
    expect(await c.getWorkspaceOrderDetails('98765')).toEqual({
      ok: true,
      currentStatus: 'InActive',
      orderStatus: 'WAITING_FOR_ADMIN_DETAILS',
      waitingForAdmin: true,
    });
    expect(await c.getWorkspaceOrderDetails('98765')).toEqual({
      ok: true,
      currentStatus: 'Active',
      orderStatus: 'FETCHING_TOKEN',
      waitingForAdmin: false,
    });
    expect(await c.getWorkspaceOrderDetails('98765')).toEqual({ ok: false, reason: 'http_500' });
    expect(await c.getWorkspaceOrderDetails('98765')).toEqual({
      ok: false,
      reason: 'details_error_response',
    });
    const u = new URL((f.calls[0] as Call).url);
    expect(u.pathname).toBe('/api/gapps/gbl/details.json');
    expect(u.searchParams.get('order-id')).toBe('98765');
    expect((f.calls[0] as Call).init.method).toBe('GET');
    // Active but still flagged as waiting for the admin: not created.
    expect(
      parseRcOrderDetails({ currentstatus: 'Active', orderstatus: 'WAITING_FOR_ADMIN_DETAILS' }),
    ).toMatchObject({ waitingForAdmin: true });
    expect(parseRcOrderDetails({ foo: 1 })).toEqual({ ok: false, reason: 'details_status_missing' });
  });
});

/** Local reseller provider simulator behind a local forward proxy (the e2e harness shape). */
describe('admin add through the configured base URL and forward proxy', () => {
  let originPort = 0;
  let proxyPort = 0;
  const bodies: string[] = [];
  const paths: string[] = [];
  const proxied: string[] = [];
  const origin: Server = createServer((req, res) => {
    paths.push(req.url ?? '');
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      bodies.push(b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          (req.url ?? '').startsWith('/api/gapps/gbl/details.json')
            ? { currentstatus: 'Active', orderstatus: 'FETCHING_TOKEN' }
            : { status: 'success' },
        ),
      );
    });
  });
  const proxy: Server = createServer((req, res) => {
    proxied.push(req.url ?? '');
    const u = new URL(req.url ?? '');
    const up = httpRequest(
      {
        host: '127.0.0.1',
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: req.method,
        headers: req.headers,
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    req.pipe(up);
  });
  proxy.on('connect', (req, socket, head) => {
    proxied.push(`CONNECT ${req.url ?? ''}`);
    const [, port] = (req.url ?? '').split(':');
    const up = connect(Number(port), '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  const listen = (s: Server) =>
    new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));
  beforeAll(async () => {
    originPort = await listen(origin);
    proxyPort = await listen(proxy);
  });
  afterAll(async () => {
    origin.closeAllConnections();
    proxy.closeAllConnections();
    await close(origin);
    await close(proxy);
  });

  it('both calls leave through the proxy to the configured simulator host; logs carry no PII', async () => {
    const { lines, logger } = recordingLogger();
    const c = new HttpResellerProviderClient({
      baseUrl: `http://127.0.0.1:${originPort}`,
      authUserId: RC_USER,
      apiKey: RC_KEY,
      region: 'gbl',
      logger,
      proxyUrl: `http://proxyuser:${PROXY_PASS}@127.0.0.1:${proxyPort}`,
      requireProxy: true,
    });
    expect(c.usesProxy).toBe(true);
    expect(await c.addWorkspaceAdmin(ADMIN)).toEqual({ ok: true });
    expect(await c.getWorkspaceOrderDetails('98765')).toMatchObject({ ok: true, waitingForAdmin: false });
    // Tunnelled (CONNECT) to the configured simulator host; nothing reached it directly.
    expect(proxied.length).toBeGreaterThanOrEqual(1);
    expect(proxied.every((p) => p.includes(`127.0.0.1:${originPort}`))).toBe(true);
    expect(paths[0]).toBe('/api/gapps/gbl/admin/add.json');
    expect(paths[1]).toMatch(/^\/api\/gapps\/gbl\/details\.json\?/);
    expect(new URLSearchParams(bodies[0]).get('alternate-email-address')).toBe(ADMIN.alternateEmail);
    const log = lines.join('\n');
    for (const secret of [...PII, PROXY_PASS]) expect(log).not.toContain(secret);
  });
});
