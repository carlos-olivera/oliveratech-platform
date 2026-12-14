import { describe, expect, it } from 'vitest';
import { FilePriceTable } from '../../src/adapters/file-price-table.js';
import { HttpResellerProviderClient } from '../../src/adapters/reseller-provider/http-client.js';
import { ResellerProviderWorkspaceWholesaler } from '../../src/adapters/reseller-provider/workspace-wholesaler.js';
import { createLogger } from '../../src/observability/logger.js';
import { EXAMPLE_PRICE_TABLE } from '../../src/app.js';
import { loadConfig, productCodesFromJson } from '../../src/config/env.js';
import {
  addMonthsLaPaz,
  dueMilestone,
  extendedExpiry,
  reminderMilestones,
} from '../../src/domain/accounts.js';
import { ManualClock } from '../../src/domain/clock.js';
import {
  DEFAULT_MONTHLY_PROVIDER_PRODUCT_CODES,
  DEFAULT_PROVIDER_PRODUCT_CODES,
  defaultProductCodes,
  invoiceRequestEmail,
  orderRequestLines,
  providerProductCode,
} from '../../src/domain/invoice-request.js';
import { monthsEn, monthsEs } from '../../src/domain/customer-copy.js';
import { addBoliviaDays, boliviaDay, boliviaDayStart } from '../../src/domain/time.js';
import { dashboardPage } from '../../src/http/portal-views.js';
import {
  computePrice,
  priceTableSchema,
  priceTableTermWarnings,
  StaticPriceTable,
} from '../../src/domain/pricing/price-table.js';
import { wholesaleCost } from '../../src/domain/rc-balance.js';
import {
  createWorkspacePlugin,
  StaticDnsResolver,
  FakeWholesaler,
  type WorkspaceSubscriptionRequest,
} from '../../src/products/workspace/index.js';
import { createHarness, paidCustomer, verifyLeadContact } from '../helpers/harness.js';
import { jobOf, providerReply, requested } from '../helpers/invoicing.js';

/**
 * Monthly workspace plan, stage 1 (WORKSPACE_MONTHLY_ENABLED): the first month is sold and activated like
 * any new order; renewals are handled by a person. All figures are fictitious.
 */

const plugin = (monthlyEnabled?: boolean) =>
  createWorkspacePlugin({
    dns: new StaticDnsResolver({}),
    wholesaler: new FakeWholesaler(),
    ...(monthlyEnabled === undefined ? {} : { monthlyEnabled }),
  });

describe('WORKSPACE_MONTHLY_ENABLED', () => {
  it('defaults to false and parses booleans', () => {
    expect(loadConfig({}).WORKSPACE_MONTHLY_ENABLED).toBe(false);
    expect(loadConfig({ WORKSPACE_MONTHLY_ENABLED: 'true' }).WORKSPACE_MONTHLY_ENABLED).toBe(true);
    expect(() => loadConfig({ WORKSPACE_MONTHLY_ENABLED: 'yes' })).toThrow();
  });

  it('off: every workspace SKU is 12 months only (today)', () => {
    for (const p of [plugin(), plugin(false)]) {
      expect(p.skus.map((s) => [s.sku, s.termsMonths])).toEqual([
        ['ws-starter', [12]],
        ['ws-standard', [12]],
        ['ws-plus', [12]],
        ['ws-enterprise', [12]],
      ]);
    }
  });

  it('on: the four workspace SKUs offer [12, 1] (12 stays the default term)', () => {
    const p = plugin(true);
    expect(p.skus.map((s) => [s.sku, s.termsMonths])).toEqual([
      ['ws-starter', [12, 1]],
      ['ws-standard', [12, 1]],
      ['ws-plus', [12, 1]],
      ['ws-enterprise', [12, 1]],
    ]);
    for (const s of p.skus) {
      expect(s).toMatchObject({ pricingUnit: 'per_unit_month', minQuantity: 1, maxQuantity: 300 });
    }
  });
});

