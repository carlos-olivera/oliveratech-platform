import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { CliUsageError, fxSetInput, limitsSetInput, parseFlags } from '../../src/cli/rc-admin-args.js';
import {
  bpsToPct,
  changeBasisPoints,
  convertCaps,
  exceedsChange,
  parsePositiveUsdMinor,
  parseRateMicros6,
  RcAdminError,
  rateToString,
} from '../../src/domain/rc-limits.js';
import {
  createHttpServer,
  RC_FX_ROUTE,
  RC_LIMITS_ROUTE,
  RC_RELEASE_ROUTE,
  type HttpOptions,
} from '../../src/http/server.js';
import { StaticPriceTable } from '../../src/domain/pricing/price-table.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import {
  confirmContact,
  createHarness,
  type Harness,
  payQuote,
  TEST_FINANCE_EMAIL,
  TEST_FX,
  verifyLeadContact,
  settleDiscountStep,
} from '../helpers/harness.js';

/**
 * DB-backed reseller provider caps (USD) and the USD→BOB FX rate (docs/reseller-provider-balance.md §13). The
 * harness clock starts 2026-03-10T12:00Z (08:00 La Paz); the stored rate is the fictitious TEST_FX 10.00
 * (stored at harness creation). Caps and figures are fictitious examples.
 */
const LIMITS_TOKEN = 'limits-admin-token-fixture-not-a-real-secret-00';
const RELEASE_TOKEN = 'release-token-fixture-not-a-real-secret-0000';
const TODAY = '2026-03-10';
const BCB = 'https://www.bcb.gob.bo/?q=cotizaciones';
const who = { reason: 'El propietario lo pidió en el chat', requestedBy: 'Owner (test) via OliveraTech CEO' };

/** Harness with the example env caps (USD 100 / 400, as in .env.example). */
const prodCaps = (o: { balanceMinor?: number; accountCurrency?: string } = {}) =>
  createHarness({
    rc: {
      balanceMinor: o.balanceMinor ?? 0,
      maxOrderUsdMinor: 100_00,
      maxDayUsdMinor: 400_00,
      ...(o.accountCurrency ? { accountCurrency: o.accountCurrency } : {}),
    },
  });
const rcOf = (h: Harness) => {
  const rc = h.services.rc;
  if (!rc) throw new Error('rc disabled');
  return rc;
};
const tags = (h: Harness, tag: string) => h.email.sent.filter((m) => m.tag === tag);
const events = (h: Harness, event: string) => (h.financeWebhook?.sent ?? []).filter((d) => d.event === event);
const rejects = async (p: Promise<unknown>, code: string, status?: number) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(RcAdminError);
  expect((e as RcAdminError).code).toBe(code);
  if (status) expect((e as RcAdminError).status).toBe(status);
};

let seq = 0;
async function quote(h: Harness, o: { sku?: string; quantity?: number; termMonths?: number } = {}) {
  const lead = await h.call('sales', 'upsert_lead', { channel: 'email', handle: `c+${++seq}@example.com` });
  await verifyLeadContact(h, lead.data.lead_id);
  return h.call('sales', 'create_quote', {
    lead_id: lead.data.lead_id,
    product_type: 'workspace',
    sku: o.sku ?? 'ws-starter',
    quantity: o.quantity ?? 2,
    ...(o.termMonths !== undefined ? { term_months: o.termMonths } : {}),
    facts: { domain: 'example-customer.test' },
  });
}

describe('caps/FX: exact decimal rules', () => {
  it('USD amounts: positive, ≤ 2 decimals, no exponent/sign/NaN', () => {
    expect(parsePositiveUsdMinor('100')).toBe(10_000);
    expect(parsePositiveUsdMinor('100.00')).toBe(10_000);
    expect(parsePositiveUsdMinor(400)).toBe(40_000);
    expect(parsePositiveUsdMinor(99.99)).toBe(9_999);
    for (const bad of [
      '0',
      '0.00',
      '-1',
      '1e3',
      '1.234',
      'NaN',
      '',
      ' ',
      null,
      Number.NaN,
      Infinity,
      '+5',
      '5,00',
    ])
      expect(parsePositiveUsdMinor(bad)).toBeNull();
  });

  it('rates: ≤ 6 decimals as exact micros; caps = floor(USD × rate) with integer math', () => {
    expect(parseRateMicros6('10.25')).toBe(10_250_000n);
    expect(parseRateMicros6(10.25)).toBe(10_250_000n);
    expect(parseRateMicros6('10.2500001')).toBeNull();
    expect(parseRateMicros6('0')).toBeNull();
    expect(rateToString(10_250_000n)).toBe('10.25');
    expect(rateToString(10_000_000n)).toBe('10.00');
    expect(rateToString(12_345_678n)).toBe('12.345678');
    expect(convertCaps({ maxOrderUsdMinor: 100_00, maxDayUsdMinor: 400_00 }, 10_000_000n)).toEqual({
      maxOrderMinor: 100_000,
      maxDayMinor: 400_000,
    });
    // 100 × 12.345678 = 1234.5678 → 1234.56 (floored, no float drift).
    expect(convertCaps({ maxOrderUsdMinor: 100_00, maxDayUsdMinor: 100_00 }, 12_345_678n).maxOrderMinor).toBe(
      123_456,
    );
    expect(convertCaps({ maxOrderUsdMinor: 1, maxDayUsdMinor: 1 }, 6_960_000n).maxOrderMinor).toBe(6);
  });

  it('±10 % guard is exact at the boundary', () => {
    expect(exceedsChange(10_000_000n, 11_000_000n, 10)).toBe(false); // +10.00 %
    expect(exceedsChange(10_000_000n, 11_000_001n, 10)).toBe(true);
    expect(exceedsChange(10_000_000n, 9_000_000n, 10)).toBe(false); // −10.00 %
    expect(exceedsChange(10_000_000n, 8_999_999n, 10)).toBe(true);
    expect(bpsToPct(changeBasisPoints(10_000_000n, 10_497_999n))).toBe('4.97'); // truncated
    expect(bpsToPct(changeBasisPoints(10_000_000n, 9_000_000n))).toBe('-10.00');
  });
});

