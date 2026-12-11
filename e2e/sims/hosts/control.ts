import { suiteMxDomains } from '../dns.js';
import { bearerOf, parseJson, sendJson } from '../http.js';
import type { RequestCtx, World } from '../world.js';
import { deliverPayEvent, findCharge, type PayEventOptions } from './pay.js';
import { findRcOrderByDomain, rcState } from './rc.js';
import { registerInbound } from './sinks.js';

/** Control API (runner only; bearer = per-run control token). Not part of any provider surface. */
export async function handleControl(ctx: RequestCtx, world: World): Promise<void> {
  const { method, url, res } = ctx;
  if (bearerOf(ctx.req) !== world.secrets.controlToken)
    return sendJson(res, 401, { error: 'unauthenticated' });
  const body = (parseJson(ctx.raw) ?? {}) as Record<string, unknown>;
  const p = url.pathname;

  if (method === 'GET' && p === '/control/health') return sendJson(res, 200, { ok: true });
  if (method === 'POST' && p === '/control/scenario') {
    world.ledger.scenario = typeof body.id === 'string' ? body.id : null;
    return sendJson(res, 200, { ok: true, seq: world.ledger.entries.at(-1)?.seq ?? 0 });
  }
  if (method === 'GET' && p === '/control/ledger') {
    const since = Number(url.searchParams.get('since') ?? '0');
    return sendJson(res, 200, { entries: world.ledger.since(since) });
  }
  if (method === 'GET' && p === '/control/seq')
    return sendJson(res, 200, { seq: world.ledger.entries.at(-1)?.seq ?? 0 });
  if (method === 'POST' && p === '/control/faults') {
    const f = world.faults.arm({
      host: String(body.host),
      route: String(body.route),
      match: (body.match as Record<string, string>) ?? {},
      kind: String(body.kind),
      times: Number(body.times ?? 1),
      params: (body.params as Record<string, unknown>) ?? {},
    });
    return sendJson(res, 200, { id: f.id });
  }
  if (method === 'DELETE' && p === '/control/faults') {
    world.faults.clear();
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/control/faults') return sendJson(res, 200, { armed: world.faults.armed() });
  if (method === 'POST' && p === '/control/pay') {
    const r = await deliverPayEvent(world, body as PayEventOptions);
    return sendJson(res, r.charge ? 200 : 404, r);
  }
  if (method === 'GET' && p === '/control/charge') {
    const c = findCharge({
      chargeId: url.searchParams.get('chargeId') ?? undefined,
      quoteId: url.searchParams.get('quoteId') ?? undefined,
    });
    return sendJson(res, c ? 200 : 404, { charge: c?.data ?? null, qrId: c?.qrId ?? null });
  }
  if (method === 'POST' && p === '/control/rc/balance') {
    if (typeof body.balance === 'number') rcState.balance = body.balance;
    if (typeof body.locked === 'number') rcState.locked = body.locked;
    if (typeof body.symbol === 'string') rcState.symbol = body.symbol;
    return sendJson(res, 200, { balance: rcState.balance, locked: rcState.locked, symbol: rcState.symbol });
  }
  if (method === 'GET' && p === '/control/rc/orders') {
    const domain = url.searchParams.get('domain');
    const orders = domain ? findRcOrderByDomain(domain) : [...rcState.orders.values()];
    return sendJson(res, 200, { orders, balance: rcState.balance });
  }
  if (method === 'POST' && p === '/control/proxy') {
    if (typeof body.down === 'boolean') world.proxy.down = body.down;
    // Going down (or an explicit reset) also breaks the tunnels kept alive by the client's connection pool.
    const dropped = world.proxy.tunnels.size;
    if (body.down === true || body.dropTunnels === true) for (const s of world.proxy.tunnels) s.destroy();
    return sendJson(res, 200, { down: world.proxy.down, dropped });
  }
  if (method === 'GET' && p === '/control/proxy')
    return sendJson(res, 200, { down: world.proxy.down, connects: world.proxy.connects });
  if (method === 'POST' && p === '/control/resend/inbound') {
    const id = registerInbound(body as Parameters<typeof registerInbound>[0]);
    return sendJson(res, 200, { id });
  }
  if (method === 'POST' && p === '/control/dns/suite-mx') {
    if (typeof body.domain !== 'string') return sendJson(res, 400, { error: 'domain required' });
    suiteMxDomains.add(body.domain.toLowerCase().replace(/\.$/, ''));
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/control/dns-log') return sendJson(res, 200, { entries: world.dnsLog });
  return sendJson(res, 404, { error: 'unknown control route' });
}
