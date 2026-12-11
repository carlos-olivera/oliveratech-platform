import type { ResellerProviderClient } from '../../ports/reseller-provider.js';
import {
  RENEWAL_REQUIRES_MANUAL,
  type WorkspaceSubscriptionRequest,
  type WorkspaceWholesaler,
} from '../../products/workspace/index.js';

/** Longest tenure sent to the reseller provider's add-order call (12 = annual; the monthly plan sends 1). */
const MAX_RC_TERM_MONTHS = 12;

/**
 * `WorkspaceWholesaler` on top of the reseller provider (OT_RC_ENABLED=true): the workspace provisioner places the
 * order at the reseller provider. The balance gate, the double-buy guard and the reseller provider ledger
 * live in the application layer (RcBalanceService); this adapter only maps the request.
 *
 * Fails closed, with NO reseller provider call: a renewal (`renewal_requires_manual` — the add-order call must
 * never be used to renew and there is no renew call yet; the application layer already holds paid renewals
 * for a person), and a missing or invalid term (`rc_term_missing` — the term is never guessed).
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
    if (req.operation !== 'new') return { ok: false as const, reason: RENEWAL_REQUIRES_MANUAL };
    const months = req.termMonths;
    if (months === null || !Number.isInteger(months) || months < 1 || months > MAX_RC_TERM_MONTHS)
      return { ok: false as const, reason: 'rc_term_missing' };
    const planId = Object.hasOwn(this.opts.planMap, req.sku) ? this.opts.planMap[req.sku] : undefined;
    if (!planId) return { ok: false as const, reason: 'rc_plan_not_mapped' };
    if (!req.orderId) return { ok: false as const, reason: 'rc_order_id_missing' };
    const r = await this.opts.client.addWorkspaceOrder({
      orderId: req.orderId,
      domain: req.domain,
      seats: req.seats,
      months,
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