describe('RcLimitsService: caps (USD) converted with the stored FX rate', () => {
  it('env caps USD 100 / 400 → Bs 1000 / Bs 4000 at the stored rate 10.00; GET view', async () => {
    const h = await prodCaps();
    const v = await rcOf(h).limits.limitsView();
    expect(v).toMatchObject({
      currency: 'BOB',
      limits: {
        currency: 'USD',
        max_order_usd: '100.00',
        max_day_usd: '400.00',
        source: 'env_default',
        effective_until: null,
        reverts_to: null,
      },
      fx: {
        pair: 'USD/BOB',
        rate: '10.00',
        source: 'db',
        source_url: TEST_FX.sourceUrl,
        rate_date: TEST_FX.rateDate,
        stale: false,
      },
      caps: { currency: 'BOB', order_cap_account_currency: '1000.00', day_cap_account_currency: '4000.00' },
      ceilings: { currency: 'USD', max_order_usd: '900.00', max_day_usd: '1900.00' },
      audit: [],
    });
  });

  it('a change applies at once (no restart), is audited and notified once; dry run writes nothing', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_000_00 } }); // USD 15 / 25 → Bs 150 / 250
    const held = await quote(h, { sku: 'ws-standard', quantity: 9 }); // Bs 237.60
    expect(held.data.hold_reason).toBe('rc_order_usd_cap_exceeded');
    const rc = rcOf(h);

    const dry = await rc.limits.setLimits({ orderUsd: '24', ...who, dryRun: true, actor: 'admin_endpoint' });
    expect(dry).toMatchObject({
      status: 'dry_run',
      audit_id: null,
      old: { max_order_usd: '15.00', max_day_usd: '25.00', source: 'env_default' },
      new: { max_order_usd: '24.00', max_day_usd: '25.00', effective_until: null },
      effective_caps: { currency: 'BOB', fx_rate: '10.00', order_cap: '240.00', day_cap: '250.00' },
    });
    await rc.flush();
    expect(await h.repos.rc.getLimits()).toBeNull();
    expect(await h.repos.rc.listAdminAudit(['limits'], 10)).toEqual([]);
    expect(tags(h, 'rc_limits_changed')).toEqual([]);

    const r = await rc.limits.setLimits({
      orderUsd: 24,
      ...who,
      requestId: 'lim-1',
      actor: 'admin_endpoint',
    });
    expect(r).toMatchObject({ status: 'ok', replayed: false, request_id: 'lim-1', currency: 'USD' });
    // Same process, no restart, no cache wait: the next quote sees the new cap.
    const ok = await quote(h, { sku: 'ws-standard', quantity: 9 });
    expect(ok.data.order_state).toBe('quoted');
    expect(ok.data.fulfillment_mode).toBe('reserved');

    const audit = await h.repos.rc.listAdminAudit(['limits'], 10);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      requestId: 'lim-1',
      kind: 'limits',
      oldValue: { currency: 'USD', max_order_usd: '15.00', max_day_usd: '25.00', source: 'env_default' },
      newValue: { currency: 'USD', max_order_usd: '24.00', max_day_usd: '25.00' },
      forced: false,
      requestedBy: who.requestedBy,
      reason: who.reason,
      actor: 'admin_endpoint',
    });
    await rc.flush();
    const [mail] = tags(h, 'rc_limits_changed');
    expect(mail?.to).toBe(TEST_FINANCE_EMAIL);
    for (const line of [
      'Tope por pedido: USD 15.00 → USD 24.00',
      'Tope por día: USD 25.00 → USD 25.00',
      'BOB 240.00 por pedido, BOB 250.00 por día',
      `Pedido por: ${who.requestedBy}`,
      `Motivo: ${who.reason}`,
      'Request id: lim-1',
    ])
      expect(mail?.text).toContain(line);
    const [d] = events(h, 'rc.limits.changed');
    expect(d?.payload).toMatchObject({
      event: 'rc.limits.changed',
      currency: 'BOB',
      order: null,
      balance: { rc_balance: null, available: null, shortfall: null },
      limits: {
        kind: 'limits',
        old: { max_order_usd: '15.00', max_day_usd: '25.00', effective_until: null },
        new: { max_order_usd: '24.00', max_day_usd: '25.00', effective_until: null },
        order_cap: '240.00',
        day_cap: '250.00',
        fx_rate: '10.00',
        request_id: 'lim-1',
        actor: 'admin_endpoint',
      },
    });

    // Idempotent replay: same id + same payload → the original result, nothing new.
    const again = await rc.limits.setLimits({ orderUsd: '24.00', ...who, requestId: 'lim-1', actor: 'cli' });
    expect(again).toMatchObject({ status: 'ok', replayed: true, audit_id: r.audit_id, new: r.new });
    // Same id, different payload → 409.
    await rejects(
      rc.limits.setLimits({ orderUsd: '21', ...who, requestId: 'lim-1', actor: 'cli' }),
      'request_id_conflict',
      409,
    );
    await rc.flush();
    expect(await h.repos.rc.listAdminAudit(['limits'], 10)).toHaveLength(1);
    expect(tags(h, 'rc_limits_changed')).toHaveLength(1);
    expect(events(h, 'rc.limits.changed')).toHaveLength(1);
    // Rollback = POST the previous values.
    await rc.limits.setLimits({ orderUsd: '15', ...who, actor: 'admin_endpoint' });
    expect((await rc.limits.effective()).caps.maxOrderMinor).toBe(15_000);
  });

  it('validation matrix', async () => {
    const h = await prodCaps();
    const l = rcOf(h).limits;
    const base = { ...who, actor: 'admin_endpoint' as const };
    for (const v of ['1e3', '-1', '0', '1.234', 'abc', Number.NaN])
      await rejects(l.setLimits({ ...base, orderUsd: v }), 'invalid_amount', 400);
    await rejects(l.setLimits({ ...base }), 'amount_required');
    await rejects(l.setLimits({ ...base, orderUsd: '500' }), 'order_exceeds_day'); // merged with day 400
    await rejects(l.setLimits({ ...base, orderUsd: '900.01', dayUsd: '1100' }), 'above_ceiling');
    await rejects(l.setLimits({ ...base, dayUsd: '1900.01' }), 'above_ceiling');
    await rejects(l.setLimits({ ...base, orderUsd: '100', dayUsd: '400' }), 'no_change');
    await rejects(
      l.setLimits({ ...base, orderUsd: '400', effectiveUntil: '2026-03-10T11:00:00Z' }),
      'invalid_effective_until',
    );
    await rejects(
      l.setLimits({ ...base, orderUsd: '400', effectiveUntil: '2026-04-10T12:00:01Z' }),
      'invalid_effective_until',
    );
    await rejects(
      l.setLimits({ ...base, orderUsd: '400', effectiveUntil: 'mañana' }),
      'invalid_effective_until',
    );
    await rejects(
      l.setLimits({ ...base, orderUsd: '400', effectiveUntil: '2026-03-11' }),
      'invalid_effective_until',
    );
    await rejects(l.setLimits({ ...base, orderUsd: '400', reason: ' ' }), 'invalid_reason');
    await rejects(l.setLimits({ ...base, orderUsd: '400', reason: 'x'.repeat(501) }), 'invalid_reason');
    await rejects(l.setLimits({ ...base, orderUsd: '400', reason: 'a\u0000b' }), 'invalid_reason');
    await rejects(l.setLimits({ ...base, orderUsd: '400', requestedBy: '' }), 'invalid_requested_by');
    await rejects(
      l.setLimits({ ...base, orderUsd: '400', requestedBy: 'x'.repeat(121) }),
      'invalid_requested_by',
    );
    await rejects(l.setLimits({ ...base, orderUsd: '400', requestId: 'has spaces' }), 'invalid_request_id');
    expect(await h.repos.rc.listAdminAudit(['limits'], 10)).toEqual([]);
    // Exactly at the ceilings is fine.
    const ok = await l.setLimits({ ...base, orderUsd: '900', dayUsd: '1900' });
    expect(ok.effective_caps).toMatchObject({ order_cap: '9000.00', day_cap: '19000.00' });
  });

  it('temporary raise: auto-reverts on read once (one audit row, one notification), even with concurrent reads', async () => {
    const h = await prodCaps();
    const rc = rcOf(h);
    await rc.limits.setLimits({ orderUsd: '150', ...who, actor: 'cli' });
    const t = await rc.limits.setLimits({
      orderUsd: '250',
      dayUsd: '800',
      effectiveUntil: '2026-03-10T14:00:00.000Z',
      ...who,
      actor: 'cli',
    });
    expect(t.new).toEqual({
      max_order_usd: '250.00',
      max_day_usd: '800.00',
      effective_until: '2026-03-10T14:00:00.000Z',
    });
    expect((await rc.limits.limitsView()).limits.reverts_to).toEqual({
      max_order_usd: '150.00',
      max_day_usd: '400.00',
    });
    // A second temporary change keeps the permanent values to return to.
    await rc.limits.setLimits({
      orderUsd: '700',
      effectiveUntil: '2026-03-10T15:00:00.000Z',
      ...who,
      actor: 'cli',
    });
    expect((await rc.limits.limitsView()).limits.reverts_to).toEqual({
      max_order_usd: '150.00',
      max_day_usd: '400.00',
    });
    h.clock.advanceHours(4);
    const [a, b] = await Promise.all([
      rc.limits.effective({ fresh: true }),
      rc.limits.effective({ fresh: true }),
    ]);
    expect(a.maxOrderUsdMinor).toBe(150_00);
    expect(b.maxOrderUsdMinor).toBe(150_00);
    expect(a.caps.maxOrderMinor).toBe(150_000);
    await rc.limits.effective({ fresh: true });
    await rc.flush();
    const reverts = await h.repos.rc.listAdminAudit(['limits_revert_expired'], 10);
    expect(reverts).toHaveLength(1);
    expect(reverts[0]).toMatchObject({ actor: 'system', requestedBy: 'system' });
    expect(events(h, 'rc.limits.reverted')).toHaveLength(1);
    expect(tags(h, 'rc_limits_reverted')).toHaveLength(1);
    expect(await h.repos.rc.getLimits()).toMatchObject({ maxOrderUsdMinor: 150_00, effectiveUntil: null });
  });

  it('ceilings clamp stored values (logged)', async () => {
    const h = await prodCaps();
    await h.repos.rc.insertAdminAudit({
      id: 'rcadm_fixture',
      requestId: 'fixture',
      kind: 'limits',
      oldValue: null,
      newValue: {},
      forced: false,
      effectiveUntil: null,
      requestedBy: 'test',
      reason: 'fixture',
      actor: 'cli',
      requestHash: null,
      createdAt: h.clock.now(),
    });
    await h.repos.rc.upsertLimits({
      maxOrderUsdMinor: 9000_00,
      maxDayUsdMinor: 9000_00,
      effectiveUntil: null,
      previousOrderUsdMinor: null,
      previousDayUsdMinor: null,
      updatedAt: h.clock.now(),
      auditId: 'rcadm_fixture',
    });
    const e = await rcOf(h).limits.effective({ fresh: true });
    expect(e).toMatchObject({ maxOrderUsdMinor: 900_00, maxDayUsdMinor: 1900_00, clamped: true });
    expect(h.logLines.some((l) => l.includes('rc_limits_clamped_to_ceiling'))).toBe(true);
  });
});

