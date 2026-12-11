import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';

/**
 * Base URL overrides of the outbound e-mail and WhatsApp adapters (used by the e2e sandbox to point them
 * at simulators). Unset, both stay on the real hosts; set, the override reaches the adapters.
 */
const WHATSAPP = {
  WHATSAPP_ENABLED: 'true',
  WHATSAPP_VERIFY_TOKEN: 'verify-token-fixture-0001',
  WHATSAPP_APP_SECRET: 'app-secret-fixture-000001',
  WHATSAPP_ACCESS_TOKEN: 'access-token-fixture-0000000000000001',
  WHATSAPP_PHONE_NUMBER_ID: '100000000000001',
  WHATSAPP_WABA_ID: '100000000000002',
};
const EMAIL = { RESEND_API_KEY: 're_fixture0001', AUTH_EMAIL_FROM: 'Cuenta <cuenta@example.com>' };

function stubFetch(body: unknown) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('provider base URL overrides', () => {
  it('default to the real hosts when unset', () => {
    const c = loadConfig({});
    expect(c.WHATSAPP_GRAPH_BASE_URL).toBe('https://graph.facebook.com');
    expect(c.RESEND_API_BASE_URL).toBe('https://api.resend.com');
  });

  it('refuse a non-https or trailing-slash Graph base URL', () => {
    expect(() => loadConfig({ WHATSAPP_GRAPH_BASE_URL: 'http://graph.example.test' })).toThrow(
      /WHATSAPP_GRAPH_BASE_URL/,
    );
    expect(() => loadConfig({ WHATSAPP_GRAPH_BASE_URL: 'https://graph.example.test/' })).toThrow(
      /WHATSAPP_GRAPH_BASE_URL/,
    );
  });

  it('send WhatsApp and e-mail to the real hosts by default', async () => {
    // Stubbed before the app is built: the Graph client binds fetch at construction.
    const calls = stubFetch({ messages: [{ id: 'wamid.fixture0001' }], id: 'em_1' });
    const app = await buildApp(loadConfig({ ...WHATSAPP, ...EMAIL }));
    await app.services.ctx.whatsapp?.client.sendText('59170000001', 'hola');
    await app.services.ctx.accounts?.email.send({
      to: 'cliente@example.com',
      from: 'notices',
      tag: 'test',
      subject: 's',
      text: 't',
    });
    expect(calls).toEqual([
      'https://graph.facebook.com/v27.0/100000000000001/messages',
      'https://api.resend.com/emails',
    ]);
    await app.close();
  });

  it('send to the configured base URLs when set (trailing slash of the Resend base stripped)', async () => {
    const calls = stubFetch({ messages: [{ id: 'wamid.fixture0002' }], id: 'em_2' });
    const app = await buildApp(
      loadConfig({
        ...WHATSAPP,
        ...EMAIL,
        WHATSAPP_GRAPH_BASE_URL: 'https://graph.example.test',
        RESEND_API_BASE_URL: 'https://resend.example.test/',
      }),
    );
    await app.services.ctx.whatsapp?.client.sendText('59170000001', 'hola');
    await app.services.ctx.accounts?.email.send({
      to: 'cliente@example.com',
      from: 'notices',
      tag: 'test',
      subject: 's',
      text: 't',
    });
    expect(calls).toEqual([
      'https://graph.example.test/v27.0/100000000000001/messages',
      'https://resend.example.test/emails',
    ]);
    await app.close();
  });

  it('read WhatsApp template status from the real Graph host by default and from the override when set', async () => {
    for (const [override, host] of [
      [undefined, 'https://graph.facebook.com'],
      ['https://graph.example.test', 'https://graph.example.test'],
    ] as const) {
      const calls = stubFetch({ data: [{ name: 'licencia_activa', status: 'APPROVED', language: 'es' }] });
      const app = await buildApp(
        loadConfig({
          ...WHATSAPP,
          LICENSE_ACTIVE_WA_TEMPLATE: 'licencia_activa',
          ...(override ? { WHATSAPP_GRAPH_BASE_URL: override } : {}),
        }),
      );
      await app.services.ctx.whatsapp?.templateStatus?.lookup('licencia_activa', 'es');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.startsWith(`${host}/v27.0/100000000000002/message_templates?`)).toBe(true);
      await app.close();
      vi.unstubAllGlobals();
    }
  });
});