describe('price table: termMonths selection', () => {
  const ws = (termsMonths: number[]) => ({
    sku: 'ws-starter',
    title: 'Starter seat',
    pricingUnit: 'per_unit_month' as const,
    termsMonths,
    minQuantity: 1,
    maxQuantity: 300,
  });
  const entry = (unitPriceMinor: number, extra: Record<string, unknown> = {}) => ({
    productType: 'workspace',
    sku: 'ws-starter',
    currency: 'BOB',
    unitPriceMinor,
    ...extra,
  });
  const table = (...prices: Array<Record<string, unknown>>) =>
    priceTableSchema.parse({ version: 'fixture', chargeCurrency: 'BOB', prices });

  it('an existing table (no termMonths) keeps pricing the default term exactly as before', () => {
    const t = table(entry(1000));
    expect(computePrice(t, ws([12]), 'workspace', 2, 12)).toMatchObject({
      termMonths: 12,
      billableUnits: 24,
      listUnitPriceMinor: 1000,
      amountMinor: 24_000,
    });
    expect(computePrice(t, ws([12, 1]), 'workspace', 2, null).termMonths).toBe(12);
  });

  it('a 1-month quote without an explicit 1-month entry is price_not_configured (never the annual price)', () => {
    const t = table(entry(1000), entry(900, { operation: 'renewal' }));
    for (const op of ['new', 'renewal'] as const) {
      expect(() => computePrice(t, ws([12, 1]), 'workspace', 2, 1, op)).toThrow(
        expect.objectContaining({ code: 'price_not_configured' }),
      );
    }
  });

  it('a term-specific entry prices its term; units stay per user-month (quantity × term)', () => {
    const t = table(entry(1000), entry(1300, { termMonths: 1 }));
    expect(computePrice(t, ws([12, 1]), 'workspace', 3, 1)).toMatchObject({
      termMonths: 1,
      billableUnits: 3,
      listUnitPriceMinor: 1300,
      amountMinor: 3900,
    });
    // The default term ignores the 1-month entry.
    expect(computePrice(t, ws([12, 1]), 'workspace', 3, 12).listUnitPriceMinor).toBe(1000);
  });

  it('operation precedence inside a term: operation-specific first, then generic', () => {
    const t = table(
      entry(1000),
      entry(1300, { termMonths: 1 }),
      entry(1200, { termMonths: 1, operation: 'renewal' }),
      entry(800, { termMonths: 12, operation: 'new' }),
    );
    const sku = ws([12, 1]);
    expect(computePrice(t, sku, 'workspace', 1, 1, 'new').listUnitPriceMinor).toBe(1300);
    expect(computePrice(t, sku, 'workspace', 1, 1, 'renewal').listUnitPriceMinor).toBe(1200);
    // An explicit 12-month entry wins over the term-less one for its operation only.
    expect(computePrice(t, sku, 'workspace', 1, 12, 'new').listUnitPriceMinor).toBe(800);
    expect(computePrice(t, sku, 'workspace', 1, 12, 'renewal').listUnitPriceMinor).toBe(1000);
  });

  it('schema: termMonths must be a positive integer; duplicate term entries are rejected', () => {
    for (const bad of [0, -1, 1.5, '1']) expect(() => table(entry(1000, { termMonths: bad }))).toThrow();
    expect(() => table(entry(1000, { termMonths: 1 }), entry(1100, { termMonths: 1 }))).toThrow(
      /duplicate price entry/,
    );
    expect(() =>
      table(entry(1000, { termMonths: 1 }), entry(1100, { termMonths: 1, operation: 'renewal' })),
    ).not.toThrow();
  });

  it('load-prices warnings: a term not offered right now is inert, unknown SKUs are named', () => {
    const t = table(entry(1000), entry(1300, { termMonths: 1 }), { ...entry(5), sku: 'ws-nope' });
    const off = plugin(false);
    const on = plugin(true);
    const lookup = (p: typeof off) => (type: string, sku: string) =>
      type === 'workspace' ? (p.skus.find((s) => s.sku === sku) ?? null) : null;
    expect(priceTableTermWarnings(t, lookup(off))).toEqual([
      'workspace/ws-starter: term of 1 months is not offered (entry inert)',
      'workspace/ws-nope: unknown product or SKU',
    ]);
    expect(priceTableTermWarnings(t, lookup(on))).toEqual(['workspace/ws-nope: unknown product or SKU']);
  });

  it('the example price table (fictitious) has 1-month entries and still validates', async () => {
    const t = await new FilePriceTable(EXAMPLE_PRICE_TABLE).load();
    expect(t.prices.filter((p) => p.termMonths === 1).map((p) => p.sku)).toEqual([
      'ws-starter',
      'ws-standard',
    ]);
  });
});