describe('RcLimitsService: FX rate (USD/BOB)', () => {
  const fx = (o: Partial<Parameters<ReturnType<typeof rcOf>['limits']['setFx']>[0]> = {}) => ({
    currencyPair: 'USD/BOB',
    rate: '10.50',
    sourceUrl: BCB,
    rateDate: TODAY,
    ...who,
    actor: 'admin_endpoint' as const,
    ...o,
  });

  it('a new rate changes the converted caps at once; audited; notified once with old → new', async () => {
    const h = await prodCaps();
    const rc = rcOf(h);
    expect((await rc.limits.effective()).caps.maxOrderMinor).toBe(100_000);
    const r = await rc.limits.setFx(fx({ requestId: 'fx-2026-03-10' }));
    expect(r).toMatchObject({
      status: 'ok',
      pair: 'USD/BOB',
      old: { rate: '10.00', source: 'db', source_url: TEST_FX.sourceUrl, rate_date: TEST_FX.rateDate },
      new: { rate: '10.50', source_url: BCB, rate_date: TODAY },
      change_pct: '5.00',
      forced: false,
      effective_caps: { order_cap: '1050.00', day_cap: '4200.00' },
    });
    expect((await rc.limits.effective()).caps).toEqual({ maxOrderMinor: 105_000, maxDayMinor: 420_000 });
    // Retry of the same daily request id is idempotent.
    expect(await rc.limits.setFx(fx({ requestId: 'fx-2026-03-10' }))).toMatchObject({ replayed: true });
    await rc.flush();
    const [mail] = tags(h, 'rc_fx_rate_changed');
    expect(mail?.subject).toBe('[RC] Tipo de cambio USD/BOB actualizado: 10.00 → 10.50');
    expect(mail?.text).toContain('Tipo de cambio: 10.00 → 10.50 (5.00 %)');
    expect(mail?.text).toContain(`Fuente: ${BCB}`);
    expect(events(h, 'rc.fx_rate.changed')).toHaveLength(1);
    expect(events(h, 'rc.fx_rate.changed')[0]?.payload.fx).toMatchObject({
      pair: 'USD/BOB',
      old_rate: '10.00',
      rate: '10.50',
      forced: false,
      request_id: 'fx-2026-03-10',
    });
    const audit = await h.repos.rc.listAdminAudit(['fx_rate'], 10);
    expect(audit.map((a) => a.requestId)).toEqual(['fx-2026-03-10', TEST_FX.requestId]);
    // Same rate again (daily confirmation): audited, age refreshed, no notification.
    h.clock.advanceHours(24);
    await rc.limits.setFx(fx({ rateDate: '2026-03-11', requestId: 'fx-2026-03-11' }));
    await rc.flush();
    expect(events(h, 'rc.fx_rate.changed')).toHaveLength(1);
    expect((await rc.limits.fxRateView()).age_hours).toBe(0);
  });

  it('±10 % guard vs the stored rate, force + reason ≥ 20 chars; absolute bounds even with force', async () => {
    const h = await prodCaps();
    const l = rcOf(h).limits;
    await rejects(l.setFx(fx({ rate: '11.01' })), 'fx_change_too_large', 409);
    await rejects(l.setFx(fx({ rate: '8.99' })), 'fx_change_too_large', 409);
    await rejects(
      l.setFx(fx({ rate: '11.01', force: true, reason: 'corto' })),
      'force_reason_too_short',
      400,
    );
    await rejects(l.setFx(fx({ rate: '21', force: true })), 'rate_out_of_bounds', 400);
    await rejects(l.setFx(fx({ rate: '2.99', force: true })), 'rate_out_of_bounds', 400);
    expect(await l.setFx(fx({ rate: '11.00', dryRun: true }))).toMatchObject({
      status: 'dry_run',
      forced: false,
    });
    const forced = await l.setFx(
      fx({ rate: '11.01', force: true, reason: 'Devaluación oficial anunciada por el BCB' }),
    );
    expect(forced).toMatchObject({ status: 'ok', forced: true, change_pct: '10.10' });
    expect((await h.repos.rc.listAdminAudit(['fx_rate'], 1))[0]?.forced).toBe(true);
    await rcOf(h).flush();
    expect(tags(h, 'rc_fx_rate_changed')[0]?.text).toContain('FORZADO');
  });

  it('validation: pair, rate, https source_url, rate_date window, dry run writes nothing', async () => {
    const h = await prodCaps();
    const l = rcOf(h).limits;
    await rejects(l.setFx(fx({ currencyPair: 'USD/EUR' })), 'invalid_pair');
    for (const rate of ['0', '-12', '10.0000001', '1e1', 'doce'])
      await rejects(l.setFx(fx({ rate })), 'invalid_rate');
    for (const sourceUrl of [
      'http://www.bcb.gob.bo/',
      'www.bcb.gob.bo',
      `https://x.bo/${'a'.repeat(300)}`,
      'https://u:p@bcb.gob.bo/',
    ])
      await rejects(l.setFx(fx({ sourceUrl })), 'invalid_source_url');
    for (const rateDate of ['2026-03-11', '2026-03-02', '2026-02-30', '10/03/2026'])
      await rejects(l.setFx(fx({ rateDate })), 'invalid_rate_date');
    await rejects(l.setFx(fx({ reason: '' })), 'invalid_reason');
    await rejects(l.setFx(fx({ requestedBy: '' })), 'invalid_requested_by');
    expect(await l.setFx(fx({ rateDate: '2026-03-03', dryRun: true }))).toMatchObject({ status: 'dry_run' });
    expect(await h.repos.rc.listAdminAudit(['fx_rate'], 10)).toHaveLength(1); // the stored test rate only
    expect((await h.repos.rc.getFxRate('USD/BOB'))?.rateMicros).toBe(TEST_FX.rateMicros);
  });

  it('stale rate (> 72 h): still applied, sales continue, alert at most once per 12 h', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    h.clock.advanceHours(73);
    const q = await quote(h);
    expect(q.data.fulfillment_mode).toBe('reserved');
    await rcOf(h).flush();
    expect(tags(h, 'rc_fx_rate_stale')).toHaveLength(1);
    expect(events(h, 'rc.fx_rate.stale')[0]?.payload.fx).toMatchObject({ rate: '10.00', age_hours: 73 });
    h.clock.advanceHours(1);
    await rcOf(h).limits.fxRateView(); // GET checks too
    await quote(h);
    await rcOf(h).flush();
    expect(tags(h, 'rc_fx_rate_stale')).toHaveLength(1);
    h.clock.advanceHours(12);
    await rcOf(h).limits.effective({ fresh: true }); // the periodic timer
    await rcOf(h).flush();
    expect(tags(h, 'rc_fx_rate_stale')).toHaveLength(2);
    expect((await rcOf(h).limits.fxRateView()).stale).toBe(true);
  });

  it('fallback rate before any stored rate; first ±10 % check against it', async () => {
    const h = await prodCaps();
    const rc = rcOf(h);
    expect((await rc.limits.effective()).fx.source).toBe('db');
    // A new install stores no rate (migration 009 seeds none): the env fallback applies.
    const fresh = await createHarness({
      rc: { maxOrderUsdMinor: 100_00, maxDayUsdMinor: 400_00, seedFx: false },
    });
    expect((await rcOf(fresh).limits.effective()).fx).toMatchObject({
      pair: 'USD/BOB',
      source: 'env_fallback',
      rateMicros: TEST_FX.rateMicros,
    });
    expect(await fresh.repos.rc.listAdminAudit(['fx_rate'], 10)).toEqual([]);
    await rejects(rcOf(fresh).limits.setFx({ ...fx(), rate: '11.01' }), 'fx_change_too_large', 409);
    expect(await rcOf(fresh).limits.setFx(fx({ requestId: 'fx-first' }))).toMatchObject({ status: 'ok' });
    expect((await rcOf(fresh).limits.effective({ fresh: true })).fx.source).toBe('db');
    // Another account currency: no stored rate for its pair either.
    const inr = await createHarness({
      rc: { maxOrderUsdMinor: 100_00, maxDayUsdMinor: 400_00, accountCurrency: 'INR' },
    });
    const e = await rcOf(inr).limits.effective();
    expect(e.fx).toMatchObject({ pair: 'USD/INR', source: 'env_fallback', rateMicros: TEST_FX.rateMicros });
    await rejects(
      rcOf(inr).limits.setFx({ ...fx(), currencyPair: 'USD/INR', rate: '84' }),
      'rate_out_of_bounds',
    );
  });

  it('USD account: identity rate, caps in USD, FX endpoints not applicable (404)', async () => {
    const h = await prodCaps({ accountCurrency: 'USD' });
    const l = rcOf(h).limits;
    expect(l.fxApplies).toBe(false);
    const e = await l.effective();
    expect(e.fx).toMatchObject({ source: 'identity', rateMicros: 1_000_000n });
    expect(e.caps).toEqual({ maxOrderMinor: 10_000, maxDayMinor: 40_000 });
    await rejects(l.fxRateView(), 'fx_not_applicable', 404);
    await rejects(l.setFx({ ...fx(), currencyPair: 'USD/USD' }), 'fx_not_applicable', 404);
  });
});

