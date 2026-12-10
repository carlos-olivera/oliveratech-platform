import {
  type RcOrderResult,
  RcUnavailableError,
  type RcWorkspaceOrderRequest,
  type ResellerProviderClient,
} from '../../ports/reseller-provider.js';

/**
 * In-memory reseller provider for tests and development: settable balance, debits on order, idempotent by our
 * order id (a repeated call returns the first result and debits nothing).
 */
export class FakeResellerProviderClient implements ResellerProviderClient {
  readonly calls: RcWorkspaceOrderRequest[] = [];
  balanceReads = 0;
  /** Balance reads throw (RC unreachable). */
  unavailable = false;
  /** Orders are refused with this reason (balance untouched). */
  failOrdersWith: string | null = null;
  private readonly results = new Map<string, RcOrderResult>();
  private n = 0;

  constructor(
    private balanceUsdMinor = 0,
    /** What RC debits for an order (USD minor). Default: nothing. */
    private readonly debitFor: (req: RcWorkspaceOrderRequest) => number = () => 0,
  ) {}

  setBalance(usdMinor: number): void {
    this.balanceUsdMinor = usdMinor;
  }

  get balance(): number {
    return this.balanceUsdMinor;
  }

  async getBalance(): Promise<{ availableUsdMinor: number }> {
    this.balanceReads++;
    if (this.unavailable) throw new RcUnavailableError('fake_unavailable');
    return { availableUsdMinor: this.balanceUsdMinor };
  }

  async addWorkspaceOrder(req: RcWorkspaceOrderRequest): Promise<RcOrderResult> {
    this.calls.push(structuredClone(req));
    const previous = this.results.get(req.orderId);
    if (previous) return previous;
    if (this.failOrdersWith) return { ok: false, reason: this.failOrdersWith };
    const debit = this.debitFor(req);
    if (debit > this.balanceUsdMinor) return { ok: false, reason: 'rc_insufficient_funds' };
    this.balanceUsdMinor -= debit;
    const r: RcOrderResult = { ok: true, rcOrderId: `rc-fake-${++this.n}`, debitUsdMinor: debit };
    this.results.set(req.orderId, r);
    return r;
  }

  /** Distinct orders actually placed (a repeated call for the same order id counts once). */
  get placedOrders(): number {
    return this.results.size;
  }
}