describe('get_prices with the monthly term', () => {
  it('flag off: one item per SKU, 12 months only (today)', async () => {
    const h = await createHarness();
    const r = await h.call('sales', 'get_prices', { product_type: 'workspace' });
    expect(r.ok).toBe(true);
    expect(r.data.items.map((i: { sku: string; term_months?: number }) => [i.sku, i.term_months])).toEqual([
      ['ws-starter', 12],
      ['ws-standard', 12],
      ['ws-plus', undefined],
      ['ws-enterprise', undefined],
    ]);
    // Asking for the monthly term while it is not offered is an input error, not a price.
    const m = await h.call('sales', 'get_prices', { product_type: 'workspace', term_months: 1 });
    expect(m.ok).toBe(false);
  });

  it('flag on: monthly items are listed (labelled) only where a 1-month entry exists', async () => {
    const h = await createHarness({ workspaceMonthly: true });
    const r = await h.call('sales', 'get_prices', { product_type: 'workspace', quantity: 2 });
    const rows = r.data.items.map(
      (i: { sku: string; term_months?: number; term_label?: string; unavailable?: boolean }) => [
        i.sku,
        i.term_months ?? null,
        i.term_label ?? null,
        i.unavailable ?? false,
      ],
    );
    expect(rows).toEqual([
      ['ws-starter', 12, 'annual', false],
      ['ws-starter', 1, 'monthly', false],
      ['ws-standard', 12, 'annual', false],
      ['ws-standard', 1, 'monthly', false],
      ['ws-plus', null, null, true],
      ['ws-enterprise', null, null, true],
    ]);
    const monthly = r.data.items.find(
      (i: { sku: string; term_months?: number }) => i.sku === 'ws-starter' && i.term_months === 1,
    );
    const annual = r.data.items.find(
      (i: { sku: string; term_months?: number }) => i.sku === 'ws-starter' && i.term_months === 12,
    );
    expect(monthly.amount_minor).toBeLessThan(annual.amount_minor);
    const only = await h.call('sales', 'get_prices', {
      product_type: 'workspace',
      sku: 'ws-plus',
      term_months: 1,
    });
    expect(only.data.items).toEqual([{ sku: 'ws-plus', title: 'Business Plus seat', unavailable: true }]);
  });

  it('flag on: a 1-month quote is computed from the 1-month entry; 12 stays the default', async () => {
    const h = await createHarness({ workspaceMonthly: true });
    const lead = await h.call('sales', 'upsert_lead', { channel: 'email', handle: 'mensual@example.com' });
    const base = {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 2,
      facts: { domain: 'example-customer.test' },
    };
    await verifyLeadContact(h, lead.data.lead_id);
    const m = await h.call('sales', 'create_quote', { ...base, term_months: 1 });
    expect(m.ok).toBe(true);
    const mq = await h.repos.quotes.get(m.data.quote.quote_id);
    expect(mq).toMatchObject({ termMonths: 1, billableUnits: 2, listUnitPriceMinor: 133 });
    const d = await h.call('sales', 'create_quote', base);
    const dq = await h.repos.quotes.get(d.data.quote.quote_id);
    expect(dq).toMatchObject({ termMonths: 12, billableUnits: 24, listUnitPriceMinor: 111 });
    const plus = await h.call('sales', 'create_quote', { ...base, sku: 'ws-plus', term_months: 1 });
    expect(plus.error.code).toBe('price_not_configured');
  });
});

