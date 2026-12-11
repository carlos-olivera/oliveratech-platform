import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { ipRateKey } from '../../src/application/customer-auth-service.js';
import { emailHash, otpCodeHash, sessionTokenHash } from '../../src/domain/accounts.js';
import type { GoogleOidcClient, OidcAuthorizationRequest } from '../../src/ports/accounts.js';
import { createHarness, paidCustomer, TEST_AUTH_PEPPER, type Harness } from '../helpers/harness.js';

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
const IP = '192.0.2.10';
/** Sign-in code e-mails only (the paid order also e-mails its payment confirmation to the contact). */
const otpMails = (h: Harness) => h.email.sent.filter((m) => m.tag === 'auth_otp');
const codeFrom = (h: Harness, i = -1) =>
  /código de acceso es (\d{6})/.exec(otpMails(h).at(i)?.text ?? '')?.[1] ?? '';

async function login(h: Harness, email = 'cliente@example.com') {
  await h.services.customerAuth.requestOtp({ email, ip: IP });
  await h.services.customerAuth.flush();
  const r = await h.services.customerAuth.verifyOtp({ email, code: codeFrom(h), ip: IP });
  if (!r.ok) throw new Error(`login failed: ${r.reason}`);
  return r;
}

describe('e-mail one-time codes', () => {
  it('sends a 6-digit code only to a contact of an existing customer; stores only its HMAC', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    const r = await h.services.customerAuth.requestOtp({ email: ' Cliente@Example.com ', ip: IP });
    await h.services.customerAuth.flush();
    expect(r.status).toBe('sent_if_registered');
    expect(otpMails(h)).toHaveLength(1);
    expect(otpMails(h)[0]).toMatchObject({ to: 'cliente@example.com', from: 'auth', tag: 'auth_otp' });
    const code = codeFrom(h);
    expect(code).toMatch(/^\d{6}$/);
    const ch = (
      h.memory!.snapshot().otpChallenges as Array<{ id: string; codeHash: string; emailHash: string }>
    )[0]!;
    expect(ch.codeHash).toBe(otpCodeHash(TEST_AUTH_PEPPER, ch.id, code));
    expect(ch.emailHash).toBe(emailHash(TEST_AUTH_PEPPER, 'cliente@example.com'));
    const stored = JSON.stringify(h.memory!.snapshot());
    expect(stored).not.toContain(`"${code}"`);
  });

  it('answers generically for unknown e-mails (no account oracle) and sends nothing', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    const known = await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    const unknown = await h.services.customerAuth.requestOtp({ email: 'nadie@example.com', ip: IP });
    await h.services.customerAuth.flush();
    expect(unknown).toEqual(known);
    expect(otpMails(h).map((m) => m.to)).toEqual(['cliente@example.com']);
    const bad = await h.services.customerAuth.verifyOtp({
      email: 'nadie@example.com',
      code: '123456',
      ip: IP,
    });
    expect(bad).toEqual({ ok: false, reason: 'invalid' });
  });

  it('verifies once, marks the contact verified, and refuses reuse', async () => {
    const h = await createHarness();
    const c = await paidCustomer(h);
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    await h.services.customerAuth.flush();
    const code = codeFrom(h);
    const ok = await h.services.customerAuth.verifyOtp({ email: 'cliente@example.com', code, ip: IP });
    expect(ok).toMatchObject({ ok: true, customerId: c.customer.id });
    expect((await h.repos.contacts.listForCustomer(c.customer.id))[0]!.verifiedAt).not.toBeNull();
    expect(await h.services.customerAuth.verifyOtp({ email: 'cliente@example.com', code, ip: IP })).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('expires after the TTL', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    await h.services.customerAuth.flush();
    h.clock.advanceMs(10 * 60_000 + 1);
    const r = await h.services.customerAuth.verifyOtp({
      email: 'cliente@example.com',
      code: codeFrom(h),
      ip: IP,
    });
    expect(r.ok).toBe(false);
  });

  it('allows at most 5 attempts per challenge (the right code fails after that)', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    await h.services.customerAuth.flush();
    const code = codeFrom(h);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++)
      expect(
        (await h.services.customerAuth.verifyOtp({ email: 'cliente@example.com', code: wrong, ip: IP })).ok,
      ).toBe(false);
    expect((await h.services.customerAuth.verifyOtp({ email: 'cliente@example.com', code, ip: IP })).ok).toBe(
      false,
    );
  });

  it('a new challenge invalidates the previous code', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    await h.services.customerAuth.flush();
    const first = codeFrom(h);
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    await h.services.customerAuth.flush();
    const second = codeFrom(h);
    if (first !== second)
      expect(
        (await h.services.customerAuth.verifyOtp({ email: 'cliente@example.com', code: first, ip: IP })).ok,
      ).toBe(false);
    expect(
      (await h.services.customerAuth.verifyOtp({ email: 'cliente@example.com', code: second, ip: IP })).ok,
    ).toBe(true);
  });

  it('rate limits per e-mail (3 per 15 min, 10 per day) silently, and per IP openly', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    for (let i = 0; i < 5; i++)
      await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: `198.51.100.${i}` });
    await h.services.customerAuth.flush();
    expect(otpMails(h)).toHaveLength(3);
    for (let d = 0; d < 4; d++) {
      h.clock.advanceMs(16 * 60_000);
      for (let i = 0; i < 3; i++)
        await h.services.customerAuth.requestOtp({
          email: 'cliente@example.com',
          ip: `198.51.101.${d * 3 + i}`,
        });
    }
    await h.services.customerAuth.flush();
    expect(otpMails(h)).toHaveLength(10);

    const g = await createHarness({ accounts: { otp: { perIp15m: 2 } } });
    await paidCustomer(g);
    const res = [];
    for (let i = 0; i < 3; i++)
      res.push((await g.services.customerAuth.requestOtp({ email: `x${i}@example.com`, ip: IP })).status);
    expect(res).toEqual(['sent_if_registered', 'sent_if_registered', 'rate_limited']);
  });

  it('erased or closed customers cannot sign in; login is off when direct OTP send is disabled', async () => {
    const h = await createHarness();
    const c = await paidCustomer(h);
    await h.repos.customers.update(c.customer.id, { status: 'closed' });
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    await h.services.customerAuth.flush();
    expect(otpMails(h)).toHaveLength(0);
    const off = await createHarness({ accounts: { otp: { directSend: false } } });
    expect(off.services.customerAuth.emailLoginAvailable).toBe(false);
    expect(await off.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP })).toEqual({
      status: 'disabled',
    });
  });
});

