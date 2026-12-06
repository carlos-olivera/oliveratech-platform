import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { jwtVerify } from 'jose';
import {
  anonActor,
  csrfToken,
  type Customer,
  type CustomerContact,
  customerActor,
  type CustomerSession,
  emailHash,
  ipHash,
  normalizeEmail,
  OTP_CODE_RE,
  otpCodeHash,
  safeEqual,
  SESSION_TOKEN_RE,
  type SessionMethod,
  sessionTokenHash,
} from '../domain/accounts.js';
import { DomainError } from '../domain/errors.js';
import { WindowLimiter } from '../domain/rate-limit.js';
import { auditAccount } from './account-audit.js';
import { accountsOf, type AppContext } from './context.js';

const MIN_15 = 15 * 60_000;
const DAY = 86_400_000;
/** Session `last_seen_at` is written at most this often (idle timeout precision). */
const TOUCH_EVERY_MS = 60_000;
/** Lifetime of the signed Google state cookie. */
export const OIDC_COOKIE_TTL_MS = 10 * 60_000;
/** Generic answers: the same text whether or not the e-mail belongs to a customer (no oracle). */
export const OTP_SENT_MESSAGE_ES = 'Si el correo está registrado, te enviamos un código de acceso.';
export const OTP_INVALID_MESSAGE_ES = 'El código no es válido o ya venció. Pide uno nuevo si hace falta.';
/** Allowed ID-token issuers for Google. */
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export interface PortalPrincipal {
  session: CustomerSession;
  customer: Customer;
  /** The authenticated contact; null for a Google sign-in matched by hosted domain. */
  contact: CustomerContact | null;
  /**
   * Hosted-domain (Google `hd`) sessions are read-only: any user of the customer's Workspace can see the
   * account (contacts masked) but cannot renew, pay, request changes or open the assistant.
   */
  readOnly: boolean;
}

/** Wrong codes per e-mail per rolling day, across all its challenges (database-wide brake). */
export const OTP_FAILURES_PER_EMAIL_DAY = 15;