/** Fictitious BOB-only price table (no FX in the quote): ws-starter Bs 10.01 per seat-month. */
const BOB_ONLY_PRICES = new StaticPriceTable({
  version: 'test-bob-only-1',
  chargeCurrency: 'BOB',
  fx: [],
  prices: [{ productType: 'workspace', sku: 'ws-starter', currency: 'BOB', unitPriceMinor: 1001 }],
});

/**
 * USD wallet whose balance API labels it BOB: account USD, label BOB, caps USD 100 / 400 (identity rate),
 * fictitious cost table in USD cents (empty = every SKU on the fallback cost).
 */
const usdWallet = (
  o: { label?: string; costTable?: Record<string, number>; seedFx?: boolean; fallback?: bigint | null } = {},
) =>
  createHarness({
    prices: BOB_ONLY_PRICES,
    rc: {
      balanceMinor: 100_00,
      accountCurrency: 'USD',
      reportedCurrencyLabel: o.label ?? 'BOB',
      costTable: o.costTable ?? {},
      maxOrderUsdMinor: 100_00,
      maxDayUsdMinor: 400_00,
      lowBalanceMinor: 50_00,
      ...(o.seedFx === false ? { seedFx: false } : {}),
      ...(o.fallback !== undefined
        ? {
            fx: {
              fallbackRateMicros: o.fallback,
              minRateMicros: 3_000_000n,
              maxRateMicros: 20_000_000n,
              staleAfterMs: 72 * 3_600_000,
              maxChangePct: 10,
            },
          }
        : {}),
    },
  });