describe('wholesale cost of a 1-month order (balance gate)', () => {
  const o = { sku: 'ws-starter', quantity: 3, termMonths: 1, operation: 'new' as const };

  it('uses the entry monthly cost per seat when present', () => {
    const table = { 'ws-starter': { new: 100, renewal: 90, monthly: 150 } };
    expect(wholesaleCost(table, o, 9999)).toEqual({ costMinor: 450, costSource: 'cost_table' });
    expect(wholesaleCost(table, { ...o, operation: 'renewal' }, 9999)).toEqual({
      costMinor: 450,
      costSource: 'cost_table',
    });
    // 12 months is unchanged: per seat-month × seats × 12.
    expect(wholesaleCost(table, { ...o, termMonths: 12 }, 9999)).toEqual({
      costMinor: 3600,
      costSource: 'cost_table',
    });
  });

  it('without monthly, falls back to the quote amount — never the annual per-month cost', () => {
    expect(wholesaleCost({ 'ws-starter': 100 }, o, 777)).toEqual({
      costMinor: 777,
      costSource: 'fallback_quote',
    });
    expect(wholesaleCost({ 'ws-starter': { new: 100, renewal: 90 } }, o, 777)).toEqual({
      costMinor: 777,
      costSource: 'fallback_quote',
    });
    // Nothing derivable → null (the quote is held as rc_cost_unknown).
    expect(wholesaleCost({ 'ws-starter': 100 }, o, null)).toBeNull();
  });

  it('OT_RC_COST_TABLE_JSON accepts an optional integer monthly in the object form', () => {
    const ok = loadConfig({
      OT_RC_COST_TABLE_JSON: '{"ws-starter":{"new":100,"renewal":90,"monthly":150},"ws-standard":200}',
    });
    expect(ok.OT_RC_COST_TABLE_JSON).toEqual({
      'ws-starter': { new: 100, renewal: 90, monthly: 150 },
      'ws-standard': 200,
    });
    for (const bad of [
      '{"ws-starter":{"new":100,"renewal":90,"monthly":1.5}}',
      '{"ws-starter":{"new":100,"renewal":90,"monthly":-1}}',
      '{"ws-starter":{"monthly":150}}',
      '{"ws-starter":{"new":100,"renewal":90,"yearly":1}}',
    ])
      expect(() => loadConfig({ OT_RC_COST_TABLE_JSON: bad })).toThrow();
  });
});

describe('reseller provider wholesaler adapter: term and renewal guards (fake fetch)', () => {
  /** Fixture credentials — not real secrets of any system. */
  const fetchCalls: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ entityid: '4242', actionstatus: 'Success' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const adapter = () =>
    new ResellerProviderWorkspaceWholesaler({
      client: new HttpResellerProviderClient({
        baseUrl: 'https://rc-proxy.example.bo/',
        authUserId: '123456',
        apiKey: 'rc-api-key-fixture-not-real-000',
        region: 'gbl',
        logger: createLogger({ level: 'error', sink: () => undefined }),
        fetchImpl,
      }),
      customerId: '1000001',
      planMap: { 'ws-starter': 'plan-fx-1' },
    });
  const req = (o: Partial<WorkspaceSubscriptionRequest> = {}): WorkspaceSubscriptionRequest => ({
    domain: 'example-customer.test',
    adminEmail: 'admin@example-customer.test',
    sku: 'ws-starter',
    seats: 2,
    termMonths: 1,
    operation: 'new',
    idempotencyKey: 'prov-ord_fixture_1',
    orderId: 'ord_fixture_1',
    ...o,
  });

  it('a missing or invalid term fails closed (rc_term_missing) with no provider call', async () => {
    fetchCalls.length = 0;
    for (const termMonths of [null, 0, -1, 1.5, 13, Number.NaN]) {
      expect(await adapter().createSubscription(req({ termMonths }))).toEqual({
        ok: false,
        reason: 'rc_term_missing',
      });
    }
    expect(fetchCalls).toEqual([]);
  });

  it('a renewal is refused (renewal_requires_manual) with no provider call, whatever the term', async () => {
    fetchCalls.length = 0;
    for (const termMonths of [1, 12, null])
      expect(await adapter().createSubscription(req({ operation: 'renewal', termMonths }))).toEqual({
        ok: false,
        reason: 'renewal_requires_manual',
      });
    expect(fetchCalls).toEqual([]);
  });

  it('a first month is a normal new order: months=1, auto-renew=false, NoInvoice', async () => {
    fetchCalls.length = 0;
    expect(await adapter().createSubscription(req())).toEqual({ ok: true, subscriptionRef: '4242' });
    expect(fetchCalls).toHaveLength(1);
    const form = new URLSearchParams(fetchCalls[0]!.body);
    expect(fetchCalls[0]!.url).toBe('https://rc-proxy.example.bo/api/gapps/gbl/add.json');
    expect(form.get('months')).toBe('1');
    expect(form.get('auto-renew')).toBe('false');
    expect(form.get('invoice-option')).toBe('NoInvoice');
    expect(form.get('no-of-accounts')).toBe('2');
  });
});