describe('sessions', () => {
  it('stores only the token hash; idle and absolute expiry; rotation and logout revoke', async () => {
    const h = await createHarness({ accounts: { session: { idleMinutes: 30, absoluteHours: 12 } } });
    await paidCustomer(h);
    const a = await login(h);
    expect(JSON.stringify(h.memory!.snapshot().sessions)).not.toContain(a.token);
    expect((h.memory!.snapshot().sessions as Array<{ tokenHash: string }>)[0]!.tokenHash).toBe(
      sessionTokenHash(a.token),
    );
    expect(await h.services.customerAuth.authenticate(a.token)).not.toBeNull();
    // Idle timeout.
    h.clock.advanceMs(31 * 60_000);
    expect(await h.services.customerAuth.authenticate(a.token)).toBeNull();
    // Absolute timeout even with activity.
    const b = await login(h);
    for (let i = 0; i < 24; i++) {
      h.clock.advanceMs(29 * 60_000);
      expect(await h.services.customerAuth.authenticate(b.token)).not.toBeNull();
    }
    h.clock.advanceMs(29 * 60_000);
    expect(await h.services.customerAuth.authenticate(b.token)).toBeNull();
    // Rotation on login: the previous token stops working.
    const c1 = await login(h);
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    await h.services.customerAuth.flush();
    const c2 = await h.services.customerAuth.verifyOtp({
      email: 'cliente@example.com',
      code: codeFrom(h),
      ip: IP,
      previousToken: c1.token,
    });
    expect(c2.ok).toBe(true);
    expect(await h.services.customerAuth.authenticate(c1.token)).toBeNull();
    if (c2.ok) {
      await h.services.customerAuth.logout(c2.token);
      expect(await h.services.customerAuth.authenticate(c2.token)).toBeNull();
    }
  });

  it('a removed contact loses its session immediately', async () => {
    const h = await createHarness();
    const c = await paidCustomer(h);
    const a = await login(h);
    const contact = (await h.repos.contacts.listForCustomer(c.customer.id))[0]!;
    await h.services.accounts.removeContact(contact.id, 'board:test');
    expect(await h.services.customerAuth.authenticate(a.token)).toBeNull();
  });

  it('switches only between customers of the same verified e-mail', async () => {
    const h = await createHarness();
    const a = await paidCustomer(h, { handle: 'cliente@example.com' });
    const b = await paidCustomer(h, {
      handle: '+00 000 0001',
      channel: 'whatsapp',
      domain: 'other-customer.test',
    });
    await h.services.accounts.addContact(
      b.customer.id,
      'email',
      'cliente@example.com',
      'billing',
      'board:test',
    );
    const other = await paidCustomer(h, { handle: 'otra@example.com', domain: 'other-customer.test' });
    const s = await login(h);
    const p = (await h.services.customerAuth.authenticate(s.token))!;
    expect(p.customer.id).toBe(a.customer.id);
    expect((await h.services.customerAuth.accountsFor(p)).map((x) => x.customer.id)).toEqual([
      a.customer.id,
      b.customer.id,
    ]);
    const t2 = await h.services.customerAuth.switchAccount(p, b.customer.id, s.token);
    expect((await h.services.customerAuth.authenticate(t2))!.customer.id).toBe(b.customer.id);
    expect(await h.services.customerAuth.authenticate(s.token)).toBeNull();
    const p2 = (await h.services.customerAuth.authenticate(t2))!;
    await expect(h.services.customerAuth.switchAccount(p2, other.customer.id, t2)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('CSRF tokens are bound to the session and compared in constant time', async () => {
    const h = await createHarness();
    const t = h.services.customerAuth.csrfFor('session:ses_1');
    expect(h.services.customerAuth.checkCsrf('session:ses_1', t)).toBe(true);
    expect(h.services.customerAuth.checkCsrf('session:ses_2', t)).toBe(false);
    expect(h.services.customerAuth.checkCsrf('session:ses_1', `${t}x`)).toBe(false);
    expect(h.services.customerAuth.checkCsrf('session:ses_1', null)).toBe(false);
  });
});

describe('Google sign-in (OIDC + PKCE, local JWKS)', () => {
  const CLIENT_ID = 'client-fixture.apps.googleusercontent.com';

  async function setup() {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    const other = await generateKeyPair('RS256');
    let next: string | null = null;
    const requests: OidcAuthorizationRequest[] = [];
    const client: GoogleOidcClient = {
      clientId: CLIENT_ID,
      keySet: createLocalJWKSet({ keys: [jwk] }),
      authorizationUrl: (r) => {
        requests.push(r);
        return `https://accounts.google.com/o/oauth2/v2/auth?state=${r.state}`;
      },
      exchangeCode: async () => next,
    };
    const h = await createHarness({
      accounts: {
        google: { enabled: true, client, redirectUrl: 'https://cuenta.example.bo/cuenta/google/callback' },
      },
    });
    const sign = (
      claims: Record<string, unknown>,
      o: { key?: SigningKey; iss?: string; aud?: string } = {},
    ) =>
      new SignJWT({ email_verified: true, ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(o.iss ?? 'https://accounts.google.com')
        .setAudience(o.aud ?? CLIENT_ID)
        .setSubject('google-sub-fixture')
        .setIssuedAt(Math.floor(h.clock.now().getTime() / 1000))
        .setExpirationTime(Math.floor(h.clock.now().getTime() / 1000) + 600)
        .sign(o.key ?? privateKey);
    const attempt = async (
      claims: (nonce: string) => Record<string, unknown>,
      o: { key?: SigningKey; iss?: string; aud?: string; state?: string; cookie?: string } = {},
    ) => {
      const start = h.services.customerAuth.googleStart();
      const req = requests.at(-1)!;
      expect(start.redirectUrl).toContain(req.state);
      expect(req.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
      next = await sign(claims(req.nonce), o);
      return h.services.customerAuth.googleCallback({
        code: 'code-fixture',
        state: o.state ?? req.state,
        cookie: o.cookie ?? start.cookieValue,
        previousToken: null,
      });
    };
    return { h, attempt, otherKey: other.privateKey };
  }

  async function activeCustomer(h: Harness) {
    const c = await paidCustomer(h);
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: c.orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    return c;
  }

  it('only a verified contact e-mail signs in; the hosted domain alone never does (no read-only access)', async () => {
    const { h, attempt } = await setup();
    const c = await activeCustomer(h);
    // Any other user of the customer's Workspace: not entitled (owner decision, 6 Dec 2026).
    const byHd = await attempt((nonce) => ({
      email: 'someone@example-customer.test',
      hd: 'example-customer.test',
      nonce,
    }));
    expect(byHd).toEqual({ ok: false, reason: 'invalid' });
    expect(
      h.memory!.auditRecords.some(
        (a) => a.tool === 'account:login_google_failed' && a.errorCode === 'not_entitled',
      ),
    ).toBe(true);
    // A verified contact whose address Google is not authoritative for (not gmail.com, not the token's hd):
    // refused even after an OTP verified it (M2).
    await login(h);
    expect((await attempt((nonce) => ({ email: 'cliente@example.com', nonce }))).ok).toBe(false);
    // The admin e-mail confirmed at purchase is verified: under its own hd it is a full session bound to it.
    const admin = (await h.repos.contacts.listForCustomer(c.customer.id)).find(
      (x) => x.value === 'admin@example-customer.test',
    )!;
    expect(admin.verifiedAt).not.toBeNull();
    const full = await attempt((nonce) => ({ email: admin.value, hd: 'example-customer.test', nonce }));
    expect(full.ok).toBe(true);
    if (full.ok) {
      const p = (await h.services.customerAuth.authenticate(full.token))!;
      expect(p.contact.id).toBe(admin.id);
      expect(p).not.toHaveProperty('readOnly');
      expect(p.session.contactId).toBe(admin.id);
    }
    // A Workspace contact added by the board but never verified: refused, until verified.
    const added = await h.services.accounts.addContact(
      c.customer.id,
      'email',
      'billing@example-customer.test',
      'billing',
      'board:t',
    );
    const unverified = await attempt((nonce) => ({
      email: 'billing@example-customer.test',
      hd: 'example-customer.test',
      nonce,
    }));
    expect(unverified.ok).toBe(false);
    await h.repos.contacts.markVerified(added.contactId, h.clock.now());
    expect(
      (
        await attempt((nonce) => ({
          email: 'billing@example-customer.test',
          hd: 'example-customer.test',
          nonce,
        }))
      ).ok,
    ).toBe(true);
    // gmail.com addresses are authoritative.
    await h.services.accounts.addContact(
      c.customer.id,
      'email',
      'fixture-not-real-0000@gmail.com',
      'billing',
      'board:t',
    );
    const g = (await h.repos.contacts.listForCustomer(c.customer.id)).find(
      (x) => x.value === 'fixture-not-real-0000@gmail.com',
    )!;
    await h.repos.contacts.markVerified(g.id, h.clock.now());
    expect((await attempt((nonce) => ({ email: g.value, nonce }))).ok).toBe(true);
  });

  it('refuses wrong audience, issuer, key, nonce, state, unverified e-mail, foreign or inactive hd', async () => {
    const { h, attempt, otherKey } = await setup();
    await activeCustomer(h);
    // The admin e-mail confirmed at purchase (verified) under its own Workspace domain.
    const good = (nonce: string) => ({
      email: 'admin@example-customer.test',
      hd: 'example-customer.test',
      nonce,
    });
    expect((await attempt(good, { aud: 'another-client' })).ok).toBe(false);
    expect((await attempt(good, { iss: 'https://evil.example' })).ok).toBe(false);
    expect((await attempt(good, { key: otherKey })).ok).toBe(false);
    expect(
      (
        await attempt(() => ({
          email: 'admin@example-customer.test',
          hd: 'example-customer.test',
          nonce: 'other',
        }))
      ).ok,
    ).toBe(false);
    expect((await attempt(good, { state: 'tampered-state' })).ok).toBe(false);
    expect((await attempt(good, { cookie: 'eyJ4IjoxfQ.bad' })).ok).toBe(false);
    expect((await attempt((n) => ({ ...good(n), email_verified: false }))).ok).toBe(false);
    expect((await attempt((n) => ({ ...good(n), hd: 'other-customer.test' }))).ok).toBe(false);
    expect((await attempt((n) => ({ email: 'x@gmail.example', nonce: n }))).ok).toBe(false);
    expect((await attempt(good)).ok).toBe(true);
  });

  it('a pending (not provisioned) subscription is not enough; the state cookie expires', async () => {
    const { h, attempt } = await setup();
    const c = await paidCustomer(h); // pending only
    await h.services.accounts.addContact(
      c.customer.id,
      'email',
      'x@example-customer.test',
      'admin',
      'board:t',
    );
    const x = (await h.repos.contacts.listForCustomer(c.customer.id)).find(
      (k) => k.value === 'x@example-customer.test',
    )!;
    await h.repos.contacts.markVerified(x.id, h.clock.now());
    expect(
      (await attempt((nonce) => ({ email: 'x@example-customer.test', hd: 'example-customer.test', nonce })))
        .ok,
    ).toBe(false);
    const start = h.services.customerAuth.googleStart();
    h.clock.advanceMs(11 * 60_000);
    const r = await h.services.customerAuth.googleCallback({
      code: 'c',
      state: new URL(start.redirectUrl).searchParams.get('state'),
      cookie: start.cookieValue,
      previousToken: null,
    });
    expect(r.ok).toBe(false);
  });
});

describe('audit: auth and account events without codes, tokens or PII', () => {
  it('records otp_requested / otp_failed / otp_verified / logout with pseudonymous actors only', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: IP });
    await h.services.customerAuth.flush();
    const code = codeFrom(h);
    await h.services.customerAuth.verifyOtp({
      email: 'cliente@example.com',
      code: code === '999999' ? '000000' : '999999',
      ip: IP,
    });
    const s = await h.services.customerAuth.verifyOtp({ email: 'cliente@example.com', code, ip: IP });
    if (s.ok) await h.services.customerAuth.logout(s.token);
    const audit = h.memory!.auditRecords.filter((a) => a.tool.startsWith('account:'));
    expect(audit.map((a) => [a.tool, a.outcome])).toEqual(
      expect.arrayContaining([
        ['account:otp_requested', 'ok'],
        ['account:otp_failed', 'denied'],
        ['account:otp_verified', 'ok'],
        ['account:logout', 'ok'],
      ]),
    );
    const all = JSON.stringify(h.memory!.auditRecords) + h.logLines.join('\n');
    expect(all).not.toContain('cliente@example.com');
    expect(all).not.toContain(code);
    expect(all).not.toContain(IP);
    if (s.ok) expect(all).not.toContain(s.token);
  });
});

describe('security review regressions (sign-in)', () => {
  it('M4: wrong codes are capped per e-mail per day across challenges; IPv6 is limited per /64', async () => {
    const h = await createHarness({
      accounts: { otp: { perEmail15m: 20, perEmailDay: 20, perIp15m: 1000, perIpDay: 1000 } },
    });
    await paidCustomer(h);
    for (let round = 0; round < 4; round++) {
      await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: `192.0.2.${round}` });
      await h.services.customerAuth.flush();
      const wrong = codeFrom(h) === '000000' ? '111111' : '000000';
      for (let i = 0; i < 5; i++)
        await h.services.customerAuth.verifyOtp({
          email: 'cliente@example.com',
          code: wrong,
          ip: `198.51.100.${round * 5 + i}`,
        });
    }
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: '192.0.2.50' });
    await h.services.customerAuth.flush();
    const r = await h.services.customerAuth.verifyOtp({
      email: 'cliente@example.com',
      code: codeFrom(h),
      ip: '192.0.2.51',
    });
    expect(r).toEqual({ ok: false, reason: 'invalid' });
    expect(ipRateKey('2001:db8:1:2:aaaa::1')).toBe(ipRateKey('2001:db8:1:2:bbbb::9'));
    expect(ipRateKey('2001:db8:1:3::1')).not.toBe(ipRateKey('2001:db8:1:2::1'));
    expect(ipRateKey('::ffff:192.0.2.7')).toBe('192.0.2.7');
  });
});
