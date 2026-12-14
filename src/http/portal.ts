import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PortalPrincipal } from '../application/customer-auth-service.js';
import { OTP_INVALID_MESSAGE_ES, OTP_SENT_MESSAGE_ES } from '../application/customer-auth-service.js';
import { accountsOf, webSettingsOf } from '../application/context.js';
import type { Services } from '../application/services.js';
import { ACCOUNT_CHANGE_KINDS, type AccountChangeKind } from '../domain/accounts.js';
import { isDomainError } from '../domain/errors.js';
import type { Logger } from '../observability/logger.js';
import {
  codePage,
  dashboardPage,
  loginPage,
  messagePage,
  PORTAL_BASE,
  PORTAL_CSS,
  quotePage,
  receiptPage,
} from './portal-views.js';

export const SESSION_COOKIE = '__Host-ot_session';
export const LOGIN_COOKIE = '__Host-ot_login';
export const OIDC_COOKIE = '__Host-ot_oidc';
const FORM_MAX_BYTES = 8 * 1024;
const QUOTE_ID_RE = /^quo_[A-Za-z0-9-]{1,80}$/;
const DOC_ID_RE = /^inv_[A-Za-z0-9-]{1,80}$/;
const LOGIN_NONCE_RE = /^[A-Za-z0-9_-]{22}$/;

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header || header.length > 8192) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && !out.has(k)) out.set(k, v);
  }
  return out;
}

