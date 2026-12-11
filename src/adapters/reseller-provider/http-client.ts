import { type Dispatcher, fetch as undiciFetch, ProxyAgent } from 'undici';
import type { Logger } from '../../observability/logger.js';
import {
  RC_PROXY_NOT_CONFIGURED,
  type RcAdminSetupResult,
  type RcBalance,
  type RcOrderResult,
  RcUnavailableError,
  type RcWorkspaceAdminRequest,
  type RcWorkspaceOrderDetails,
  type RcWorkspaceOrderRequest,
  type ResellerProviderClient,
} from '../../ports/reseller-provider.js';

/**
 * Reseller provider HTTP API adapter (`https://httpapi.com` by default). Used only with OT_RC_ENABLED=true and
 * credentials set. Calls must leave from the IP allow-listed at the reseller provider: with `proxyUrl`
 * (OT_RC_PROXY_URL) every request of THIS adapter goes through an HTTP(S) forward proxy via its own undici
 * `ProxyAgent` dispatcher — never a global dispatcher or HTTP(S)_PROXY, so no other outbound call of the app
 * uses the proxy. With `requireProxy` (production) and no proxy, nothing is sent: calls fail closed with
 * `rc_proxy_not_configured`.
 *
 * Credentials: the reseller provider authenticates with `auth-userid` + `api-key` parameters (query string
 * for the GET reads — balance, which also needs `reseller-id`, and order details; form body for the POST
 * order and admin calls). Request bodies (the admin call carries names and e-mail addresses) are never
 * logged. Neither URLs,
 * query strings nor response bodies are ever logged or put in an error: logs carry an operation label, the
 * HTTP status and a reason code only.
 *
 * The balance shape was confirmed by a live read-only call (docs/reseller-provider-balance.md §10):
 * `{"sellingcurrencysymbol":"BOB","sellingcurrencybalance":123.45,"sellingcurrencylockedbalance":0.0}`.
 * Anything unexpected fails closed.
 */
export interface HttpResellerProviderOptions {
  baseUrl: string;
  authUserId: string;
  apiKey: string;
  /** `reseller-id` of the balance read (OT_RC_RESELLER_ID); defaults to `authUserId`. */
  resellerId?: string | null;
  /** Path segment of the Workspace (gapps) endpoints, e.g. `gbl`, `us`, `in`. */
  region: string;
  logger: Logger;
  /** Forward proxy `http(s)://user:pass@host:port` (secret: never logged). */
  proxyUrl?: string | null;
  /** Production: refuse direct calls when no proxy is configured. */
  requireProxy?: boolean;
  timeoutMs?: number;
  /** Test seam; receives `dispatcher` in the init when a proxy is configured. */
  fetchImpl?: typeof fetch;
}

export { RC_PROXY_NOT_CONFIGURED };

/**
 * Per-client proxy dispatcher. Credentials are taken out of the URI and sent as a Basic
 * `Proxy-Authorization` token, so the URI held by undici (and any error it raises) carries none.
 */
