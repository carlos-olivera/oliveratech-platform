import { type Dispatcher, fetch as undiciFetch, ProxyAgent } from 'undici';
import type { Logger } from '../../observability/logger.js';
import {
  RC_PROXY_NOT_CONFIGURED,
  type RcOrderResult,
  RcUnavailableError,
  type RcWorkspaceOrderRequest,
  type ResellerProviderClient,
} from '../../ports/reseller-provider.js';

/**
 * reseller provider HTTP API adapter (`https://httpapi.com` by default). Used only with OT_RC_ENABLED=true and
 * credentials set. Calls must leave from the IP allow-listed at RC: with `proxyUrl` (OT_RC_PROXY_URL) every
 * request of THIS adapter goes through an HTTP(S) forward proxy via its own undici `ProxyAgent` dispatcher —
 * never a global dispatcher or HTTP(S)_PROXY, so no other outbound call of the app uses the proxy. With
 * `requireProxy` (production) and no proxy, nothing is sent: calls fail closed with `rc_proxy_not_configured`.
 *
 * Credentials: RC authenticates with `auth-userid` + `api-key` parameters (query string for the GET balance
 * read, form body for the POST order). Neither URLs nor response bodies are ever logged or put in an error.
 *
 * VERIFY BEFORE ENABLING: the response field names below follow the RC docs but must be confirmed with a
 * first call from the allow-listed IP (docs/reseller-provider-balance.md, "First run"). Anything unexpected
 * fails closed.
 */
export interface HttpResellerProviderOptions {
  baseUrl: string;
  authUserId: string;
  apiKey: string;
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

/** RC decimal amounts may carry up to 6 decimals; balances are floored to the cent (never overstated). */
export function rcDecimalToMinorFloor(v: unknown): number | null {
  const s =
    typeof v === 'number' ? (Number.isFinite(v) ? v.toFixed(6) : '') : typeof v === 'string' ? v.trim() : '';
  const m = /^(-?)(\d{1,12})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(6, '0').slice(0, 2));
  return m[1] === '-' ? -cents : cents;
}

const USD_SYMBOLS = new Set(['USD', '$', 'US$']);

/**
 * Available balance from `GET /api/billing/reseller-balance.json`. Accepted shapes (to be confirmed):
 * `availablebalance`, else `sellingcurrencybalance − lockedbalance`. A selling-currency symbol other than
 * USD fails closed.
 */
export function parseRcBalance(body: unknown): number {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new RcUnavailableError('balance_not_object');
  const o = body as Record<string, unknown>;
  if (typeof o.status === 'string' && o.status.toUpperCase() === 'ERROR')
    throw new RcUnavailableError('balance_error_response');
  const symbol = o.sellingcurrencysymbol ?? o.sellingcurrency;
  if (symbol !== undefined && !(typeof symbol === 'string' && USD_SYMBOLS.has(symbol.trim().toUpperCase())))
    throw new RcUnavailableError('balance_currency_not_usd');
  const available = rcDecimalToMinorFloor(o.availablebalance);
  if (available !== null) return available;
  const selling = rcDecimalToMinorFloor(o.sellingcurrencybalance);
  if (selling === null) throw new RcUnavailableError('balance_field_missing');
  const locked = o.lockedbalance === undefined ? 0 : rcDecimalToMinorFloor(o.lockedbalance);
  if (locked === null) throw new RcUnavailableError('balance_field_invalid');
  return selling - Math.abs(locked);
}

/** Result of `POST /api/gapps/{region}/add.json`: an entity/order id, or an RC error object. */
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
  return {
    ok: true,
    rcOrderId,
    ...(debit !== null && debit !== 0 ? { debitUsdMinor: Math.abs(debit) } : {}),
  };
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

  /** Returns the status and parsed JSON (null body when not JSON), or null on no answer; never throws. */
  private async call(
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
      // Deliberately not the error object or message: fetch/proxy errors can echo the request URL (RC
      // credentials) or the proxy address.
      this.opts.logger.warn('reseller provider request failed', {
        path,
        errorName: err instanceof Error ? err.name : 'unknown',
      });
      return null;
    }
  }

  async getBalance(): Promise<{ availableUsdMinor: number }> {
    // Documented by RC as GET with query parameters: this URL carries the credentials, so it is never
    // logged here, and an egress proxy in front must tunnel HTTPS (CONNECT) without logging URLs.
    if (this.proxyMissing) throw new RcUnavailableError(RC_PROXY_NOT_CONFIGURED);
    const r = await this.call('GET', '/api/billing/reseller-balance.json', this.auth());
    if (!r) throw new RcUnavailableError('network');
    if (r.status < 200 || r.status >= 300) throw new RcUnavailableError(`http_${r.status}`);
    return { availableUsdMinor: parseRcBalance(r.body) };
  }

  async addWorkspaceOrder(req: RcWorkspaceOrderRequest): Promise<RcOrderResult> {
    // Definitive refusal: nothing was sent, so the order certainly does not exist at RC.
    if (this.proxyMissing) return { ok: false, reason: RC_PROXY_NOT_CONFIGURED };
    const params = this.auth();
    params.set('domain-name', req.domain);
    params.set('months', String(req.months));
    params.set('no-of-accounts', String(req.seats));
    params.set('customer-id', req.customerId);
    params.set('plan-id', req.planId);
    params.set('invoice-option', 'NoInvoice');
    const r = await this.call('POST', `/api/gapps/${encodeURIComponent(this.opts.region)}/add.json`, params);
    // No answer: the order may or may not exist at RC. Fail closed; humans check RC before any retry.
    if (!r) return { ok: false, reason: 'rc_unavailable' };
    const parsed = parseRcAddOrder(r.body);
    if (parsed.ok && (r.status < 200 || r.status >= 300)) return { ok: false, reason: 'rc_unavailable' };
    this.opts.logger.info('reseller provider order call', {
      orderId: req.orderId,
      httpStatus: r.status,
      outcome: parsed.ok ? 'ok' : parsed.reason,
    });
    return parsed;
  }
}
