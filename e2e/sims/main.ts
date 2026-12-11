import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect, type Socket } from 'node:net';
import { IPS, startDns, TUNNEL_SOURCE } from './dns.js';
import { Faults } from './faults.js';
import { handleControl } from './hosts/control.js';
import { handlePay } from './hosts/pay.js';
import { handleRc } from './hosts/rc.js';
import { handleFiles, handleFinance, handleGraph, handlePosthog, handleResend } from './hosts/sinks.js';
import { readBody, sendJson } from './http.js';
import { Ledger } from './ledger.js';
import type { Handler, RequestCtx, SimSecrets, World } from './world.js';

const OUT = '/e2e-out';
const PKI = '/e2e/pki';

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) {
    console.error(`missing ${k}`);
    process.exit(2);
  }
  return v;
};

function secrets(): SimSecrets {
  return {
    controlToken: need('E2E_CONTROL_TOKEN'),
    payApiKey: need('KAIA_PAY_API_KEY'),
    payWebhookSecret: need('KAIA_PAY_WEBHOOK_SECRET'),
    rcAuthUserId: need('OT_RC_AUTH_USERID'),
    rcApiKey: need('OT_RC_API_KEY'),
    rcCustomerId: need('OT_RC_CUSTOMER_ID'),
    proxyUser: need('E2E_PROXY_USER'),
    proxyPass: need('E2E_PROXY_PASS'),
    resendApiKey: need('RESEND_API_KEY'),
    whatsappAccessToken: need('WHATSAPP_ACCESS_TOKEN'),
    whatsappPhoneNumberId: need('WHATSAPP_PHONE_NUMBER_ID'),
    whatsappWabaId: need('WHATSAPP_WABA_ID'),
    posthogApiKey: need('POSTHOG_API_KEY'),
    financeWebhookSecret: need('OT_GROKBOT_FINANCE_WEBHOOK_SECRET'),
  };
}

const VHOSTS: Record<string, { name: string; handler: Handler }> = {
  'pay.sandbox.test': { name: 'pay', handler: handlePay },
  'rc.sandbox.test': { name: 'rc', handler: handleRc },
  'resend.sandbox.test': { name: 'resend', handler: handleResend },
  'files.sandbox.test': { name: 'files', handler: (ctx) => handleFiles(ctx) },
  'graph.sandbox.test': { name: 'graph', handler: handleGraph },
  'posthog.sandbox.test': { name: 'posthog', handler: handlePosthog },
  'finance-hook.sandbox.test': { name: 'finance', handler: handleFinance },
  'control.sandbox.test': { name: 'control', handler: handleControl },
};

const isTunnelHop = (addr: string | undefined) => (addr ?? '').replace(/^::ffff:/, '') === TUNNEL_SOURCE;