/** Rate-limit key of an address: IPv6 by /64 (a single host usually owns the whole prefix). */
export function ipRateKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4mapped) return v4mapped[1] as string;
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${full
    .slice(0, 4)
    .map((x) => x.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

export type OtpRequestResult = {
  status: 'sent_if_registered' | 'invalid_email' | 'rate_limited' | 'disabled';
};
export type LoginResult = { ok: true; token: string; customerId: string } | { ok: false; reason: string };

const newToken = () => randomBytes(32).toString('base64url');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/**
 * Passwordless authentication for "Mi cuenta": e-mail one-time codes (sent directly, the single
 * documented exception to "outbound needs approval"), optional Google sign-in (OIDC + PKCE), and
 * server-side sessions (only sha256 of the cookie token stored; absolute and idle expiry).
 *
 * Codes go only to a contact e-mail of an existing customer; there is no self-signup. Every answer to
 * the outside is generic (no account-existence oracle). Codes, tokens, e-mails and IPs are never logged
 * or audited (pseudonymous actors only).
 */
export class CustomerAuthService {
  private readonly ip15m: WindowLimiter;
  private readonly ipDay: WindowLimiter;
  private readonly verifyIp15m: WindowLimiter;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly ctx: AppContext) {
    const o = accountsOf(ctx).otp;
    this.ip15m = new WindowLimiter(o.perIp15m, MIN_15, ctx.clock);
    this.ipDay = new WindowLimiter(o.perIpDay, DAY, ctx.clock);
    // Wrong codes per IP: generous for typos, low enough to stop spraying across many e-mails.
    this.verifyIp15m = new WindowLimiter(o.perIp15m * 3, MIN_15, ctx.clock);
  }

  private get settings() {
    return accountsOf(this.ctx);
  }

  private get pepper(): string {
    const p = this.settings.pepper;
    if (!p) throw new DomainError('not_implemented', 'Customer portal is not configured');
    return p;
  }

  /** Whether e-mail sign-in can work: portal on, pepper set, direct OTP send allowed, e-mail configured. */
  get emailLoginAvailable(): boolean {
    const s = this.settings;
    return s.portalEnabled && !!s.pepper && s.otp.directSend && s.email.configured;
  }

  get googleAvailable(): boolean {
    const s = this.settings;
    return s.portalEnabled && !!s.pepper && s.google.enabled && !!s.google.client && !!s.google.redirectUrl;
  }

  /** Waits for in-flight OTP e-mails (tests and graceful shutdown). */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  private ipKey(ip: string | null): string {
    return ip ? ipHash(this.pepper, ipRateKey(ip)) : 'unknown';
  }

  // ---------------------------------------------------------------- e-mail one-time codes

  async requestOtp(input: { email: string; ip: string | null }): Promise<OtpRequestResult> {
    if (!this.emailLoginAvailable) return { status: 'disabled' };
    const email = normalizeEmail(input.email);
    if (!email) return { status: 'invalid_email' };
    const { repos, clock, ids } = this.ctx;
    const o = this.settings.otp;
    const pepper = this.pepper;
    const eh = emailHash(pepper, email);
    const actor = anonActor(eh);
    const ipk = this.ipKey(input.ip);
    // Per-IP limits apply to every request (known or not), so they reveal nothing about the e-mail.
    if (!this.ip15m.peek(ipk) || !this.ipDay.peek(ipk)) {
      await auditAccount(this.ctx, {
        event: 'otp_requested',
        outcome: 'rate_limited',
        actor,
        role: 'customer',
        errorCode: 'ip',
      });
      return { status: 'rate_limited' };
    }
    this.ip15m.take(ipk);
    this.ipDay.take(ipk);

    const contacts = await this.usableContacts(email);
    if (contacts.length === 0) {
      await auditAccount(this.ctx, {
        event: 'otp_requested',
        outcome: 'denied',
        actor,
        role: 'customer',
        errorCode: 'no_account',
      });
      return { status: 'sent_if_registered' };
    }
    const now = clock.now();
    // Per-e-mail limits only ever count for known e-mails: answer generically (no oracle).
    if (
      (await repos.otp.countCreatedSince(eh, new Date(now.getTime() - MIN_15))) >= o.perEmail15m ||
      (await repos.otp.countCreatedSince(eh, new Date(now.getTime() - DAY))) >= o.perEmailDay
    ) {
      await auditAccount(this.ctx, {
        event: 'otp_requested',
        outcome: 'rate_limited',
        actor,
        role: 'customer',
        errorCode: 'email',
      });
      return { status: 'sent_if_registered' };
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const id = ids.next('otp');
    try {
      await this.ctx.tx.run(async (tx) => {
        // A new challenge invalidates earlier ones (DB: at most one open challenge per e-mail).
        await tx.otp.invalidateOpen(eh, now);
        await tx.otp.insert({
          id,
          emailHash: eh,
          codeHash: otpCodeHash(pepper, id, code),
          ipHash: input.ip ? ipHash(pepper, input.ip) : null,
          createdAt: now,
          expiresAt: new Date(now.getTime() + o.ttlMinutes * 60_000),
          attempts: 0,
          maxAttempts: o.maxAttempts,
          consumedAt: null,
          invalidatedAt: null,
        });
      });
    } catch (e) {
      if (e instanceof DomainError && e.code === 'conflict') return { status: 'sent_if_registered' };
      throw e;
    }
    // Not awaited: the answer time must not depend on the provider (and so on whether the e-mail exists).
    const send = this.settings.email
      .send({
        to: email,
        from: 'auth',
        tag: 'auth_otp',
        subject: 'Tu código para Mi cuenta',
        text:
          `Tu código de acceso es ${code}. Vence en ${o.ttlMinutes} minutos.\n\n` +
          'Si no lo pediste, ignora este correo: nadie puede entrar sin el código.\n' +
          'Nunca te pediremos este código por teléfono, WhatsApp ni chat.',
      })
      .then((r) => {
        if (!r.ok) this.ctx.logger.warn('otp e-mail not sent', { reason: r.reason });
      })
      .catch((err: unknown) => this.ctx.logger.error('otp e-mail failed', { err }))
      .finally(() => this.pending.delete(send));
    this.pending.add(send);
    await auditAccount(this.ctx, { event: 'otp_requested', outcome: 'ok', actor, role: 'customer' });
    return { status: 'sent_if_registered' };
  }

  async verifyOtp(input: {
    email: string;
    code: string;
    ip: string | null;
    previousToken?: string | null;
  }): Promise<LoginResult> {
    if (!this.emailLoginAvailable) return { ok: false, reason: 'disabled' };
    const email = normalizeEmail(input.email);
    const code = input.code.trim();
    if (!email || !OTP_CODE_RE.test(code)) return { ok: false, reason: 'invalid' };
    const pepper = this.pepper;
    const eh = emailHash(pepper, email);
    const actor = anonActor(eh);
    const ipk = this.ipKey(input.ip);
    if (!this.verifyIp15m.peek(ipk)) {
      await auditAccount(this.ctx, { event: 'otp_failed', outcome: 'rate_limited', actor, role: 'customer' });
      return { ok: false, reason: 'rate_limited' };
    }
    const fail = async (why: string): Promise<LoginResult> => {
      this.verifyIp15m.take(ipk);
      await auditAccount(this.ctx, {
        event: 'otp_failed',
        outcome: 'denied',
        actor,
        role: 'customer',
        errorCode: why,
      });
      return { ok: false, reason: 'invalid' };
    };
    const { repos, clock } = this.ctx;
    const challenge = await repos.otp.findOpen(eh);
    if (!challenge) return fail('no_open_challenge');
    // Brake across challenges: too many wrong codes for this e-mail today → no more checks (generic answer).
    const dayAgo = new Date(clock.now().getTime() - DAY);
    if ((await repos.otp.sumAttemptsSince(eh, dayAgo)) >= OTP_FAILURES_PER_EMAIL_DAY) {
      await repos.otp.invalidateOpen(eh, clock.now());
      this.ctx.logger.warn('otp verification locked for an e-mail (too many wrong codes today)');
      return fail('email_locked');
    }
    // Counts the attempt atomically before comparing: concurrent guesses cannot exceed the limit.
    const counted = await repos.otp.registerAttempt(challenge.id, clock.now());
    if (!counted) return fail('expired_or_exhausted');
    if (!safeEqual(otpCodeHash(pepper, challenge.id, code), counted.codeHash)) {
      if (counted.attempts >= counted.maxAttempts) await repos.otp.invalidateOpen(eh, clock.now());
      return fail('wrong_code');
    }
    // Single use: only one concurrent verification can consume it.
    if (!(await repos.otp.consume(challenge.id, clock.now()))) return fail('already_used');
    const contacts = await this.usableContacts(email);
    const contact = contacts[0];
    if (!contact) return fail('no_account');
    const now = clock.now();
    // The person proved control of the mailbox: every active contact with this address is verified.
    for (const c of contacts) if (!c.verifiedAt) await repos.contacts.markVerified(c.id, now);
    const token = await this.startSession({
      customerId: contact.customerId,
      contactId: contact.id,
      method: 'email_otp',
      googleHd: null,
      previousToken: input.previousToken ?? null,
    });
    await auditAccount(this.ctx, {
      event: 'otp_verified',
      outcome: 'ok',
      actor: customerActor(contact.customerId),
      role: 'customer',
    });
    return { ok: true, token, customerId: contact.customerId };
  }

  /** Active e-mail contacts of usable customers (not erased/closed), oldest first. */
  private async usableContacts(email: string): Promise<CustomerContact[]> {
    const out: CustomerContact[] = [];
    for (const c of await this.ctx.repos.contacts.findActiveByValue('email', email)) {
      const customer = await this.ctx.repos.customers.get(c.customerId);
      if (customer && !customer.erasedAt && customer.status !== 'closed') out.push(c);
    }
    return out;
  }

  // ---------------------------------------------------------------- sessions

  /** New session (rotation: a previous session presented by the browser is revoked). Returns the token. */
  private async startSession(s: {
    customerId: string;
    contactId: string | null;
    method: SessionMethod;
    googleHd: string | null;
    previousToken: string | null;
  }): Promise<string> {
    const { repos, clock, ids } = this.ctx;
    const now = clock.now();
    if (s.previousToken && SESSION_TOKEN_RE.test(s.previousToken)) {
      const prev = await repos.sessions.getByTokenHash(sessionTokenHash(s.previousToken));
      if (prev && !prev.revokedAt) await repos.sessions.revoke(prev.id, now, 'rotated');
    }
    const token = newToken();
    await repos.sessions.insert({
      id: ids.next('ses'),
      tokenHash: sessionTokenHash(token),
      customerId: s.customerId,
      contactId: s.contactId,
      method: s.method,
      googleHd: s.googleHd,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + this.settings.session.absoluteHours * 3_600_000),
      revokedAt: null,
      revokedReason: null,
    });
    return token;
  }

  /**
   * Validates the session cookie on every request: absolute and idle expiry, revocation, and that the
   * principal is still entitled (contact not removed, customer not closed/erased, Google domain still
   * a subscription of the customer). Anything else revokes the session.
   */
  async authenticate(token: string | null): Promise<PortalPrincipal | null> {
    if (!this.settings.portalEnabled || !this.settings.pepper) return null;
    if (!token || !SESSION_TOKEN_RE.test(token)) return null;
    const { repos, clock } = this.ctx;
    const session = await repos.sessions.getByTokenHash(sessionTokenHash(token));
    if (!session || session.revokedAt) return null;
    const now = clock.now();
    const end = async (reason: string) => {
      await repos.sessions.revoke(session.id, now, reason);
      await auditAccount(this.ctx, {
        event: 'session_revoked',
        outcome: 'ok',
        actor: customerActor(session.customerId),
        role: 'system',
        errorCode: reason,
      });
      return null;
    };
    if (now.getTime() >= session.expiresAt.getTime()) return end('expired');
    if (now.getTime() - session.lastSeenAt.getTime() > this.settings.session.idleMinutes * 60_000)
      return end('idle');
    const customer = await repos.customers.get(session.customerId);
    if (!customer || customer.erasedAt || customer.status === 'closed') return end('customer_unavailable');
    let contact: CustomerContact | null = null;
    if (session.contactId) {
      contact = await repos.contacts.get(session.contactId);
      if (!contact || contact.removedAt || contact.customerId !== customer.id) return end('contact_removed');
    } else if (!session.googleHd || !(await this.hasActiveDomain(customer.id, session.googleHd))) {
      return end('domain_no_longer_valid');
    }
    if (now.getTime() - session.lastSeenAt.getTime() > TOUCH_EVERY_MS)
      await repos.sessions.touch(session.id, now);
    return { session, customer, contact, readOnly: contact === null };
  }

  async logout(token: string | null): Promise<void> {
    if (!token || !SESSION_TOKEN_RE.test(token)) return;
    const s = await this.ctx.repos.sessions.getByTokenHash(sessionTokenHash(token));
    if (!s || s.revokedAt) return;
    await this.ctx.repos.sessions.revoke(s.id, this.ctx.clock.now(), 'logout');
    await auditAccount(this.ctx, {
      event: 'logout',
      outcome: 'ok',
      actor: customerActor(s.customerId),
      role: 'customer',
    });
  }

  /** Other customers the signed-in e-mail is a contact of (account switcher). */
  async accountsFor(p: PortalPrincipal): Promise<Array<{ customer: Customer; contactId: string }>> {
    if (!p.contact || p.contact.kind !== 'email')
      return [{ customer: p.customer, contactId: p.contact?.id ?? '' }];
    const out: Array<{ customer: Customer; contactId: string }> = [];
    for (const c of await this.usableContacts(p.contact.value)) {
      const customer = await this.ctx.repos.customers.get(c.customerId);
      if (customer && !out.some((o) => o.customer.id === customer.id))
        out.push({ customer, contactId: c.id });
    }
    return out;
  }

  /** Switches to another customer of the same verified e-mail (new session, the old one revoked). */
  async switchAccount(p: PortalPrincipal, customerId: string, currentToken: string): Promise<string> {
    const target = (await this.accountsFor(p)).find((a) => a.customer.id === customerId);
    if (!target || !p.contact) throw new DomainError('not_found', 'Account not found');
    // A Google session keeps Google's own conditions: verified contact of a customer with an active subscription.
    if (p.session.method === 'google') {
      const c = await this.ctx.repos.contacts.get(target.contactId);
      if (!c?.verifiedAt || !(await this.hasActiveSubscription(target.customer.id)))
        throw new DomainError('not_found', 'Account not found');
    }
    const token = await this.startSession({
      customerId: target.customer.id,
      contactId: target.contactId,
      method: p.session.method,
      googleHd: null,
      previousToken: currentToken,
    });
    await auditAccount(this.ctx, {
      event: 'account_switched',
      outcome: 'ok',
      actor: customerActor(target.customer.id),
      role: 'customer',
    });
    return token;
  }

  // ---------------------------------------------------------------- CSRF

  private key(purpose: string): string {
    return createHmac('sha256', this.pepper).update(`key:${purpose}`, 'utf8').digest('hex');
  }

  /** Synchronizer token for forms: bound to the session id (or the pre-login nonce cookie). */
  csrfFor(binding: string): string {
    return csrfToken(this.key('csrf'), binding);
  }

  checkCsrf(binding: string, token: string | null | undefined): boolean {
    if (!token || token.length > 100) return false;
    return safeEqual(this.csrfFor(binding), token);
  }

  // ---------------------------------------------------------------- Google sign-in (OIDC + PKCE)

  /** Authorization redirect and the signed, short-lived state cookie value (state, nonce, PKCE verifier). */
  googleStart(): { redirectUrl: string; cookieValue: string } {
    const g = this.settings.google;
    if (!this.googleAvailable || !g.client || !g.redirectUrl)
      throw new DomainError('not_implemented', 'Google sign-in is not enabled');
    const state = newToken();
    const nonce = newToken();
    const verifier = newToken();
    const payload = b64(
      JSON.stringify({
        s: state,
        n: nonce,
        v: verifier,
        e: this.ctx.clock.now().getTime() + OIDC_COOKIE_TTL_MS,
      }),
    );
    const sig = createHmac('sha256', this.key('oidc')).update(payload).digest('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return {
      redirectUrl: g.client.authorizationUrl({
        state,
        nonce,
        codeChallenge: challenge,
        redirectUri: g.redirectUrl,
      }),
      cookieValue: `${payload}.${sig}`,
    };
  }

  private readOidcCookie(v: string | null): { s: string; n: string; v: string } | null {
    if (!v || v.length > 1000) return null;
    const [payload, sig] = v.split('.');
    if (!payload || !sig) return null;
    const expected = createHmac('sha256', this.key('oidc')).update(payload).digest('base64url');
    if (!safeEqual(expected, sig)) return null;
    try {
      const o = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
      if (
        typeof o.s !== 'string' ||
        typeof o.n !== 'string' ||
        typeof o.v !== 'string' ||
        typeof o.e !== 'number'
      )
        return null;
      if (this.ctx.clock.now().getTime() > o.e) return null;
      return { s: o.s, n: o.n, v: o.v };
    } catch {
      return null;
    }
  }

  /**
   * Callback: state (constant time) against the signed cookie, code exchange with the PKCE verifier,
   * ID-token verification (signature via Google JWKS, iss, aud, exp, nonce, email_verified), then the
   * entitlement rule: a verified admin/billing contact e-mail, or the Google Workspace hosted domain
   * (`hd`) of an active subscription — and only for customers with an active subscription.
   */
  async googleCallback(input: {
    code: string | null;
    state: string | null;
    cookie: string | null;
    previousToken: string | null;
  }): Promise<LoginResult> {
    const g = this.settings.google;
    if (!this.googleAvailable || !g.client || !g.redirectUrl) return { ok: false, reason: 'disabled' };
    const fail = async (why: string): Promise<LoginResult> => {
      await auditAccount(this.ctx, {
        event: 'login_google_failed',
        outcome: 'denied',
        actor: 'google:unknown',
        role: 'customer',
        errorCode: why,
      });
      return { ok: false, reason: 'invalid' };
    };
    const st = this.readOidcCookie(input.cookie);
    if (!st || !input.state || !safeEqual(st.s, input.state)) return fail('state');
    if (!input.code || input.code.length > 2000) return fail('code');
    const idToken = await g.client.exchangeCode({
      code: input.code,
      codeVerifier: st.v,
      redirectUri: g.redirectUrl,
    });
    if (!idToken) return fail('exchange');
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(idToken, g.client.keySet, {
        issuer: GOOGLE_ISSUERS,
        audience: g.client.clientId,
        algorithms: ['RS256'],
        clockTolerance: 60,
        currentDate: this.ctx.clock.now(),
      }));
    } catch {
      return fail('id_token');
    }
    if (typeof payload.nonce !== 'string' || !safeEqual(payload.nonce, st.n)) return fail('nonce');
    if (payload.email_verified !== true || typeof payload.email !== 'string') return fail('email_unverified');
    const email = normalizeEmail(payload.email);
    if (!email) return fail('email');
    const hd = typeof payload.hd === 'string' ? payload.hd.trim().toLowerCase() : null;

    // 1) a verified contact e-mail of a customer with an active subscription — only for addresses Google is
    // authoritative for (gmail.com, or the token's own Workspace domain): a consumer Google account created
    // with someone's company address keeps "email_verified" after that person loses the mailbox.
    const emailDomain = email.split('@')[1] ?? '';
    const authoritative = emailDomain === 'gmail.com' || (hd !== null && emailDomain === hd);
    for (const c of authoritative ? await this.usableContacts(email) : []) {
      if (c.verifiedAt && (await this.hasActiveSubscription(c.customerId))) {
        return this.googleSession(c.customerId, c.id, null, input.previousToken);
      }
    }
    // 2) the Workspace hosted domain of exactly one customer's active subscription
    if (hd) {
      const owners = new Set(
        (await this.ctx.repos.subscriptions.listByDomain(hd))
          .filter((s) => s.status === 'active')
          .map((s) => s.customerId),
      );
      if (owners.size === 1) {
        const [customerId] = [...owners] as [string];
        const customer = await this.ctx.repos.customers.get(customerId);
        if (customer && !customer.erasedAt && customer.status !== 'closed')
          return this.googleSession(customerId, null, hd, input.previousToken);
      }
    }
    return fail('not_entitled');
  }

  private async googleSession(
    customerId: string,
    contactId: string | null,
    hd: string | null,
    previousToken: string | null,
  ): Promise<LoginResult> {
    const token = await this.startSession({
      customerId,
      contactId,
      method: 'google',
      googleHd: hd,
      previousToken,
    });
    await auditAccount(this.ctx, {
      event: 'login_google',
      outcome: 'ok',
      actor: customerActor(customerId),
      role: 'customer',
      errorCode: hd ? 'hosted_domain' : 'verified_contact',
    });
    return { ok: true, token, customerId };
  }

  private async hasActiveSubscription(customerId: string): Promise<boolean> {
    return (await this.ctx.repos.subscriptions.listForCustomer(customerId)).some(
      (s) => s.status === 'active',
    );
  }

  private async hasActiveDomain(customerId: string, domain: string): Promise<boolean> {
    return (await this.ctx.repos.subscriptions.listForCustomer(customerId)).some(
      (s) => s.status === 'active' && s.domain === domain,
    );
  }
}
