import {
  type RcBalance,
  type RcOrderResult,
  RcUnavailableError,
  type RcWorkspaceOrderRequest,
  type ResellerProviderClient,
} from '../../ports/reseller-provider.js';

/**
 * In-memory reseller provider for tests and development: settable balance (account-currency minor units,
 * BOB by default), debits on order, idempotent by our order id (a repeated call returns the first result
 * and debits nothing).
 */
export class FakeResellerProviderClient implements ResellerProviderClient {
  readonly calls: RcWorkspaceOrderRequest[] = [];
  balanceReads = 0;
  /** Balance reads throw (reseller provider unreachable). */
  unavailable = false;
  /** Orders are refused with this reason (balance untouched). */
  failOrdersWith: string | null = null;
  /** Currency the reseller provider reports with the balance (`sellingcurrencysymbol`). */
  currency = 'BOB';
  /** Auto-renew state reported with each new order (undefined = not reported). */
  reportAutoRenew: boolean | undefined = undefined;
  private readonly results = new Map<string, RcOrderResult>();
  private n = 0;

  constructor(
    private balanceMinor = 0,
    /** What the reseller provider debits for an order (account-currency minor units). Default: nothing. */
    private readonly debitFor: (req: RcWorkspaceOrderRequest) => number = () => 0,
  ) {}

  setBalance(minor: number): void {
    this.balanceMinor = minor;
  }

  get balance(): number {
    return this.balanceMinor;
  }

  async getBalance(): Promise<RcBalance> {
    this.balanceReads++;
    if (this.unavailable) throw new RcUnavailableError('fake_unavailable');
    return { availableMinor: this.balanceMinor, currency: this.currency };
  }

  async addWorkspaceOrder(req: RcWorkspaceOrderRequest): Promise<RcOrderResult> {
    this.calls.push(structuredClone(req));
    const previous = this.results.get(req.orderId);
    if (previous) return previous;
    if (this.failOrdersWith) return { ok: false, reason: this.failOrdersWith };
    const debit = this.debitFor(req);
    if (debit > this.balanceMinor) return { ok: false, reason: 'rc_insufficient_funds' };
    this.balanceMinor -= debit;
    const r: RcOrderResult = {
      ok: true,
      rcOrderId: `rc-fake-${++this.n}`,
      debitMinor: debit,
      ...(this.reportAutoRenew !== undefined ? { autoRenew: this.reportAutoRenew } : {}),
    };
    this.results.set(req.orderId, r);
    return r;
  }

  /** Distinct orders actually placed (a repeated call for the same order id counts once). */
  get placedOrders(): number {
    return this.results.size;
  }
}