export function createRcProxyAgent(proxyUrl: string): ProxyAgent {
  const u = new URL(proxyUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new RangeError('proxy must be http(s)');
  const user = decodeURIComponent(u.username);
  const pass = decodeURIComponent(u.password);
  u.username = '';
  u.password = '';
  return new ProxyAgent({
    uri: u.origin,
    ...(user || pass ? { token: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` } : {}),
  });
}

/**
 * A reseller provider decimal (JSON number or string, ≤ 6 decimals) as an exact integer of 1e-6 units; null
 * if invalid.
 */
export function rcDecimalToMicros(v: unknown): bigint | null {
  const s =
    typeof v === 'number' ? (Number.isFinite(v) ? v.toFixed(6) : '') : typeof v === 'string' ? v.trim() : '';
  const m = /^(-?)(\d{1,12})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return null;
  const micros = BigInt(m[2] as string) * 1_000_000n + BigInt((m[3] ?? '').padEnd(6, '0'));
  return m[1] === '-' ? -micros : micros;
}

/** Reseller provider decimal amounts truncated to the minor unit (balances are never overstated). */
export function rcDecimalToMinorFloor(v: unknown): number | null {
  const micros = rcDecimalToMicros(v);
  if (micros === null) return null;
  return Number(micros / 10_000n);
}

/**
 * Available balance from `GET /api/billing/reseller-balance.json` (confirmed live):
 * `sellingcurrencybalance − sellingcurrencylockedbalance`, clamped at 0 and rounded DOWN to the minor unit,
 * in `sellingcurrencysymbol`. Every field is required (a missing locked balance could overstate the
 * available amount); the currency is compared with the configured account currency by the caller.
 */
export function parseRcBalance(body: unknown): RcBalance {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new RcUnavailableError('balance_not_object');
  const o = body as Record<string, unknown>;
  if (typeof o.status === 'string' && o.status.toUpperCase() === 'ERROR')
    throw new RcUnavailableError('balance_error_response');
  const symbol =
    typeof o.sellingcurrencysymbol === 'string' ? o.sellingcurrencysymbol.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(symbol)) throw new RcUnavailableError('balance_currency_missing');
  if (o.sellingcurrencybalance === undefined || o.sellingcurrencylockedbalance === undefined)
    throw new RcUnavailableError('balance_field_missing');
  const balance = rcDecimalToMicros(o.sellingcurrencybalance);
  const locked = rcDecimalToMicros(o.sellingcurrencylockedbalance);
  if (balance === null || locked === null) throw new RcUnavailableError('balance_field_invalid');
  const available = balance - (locked < 0n ? -locked : locked);
  const minor = available > 0n ? available / 10_000n : 0n;
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new RcUnavailableError('balance_field_invalid');
  return { availableMinor: Number(minor), currency: symbol };
}

const AUTO_RENEW_KEYS = ['autorenew', 'auto-renew', 'isautorenew', 'auto_renew'];

/**
 * Auto-renew state in a reseller provider response, if present (any of the known spellings,
 * case-insensitive): true/"true"/"yes"/"on"/1 → true; false/"false"/"no"/"off"/0 → false; anything else
 * present → true (unverifiable is treated as ON: the anomaly path); absent → undefined.
 */
export function rcAutoRenewOf(o: Record<string, unknown>): boolean | undefined {
  for (const [k, v] of Object.entries(o)) {
    if (!AUTO_RENEW_KEYS.includes(k.toLowerCase())) continue;
    if (v === false || v === 0) return false;
    if (typeof v === 'string' && ['false', 'no', 'off', '0'].includes(v.trim().toLowerCase())) return false;
    return true;
  }
  return undefined;
}

/** Result of `POST /api/gapps/{region}/add.json`: an entity/order id, or a reseller provider error object. */
export function parseRcAddOrder(body: unknown): RcOrderResult {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, reason: 'rc_unavailable' };
  const o = body as Record<string, unknown>;
  const status = typeof o.status === 'string' ? o.status.toUpperCase() : '';
  const actionStatus = typeof o.actionstatus === 'string' ? o.actionstatus.toLowerCase() : '';
  if (status === 'ERROR' || actionStatus === 'failed') return { ok: false, reason: 'rc_rejected' };
  const id = o.entityid ?? o.orderid;
  const rcOrderId =
    typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : typeof id === 'string' ? id : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(rcOrderId)) return { ok: false, reason: 'rc_unavailable' };
  const debit = rcDecimalToMinorFloor(o.sellingamount);
  const autoRenew = rcAutoRenewOf(o);
  return {
    ok: true,
    rcOrderId,
    ...(autoRenew !== undefined ? { autoRenew } : {}),
    ...(debit !== null && debit !== 0 ? { debitMinor: Math.abs(debit) } : {}),
  };
}

/** Provider refusals that read as momentary (retried after a details check); anything else is permanent. */
const TEMPORARY_MESSAGE_RE = /temporar|try again|timed? ?out|unavailable|busy|later/i;

/**
 * Result of `POST /api/gapps/{region}/admin/add.json`: `{"status":"success"}`, or `{"status":"ERROR",
 * "message":…}`. The message is only classified (temporary or not), never returned or logged: it may echo
 * the submitted personal data.
 */
export function parseRcAdminAdd(httpStatus: number, body: unknown): RcAdminSetupResult {
  if (httpStatus >= 500 || httpStatus === 429)
    return { ok: false, kind: 'transient', reason: `http_${httpStatus}` };
  const o =
    body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  const status = typeof o?.status === 'string' ? o.status.trim().toLowerCase() : '';
  if (status === 'success' && httpStatus >= 200 && httpStatus < 300) return { ok: true };
  if (status === 'error' || status === 'failed') {
    const message = typeof o?.message === 'string' ? o.message : '';
    return TEMPORARY_MESSAGE_RE.test(message)
      ? { ok: false, kind: 'transient', reason: 'rc_admin_temporary_error' }
      : { ok: false, kind: 'permanent', reason: 'rc_admin_rejected' };
  }
  if (httpStatus >= 400) return { ok: false, kind: 'permanent', reason: `http_${httpStatus}` };
  // 2xx we cannot read (non-JSON, unknown shape): the admin may exist — the details read decides.
  return { ok: false, kind: 'transient', reason: 'rc_admin_unreadable' };
}

const sanitizeStatus = (v: unknown): string | null => {
  const s = Array.isArray(v)
    ? v.filter((x) => typeof x === 'string').join(',')
    : typeof v === 'string'
      ? v
      : '';
  const clean = s
    .replace(/[^A-Za-z0-9_ ,.-]/g, '')
    .trim()
    .slice(0, 80);
  return clean || null;
};

/**
 * `GET /api/gapps/{region}/details.json`: `currentstatus` and `orderstatus` (string or list). The order
 * waits for its admin while `orderstatus` says WAITING_FOR_ADMIN… or the order is not Active yet.
 */
export function parseRcOrderDetails(body: unknown): RcWorkspaceOrderDetails {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, reason: 'details_not_object' };
  const o = body as Record<string, unknown>;
  if (typeof o.status === 'string' && o.status.toUpperCase() === 'ERROR')
    return { ok: false, reason: 'details_error_response' };
  const currentStatus = sanitizeStatus(o.currentstatus);
  const orderStatus = sanitizeStatus(o.orderstatus);
  if (currentStatus === null && orderStatus === null) return { ok: false, reason: 'details_status_missing' };
  const waitingForAdmin =
    /WAITING_FOR_ADMIN/i.test(orderStatus ?? '') || (currentStatus ?? '').toLowerCase() !== 'active';
  return { ok: true, currentStatus, orderStatus, waitingForAdmin };
}

export class HttpResellerProviderClient implements ResellerProviderClient {
  private readonly base: string;
  private readonly dispatcher: Dispatcher | null;
  constructor(private readonly opts: HttpResellerProviderOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, '');
    this.dispatcher = opts.proxyUrl ? createRcProxyAgent(opts.proxyUrl) : null;
  }

  /** True when calls would be refused (production without a proxy). */
  get proxyMissing(): boolean {
    return !!this.opts.requireProxy && !this.dispatcher;
  }

  /** Whether requests go through the forward proxy (for boot logs / tests; never the URL). */
  get usesProxy(): boolean {
    return this.dispatcher !== null;
  }

  private auth(): URLSearchParams {
    return new URLSearchParams({ 'auth-userid': this.opts.authUserId, 'api-key': this.opts.apiKey });
  }

  /**
   * Returns the status and parsed JSON (null body when not JSON), or null on no answer; never throws.
   * `op` is the only request detail that may be logged (never the URL, path parameters or query string).
   */
  private async call(
    op: 'balance' | 'add_order' | 'admin_add' | 'order_details',
    method: 'GET' | 'POST',
    path: string,
    params: URLSearchParams,
  ): Promise<{ status: number; body: unknown } | null> {
    // With a proxy, undici's own fetch is used with the per-client dispatcher (the dispatcher must come from
    // the same undici as the fetch); without one, the runtime fetch (direct: non-production / tests only).
    const f = this.opts.fetchImpl ?? (this.dispatcher ? (undiciFetch as unknown as typeof fetch) : fetch);
    try {
      const init = {
        method,
        headers: {
          accept: 'application/json',
          ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        ...(method === 'POST' ? { body: params.toString() } : {}),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      };
      const res = await f(
        method === 'GET' ? `${this.base}${path}?${params.toString()}` : `${this.base}${path}`,
        init as RequestInit,
      );
      const body = (await res.json().catch(() => null)) as unknown;
      return { status: res.status, body };
    } catch (err) {
      // Deliberately not the error object or message: fetch/proxy errors can echo the request URL (reseller
      // provider credentials) or the proxy address.
      this.opts.logger.warn('reseller provider request failed', {
        op,
        errorName: err instanceof Error ? err.name : 'unknown',
      });
      return null;
    }
  }

  async getBalance(): Promise<RcBalance> {
    // Documented by the reseller provider as GET with query parameters: this URL carries the credentials, so
    // it is never logged here, and an egress proxy in front must tunnel HTTPS (CONNECT) without logging URLs.
    if (this.proxyMissing) throw new RcUnavailableError(RC_PROXY_NOT_CONFIGURED);
    const params = this.auth();
    // Required by the reseller provider (confirmed live): the reseller's own id, same value as auth-userid by
    // default.
    params.set('reseller-id', this.opts.resellerId || this.opts.authUserId);
    const r = await this.call('balance', 'GET', '/api/billing/reseller-balance.json', params);
    if (!r) throw new RcUnavailableError('network');
    if (r.status < 200 || r.status >= 300) {
      this.opts.logger.warn('reseller provider balance read failed', { op: 'balance', httpStatus: r.status });
      throw new RcUnavailableError(`http_${r.status}`);
    }
    try {
      const b = parseRcBalance(r.body);
      this.opts.logger.info('reseller provider balance read', {
        op: 'balance',
        httpStatus: r.status,
        outcome: 'ok',
      });
      return b;
    } catch (e) {
      this.opts.logger.warn('reseller provider balance unparseable', {
        op: 'balance',
        httpStatus: r.status,
        outcome: e instanceof RcUnavailableError ? e.reason : 'unknown',
      });
      throw e;
    }
  }

  async addWorkspaceOrder(req: RcWorkspaceOrderRequest): Promise<RcOrderResult> {
    // Definitive refusal: nothing was sent, so the order certainly does not exist at the reseller provider.
    if (this.proxyMissing) return { ok: false, reason: RC_PROXY_NOT_CONFIGURED };
    const params = this.auth();
    params.set('domain-name', req.domain);
    params.set('months', String(req.months));
    params.set('no-of-accounts', String(req.seats));
    params.set('customer-id', req.customerId);
    params.set('plan-id', req.planId);
    params.set('invoice-option', 'NoInvoice');
    // The reseller provider auto-renews by default, drawing on the wallet before expiry: never let it (owner
    // safety rule).
    params.set('auto-renew', 'false');
    const r = await this.call(
      'add_order',
      'POST',
      `/api/gapps/${encodeURIComponent(this.opts.region)}/add.json`,
      params,
    );
    // No answer: the order may or may not exist at the reseller provider. Fail closed; humans check the
    // reseller provider before any retry.
    if (!r) return { ok: false, reason: 'rc_unavailable' };
    const parsed = parseRcAddOrder(r.body);
    if (parsed.ok && (r.status < 200 || r.status >= 300)) return { ok: false, reason: 'rc_unavailable' };
    this.opts.logger.info('reseller provider order call', {
      orderId: req.orderId,
      httpStatus: r.status,
      outcome: parsed.ok ? 'ok' : parsed.reason,
      ...(parsed.ok && parsed.autoRenew !== undefined ? { autoRenew: parsed.autoRenew } : {}),
    });
    return parsed;
  }

  async addWorkspaceAdmin(req: RcWorkspaceAdminRequest): Promise<RcAdminSetupResult> {
    // Nothing sent: configuration problem, retried (and escalated when the retries run out).
    if (this.proxyMissing) return { ok: false, kind: 'transient', reason: RC_PROXY_NOT_CONFIGURED };
    const params = this.auth();
    params.set('order-id', req.rcOrderId);
    params.set('email-address', req.email);
    params.set('first-name', req.firstName);
    params.set('last-name', req.lastName);
    params.set('alternate-email-address', req.alternateEmail);
    params.set('name', req.customerName);
    params.set('company', req.company);
    params.set('zip', req.zip);
    const r = await this.call(
      'admin_add',
      'POST',
      `/api/gapps/${encodeURIComponent(this.opts.region)}/admin/add.json`,
      params,
    );
    // No answer (network, timeout): the admin may or may not exist; the caller reads the details first.
    const result: RcAdminSetupResult = r
      ? parseRcAdminAdd(r.status, r.body)
      : { ok: false, kind: 'transient', reason: 'rc_unavailable' };
    this.opts.logger.info('reseller provider admin call', {
      orderId: req.orderId,
      ...(r ? { httpStatus: r.status } : {}),
      outcome: result.ok ? 'ok' : result.reason,
    });
    return result;
  }

  async getWorkspaceOrderDetails(rcOrderId: string): Promise<RcWorkspaceOrderDetails> {
    if (this.proxyMissing) return { ok: false, reason: RC_PROXY_NOT_CONFIGURED };
    const params = this.auth();
    params.set('order-id', rcOrderId);
    const r = await this.call(
      'order_details',
      'GET',
      `/api/gapps/${encodeURIComponent(this.opts.region)}/details.json`,
      params,
    );
    if (!r) return { ok: false, reason: 'network' };
    if (r.status < 200 || r.status >= 300) {
      this.opts.logger.warn('reseller provider order details read failed', {
        op: 'order_details',
        httpStatus: r.status,
      });
      return { ok: false, reason: `http_${r.status}` };
    }
    return parseRcOrderDetails(r.body);
  }
}
