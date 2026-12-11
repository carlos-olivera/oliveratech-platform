import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import {
  createWorkspacePlugin,
  StaticDnsResolver,
  FakeWholesaler,
} from '../../src/products/workspace/index.js';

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
