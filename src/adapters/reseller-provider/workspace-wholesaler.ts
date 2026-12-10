import type { ResellerProviderClient } from '../../ports/reseller-provider.js';
import type { WorkspaceSubscriptionRequest, WorkspaceWholesaler } from '../../products/workspace/index.js';

/**
 * `WorkspaceWholesaler` on top of the reseller provider (OT_RC_ENABLED=true): the workspace provisioner places the
 * order at the reseller provider. The balance gate, the double-buy guard and the reseller provider ledger
 * live in the application layer (RcBalanceService); this adapter only maps the request.
 */
export class ResellerProviderWorkspaceWholesaler implements WorkspaceWholesaler {
  constructor(
    private readonly opts: {
      client: ResellerProviderClient;
      /** Reseller provider customer id the orders are placed under (OT_RC_CUSTOMER_ID). */
      customerId: string;
      /** SKU → reseller provider plan id (OT_RC_PLAN_MAP_JSON). */
      planMap: Readonly<Record<string, string>>;
    },
  ) {}

  async createSubscription(req: WorkspaceSubscriptionRequest) {
    const planId = Object.hasOwn(this.opts.planMap, req.sku) ? this.opts.planMap[req.sku] : undefined;
    if (!planId) return { ok: false as const, reason: 'rc_plan_not_mapped' };
    if (!req.orderId) return { ok: false as const, reason: 'rc_order_id_missing' };
    const r = await this.opts.client.addWorkspaceOrder({
      orderId: req.orderId,
      domain: req.domain,
      seats: req.seats,
      months: req.termMonths ?? 1,
      planId,
      customerId: this.opts.customerId,
    });
    if (!r.ok) return { ok: false as const, reason: r.reason };
    return {
      ok: true as const,
      subscriptionRef: r.rcOrderId,
      ...(r.debitMinor !== undefined ? { vendorDebitMinor: r.debitMinor } : {}),
      ...(r.autoRenew !== undefined ? { vendorAutoRenew: r.autoRenew } : {}),
    };
  }
}