describe('Reseller provider balance currency and auto-renew safety', () => {
  it('a balance in another currency than the account currency fails closed (rc_currency_mismatch)', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_00 } });
    if (h.rcClient) h.rcClient.currency = 'USD';
    const q = await quote(h);
    expect(q.data.fulfillment_mode).toBe('pending_balance');
    expect(h.logLines.some((l) => l.includes('rc_currency_mismatch'))).toBe(true);
  });

  it('default (no label configured): the label must equal the account currency, as before', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_00 } });
    expect(rcOf(h).settings.reportedCurrencyLabel).toBe('BOB');
    expect(await rcOf(h).readBalance()).toBe(1_000_00);
    // A USD account without a label rejects the BOB-labelled balance (the original failure mode).
    const usd = await usdWallet({ label: 'USD', costTable: { 'ws-starter': 100 } });
    expect(await rcOf(usd).readBalance()).toBeNull();
    expect(usd.logLines.some((l) => l.includes('rc_currency_mismatch'))).toBe(true);
  });

  it('USD account + provider label BOB + OT_RC_REPORTED_CURRENCY_LABEL=BOB: the balance is read as USD', async () => {
    const h = await usdWallet({ costTable: { 'ws-starter': 100 } });
    expect(h.rcClient?.currency).toBe('BOB');
    expect(await rcOf(h).readBalance()).toBe(100_00);
    // ws-starter × 2 × 12 at USD 1.00 = USD 24.00, required USD 26.40 ≤ USD 100: reserved, in USD.
    const q = await quote(h);
    expect(q.data.fulfillment_mode).toBe('reserved');
    const gate = await h.repos.rc.getGate(q.data.order_id);
    expect(gate).toMatchObject({
      currency: 'USD',
      costMinor: 24_00,
      requiredMinor: 26_40,
      costSource: 'cost_table',
    });
    const snap = await rcOf(h).snapshot();
    expect(snap).toMatchObject({ balanceMinor: 100_00, reservedMinor: 26_40 });
    expect(h.logLines.some((l) => l.includes('rc_currency_mismatch'))).toBe(false);
  });

  it('a label other than the configured one still fails closed (rc_currency_mismatch)', async () => {
    const h = await usdWallet({ costTable: { 'ws-starter': 100 } });
    for (const other of ['USD', 'EUR']) {
      if (h.rcClient) h.rcClient.currency = other;
      expect(await rcOf(h).readBalance()).toBeNull();
    }
    expect((await quote(h)).data.fulfillment_mode).toBe('pending_balance');
    expect(h.logLines.filter((l) => l.includes('rc_currency_mismatch')).length).toBeGreaterThanOrEqual(3);
  });

  it('USD account, BOB quote without FX, SKU not in the cost table: fallback at the stored USD/BOB rate, rounded up', async () => {
    const h = await usdWallet();
    // Bs 10.01 × 2 × 12 = Bs 240.24 → / 10.00 (stored TEST_FX) = USD 24.024 → 2403 cents; +10 % → 2644.
    const q = await quote(h);
    expect(q.data.fulfillment_mode).toBe('reserved');
    expect(await h.repos.rc.getGate(q.data.order_id)).toMatchObject({
      currency: 'USD',
      costMinor: 24_03,
      requiredMinor: 26_44,
      costSource: 'fallback_quote',
    });
  });

  it('fallback rate: env OT_RC_FX_USD_BOB_FALLBACK when no USD/BOB rate is stored; neither → cost unknown (cap_review)', async () => {
    const env = await usdWallet({ seedFx: false, fallback: 12_000_000n });
    expect(await rcOf(env).limits.quoteRateMicros('BOB')).toBe(12_000_000n);
    const q = await quote(env);
    // Bs 240.24 / 12.00 = USD 20.02 exactly.
    expect(await env.repos.rc.getGate(q.data.order_id)).toMatchObject({
      costMinor: 20_02,
      costSource: 'fallback_quote',
    });

    const none = await usdWallet({ seedFx: false, fallback: null });
    expect(await rcOf(none).limits.quoteRateMicros('BOB')).toBeNull();
    const held = await quote(none);
    expect(held.data.order_state).toBe('awaiting_human');
    expect(held.data.hold_reason).toBe('rc_cost_unknown');

    // Never used for a BOB account (the caps rate already converts) nor for other currencies.
    const bob = await createHarness({ rc: { balanceMinor: 0 } });
    expect(await rcOf(bob).limits.quoteRateMicros('BOB')).toBeNull();
    expect(await rcOf(env).limits.quoteRateMicros('EUR')).toBeNull();
  });

  it('USD account: low-balance threshold and alerts in USD (no BOB equivalent)', async () => {
    const h = await usdWallet({ costTable: { 'ws-starter': 100 } });
    expect(rcOf(h).lowThresholdMinor()).toBe(50_00);
    expect(rcOf(h).alerts.money(12_34)).toBe('USD 12.34');
  });

  it('the reseller provider reporting auto-renew ON: board task per order, finance alert ≤ 1 per 12 h; the order stays active', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_00 } });
    if (h.rcClient) h.rcClient.reportAutoRenew = true;
    const paid = async () => {
      const q = await quote(h);
      const ids = { order_id: q.data.order_id, quote_id: q.data.quote.quote_id };
      await h.call('sales', 'accept_quote_terms', {
        ...ids,
        accepted_policies: q.data.quote.policies_to_disclose,
      });
      await confirmContact(h, ids.order_id);
      await settleDiscountStep(h, ids.quote_id);
      expect((await h.call('sales', 'issue_charge', { quote_id: ids.quote_id })).ok).toBe(true);
      const values = { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' };
      await h.call('sales', 'confirm_provisioning_data', {
        order_id: ids.order_id,
        values,
        read_back_values: values,
      });
      await payQuote(h, ids.quote_id);
      await rcOf(h).flush();
      return ids.order_id as string;
    };
    const a = await paid();
    const b = await paid();
    expect((await h.repos.orders.get(a))?.state).toBe('active');
    const tasks = (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === 'rc_autorenew_on');
    expect(tasks.map((t) => t.orderId).sort()).toEqual([a, b].sort());
    expect(tasks[0]?.kind).toBe('escalation');
    expect(tags(h, 'rc_autorenew_on')).toHaveLength(1);
    expect(events(h, 'rc.order.autorenew_on')).toHaveLength(1);
    expect(events(h, 'rc.order.autorenew_on')[0]?.payload.order?.ref).toBe(a);
  });
});

