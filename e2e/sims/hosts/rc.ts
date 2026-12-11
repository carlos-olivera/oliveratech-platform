import { addOrderForm, adminAddForm, balanceQuery, detailsQuery } from '../../lib/contracts/rc.js';
import { sendJson } from '../http.js';
import type { RequestCtx, World } from '../world.js';

/**
 * Reseller provider simulator, shaped by the calls of src/adapters/reseller-provider/http-client.ts: balance
 * (GET, query), add order and admin add (POST, form body), order details (GET, query). Orders are created
 * InActive / WAITING_FOR_ADMIN_DETAILS and become Active only after a successful admin add (provider behaviour
 * for new Workspace orders); a second admin add for the same order is refused. Faults (keyed by domain or
 * order id): add order `rejected` / `5xx` / `hang`; admin add `rejected` (permanent), `transient` (503),
 * `temporary` (200 + "try again later"), `created_then_drop` (admin created, answer lost); details `5xx` /
 * `error`. Requests that did not arrive through the CONNECT proxy are refused (production is IP allow-listed).
 */
export interface RcOrder {
  entityid: number;
  domain: string;
  seats: number;
  months: number;
  planId: string;
  currentstatus: 'Active' | 'InActive';
  orderstatus: string[];
  autorenew: boolean;
  adminAddCalls: number;
  adminEmail: string | null;
}

export const rcState = {
  balance: 50_000.0,
  locked: 0.0,
  symbol: 'BOB',
  /** Sim's own fictitious wholesale price per seat-month (BOB), debited from the balance. */
  unitCost: 40.0,
  orders: new Map<number, RcOrder>(),
  nextId: 70_000_001,
};

export const findRcOrderByDomain = (domain: string) =>
  [...rcState.orders.values()].filter((o) => o.domain === domain);

function formOf(raw: Buffer): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
}

