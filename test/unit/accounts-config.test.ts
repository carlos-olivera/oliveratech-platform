import { describe, expect, it } from 'vitest';
import { ResendEmailSender } from '../../src/adapters/email/index.js';
import { GoogleOidcHttpClient } from '../../src/adapters/google/oidc.js';
import { loadConfig } from '../../src/config/env.js';
import { AGENT_ROLES } from '../../src/domain/model.js';
import { ROLE_TOOLS } from '../../src/mcp/roles.js';
import { TOOLS_BY_NAME } from '../../src/mcp/tools.js';
import { createLogger } from '../../src/observability/logger.js';

const PEPPER = 'fixture-auth-pepper-not-a-real-secret-0000';

describe('account configuration (fail fast, no default secrets)', () => {
  it('the portal is off by default and needs origin, pepper and an e-mail sender when enabled', () => {
    expect(loadConfig({}).ACCOUNT_PORTAL_ENABLED).toBe(false);
    expect(loadConfig({}).RENEWAL_REMINDERS_REQUIRE_APPROVAL).toBe(true);
    expect(loadConfig({}).AUTH_OTP_DIRECT_SEND).toBe(true);
    expect(() => loadConfig({ ACCOUNT_PORTAL_ENABLED: 'true' })).toThrow(
      /ACCOUNT_PORTAL_ORIGIN[\s\S]*AUTH_CODE_PEPPER[\s\S]*RESEND_API_KEY[\s\S]*AUTH_EMAIL_FROM/,
    );
    const ok = loadConfig({
      ACCOUNT_PORTAL_ENABLED: 'true',
      ACCOUNT_PORTAL_ORIGIN: 'https://cuenta.example.bo',
      AUTH_CODE_PEPPER: PEPPER,
      RESEND_API_KEY: 're_REPLACE_ME_fixture',
      AUTH_EMAIL_FROM: 'Mi cuenta <cuenta@example.bo>',
    });
    expect(ok.ACCOUNT_PORTAL_ENABLED).toBe(true);
    // With direct OTP send disabled, e-mail sign-in is off and Resend is not required.
    expect(
      loadConfig({
        ACCOUNT_PORTAL_ENABLED: 'true',
        ACCOUNT_PORTAL_ORIGIN: 'https://cuenta.example.bo',
        AUTH_CODE_PEPPER: PEPPER,
        AUTH_OTP_DIRECT_SEND: 'false',
      }).AUTH_OTP_DIRECT_SEND,
    ).toBe(false);
  });

  it('Google sign-in needs client id/secret and the exact callback under the portal origin; values are never echoed', () => {
    const base = {
      ACCOUNT_PORTAL_ENABLED: 'true',
      ACCOUNT_PORTAL_ORIGIN: 'https://cuenta.example.bo',
      AUTH_CODE_PEPPER: PEPPER,
      AUTH_OTP_DIRECT_SEND: 'false',
      AUTH_GOOGLE_ENABLED: 'true',
    };
    expect(() => loadConfig(base)).toThrow(
      /GOOGLE_OAUTH_CLIENT_ID[\s\S]*GOOGLE_OAUTH_CLIENT_SECRET[\s\S]*AUTH_GOOGLE_REDIRECT_URL/,
    );
    let msg = '';
    try {
      loadConfig({
        ...base,
        GOOGLE_OAUTH_CLIENT_ID: 'client-fixture.apps.googleusercontent.com',
        GOOGLE_OAUTH_CLIENT_SECRET: 'SECRETVALUE_fixture_123',
        AUTH_GOOGLE_REDIRECT_URL: 'https://evil.example/cuenta/google/callback',
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/AUTH_GOOGLE_REDIRECT_URL/);
    expect(msg).not.toContain('SECRETVALUE');
    expect(() => loadConfig({ AUTH_CODE_PEPPER: 'short' })).toThrow(/AUTH_CODE_PEPPER/);
  });

  it('the portal must have its own origin (never the public website or a widget origin)', () => {
    const base = { ACCOUNT_PORTAL_ENABLED: 'true', AUTH_CODE_PEPPER: PEPPER, AUTH_OTP_DIRECT_SEND: 'false' };
    expect(() => loadConfig({ ...base, ACCOUNT_PORTAL_ORIGIN: 'https://www.oliveratech.com' })).toThrow(
      /own origin/,
    );
    expect(() =>
      loadConfig({ ...base, ACCOUNT_PORTAL_ORIGIN: 'https://preview-1.oliveratech.pages.dev' }),
    ).toThrow(/own origin/);
    expect(
      loadConfig({ ...base, ACCOUNT_PORTAL_ORIGIN: 'https://cuenta.example.bo' }).ACCOUNT_PORTAL_ORIGIN,
    ).toBe('https://cuenta.example.bo');
  });
});

describe('adapters', () => {
  it('Resend: one recipient, sender by purpose, category tag; failures logged without recipient or body', async () => {
    const lines: string[] = [];
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const ok = new ResendEmailSender({
      apiKey: 're_REPLACE_ME_fixture',
      authFrom: 'Mi cuenta <cuenta@example.bo>',
      noticesFrom: 'Avisos <avisos@example.bo>',
      logger: createLogger({ sink: (l) => lines.push(l) }),
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ id: 'email_fixture_1' }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const r = await ok.send({
      to: 'cliente@example.com',
      from: 'auth',
      tag: 'auth_otp',
      subject: 's',
      text: 'codigo 123456',
    });
    expect(r).toEqual({ ok: true, providerId: 'email_fixture_1' });
    expect(calls[0]!.url).toBe('https://api.resend.com/emails');
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toMatchObject({ from: 'Mi cuenta <cuenta@example.bo>', to: ['cliente@example.com'] });
    expect(body.tags).toEqual([{ name: 'category', value: 'auth_otp' }]);
    const failing = new ResendEmailSender({
      apiKey: 're_REPLACE_ME_fixture',
      authFrom: 'a@example.bo',
      noticesFrom: 'b@example.bo',
      logger: createLogger({ sink: (l) => lines.push(l) }),
      fetchImpl: (async () => new Response('{}', { status: 422 })) as unknown as typeof fetch,
    });
    expect(
      await failing.send({
        to: 'cliente@example.com',
        from: 'notices',
        tag: 'x',
        subject: 's',
        text: '123456',
      }),
    ).toEqual({
      ok: false,
      reason: 'http_422',
    });
    expect(lines.join('\n')).not.toMatch(/cliente@example\.com|123456|re_REPLACE_ME/);
  });

  it('Google: authorization URL with PKCE S256, state and nonce; the code exchange sends the verifier', async () => {
    const posts: string[] = [];
    const g = new GoogleOidcHttpClient({
      clientId: 'client-fixture.apps.googleusercontent.com',
      clientSecret: 'secret-fixture-value',
      logger: createLogger({ sink: () => undefined }),
      keySet: async () => {
        throw new Error('unused');
      },
      fetchImpl: (async (_u: string, init: RequestInit) => {
        posts.push(String(init.body));
        return new Response(JSON.stringify({ id_token: 'a.b.c' }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const u = new URL(
      g.authorizationUrl({
        state: 'st',
        nonce: 'nn',
        codeChallenge: 'cc',
        redirectUri: 'https://cuenta.example.bo/cuenta/google/callback',
      }),
    );
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      response_type: 'code',
      scope: 'openid email',
      state: 'st',
      nonce: 'nn',
      code_challenge: 'cc',
      code_challenge_method: 'S256',
    });
    expect(
      await g.exchangeCode({
        code: 'c1',
        codeVerifier: 'v1',
        redirectUri: 'https://cuenta.example.bo/cuenta/google/callback',
      }),
    ).toBe('a.b.c');
    expect(new URLSearchParams(posts[0]).get('code_verifier')).toBe('v1');
  });
});

describe('MCP surface for customer accounts', () => {
  it('customer tools are held by web_attention only, and take no customer id', () => {
    for (const t of [
      'get_customer_account',
      'list_subscriptions',
      'request_renewal_quote',
      'request_account_change',
    ]) {
      expect(AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes(t)).sort()).toEqual(['web_attention']);
      expect(Object.keys(TOOLS_BY_NAME.get(t)!.input.shape)).not.toContain('customer_id');
    }
  });
});