describe('workspace is sold with a 12-month term only', () => {
  it('create_quote (MCP tool): term 1 → term_not_supported; 12 or omitted → 12 months', async () => {
    for (const rc of [false, true]) {
      const h = await createHarness(rc ? { rc: { balanceMinor: 100_00 } } : {});
      const monthly = await quote(h, { termMonths: 1 });
      expect(monthly.ok).toBe(false);
      expect(monthly.error.code).toBe('term_not_supported');
      expect(monthly.error.message).toMatch(/supported term: 12 months/);
      expect((await quote(h, { termMonths: 6 })).error.code).toBe('term_not_supported');
      const annual = await quote(h, { termMonths: 12 });
      expect(annual.ok).toBe(true);
      expect((await h.repos.quotes.get(annual.data.quote.quote_id))?.termMonths).toBe(12);
      const omitted = await quote(h);
      const read = await h.call('sales', 'get_quote', { quote_id: omitted.data.quote.quote_id });
      expect(read.data.term_months).toBe(12);
    }
  });

  it('the service path refuses it too (portal renewals use the same QuoteService)', async () => {
    const h = await createHarness();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'email', handle: 'svc@example.com' });
    await expect(
      h.services.quotes.createQuote({
        leadId: lead.data.lead_id,
        productType: 'workspace',
        sku: 'ws-standard',
        operation: 'new',
        quantity: 1,
        termMonths: 1,
        facts: { domain: 'example-customer.test' },
        agentId: 'agent-sales',
        locale: null,
      } as unknown as Parameters<typeof h.services.quotes.createQuote>[0]),
    ).rejects.toMatchObject({ code: 'term_not_supported' });
    expect(h.services.ctx.products.sku('workspace', 'ws-starter').termsMonths).toEqual([12]);
  });
});