function runSims() {
  const world: World = {
    secrets: secrets(),
    ledger: new Ledger(`${OUT}/sims/ledger.scrubbed.jsonl`),
    faults: new Faults(),
    dnsLog: [],
    proxy: { down: false, connects: [], tunnels: new Set() },
    payWebhookUrl: process.env.E2E_PAY_WEBHOOK_URL ?? 'https://api.sandbox.test/webhooks/payments/kaia-pay',
  };
  mkdirSync(`${OUT}/sims`, { recursive: true });

  startDns((e) => {
    world.dnsLog.push(e);
    try {
      appendFileSync(`${OUT}/sims/dns.jsonl`, `${JSON.stringify(e)}\n`);
    } catch {
      // ignore
    }
  });

  const https = createHttpsServer(
    { key: readFileSync(`${PKI}/sims.key`), cert: readFileSync(`${PKI}/sims.crt`) },
    (req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const hostHeader = String(req.headers.host ?? '')
          .toLowerCase()
          .replace(/:\d+$/, '');
        const url = new URL(req.url ?? '/', `https://${hostHeader || 'unknown'}`);
        const method = req.method ?? 'GET';
        const viaTunnel = isTunnelHop(req.socket.remoteAddress);
        const raw = await readBody(req).catch(() => Buffer.alloc(0));
        const vhost = VHOSTS[hostHeader];
        let logged = false;
        const ctx: RequestCtx = {
          req,
          res,
          host: vhost?.name ?? hostHeader,
          method,
          url,
          raw,
          viaTunnel,
          log: (e) => {
            logged = true;
            return world.ledger.add({
              host: vhost?.name ?? `unknown:${hostHeader}`,
              method,
              path: url.pathname,
              viaTunnel,
              ...e,
            });
          },
        };
        if (!vhost) {
          ctx.log({ route: 'unknown', status: 404, keys: {}, reqOk: false, unknown: true });
          return sendJson(res, 404, { error: 'unknown host' });
        }
        // Control traffic is not part of what the platform does: keep it out of the ledger.
        if (vhost.name === 'control') {
          ctx.log = (e) => ({
            seq: 0,
            ts: '',
            scenario: null,
            host: 'control',
            method,
            path: url.pathname,
            ...e,
          });
        }
        try {
          await vhost.handler(ctx, world);
        } catch (err) {
          if (!logged)
            ctx.log({
              route: 'error',
              status: 500,
              keys: {},
              reqOk: false,
              issues: [String((err as Error).message)],
            });
          sendJson(res, 500, { error: 'sim error' });
        }
      })();
    },
  );
  https.listen(443, IPS.sims);

  // Forward proxy (fixed egress IP stand-in): CONNECT only, Basic auth, tunnels only to the rc vhost.
  const proxy = createHttpServer((req, res) => {
    world.ledger.add({
      host: 'rc-proxy',
      method: req.method ?? '',
      path: req.url ?? '',
      route: 'non-CONNECT',
      status: 405,
      keys: {},
      reqOk: false,
      unknown: true,
    });
    res.writeHead(405);
    res.end();
  });
  proxy.on('connection', (sock: Socket) => {
    if (world.proxy.down) sock.destroy();
  });
  proxy.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    const target = req.url ?? '';
    const auth = String(req.headers['proxy-authorization'] ?? '');
    const expected = `Basic ${Buffer.from(`${world.secrets.proxyUser}:${world.secrets.proxyPass}`).toString('base64')}`;
    const authOk = auth === expected;
    const fault = world.faults.take('rc-proxy', 'CONNECT', { target });
    const allowed = target === 'rc.sandbox.test:443';
    const status = fault?.kind === 'bad_auth' || !authOk ? 407 : allowed ? 200 : 403;
    world.proxy.connects.push({
      ts: new Date().toISOString(),
      target,
      authPresent: auth.length > 0,
      authOk,
      status,
      fault: fault?.kind ?? null,
    });
    world.ledger.add({
      host: 'rc-proxy',
      method: 'CONNECT',
      path: target,
      route: 'CONNECT',
      status,
      keys: { target },
      reqOk: authOk && allowed,
      ...(fault ? { fault: fault.kind } : {}),
      ...(allowed ? {} : { unknown: true }),
    });
    if (status !== 200) {
      client.end(
        `HTTP/1.1 ${status} ${status === 407 ? 'Proxy Authentication Required' : 'Forbidden'}\r\n${status === 407 ? 'Proxy-Authenticate: Basic realm="e2e"\r\n' : ''}\r\n`,
      );
      return;
    }
    const upstream = netConnect({ port: 443, host: IPS.sims, localAddress: TUNNEL_SOURCE }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    world.proxy.tunnels.add(client);
    client.on('close', () => world.proxy.tunnels.delete(client));
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  proxy.listen(3128, IPS.sims);
  console.error(`sims listening on ${IPS.sims}: dns:53/udp https:443 proxy:3128`);
}

function runEdge() {
  const origin = process.env.E2E_EDGE_ORIGIN ?? 'origin.sandbox.test';
  const originPort = Number(process.env.E2E_EDGE_ORIGIN_PORT ?? '8080');
  mkdirSync(`${OUT}/edge`, { recursive: true });
  const server = createHttpsServer(
    { key: readFileSync(`${PKI}/edge.key`), cert: readFileSync(`${PKI}/edge.crt`) },
    (req, res) => {
      const started = Date.now();
      // Like the hosting edge: append the client address as the LAST X-Forwarded-For entry. The runner may
      // ask for a synthetic client address (per-scenario lanes for per-IP rate limits); it is never forwarded.
      const synthetic = req.headers['x-e2e-client-ip'];
      const clientIp =
        typeof synthetic === 'string' && /^[0-9.]{7,15}$/.test(synthetic)
          ? synthetic
          : (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
      const headers = { ...req.headers };
      delete headers['x-e2e-client-ip'];
      const prior = headers['x-forwarded-for'];
      headers['x-forwarded-for'] = prior ? `${String(prior)}, ${clientIp}` : clientIp;
      headers['x-forwarded-proto'] = 'https';
      const up = httpRequest(
        { host: origin, port: originPort, method: req.method, path: req.url, headers },
        (ures) => {
          res.writeHead(ures.statusCode ?? 502, ures.headers);
          ures.pipe(res);
          ures.on('end', () => {
            try {
              appendFileSync(
                `${OUT}/edge/access.jsonl`,
                `${JSON.stringify({ ts: new Date().toISOString(), method: req.method, host: req.headers.host, path: (req.url ?? '').split('?')[0], status: ures.statusCode, ms: Date.now() - started })}\n`,
              );
            } catch {
              // ignore
            }
          });
        },
      );
      up.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{"error":"bad_gateway"}');
      });
      req.pipe(up);
    },
  );
  server.requestTimeout = 0;
  server.listen(443, IPS.edge);
  console.error(`edge listening: https:443 → ${origin}:${originPort}`);
}

const mode = process.argv[2] ?? 'sims';
if (mode === 'edge') runEdge();
else runSims();