export async function handleRc(ctx: RequestCtx, world: World): Promise<void> {
  const { method, url, res } = ctx;
  const path = url.pathname;
  const s = world.secrets;
  const credsOk = (p: Record<string, string>) =>
    p['auth-userid'] === s.rcAuthUserId && p['api-key'] === s.rcApiKey;

  if (!ctx.viaTunnel) {
    ctx.log({ route: `${method} ${path}`, status: 403, keys: {}, reqOk: false, issues: ['not_via_proxy'] });
    return sendJson(res, 403, { status: 'ERROR', message: 'Access denied for this IP' });
  }

  if (method === 'GET' && path === '/api/billing/reseller-balance.json') {
    const q = Object.fromEntries(url.searchParams);
    const v = balanceQuery.safeParse(q);
    const ok = v.success && credsOk(q) && q['reseller-id'] === s.rcAuthUserId;
    const fault = world.faults.take('rc', 'GET balance', {});
    const route = 'GET /api/billing/reseller-balance.json';
    if (!ok) {
      ctx.log({ route, status: 200, keys: {}, reqOk: false, issues: ['credentials_or_shape'] });
      return sendJson(res, 200, { status: 'ERROR', message: 'Invalid credentials' });
    }
    if (fault?.kind === '5xx') {
      ctx.log({ route, status: 503, keys: {}, reqOk: true, fault: fault.kind });
      return sendJson(res, 503, { status: 'ERROR', message: 'Service unavailable' });
    }
    ctx.log({ route, status: 200, keys: {}, reqOk: true, ...(fault ? { fault: fault.kind } : {}) });
    return sendJson(res, 200, {
      sellingcurrencysymbol: rcState.symbol,
      sellingcurrencybalance: rcState.balance,
      sellingcurrencylockedbalance: rcState.locked,
    });
  }

  const add = /^\/api\/gapps\/([a-z]{2,8})\/add\.json$/.exec(path);
  if (method === 'POST' && add) {
    const form = formOf(ctx.raw);
    const v = addOrderForm.safeParse(form);
    const keys = { domain: form['domain-name'] ?? '' };
    const route = 'POST /api/gapps/:region/add.json';
    const issues = v.success ? [] : v.error.issues.map((i) => `${i.path.join('.')}:${i.code}`);
    if (!credsOk(form)) issues.push('credentials');
    if (form['customer-id'] !== s.rcCustomerId) issues.push('customer-id');
    const reqOk = issues.length === 0;
    const fault = world.faults.take('rc', route, keys);
    const body = { ...form, 'api-key': '[redacted]' };
    if (!reqOk) {
      ctx.log({ route, status: 200, keys, reqOk, issues, body });
      return sendJson(res, 200, { status: 'ERROR', message: 'Invalid parameters' });
    }
    if (fault?.kind === 'rejected') {
      ctx.log({ route, status: 200, keys, reqOk, body, fault: fault.kind });
      return sendJson(res, 200, { status: 'ERROR', message: 'Order could not be processed' });
    }
    if (fault?.kind === '5xx') {
      ctx.log({ route, status: 503, keys, reqOk, body, fault: fault.kind });
      return sendJson(res, 503, { status: 'ERROR', message: 'Service unavailable' });
    }
    if (fault?.kind === 'hang') {
      ctx.log({ route, status: 0, keys, reqOk, body, fault: fault.kind });
      setTimeout(() => ctx.req.socket.destroy(), Number(fault.params.ms ?? 17_000)).unref();
      return;
    }
    const seats = Number(form['no-of-accounts']);
    const months = Number(form.months);
    const cost = Math.round(seats * months * rcState.unitCost * 100) / 100;
    const order: RcOrder = {
      entityid: rcState.nextId++,
      domain: form['domain-name'] as string,
      seats,
      months,
      planId: form['plan-id'] as string,
      currentstatus: 'InActive',
      orderstatus: ['WAITING_FOR_ADMIN_DETAILS'],
      autorenew: fault?.kind === 'autorenew_on',
      adminAddCalls: 0,
      adminEmail: null,
    };
    rcState.orders.set(order.entityid, order);
    rcState.balance = Math.round((rcState.balance - cost) * 100) / 100;
    ctx.log({
      route,
      status: 200,
      keys: { ...keys, rcOrderId: String(order.entityid) },
      reqOk,
      body,
      ...(fault ? { fault: fault.kind } : {}),
    });
    return sendJson(res, 200, {
      entityid: order.entityid,
      actionstatus: 'Success',
      actiontypedesc: `Addition of Google Apps Order for ${order.domain}`,
      description: order.domain,
      sellingamount: (-cost).toFixed(2),
      ...(order.autorenew ? { autorenew: true } : {}),
    });
  }

  const admin = /^\/api\/gapps\/([a-z]{2,8})\/admin\/add\.json$/.exec(path);
  if (method === 'POST' && admin) {
    const form = formOf(ctx.raw);
    const v = adminAddForm.safeParse(form);
    const order = rcState.orders.get(Number(form['order-id']));
    const keys = { rcOrderId: form['order-id'] ?? '', domain: order?.domain ?? '' };
    const route = 'POST /api/gapps/:region/admin/add.json';
    const issues = v.success ? [] : v.error.issues.map((i) => `${i.path.join('.')}:${i.code}`);
    if (!credsOk(form)) issues.push('credentials');
    if (!order) issues.push('unknown_order');
    const body = { ...form, 'api-key': '[redacted]' };
    const fault = world.faults.take('rc', route, keys);
    if (order) order.adminAddCalls += 1;
    if (issues.length) {
      ctx.log({ route, status: 200, keys, reqOk: false, issues, body });
      return sendJson(res, 200, { status: 'ERROR', message: 'Invalid parameters' });
    }
    const o = order as RcOrder;
    // Stateful: an order whose admin already exists refuses a second admin (a blind retry is visible).
    if (o.adminEmail !== null) {
      ctx.log({ route, status: 200, keys, reqOk: true, body, issues: ['admin_already_exists'] });
      return sendJson(res, 200, { status: 'ERROR', message: 'Admin details already added for this order' });
    }
    if (fault?.kind === 'rejected') {
      ctx.log({ route, status: 200, keys, reqOk: true, body, fault: fault.kind });
      return sendJson(res, 200, { status: 'ERROR', message: 'Admin details rejected' });
    }
    if (fault?.kind === 'transient') {
      ctx.log({ route, status: 503, keys, reqOk: true, body, fault: fault.kind });
      return sendJson(res, 503, {
        status: 'ERROR',
        message: 'Service temporarily unavailable, try again later',
      });
    }
    if (fault?.kind === 'temporary') {
      // 200 + ERROR whose message reads as momentary (the adapter classifies it as transient).
      ctx.log({ route, status: 200, keys, reqOk: true, body, fault: fault.kind });
      return sendJson(res, 200, {
        status: 'ERROR',
        message: 'Temporarily unable to process, try again later',
      });
    }
    o.adminEmail = form['email-address'] ?? null;
    o.currentstatus = 'Active';
    o.orderstatus = [];
    if (fault?.kind === 'created_then_drop') {
      // The admin IS created, but the answer never arrives (connection dropped): the platform must read the
      // order details back before any retry instead of adding the admin again.
      ctx.log({ route, status: 0, keys, reqOk: true, body, fault: fault.kind });
      ctx.req.socket.destroy();
      return;
    }
    ctx.log({ route, status: 200, keys, reqOk: true, body, ...(fault ? { fault: fault.kind } : {}) });
    return sendJson(res, 200, { status: 'success' });
  }

  const details = /^\/api\/gapps\/([a-z]{2,8})\/details\.json$/.exec(path);
  if (method === 'GET' && details) {
    const q = Object.fromEntries(url.searchParams);
    const v = detailsQuery.safeParse(q);
    const order = rcState.orders.get(Number(q['order-id']));
    const keys = { rcOrderId: q['order-id'] ?? '', domain: order?.domain ?? '' };
    const route = 'GET /api/gapps/:region/details.json';
    const ok = v.success && credsOk(q) && !!order;
    const fault = world.faults.take('rc', route, keys);
    if (ok && fault?.kind === '5xx') {
      ctx.log({ route, status: 503, keys, reqOk: true, fault: fault.kind });
      return sendJson(res, 503, { status: 'ERROR', message: 'Service unavailable' });
    }
    if (ok && fault?.kind === 'error') {
      ctx.log({ route, status: 200, keys, reqOk: true, fault: fault.kind });
      return sendJson(res, 200, { status: 'ERROR', message: 'Unable to fetch order details' });
    }
    ctx.log({ route, status: 200, keys, reqOk: ok });
    if (!ok || !order) return sendJson(res, 200, { status: 'ERROR', message: 'Order not found' });
    return sendJson(res, 200, {
      entityid: order.entityid,
      domainname: order.domain,
      currentstatus: order.currentstatus,
      orderstatus: order.orderstatus,
      noofaccounts: order.seats,
      autorenew: order.autorenew,
    });
  }

  ctx.log({ route: 'unknown', status: 404, keys: {}, reqOk: false, unknown: true });
  return sendJson(res, 404, { status: 'ERROR', message: 'Unknown API' });
}