describe('admin endpoints /admin/rc/limits and /admin/rc/fx-rate', () => {
  async function start(
    o: {
      rc?: boolean;
      limits?: HttpOptions['rcLimits'];
      release?: HttpOptions['rcRelease'];
      accountCurrency?: string;
    } = {},
  ) {
    const h = await createHarness(
      o.rc === false
        ? {}
        : { rc: { balanceMinor: 0, ...(o.accountCurrency ? { accountCurrency: o.accountCurrency } : {}) } },
    );
    const server = createHttpServer({
      services: h.services,
      executor: h.executor,
      authenticator: new AgentTokenAuthenticator(h.repos.agents),
      logger: h.logger,
      options: {
        mcpMaxBodyBytes: 64 * 1024,
        webhookMaxBodyBytes: 8 * 1024,
        webhookPath: '/webhooks/payments/kaia-pay',
        rcRelease:
          o.release === undefined
            ? { token: RELEASE_TOKEN, ratePerMinute: 100, trustProxy: false }
            : o.release,
        rcLimits:
          o.limits === undefined ? { token: LIMITS_TOKEN, ratePerMinute: 100, trustProxy: false } : o.limits,
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { h, base, close: () => new Promise<void>((r) => server.close(() => r())) };
  }
  const call = (
    url: string,
    method: 'GET' | 'POST' | 'PUT',
    body?: unknown,
    token: string | null = LIMITS_TOKEN,
  ) =>
    fetch(url, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
  const limitsBody = {
    max_order_usd: '150.00',
    max_day_usd: 400,
    reason: 'El propietario lo pidió en el chat',
    requested_by: 'Owner (test) via OliveraTech CEO',
    request_id: 'lim-http-1',
  };

  it('GET/POST with the limits token; exact contract; errors are machine-readable; token never echoed', async () => {
    const s = await start();
    try {
      const get = await call(`${s.base}${RC_LIMITS_ROUTE}`, 'GET');
      expect(get.status).toBe(200);
      expect(await get.json()).toMatchObject({
        currency: 'BOB',
        limits: { currency: 'USD', max_order_usd: '15.00', max_day_usd: '25.00', source: 'env_default' },
        caps: { order_cap_account_currency: '150.00', day_cap_account_currency: '250.00' },
      });
      const dry = await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', {
        max_order_usd: '20',
        reason: 'prueba',
        requested_by: 'Owner (test) via OliveraTech CEO',
        dry_run: true,
      });
      expect(dry.status).toBe(200);
      expect(await dry.json()).toMatchObject({ status: 'dry_run', audit_id: null });
      const bad = await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', { ...limitsBody, max_order_usd: '1e3' });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ error: 'invalid_amount' });
      const tooHigh = await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', {
        ...limitsBody,
        max_order_usd: '30',
        max_day_usd: '25',
      });
      expect(((await tooHigh.json()) as { error: string }).error).toBe('order_exceeds_day');
      const ok = await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', {
        ...limitsBody,
        max_order_usd: '20',
        max_day_usd: '30',
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({
        status: 'ok',
        request_id: 'lim-http-1',
        new: { max_order_usd: '20.00' },
      });
      const conflict = await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', {
        ...limitsBody,
        max_order_usd: '21',
        max_day_usd: '30',
      });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: 'request_id_conflict' });
      // Strict body, size limit, JSON.
      const extra = await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', { ...limitsBody, amount: 1 });
      expect(extra.status).toBe(400);
      expect(((await extra.json()) as { fields: string[] }).fields.join()).toContain('unrecognized_keys');
      expect((await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', '{nope')).status).toBe(400);
      expect(
        (await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', { ...limitsBody, reason: 'x'.repeat(2100) }))
          .status,
      ).toBe(413);
      expect(
        (await call(`${s.base}${RC_LIMITS_ROUTE}`, 'POST', { reason: 'x', requested_by: 'y' })).status,
      ).toBe(400);
      expect((await call(`${s.base}${RC_LIMITS_ROUTE}`, 'PUT')).status).toBe(405);

      const fxGet = await call(`${s.base}${RC_FX_ROUTE}`, 'GET');
      expect(fxGet.status).toBe(200);
      expect(await fxGet.json()).toMatchObject({
        pair: 'USD/BOB',
        rate: '10.00',
        stale: false,
        stale_after_hours: 72,
        max_change_pct: 10,
        bounds: { min: '3.00', max: '20.00' },
        audit: [{ request_id: TEST_FX.requestId, requested_by: 'seed', actor: 'migration' }],
      });
      const fxBody = {
        currency_pair: 'USD/BOB',
        rate: '10.04',
        source_url: BCB,
        rate_date: TODAY,
        reason: 'Actualización diaria BCB',
        requested_by: 'OliveraTech CEO (pre-autorizado)',
        request_id: `fx-${TODAY}`,
      };
      const fxPost = await call(`${s.base}${RC_FX_ROUTE}`, 'POST', fxBody);
      expect(fxPost.status).toBe(200);
      expect(await fxPost.json()).toMatchObject({ status: 'ok', new: { rate: '10.04' }, change_pct: '0.40' });
      const big = await call(`${s.base}${RC_FX_ROUTE}`, 'POST', {
        ...fxBody,
        rate: 12,
        request_id: 'fx-big',
      });
      expect(big.status).toBe(409);
      expect(await big.json()).toMatchObject({ error: 'fx_change_too_large' });
      await s.h.services.rc?.flush();
      expect(s.h.logLines.join('\n')).not.toContain(LIMITS_TOKEN);
      expect(JSON.stringify(s.h.email.sent)).not.toContain(LIMITS_TOKEN);
      expect(JSON.stringify(s.h.financeWebhook?.sent)).not.toContain(LIMITS_TOKEN);
    } finally {
      await s.close();
    }
  });

  it('token separation: the release token never opens caps/FX and the limits token never runs a release', async () => {
    const s = await start();
    try {
      for (const route of [RC_LIMITS_ROUTE, RC_FX_ROUTE]) {
        expect((await call(`${s.base}${route}`, 'GET', undefined, RELEASE_TOKEN)).status).toBe(401);
        expect((await call(`${s.base}${route}`, 'POST', limitsBody, RELEASE_TOKEN)).status).toBe(401);
        expect((await call(`${s.base}${route}`, 'GET', undefined, null)).status).toBe(401);
      }
      expect((await call(`${s.base}${RC_RELEASE_ROUTE}`, 'POST', {}, LIMITS_TOKEN)).status).toBe(401);
      expect((await call(`${s.base}${RC_RELEASE_ROUTE}`, 'POST', {}, RELEASE_TOKEN)).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it('404 when the token is unset or OT_RC_ENABLED=false; FX 404 for a USD account', async () => {
    for (const o of [{ limits: null }, { rc: false }]) {
      const s = await start(o);
      try {
        for (const route of [RC_LIMITS_ROUTE, RC_FX_ROUTE])
          expect((await call(`${s.base}${route}`, 'GET')).status).toBe(404);
      } finally {
        await s.close();
      }
    }
    const usd = await start({ accountCurrency: 'USD' });
    try {
      expect((await call(`${usd.base}${RC_FX_ROUTE}`, 'GET')).status).toBe(404);
      expect((await call(`${usd.base}${RC_LIMITS_ROUTE}`, 'GET')).status).toBe(200);
    } finally {
      await usd.close();
    }
  });

  it('rate-limited per client IP before authentication', async () => {
    const s = await start({ limits: { token: LIMITS_TOKEN, ratePerMinute: 2, trustProxy: false } });
    try {
      expect(
        (
          await call(
            `${s.base}${RC_LIMITS_ROUTE}`,
            'GET',
            undefined,
            'wrong-token-fixture-0000000000000000000',
          )
        ).status,
      ).toBe(401);
      expect((await call(`${s.base}${RC_FX_ROUTE}`, 'GET')).status).toBe(200);
      expect((await call(`${s.base}${RC_LIMITS_ROUTE}`, 'GET')).status).toBe(429);
    } finally {
      await s.close();
    }
  });
});

describe('CLI arguments (rc:limits / rc:fx)', () => {
  it('maps flags to the service input; unknown/missing values refused', () => {
    expect(
      limitsSetInput([
        '--order',
        '100',
        '--day',
        '400',
        '--reason',
        'r',
        '--requested-by',
        'c',
        '--dry-run',
        '--request-id',
        'x',
      ]),
    ).toEqual({
      orderUsd: '100',
      dayUsd: '400',
      reason: 'r',
      requestedBy: 'c',
      requestId: 'x',
      dryRun: true,
      actor: 'cli',
    });
    expect(
      fxSetInput(
        [
          '--rate',
          '10.00',
          '--source-url',
          BCB,
          '--rate-date',
          TODAY,
          '--reason',
          'r',
          '--requested-by',
          'c',
          '--force',
        ],
        'USD/BOB',
      ),
    ).toMatchObject({
      currencyPair: 'USD/BOB',
      rate: '10.00',
      sourceUrl: BCB,
      rateDate: TODAY,
      force: true,
      dryRun: false,
      actor: 'cli',
    });
    expect(() => parseFlags(['--order'], ['--order'])).toThrow(CliUsageError);
    expect(() => parseFlags(['--token', 'x'], ['--order'])).toThrow(/Unknown option/);
    expect(() => parseFlags(['--order', '1', '--order', '2'], ['--order'])).toThrow(/Repeated/);
  });
});