describe('monthly subscriptions', () => {
  it('one month from 31 January is the last day of February (La Paz), leap years included', () => {
    const jan31 = new Date('2026-01-31T15:00:00.000Z'); // 11:00 La Paz
    expect(boliviaDay(addMonthsLaPaz(jan31, 1))).toBe('2026-02-28');
    expect(boliviaDay(addMonthsLaPaz(new Date('2028-01-31T15:00:00.000Z'), 1))).toBe('2028-02-29');
    // Extending a still-running monthly subscription starts from its current expiry.
    const exp = addMonthsLaPaz(jan31, 1);
    expect(boliviaDay(extendedExpiry(exp, new Date('2026-02-20T15:00:00.000Z'), 1))).toBe('2026-03-28');
    // An expired one restarts from the payment.
    expect(boliviaDay(extendedExpiry(exp, new Date('2026-03-05T15:00:00.000Z'), 1))).toBe('2026-04-05');
  });

  it('a 1-month order creates a 1-month subscription', async () => {
    const h = await createHarness({
      workspaceMonthly: true,
      clock: new ManualClock('2026-01-31T15:00:00.000Z'),
    });
    const c = await paidCustomer(h, { termMonths: 1 });
    expect(c.subscription).toMatchObject({ termMonths: 1, autoRenew: false });
    expect(boliviaDay(c.subscription!.expiresAt)).toBe('2026-02-28');
  });

  it('reminder milestones: annual 30/15/7/1, monthly 7/1 only', () => {
    expect(reminderMilestones(12)).toEqual([30, 15, 7, 1]);
    expect(reminderMilestones(1)).toEqual([7, 1]);
    const exp = new Date('2026-06-30T15:00:00.000Z');
    const at = (n: number) =>
      new Date(boliviaDayStart(addBoliviaDays(boliviaDay(exp), -n)).getTime() + 16 * 3_600_000);
    expect([30, 15, 7, 1, 2].map((n) => dueMilestone(exp, at(n)))).toEqual([30, 15, 7, 1, null]);
    expect([30, 15, 7, 1, 2].map((n) => dueMilestone(exp, at(n), 12))).toEqual([30, 15, 7, 1, null]);
    expect([30, 15, 7, 1, 2].map((n) => dueMilestone(exp, at(n), 1))).toEqual([null, null, 7, 1, null]);
  });

  it('the reminder run skips 30/15 days for a monthly subscription and queues 7/1', async () => {
    const h = await createHarness({ workspaceMonthly: true });
    const c = await paidCustomer(h, { termMonths: 1 });
    for (const ct of await h.repos.contacts.listForCustomer(c.customer.id))
      if (ct.kind === 'email') await h.repos.contacts.markVerified(ct.id, h.clock.now());
    const exp = c.subscription!.expiresAt;
    const run = async (n: number) => {
      h.clock.set(new Date(boliviaDayStart(addBoliviaDays(boliviaDay(exp), -n)).getTime() + 16 * 3_600_000));
      return (await h.services.renewalReminders.run({ dryRun: false })).items.map((i) => i.milestoneDays);
    };
    expect(await run(15)).toEqual([]);
    expect(await run(7)).toEqual([7]);
    expect(await run(1)).toEqual([1, 1]); // e-mail + WhatsApp (skipped: no template) at the last milestone
  });

  it('Mi cuenta: a monthly subscription renews for 1 month by default; the term select preselects it', async () => {
    const h = await createHarness({ workspaceMonthly: true });
    const c = await paidCustomer(h, { termMonths: 1 });
    const sub = c.subscription!;
    await h.services.accounts.activateSubscription(sub.id, 'rc-fixture-1', 'board:t');
    const q = await h.services.accounts.createRenewalQuote({
      customerId: c.customer.id,
      subscriptionId: sub.id,
      agentId: 'x',
    });
    expect(q.quote).toMatchObject({ termMonths: 1, billableUnits: sub.seats });
    expect(h.services.accounts.allowedTerms('workspace', sub.productSku)).toEqual([12, 1]);
    const html = dashboardPage({
      csrf: 'csrf-fixture',
      now: h.clock.now(),
      customer: c.customer,
      accounts: [],
      subscriptions: [{ s: { ...sub, status: 'active' }, plan: 'Starter seat', terms: [12, 1] }],
      invoices: [],
      contacts: [],
      cases: [],
      conversations: [],
    });
    expect(html).toContain('<option value="12">anual</option><option value="1" selected>mensual</option>');
    expect(html).toContain('<dt>Período</dt><dd>mensual</dd>');
  });

  it('term wording is singular for one month', () => {
    expect([monthsEs(1), monthsEs(12), monthsEn(1), monthsEn(12)]).toEqual([
      '1 mes',
      '12 meses',
      '1 month',
      '12 months',
    ]);
  });
});