/** `__Host-` cookie: Secure, Path=/, no Domain; HttpOnly and SameSite=Lax always. */
export function cookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`;
}

class FormTooLarge extends Error {}

function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    if (ct !== 'application/x-www-form-urlencoded') {
      reject(new FormTooLarge());
      return;
    }
    if (Number(req.headers['content-length'] ?? '0') > FORM_MAX_BYTES) {
      reject(new FormTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > FORM_MAX_BYTES) {
        reject(new FormTooLarge());
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

/** Spanish message for a domain error (codes only; internal messages are never shown). */
function friendly(code: string): { status: number; text: string } {
  switch (code) {
    case 'not_found':
      return { status: 404, text: 'No encontramos lo que buscas en tu cuenta.' };
    case 'quote_expired':
      return { status: 409, text: 'La cotización venció. Pide una nueva desde Mi cuenta.' };
    case 'terms_not_accepted':
      return { status: 409, text: 'Las condiciones cambiaron o no se aceptaron. Pide una nueva cotización.' };
    case 'rate_limited':
      return { status: 429, text: 'Demasiados intentos. Espera unos minutos y vuelve a intentar.' };
    case 'charge_in_progress':
    case 'provider_error':
      return { status: 503, text: 'No pudimos generar el QR ahora. Intenta de nuevo en unos minutos.' };
    case 'not_eligible':
    case 'price_not_configured':
    case 'policy_not_available':
      return { status: 409, text: 'No podemos cotizar esta renovación en línea. Solicita ayuda al equipo.' };
    case 'datos_facturacion_faltantes':
      return {
        status: 400,
        text: 'Completa los datos de facturación: NIT o CI y razón social. Si no nos das NIT y razón social, queda en blanco.',
      };
    case 'datos_facturacion_incompletos':
      return {
        status: 400,
        text: 'Indica NIT o CI y también la razón social. Si no nos das NIT y razón social, queda en blanco.',
      };
    case 'datos_facturacion_invalidos':
      return {
        status: 400,
        text: 'Revisa los datos de facturación (tipo y número de documento, razón social y correo).',
      };
    case 'email_not_verified':
      return {
        status: 400,
        text:
          'El correo para la factura tiene que ser un correo verificado de tu cuenta (por ejemplo, el que usas para ' +
          'entrar). Déjalo vacío y la factura llega a tu correo de contacto.',
      };
    case 'datos_facturacion_nit_invalido':
      return {
        status: 400,
        text: 'El NIT no figura como válido en el padrón del SIN. Revísalo o pide ayuda al equipo.',
      };
    case 'invalid_input':
      return {
        status: 400,
        text: 'Revisa los datos del formulario (por ejemplo, no se puede reducir usuarios en línea).',
      };
    default:
      return {
        status: 409,
        text: 'No pudimos completar la acción. Intenta de nuevo o habla con el asistente.',
      };
  }
}

/**
 * "Mi cuenta" routes under /cuenta (server-rendered, no JavaScript). Every response: no-store, strict
 * CSP, no framing. Every state-changing request is a POST that must come from our own origin (Origin
 * header, or Referer when a browser omits it) AND carry a synchronizer CSRF token bound to the session
 * (or, before login, to a random nonce cookie). Personal data never travels in URLs. Every lookup by id
 * is checked against the signed-in customer (other customers' ids → 404).
 */
export function createPortalHandler(deps: { services: Services; logger: Logger }) {
  const { services, logger } = deps;
  const ctx = services.ctx;
  const auth = services.customerAuth;
  const accounts = services.accounts;

  const settings = () => accountsOf(ctx);
  const webOrigin = () => new URL(webSettingsOf(ctx).publicWebBaseUrl).origin;

  function headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'cache-control': 'no-store',
      pragma: 'no-cache',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
      'cross-origin-opener-policy': 'same-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'content-security-policy':
        `default-src 'none'; style-src 'self'; img-src 'self' data: https:; ` +
        `form-action 'self' ${webOrigin()}; frame-ancestors 'none'; base-uri 'none'`,
      ...extra,
    };
  }

  function html(res: ServerResponse, status: number, body: string, cookies: string[] = []) {
    if (res.headersSent) return;
    const h: Record<string, string | string[]> = {
      ...headers({ 'content-type': 'text/html; charset=utf-8' }),
    };
    if (cookies.length) h['set-cookie'] = cookies;
    res.writeHead(status, h);
    res.end(body);
  }

  function redirect(res: ServerResponse, location: string, cookies: string[] = []) {
    const h: Record<string, string | string[]> = { ...headers(), location };
    if (cookies.length) h['set-cookie'] = cookies;
    res.writeHead(303, h);
    res.end();
  }

  function clientIp(req: IncomingMessage): string | null {
    if (settings().trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      // The rightmost entry is the one our trusted proxy appended; earlier ones are client-supplied.
      const last = (Array.isArray(xff) ? xff.at(-1) : xff)?.split(',').at(-1)?.trim();
      if (last && last.length <= 64) return last;
    }
    return req.socket.remoteAddress ?? null;
  }

  /** Same-origin POST: the Origin header must be ours (or, if absent, the Referer's origin). */
  function sameOrigin(req: IncomingMessage): boolean {
    const own = settings().portalOrigin;
    const origin = req.headers.origin;
    if (typeof origin === 'string') return origin === own;
    const ref = req.headers.referer;
    if (typeof ref !== 'string') return false;
    try {
      return new URL(ref).origin === own;
    } catch {
      return false;
    }
  }

  const sessionMaxAge = () => settings().session.absoluteHours * 3600;
  const clearSession = () => cookie(SESSION_COOKIE, '', 0);

  async function principalOf(
    req: IncomingMessage,
    cookies: Map<string, string>,
  ): Promise<PortalPrincipal | null> {
    return auth.authenticate(cookies.get(SESSION_COOKIE) ?? null);
  }

  /** Pre-login nonce cookie (binds the login forms' CSRF token). */
  function loginNonce(cookies: Map<string, string>): { nonce: string; set: string[] } {
    const existing = cookies.get(LOGIN_COOKIE);
    if (existing && LOGIN_NONCE_RE.test(existing)) return { nonce: existing, set: [] };
    const nonce = randomBytes(16).toString('base64url');
    return { nonce, set: [cookie(LOGIN_COOKIE, nonce, 3600)] };
  }

  function renderLogin(
    res: ServerResponse,
    cookies: Map<string, string>,
    status = 200,
    o: { error?: string; notice?: string; extraCookies?: string[] } = {},
  ) {
    const { nonce, set } = loginNonce(cookies);
    set.push(...(o.extraCookies ?? []));
    html(
      res,
      status,
      loginPage({
        csrf: auth.csrfFor(`login:${nonce}`),
        emailEnabled: auth.emailLoginAvailable,
        googleEnabled: auth.googleAvailable,
        error: o.error ?? null,
        notice: o.notice ?? null,
      }),
      set,
    );
  }

  async function renderDashboard(
    res: ServerResponse,
    p: PortalPrincipal,
    o: { notice?: string | null; error?: string | null; status?: number } = {},
  ) {
    const ov = await accounts.overview(p.customer.id);
    const list = await auth.accountsFor(p);
    html(
      res,
      o.status ?? 200,
      dashboardPage({
        csrf: auth.csrfFor(`session:${p.session.id}`),
        now: ctx.clock.now(),
        customer: ov.customer,
        accounts: list.map((a) => ({
          id: a.customer.id,
          label: a.customer.legalName ?? a.customer.primaryDomain ?? a.customer.id,
        })),
        subscriptions: ov.subscriptions
          .filter((s) => s.status !== 'cancelled')
          .map((s) => ({
            s,
            plan: accounts.planTitle(s.productType, s.productSku),
            terms: accounts.allowedTerms(s.productType, s.productSku),
          })),
        invoices: ov.invoices,
        sinFacturaOrderIds: ov.sinFacturaOrderIds,
        setupLabels: ov.setupLabels,
        contacts: ov.contacts,
        cases: ov.cases.map((c) => ({
          id: c.id,
          category: c.category,
          status: c.status,
          createdAt: c.createdAt,
          summary: c.summary,
        })),
        conversations: ov.conversations,
        notice: o.notice ?? null,
        error: o.error ?? null,
      }),
    );
  }

  async function renderQuote(
    res: ServerResponse,
    p: PortalPrincipal,
    quoteId: string,
    error: string | null = null,
    status = 200,
  ) {
    const v = await accounts.quoteView(p.customer.id, quoteId);
    html(
      res,
      status,
      quotePage({
        csrf: auth.csrfFor(`session:${p.session.id}`),
        quoteId: v.quote.id,
        plan: v.plan,
        domain: typeof v.order.facts.domain === 'string' ? v.order.facts.domain : null,
        quantity: v.quote.quantity,
        termMonths: v.quote.termMonths,
        display: v.display,
        validUntil: v.quote.validUntil,
        expired: v.expired,
        orderState: v.order.state,
        orderStateLabel: v.orderStateLabel,
        held: v.order.state === 'awaiting_human',
        termsAccepted: v.termsAccepted,
        billing: v.billing,
        activationNotice: v.activationNotice,
        policies: v.policies.map((x) => ({
          title: x.title,
          version: x.ref.version,
          content: x.content,
          current: x.current,
        })),
        charge: v.charge
          ? {
              status: v.charge.status,
              display: v.charge.display,
              reference: v.charge.provider_reference,
              expiresAt: v.charge.expires_at,
              qrImageUrl: v.charge.qr_image_url,
              qrPageUrl: v.charge.qr_page_url,
            }
          : null,
        error,
      }),
    );
  }

  /** Session-bound POST guard: own origin + CSRF token for this session. */
  async function guardedForm(
    req: IncomingMessage,
    res: ServerResponse,
    p: PortalPrincipal,
  ): Promise<URLSearchParams | null> {
    if (!sameOrigin(req)) {
      html(res, 403, messagePage('Solicitud rechazada', 'La solicitud no vino de esta página.'));
      return null;
    }
    let form: URLSearchParams;
    try {
      form = await readForm(req);
    } catch {
      html(res, 400, messagePage('Solicitud inválida', 'No pudimos leer el formulario.'));
      return null;
    }
    if (!auth.checkCsrf(`session:${p.session.id}`, form.get('csrf'))) {
      html(
        res,
        403,
        messagePage('Formulario vencido', 'El formulario venció. Vuelve a Mi cuenta e inténtalo otra vez.'),
      );
      return null;
    }
    return form;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';
    const cookies = parseCookies(req.headers.cookie);

    if (path === `${PORTAL_BASE}/estilo.css` && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'public, max-age=3600',
        'x-content-type-options': 'nosniff',
      });
      res.end(PORTAL_CSS);
      return;
    }

    // ---------------------------------------------------------------- login (no session yet)
    if (path === `${PORTAL_BASE}/ingresar` || path === `${PORTAL_BASE}/verificar`) {
      if (method !== 'POST') return redirect(res, PORTAL_BASE);
      if (!sameOrigin(req))
        return html(res, 403, messagePage('Solicitud rechazada', 'La solicitud no vino de esta página.'));
      let form: URLSearchParams;
      try {
        form = await readForm(req);
      } catch {
        return html(res, 400, messagePage('Solicitud inválida', 'No pudimos leer el formulario.'));
      }
      const nonce = cookies.get(LOGIN_COOKIE);
      if (!nonce || !LOGIN_NONCE_RE.test(nonce) || !auth.checkCsrf(`login:${nonce}`, form.get('csrf'))) {
        return renderLogin(res, cookies, 403, { error: 'El formulario venció. Vuelve a intentarlo.' });
      }
      const email = (form.get('email') ?? '').slice(0, 254);
      if (path === `${PORTAL_BASE}/ingresar`) {
        // Response-time floor: the answer must not reveal whether the e-mail has an account.
        const started = Date.now();
        const r = await auth.requestOtp({ email, ip: clientIp(req) });
        const floor = settings().otpMinResponseMs;
        const wait = floor - (Date.now() - started);
        if (wait > 0)
          await new Promise((resolve) => setTimeout(resolve, wait + Math.floor(Math.random() * 50)));
        if (r.status === 'disabled') return renderLogin(res, cookies, 503);
        if (r.status === 'invalid_email')
          return renderLogin(res, cookies, 400, { error: 'Escribe un correo válido.' });
        if (r.status === 'rate_limited')
          return renderLogin(res, cookies, 429, { error: 'Demasiados intentos. Espera unos minutos.' });
        return html(
          res,
          200,
          codePage({
            csrf: auth.csrfFor(`login:${nonce}`),
            email,
            notice: OTP_SENT_MESSAGE_ES,
            ttlMinutes: settings().otp.ttlMinutes,
          }),
        );
      }
      const r = await auth.verifyOtp({
        email,
        code: (form.get('code') ?? '').slice(0, 20),
        ip: clientIp(req),
        previousToken: cookies.get(SESSION_COOKIE) ?? null,
      });
      if (!r.ok) {
        const error =
          r.reason === 'rate_limited' ? 'Demasiados intentos. Espera unos minutos.' : OTP_INVALID_MESSAGE_ES;
        return html(
          res,
          r.reason === 'rate_limited' ? 429 : 400,
          codePage({
            csrf: auth.csrfFor(`login:${nonce}`),
            email,
            notice: OTP_SENT_MESSAGE_ES,
            error,
            ttlMinutes: settings().otp.ttlMinutes,
          }),
        );
      }
      // Fresh session token (rotation); the login nonce is spent.
      return redirect(res, PORTAL_BASE, [
        cookie(SESSION_COOKIE, r.token, sessionMaxAge()),
        cookie(LOGIN_COOKIE, '', 0),
      ]);
    }

    if (path === `${PORTAL_BASE}/google`) {
      if (method !== 'GET' || !auth.googleAvailable) return renderLogin(res, cookies, 404);
      const g = auth.googleStart();
      return redirect(res, g.redirectUrl, [cookie(OIDC_COOKIE, g.cookieValue, 600)]);
    }
    if (path === `${PORTAL_BASE}/google/callback`) {
      if (method !== 'GET' || !auth.googleAvailable) return renderLogin(res, cookies, 404);
      const r = await auth.googleCallback({
        code: url.searchParams.get('code'),
        state: url.searchParams.get('state'),
        cookie: cookies.get(OIDC_COOKIE) ?? null,
        previousToken: cookies.get(SESSION_COOKIE) ?? null,
      });
      if (!r.ok) {
        return renderLogin(res, cookies, 403, {
          extraCookies: [cookie(OIDC_COOKIE, '', 0)],
          error:
            'No pudimos ingresar con Google. Solo funciona con un correo de contacto verificado de la cuenta (si nunca ingresaste, entra primero con código por correo).',
        });
      }
      return redirect(res, PORTAL_BASE, [
        cookie(SESSION_COOKIE, r.token, sessionMaxAge()),
        cookie(OIDC_COOKIE, '', 0),
      ]);
    }

    // ---------------------------------------------------------------- signed-in area
    const p = await principalOf(req, cookies);
    if (path === PORTAL_BASE) {
      if (method !== 'GET') return redirect(res, PORTAL_BASE);
      if (!p) {
        const stale = cookies.has(SESSION_COOKIE);
        const { nonce, set } = loginNonce(cookies);
        return html(
          res,
          200,
          loginPage({
            csrf: auth.csrfFor(`login:${nonce}`),
            emailEnabled: auth.emailLoginAvailable,
            googleEnabled: auth.googleAvailable,
            notice: stale ? 'Tu sesión terminó. Ingresa de nuevo.' : null,
          }),
          stale ? [...set, clearSession()] : set,
        );
      }
      const notice = url.searchParams.get('aviso');
      return renderDashboard(res, p, {
        notice:
          notice === 'solicitud'
            ? 'Solicitud enviada. Una persona del equipo la revisará y te contactará.'
            : notice === 'cuenta'
              ? 'Cambiaste de cuenta.'
              : null,
      });
    }
    if (!p) {
      return redirect(res, PORTAL_BASE, cookies.has(SESSION_COOKIE) ? [clearSession()] : []);
    }

    if (path === `${PORTAL_BASE}/salir`) {
      if (method !== 'POST') return redirect(res, PORTAL_BASE);
      if (!(await guardedForm(req, res, p))) return;
      await auth.logout(cookies.get(SESSION_COOKIE) ?? null);
      return redirect(res, PORTAL_BASE, [clearSession()]);
    }

    if (path === `${PORTAL_BASE}/cambiar`) {
      if (method !== 'POST') return redirect(res, PORTAL_BASE);
      const form = await guardedForm(req, res, p);
      if (!form) return;
      const token = await auth.switchAccount(
        p,
        (form.get('customer_id') ?? '').slice(0, 80),
        cookies.get(SESSION_COOKIE) ?? '',
      );
      return redirect(res, `${PORTAL_BASE}?aviso=cuenta`, [cookie(SESSION_COOKIE, token, sessionMaxAge())]);
    }

    if (path === `${PORTAL_BASE}/renovar`) {
      if (method !== 'POST') return redirect(res, PORTAL_BASE);
      const form = await guardedForm(req, res, p);
      if (!form) return;
      const seats = Number.parseInt(form.get('seats') ?? '', 10);
      const term = Number.parseInt(form.get('term_months') ?? '', 10);
      const subId = (form.get('subscription_id') ?? '').slice(0, 80);
      const sub = await ctx.repos.subscriptions.get(subId);
      const allowed = sub ? accounts.allowedTerms(sub.productType, sub.productSku) : [];
      if (
        !Number.isInteger(seats) ||
        seats < 1 ||
        seats > 10_000 ||
        !Number.isInteger(term) ||
        (allowed.length > 0 && !allowed.includes(term))
      ) {
        return renderDashboard(res, p, {
          status: 400,
          error: 'Revisa la cantidad de usuarios y el período.',
        });
      }
      const r = await accounts.createRenewalQuote({
        customerId: p.customer.id,
        subscriptionId: subId,
        seats,
        termMonths: term,
        agentId: `customer:${p.customer.id}`,
      });
      return redirect(res, `${PORTAL_BASE}/cotizacion/${r.quote.id}`);
    }

    const quoteMatch = /^\/cuenta\/cotizacion\/([^/]+)(\/aceptar)?$/.exec(path);
    if (quoteMatch) {
      const quoteId = quoteMatch[1] ?? '';
      if (!QUOTE_ID_RE.test(quoteId))
        return html(res, 404, messagePage('No encontrado', 'No encontramos esa cotización.'));
      if (!quoteMatch[2]) {
        if (method !== 'GET') return redirect(res, PORTAL_BASE);
        return renderQuote(res, p, quoteId);
      }
      if (method !== 'POST') return redirect(res, `${PORTAL_BASE}/cotizacion/${quoteId}`);
      const form = await guardedForm(req, res, p);
      if (!form) return;
      if (form.get('accept') !== 'yes')
        return renderQuote(res, p, quoteId, 'Para continuar debes aceptar las condiciones.', 400);
      const field = (k: string, max: number) => (form.get(k) ?? '').slice(0, max).trim() || null;
      const docType = field('doc_type', 3);
      // The billing fieldset was shown (with the "sin factura" notice): blank NIT/CI and razón social is
      // then the customer's explicit choice of no invoice. Without the fieldset nothing is recorded here.
      const billingForm = form.get('billing_form') === '1';
      const billing = billingForm
        ? {
            documentType:
              docType && ['NIT', 'CI', 'CEX', 'PAS', 'OD'].includes(docType)
                ? (docType as 'NIT' | 'CI' | 'CEX' | 'PAS' | 'OD')
                : null,
            documentNumber: field('doc_number', 30),
            complement: field('complement', 5),
            legalName: field('legal_name', 200),
            invoiceEmail: field('invoice_email', 254),
            invoiceRequested: !!(field('doc_number', 30) || field('legal_name', 200)),
          }
        : null;
      let r: Awaited<ReturnType<typeof accounts.acceptAndCharge>>;
      try {
        r = await accounts.acceptAndCharge({ customerId: p.customer.id, quoteId, billing });
      } catch (e) {
        // The activation notice changed with the billing choice just submitted ("sin factura" drops the
        // invoice sentence): show the page again with the right text to accept.
        if (isDomainError(e) && e.code === 'balance_notice_not_accepted')
          return renderQuote(
            res,
            p,
            quoteId,
            'Revisa el plazo de activación: su texto cambió según tus datos de facturación. Vuelve a aceptar para generar el QR.',
            409,
          );
        throw e;
      }
      if (
        r.status === 'awaiting_human' ||
        r.status === 'awaiting_payment_confirmation' ||
        r.status === 'charge_issued'
      )
        return redirect(res, `${PORTAL_BASE}/cotizacion/${quoteId}`);
      return redirect(res, PORTAL_BASE);
    }

    const docMatch = /^\/cuenta\/documentos\/([^/]+)$/.exec(path);
    if (docMatch) {
      const docId = docMatch[1] ?? '';
      if (method !== 'GET' || !DOC_ID_RE.test(docId))
        return html(res, 404, messagePage('No encontrado', 'No encontramos ese documento.'));
      // Ownership first: another customer's id is a 404 (IDOR).
      const inv = await accounts.ownedDocument(p.customer.id, docId);
      if (inv.kind === 'receipt')
        return html(res, 200, receiptPage(await accounts.receiptView(p.customer.id, docId)));
      const file = await accounts.invoiceDocument(p.customer.id, docId);
      if (!file || file.contentType !== 'application/pdf')
        return html(
          res,
          404,
          messagePage('Documento no disponible', 'La factura todavía no está disponible para descarga.'),
        );
      res.writeHead(200, {
        ...headers({
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="factura-${(inv.siatNumber ?? 'documento').replace(/[^0-9]/g, '') || 'documento'}.pdf"`,
          'content-length': String(file.body.length),
        }),
      });
      res.end(file.body);
      return;
    }

    if (path === `${PORTAL_BASE}/solicitud`) {
      if (method !== 'POST') return redirect(res, PORTAL_BASE);
      const form = await guardedForm(req, res, p);
      if (!form) return;
      const kind = form.get('kind') ?? '';
      if (!(ACCOUNT_CHANGE_KINDS as readonly string[]).includes(kind))
        return renderDashboard(res, p, { status: 400, error: 'Elige qué necesitas cambiar.' });
      await accounts.requestChange({
        customerId: p.customer.id,
        kind: kind as AccountChangeKind,
        details: (form.get('details') ?? '').slice(0, 500) || null,
        actor: `customer:${p.customer.id}`,
        source: 'portal',
      });
      return redirect(res, `${PORTAL_BASE}?aviso=solicitud`);
    }

    if (path === `${PORTAL_BASE}/agente`) {
      if (method !== 'POST') return redirect(res, PORTAL_BASE);
      if (!(await guardedForm(req, res, p))) return;
      const r = await accounts.createAgentHandoff(p.customer.id);
      // The token travels only in this redirect; the website removes `h` from the address bar.
      return redirect(res, r.url);
    }

    return html(res, 404, messagePage('No encontrado', 'Esta página no existe.'));
  }

  return async function portal(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      await handle(req, res, url);
    } catch (e) {
      if (isDomainError(e)) {
        const f = friendly(e.code);
        return html(res, f.status, messagePage('No se pudo completar', f.text));
      }
      logger.error('portal handler failed', { route: url.pathname.slice(0, 80), err: e });
      html(res, 500, messagePage('Error', 'Ocurrió un error. Intenta de nuevo en unos minutos.'));
    }
  };
}
