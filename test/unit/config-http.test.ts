import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { createHarness, kaiaWebhook, paidData, quoteAndCharge } from '../helpers/harness.js';

describe('boot configuration (fail fast, no default secrets)', () => {
  it('boots with no payment credentials: PAYMENT_PROVIDER defaults to fake', () => {
    const c = loadConfig({});
    expect(c.PAYMENT_PROVIDER).toBe('fake');
    expect(c.KAIA_PAY_API_KEY).toBeUndefined();
    expect(c.KAIA_PAY_WEBHOOK_SECRET).toBeUndefined();
  });

  it('kaia-pay requires API key, base URL and webhook secret', () => {
    expect(() => loadConfig({ PAYMENT_PROVIDER: 'kaia-pay' })).toThrow(
      /KAIA_PAY_BASE_URL[\s\S]*KAIA_PAY_API_KEY[\s\S]*KAIA_PAY_WEBHOOK_SECRET/,
    );
    const ok = loadConfig({
      PAYMENT_PROVIDER: 'kaia-pay',
      KAIA_PAY_BASE_URL: 'https://sandbox.pay.kaialatam.com',
      KAIA_PAY_API_KEY: 'pbk_test_REPLACE_ME_FIXTURE',
      KAIA_PAY_WEBHOOK_SECRET: 'whsec_REPLACE_ME_FIXTURE',
    });
    expect(ok.PAYMENT_PROVIDER).toBe('kaia-pay');
  });

  it('rejects the fake provider, memory storage and dev bootstraps in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/STORAGE[\s\S]*PAYMENT_PROVIDER/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        STORAGE: 'postgres',
        DATABASE_URL: 'postgres://u:p@db/x',
        PAYMENT_PROVIDER: 'fake',
        PRICE_SOURCE: 'db',
      }),
    ).toThrow(/fake payment provider/);
  });

  it('rejects malformed keys and non-https provider URLs without echoing secret values', () => {
    let msg = '';
    try {
      loadConfig({
        PAYMENT_PROVIDER: 'kaia-pay',
        KAIA_PAY_BASE_URL: 'http://insecure.test',
        KAIA_PAY_API_KEY: 'sk_live_SECRETVALUE123', // gitleaks:allow (fake fixture)
        KAIA_PAY_WEBHOOK_SECRET: 'whsec_REPLACE_ME_FIXTURE',
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/KAIA_PAY_BASE_URL/);
    expect(msg).toMatch(/KAIA_PAY_API_KEY/);
    expect(msg).not.toContain('SECRETVALUE');
  });
});

describe('HTTP surface', () => {
  async function start() {
    const h = await createHarness();
    const server = createHttpServer({
      services: h.services,
      executor: h.executor,
      authenticator: new AgentTokenAuthenticator(h.repos.agents),
      logger: h.logger,
      options: {
        mcpMaxBodyBytes: 64 * 1024,
        webhookMaxBodyBytes: 8 * 1024,
        webhookPath: '/webhooks/payments/kaia-pay',
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { h, base, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it('webhook endpoint: verified → 200 + async processing; invalid → 401; oversized → 413', async () => {
    const { h, base, close } = await start();
    try {
      const { quoteId, orderId } = await quoteAndCharge(h);
      const ev = kaiaWebhook({
        eventId: 'evt_http',
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
      });
      const post = (headers: Record<string, string>, body: Buffer | string) =>
        fetch(`${base}/webhooks/payments/kaia-pay`, { method: 'POST', headers, body });
      const okRes = await post(ev.headers as Record<string, string>, ev.rawBody);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true, duplicate: false });
      await h.services.paymentEvents.processPending();
      expect((await h.repos.orders.get(orderId))?.state).toBe('paid');

      const dup = await post(ev.headers as Record<string, string>, ev.rawBody);
      expect(await dup.json()).toEqual({ ok: true, duplicate: true });

      const bad = await post(
        {
          ...(ev.headers as Record<string, string>),
          'x-paybo-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
        },
        ev.rawBody,
      );
      expect(bad.status).toBe(401);
      const big = await post(ev.headers as Record<string, string>, 'x'.repeat(9000));
      expect(big.status).toBe(413);
    } finally {
      await close();
    }
  });

  it('MCP endpoint requires a valid agent bearer token and serves only the role tools', async () => {
    const { h, base, close } = await start();
    try {
      const anon = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
      expect(anon.status).toBe(401);
      const bogus = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { authorization: 'Bearer agt_this_token_does_not_exist_000' },
        body: '{}',
      });
      expect(bogus.status).toBe(401);

      const agent = await h.services.board.createAgent('qa-bot', 'qa');
      const headers = {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const init = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 't', version: '0' },
          },
        }),
      });
      expect(init.status).toBe(200);
      const list = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': '2025-06-18' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const body = (await list.json()) as { result: { tools: Array<{ name: string }> } };
      expect(body.result.tools.map((t) => t.name).sort()).toEqual([
        'get_channel_usage',
        'get_conversation_stats',
        'get_order_status',
        'get_policy',
        'get_prices',
        'get_quote',
        'list_unanswered_questions',
        'search_knowledge',
      ]);

      await h.services.board.deactivateAgent(agent.agentId);
      const revoked = await fetch(`${base}/mcp`, { method: 'POST', headers, body: '{}' });
      expect(revoked.status).toBe(401);
    } finally {
      await close();
    }
  });

  it('agent tokens are stored hashed only', async () => {
    const h = await createHarness();
    const a = await h.services.board.createAgent('sales-bot', 'sales');
    const rec = await h.repos.agents.get(a.agentId);
    expect(rec?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rec)).not.toContain(a.token);
  });
});