describe('invoicing provider product codes per term', () => {
  const codes = defaultProductCodes();

  it('12 months → annual code, 1 month → monthly code, any other term → null (never guessed)', () => {
    const rows = ['ws-starter', 'ws-standard', 'ws-plus', 'ws-enterprise'].map((sku) => [
      sku,
      providerProductCode(codes, 'workspace', sku, 12),
      providerProductCode(codes, 'workspace', sku, 1),
    ]);
    expect(rows).toEqual([
      ['ws-starter', 'GWS-START-ANUAL', 'GWS-START-MO'],
      ['ws-standard', 'GWS-STD-ANUAL', 'GWS-STD-MO'],
      ['ws-plus', 'GWS-PLUS-ANUAL', 'GWS-PLUS-MO'],
      ['ws-enterprise', 'GWS-ENT-ANUAL', 'GWS-ENT-MO'],
    ]);
    expect(providerProductCode(codes, 'workspace', 'ws-starter-renewal', 1)).toBe('GWS-START-MO');
    for (const term of [null, 3, 6, 24])
      expect(providerProductCode(codes, 'workspace', 'ws-starter', term)).toBeNull();
    expect(providerProductCode(codes, 'workspace', 'ws-unknown', 1)).toBeNull();
    // The annual map alone never answers for a monthly line.
    expect(providerProductCode(DEFAULT_PROVIDER_PRODUCT_CODES, 'workspace', 'ws-starter', 1)).toBeNull();
    expect(DEFAULT_MONTHLY_PROVIDER_PRODUCT_CODES['workspace/ws-starter']).toBe('GWS-START-MO');
  });

  it('INVOICE_PRODUCT_CODES_JSON: "<type>/<sku>" overrides 12 months, "<type>/<sku>@1" overrides 1 month', () => {
    const r = productCodesFromJson(
      '{"workspace/ws-starter":"CUSTOM-YEAR","workspace/ws-standard@1":"CUSTOM-MONTH"}',
    );
    expect(r.ok).toBe(true);
    const v = r.ok ? r.value : {};
    expect(providerProductCode(v, 'workspace', 'ws-starter', 12)).toBe('CUSTOM-YEAR');
    expect(providerProductCode(v, 'workspace', 'ws-starter', 1)).toBe('GWS-START-MO');
    expect(providerProductCode(v, 'workspace', 'ws-standard', 12)).toBe('GWS-STD-ANUAL');
    expect(providerProductCode(v, 'workspace', 'ws-standard', 1)).toBe('CUSTOM-MONTH');
    expect(productCodesFromJson(undefined)).toEqual({ ok: true, value: codes });
    for (const bad of [
      '{"workspace/ws-starter@2":"X-1"}',
      '{"workspace/ws-starter@":"X-1"}',
      '{"ws-starter@1":"X-1"}',
    ])
      expect(productCodesFromJson(bad)).toEqual({
        ok: false,
        issues: ['a key is not "<productType>/<sku>" (12 months) or "<productType>/<sku>@1" (1 month)'],
      });
    expect(productCodesFromJson('{"workspace/ws-starter@1":"bad code"}')).toEqual({
      ok: false,
      issues: ['workspace/ws-starter@1 has an invalid product code'],
    });
    expect(() =>
      loadConfig({ INVOICE_PRODUCT_CODES_JSON: '{"workspace/ws-plus@1":"GWS-PLUS-MO-2"}' }),
    ).not.toThrow();
  });

  /** FICTITIOUS: 9960/user-month for the 1-month term → Bs 99,60 per user for the month. */
  const monthlyQuote = {
    productType: 'workspace',
    sku: 'ws-starter',
    quantity: 3,
    termMonths: 1,
    billableUnits: 3,
    listUnitPriceMinor: 9960,
    listCurrency: 'BOB',
    fx: null,
    amountMinor: 29_880,
    currency: 'BOB',
  };

  it('a monthly order is one line: monthly code, Cantidad = users, unit = charged / users (exact)', () => {
    expect(
      orderRequestLines({ codes, quote: monthlyQuote, charge: { amountMinor: 29_880, currency: 'BOB' } }),
    ).toEqual({
      ok: true,
      totalMinor: 29_880,
      lines: [{ productCode: 'GWS-START-MO', quantity: 3, unitPriceMinor: 9960, subtotalMinor: 29_880 }],
    });
    // Not exact per user → a human (unchanged rule).
    expect(
      orderRequestLines({
        codes,
        quote: { ...monthlyQuote, listUnitPriceMinor: 9961, amountMinor: 29_881 },
        charge: { amountMinor: 29_881, currency: 'BOB' },
      }),
    ).toEqual({ ok: false, reason: 'amount_mismatch' });
  });

  it('golden: the request e-mail with a monthly line', () => {
    const lines = orderRequestLines({
      codes,
      quote: monthlyQuote,
      charge: { amountMinor: 29_880, currency: 'BOB' },
    });
    if (!lines.ok) throw new Error(lines.reason);
    const e = invoiceRequestEmail(
      {
        reference: 'OT-FAC-7K3Q9X',
        lines: lines.lines,
        totalMinor: lines.totalMinor,
        buyer: {
          documentType: 5,
          documentNumber: '1000000010',
          complement: null,
          legalName: 'EMPRESA FICTICIA S.R.L.',
        },
        customerEmail: 'cliente@example.com',
        signature: 'Olivera Tech',
      },
      { resend: false },
    );
    expect(e.subject).toBe('Solicitud de factura OT-FAC-7K3Q9X');
    expect(e.text).toBe(
      [
        'Solicitud de factura',
        '',
        'Referencia: OT-FAC-7K3Q9X',
        '',
        'Ítem 1',
        'Código de producto: GWS-START-MO',
        'Cantidad: 3',
        'Precio unitario: Bs 99,60',
        'Subtotal: Bs 298,80',
        '',
        'Total factura: Bs 298,80',
        '',
        'Tipo de documento: NIT',
        'Número de documento: 1000000010',
        'Razón social: EMPRESA FICTICIA S.R.L.',
        'Correo del cliente: cliente@example.com',
        '',
        'Gracias.',
        'Olivera Tech',
        '',
      ].join('\n'),
    );
    expect(e.text).not.toMatch(/año|anual|year/i);
  });

  it('end to end (flag on, mock provider): the first month is requested with the monthly code; e-mail says "1 mes"', async () => {
    const prices = new StaticPriceTable({
      version: 'test-bob-monthly',
      chargeCurrency: 'BOB',
      fx: [],
      prices: [
        { productType: 'workspace', sku: 'ws-starter', currency: 'BOB', unitPriceMinor: 8300 },
        { productType: 'workspace', sku: 'ws-starter', currency: 'BOB', unitPriceMinor: 9960, termMonths: 1 },
      ],
    });
    const h = await createHarness({ invoicing: { emailDirectSend: true }, prices, workspaceMonthly: true });
    const r = await requested(h, { termMonths: 1, quantity: 3 });
    expect(r.job.status).toBe('sent_to_provider');
    const [sub] = h.invoicer.submissions;
    expect(sub!.text).toContain(
      'Código de producto: GWS-START-MO\nCantidad: 3\nPrecio unitario: Bs 99,60\nSubtotal: Bs 298,80',
    );
    expect(sub!.text).toContain('Total factura: Bs 298,80');
    await providerReply(h, r.job);
    expect((await jobOf(h, r.job.id)).status).toBe('validated');
    const toCustomer = h.email.sent.filter((m) => m.text.includes(r.orderId));
    expect(toCustomer.length).toBeGreaterThan(0);
    expect(toCustomer.some((m) => m.text.includes('Starter seat × 3 (1 mes)'))).toBe(true);
    expect(toCustomer.some((m) => m.text.includes('1 meses'))).toBe(false);
  });
});
