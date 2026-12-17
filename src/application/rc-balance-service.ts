import { addBusinessHours, isOpen } from '../domain/business-calendar.js';
import { pendingBalanceNoticeEs } from '../domain/customer-copy.js';
import { DomainError, notFound } from '../domain/errors.js';
import { BILLING_ERRORS, type BillingIdentity, isSinFactura } from '../domain/invoicing.js';
import type { Order, Quote } from '../domain/model.js';
import type { ProvisioningOutcome } from '../domain/products/plugin.js';
import {
  type AccountCaps,
  checkCaps,
  type CostSource,
  dec,
  defaultLowBalanceMinor,
  quoteAccountEquivalentMinor,
  type RcLedgerEntryInput,
  type RcOrderGate,
  requiredWithMargin,
  wholesaleCost,
} from '../domain/rc-balance.js';
import { boliviaDay, boliviaDayRange } from '../domain/time.js';
import { RC_PROXY_NOT_CONFIGURED, RcUnavailableError } from '../ports/reseller-provider.js';
import type { Repos } from '../ports/repositories.js';
import { type AppContext, createBoardTask, invoicingOf, type RcSettings } from './context.js';
import { customerNoticeEmail } from './customer-contacts.js';
import { loadOrder, transitionOrder } from './orders.js';
import { availableOf, type BalanceSnapshot, RcAlerts } from './rc-alerts.js';
import { RcLimitsService } from './rc-limits-service.js';

const ACTOR = 'system:rc-balance';
/**
 * Board-task reason / error code: reseller provider auto-renew reported ON for an order placed with
 * auto-renew=false.
 */
export const RC_AUTORENEW_ON = 'rc_autorenew_on';

/**
 * Figures computed before the quote transaction (the reseller provider balance is read outside any DB lock).
 */
export type RcQuotePrep =
  | { kind: 'cost_unknown' }
  | {
      kind: 'ok';
      costMinor: number;
      requiredMinor: number;
      costSource: CostSource;
      balanceMinor: number | null;
      /** Effective caps (USD × FX) in the account currency, read before the transaction. */
      caps: AccountCaps;
    };

export type RcQuoteDecision =
  { kind: 'cap'; reason: string } | { kind: 'gated'; gate: RcOrderGate; snapshot: BalanceSnapshot };

/** Result of trying to start an activation (data confirmed, paid). */
export type ActivationClaim =
  { kind: 'claimed'; order: Order; balanceBeforeMinor: number } | { kind: 'not_claimed'; order: Order };

/**
 * Reseller provider balance gate (OT_RC_ENABLED=true only). Decides at quote time whether an order is covered
 * by the available reseller provider balance (reservation) or must be sold with the pending-balance notice;
 * claims activations race-safely (DB lock on the balance-state row + in-process serialization), writes the
 * reseller provider ledger and raises finance alerts. Never moves money and never takes amounts from agents.
 */
export class RcBalanceService {
  readonly alerts: RcAlerts;
  /** DB-backed USD caps and the USD→account FX rate (cached ≤ 5 s). */
  readonly limits: RcLimitsService;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ctx: AppContext,
    readonly settings: RcSettings,
  ) {
    this.alerts = new RcAlerts(ctx, settings, {
      lowThresholdMinor: () => this.lowThresholdMinor(),
      usdRateMicros: () => this.limits.lastRateMicros(),
    });
    this.limits = new RcLimitsService(ctx, settings, this.alerts, (fn) => this.serialize(fn));
  }

  get currency(): string {
    return this.settings.accountCurrency;
  }

  /** OT_RC_LOW_BALANCE, else derived (2 × 12 months of ws-standard, else a USD fallback at the current rate). */
  lowThresholdMinor(): number {
    return (
      this.settings.lowBalanceMinor ??
      defaultLowBalanceMinor(this.settings.costTable, this.limits.lastRateMicros())
    );
  }

  appliesTo(productType: string): boolean {
    return productType === this.settings.productType;
  }

  /**
   * Serializes balance-affecting transactions inside this process (the in-memory adapter has no row
   * locks); across processes the Postgres row lock (`rc.lockState`) does the same.
   */
  serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Waits for detached notifications (tests, CLIs before exit). */
  flush(): Promise<void> {
    return this.alerts.flush();
  }

  /**
   * Live reseller provider balance in account-currency minor units, or null when unreadable (logged as
   * rc_balance_unavailable). The provider's currency code must equal OT_RC_REPORTED_CURRENCY_LABEL (default
   * OT_RC_ACCOUNT_CURRENCY); the amount is then read as the account currency. Any other code is never
   * compared: it fails closed as unavailable (`rc_currency_mismatch`).
   */
  async readBalance(): Promise<number | null> {
    try {
      const b = await this.settings.client.getBalance();
      if (!Number.isSafeInteger(b.availableMinor)) throw new RcUnavailableError('balance_not_integer');
      if (b.currency !== this.settings.reportedCurrencyLabel) {
        this.ctx.logger.error(
          'rc balance currency differs from OT_RC_REPORTED_CURRENCY_LABEL; treated as unavailable',
          {
            errorCode: 'rc_currency_mismatch',
          },
        );
        throw new RcUnavailableError('rc_currency_mismatch');
      }
      return b.availableMinor;
    } catch (e) {
      const reason = e instanceof RcUnavailableError ? e.reason : 'unknown';
      this.ctx.logger.warn('rc balance unavailable', {
        errorCode: 'rc_balance_unavailable',
        outcome: reason,
      });
      if (reason === RC_PROXY_NOT_CONFIGURED) this.raiseProxyMissing();
      return null;
    }
  }

  private newLedger(
    e: Omit<RcLedgerEntryInput, 'createdBy' | 'currency'> & { createdBy?: string; currency?: string },
  ) {
    return {
      ...e,
      currency: e.currency ?? this.settings.accountCurrency,
      createdBy: e.createdBy ?? ACTOR,
      id: this.ctx.ids.next('rcl'),
    };
  }

  /** Inside a transaction: expires due reservations and lapsed pending gates (they stop counting). */
  async sweepIn(tx: Repos, now: Date): Promise<void> {
    for (const r of await tx.rc.expireDue(now)) {
      await tx.rc.appendLedger(
        this.newLedger({
          orderId: r.orderId,
          kind: 'reservation_release',
          amountMinor: r.amountMinor,
          rcOrderId: null,
          balanceBeforeMinor: null,
          balanceAfterMinor: null,
          detail: 'expired',
        }),
        now,
      );
      const gate = await tx.rc.getGate(r.orderId);
      if (gate && gate.paidAt === null && gate.releasedAt === null)
        await tx.rc.updateGate(r.orderId, { releasedAt: now, updatedAt: now });
    }
    for (const g of await tx.rc.listLapsedPending(100))
      await tx.rc.updateGate(g.orderId, { releasedAt: now, updatedAt: now });
  }

  /** Standalone sweep (timer / CLIs). */
  async sweep(): Promise<void> {
    await this.serialize(() =>
      this.ctx.tx.run(async (tx) => {
        await tx.rc.lockState();
        await this.sweepIn(tx, this.ctx.clock.now());
      }),
    );
  }

  /** Current snapshot with a live balance read (alerts, release, reconcile). */
  async snapshot(balance?: number | null): Promise<BalanceSnapshot> {
    const b = balance === undefined ? await this.readBalance() : balance;
    return {
      balanceMinor: b,
      reservedMinor: await this.ctx.repos.rc.sumActiveReservations(this.ctx.clock.now(), this.currency),
    };
  }

  /**
   * Missing forward proxy in production: finance e-mail + `rc.proxy.missing` webhook + board task, at most
   * once per alert interval (persisted claim, same throttling as the low-balance alert). Never throws.
   */
  raiseProxyMissing(): void {
    this.ctx.logger.error('reseller provider calls refused: forward proxy not configured', {
      errorCode: RC_PROXY_NOT_CONFIGURED,
    });
    this.alerts.track('rc.proxy.missing', async () => {
      const now = this.ctx.clock.now();
      if (
        !(await this.ctx.repos.rc.claimAlert('proxy_missing', now, this.settings.lowBalanceAlertIntervalMs))
      )
        return;
      await createBoardTask(this.ctx.repos, this.ctx, {
        kind: 'escalation',
        reason: RC_PROXY_NOT_CONFIGURED,
        createdBy: ACTOR,
      });
      await this.alerts.proxyMissing({
        balanceMinor: null,
        reservedMinor: await this.ctx.repos.rc.sumActiveReservations(now, this.currency),
      });
    });
  }

  /**
   * The reseller provider reported auto-renew ON although we sent auto-renew=false: the board task is already
   * recorded (per order, in the provisioning transaction); finance e-mail + `rc.order.autorenew_on` webhook
   * at most once per alert interval. Nothing calls the reseller provider to change it (no verified endpoint):
   * humans turn it off at the reseller provider.
   */
  raiseAutoRenewOn(order: Order, rcOrderId: string): void {
    this.ctx.logger.error('reseller provider reported auto-renew ON for a new order', {
      orderId: order.id,
      errorCode: RC_AUTORENEW_ON,
    });
    this.alerts.track('rc.order.autorenew_on', async () => {
      const now = this.ctx.clock.now();
      if (!(await this.ctx.repos.rc.claimAlert('autorenew_on', now, this.settings.lowBalanceAlertIntervalMs)))
        return;
      const gate = await this.ctx.repos.rc.getGate(order.id);
      if (!gate) return;
      await this.alerts.autoRenewOn(order, gate, rcOrderId.slice(0, 64), await this.snapshot(null));
    });
  }

  /** Low-balance alert: at most once per interval (persisted claim), only with a readable balance. */
  checkLowBalance(snap: BalanceSnapshot): void {
    const available = availableOf(snap);
    if (available === null || available >= this.lowThresholdMinor()) return;
    this.alerts.track('rc.balance.low', async () => {
      const claimed = await this.ctx.repos.rc.claimAlert(
        'balance_low',
        this.ctx.clock.now(),
        this.settings.lowBalanceAlertIntervalMs,
      );
      if (claimed) await this.alerts.balanceLow(snap);
    });
  }

  // ---------------------------------------------------------------- quote time

  async prepareQuote(o: {
    sku: string;
    quantity: number;
    termMonths: number | null;
    operation: 'new' | 'renewal';
    quote: Pick<
      Quote,
      'listCurrency' | 'listUnitPriceMinor' | 'billableUnits' | 'amountMinor' | 'currency' | 'fx'
    >;
  }): Promise<RcQuotePrep> {
    // Caps/FX are read here, outside the quote transaction (their read may revert an expired raise).
    const limits = await this.limits.effective();
    const fallback = quoteAccountEquivalentMinor(
      o.quote,
      this.currency,
      limits.fx.rateMicros,
      await this.limits.quoteRateMicros(o.quote.currency),
    );
    const cost = wholesaleCost(this.settings.costTable, o, fallback);
    if (!cost) return { kind: 'cost_unknown' };
    return {
      kind: 'ok',
      ...cost,
      requiredMinor: requiredWithMargin(cost.costMinor, this.settings.marginPct),
      balanceMinor: await this.readBalance(),
      caps: limits.caps,
    };
  }

  /**
   * Inside the quote transaction (callers wrap it in `serialize`). Over a USD cap → human review; covered
   * by the available balance (reseller provider balance − active reservations) → reservation until the
   * quote/QR expires; otherwise (or balance unreadable: fail closed) → pending_balance with the customer
   * notice.
   */
  async decideAtQuote(tx: Repos, order: Order, quote: Quote, prep: RcQuotePrep): Promise<RcQuoteDecision> {
    if (prep.kind === 'cost_unknown') return { kind: 'cap', reason: 'rc_cost_unknown' };
    const now = this.ctx.clock.now();
    await tx.rc.lockState();
    await this.sweepIn(tx, now);
    const day = boliviaDayRange(boliviaDay(now));
    const usedToday = await tx.rc.sumRequiredCreatedBetween(day.from, day.to, this.currency);
    const cap = checkCaps(prep.requiredMinor, usedToday, prep.caps);
    if (!cap.ok) return { kind: 'cap', reason: cap.reason };
    const reserved = await tx.rc.sumActiveReservations(now, this.currency);
    const fits = prep.balanceMinor !== null && prep.requiredMinor <= prep.balanceMinor - reserved;
    if (prep.balanceMinor === null)
      this.ctx.logger.warn('rc balance unreadable at quote; pending_balance', {
        orderId: order.id,
        errorCode: 'rc_balance_unavailable',
      });
    const gate: RcOrderGate = {
      orderId: order.id,
      mode: fits ? 'reserved' : 'pending_balance',
      currency: this.currency,
      costMinor: prep.costMinor,
      requiredMinor: prep.requiredMinor,
      costSource: prep.costSource,
      eta: fits ? null : isOpen(now, this.settings.calendar) ? 'within_business_hours' : 'next_business_day',
      noticeAcceptedAt: null,
      paidAt: null,
      slaDueAt: null,
      awaitingSince: null,
      slaBreachedAt: null,
      activatedAt: null,
      releasedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await tx.rc.insertGate(gate);
    if (fits) {
      await tx.rc.insertReservation({
        id: this.ctx.ids.next('rcr'),
        orderId: order.id,
        amountMinor: prep.requiredMinor,
        status: 'active',
        expiresAt: quote.validUntil,
        createdAt: now,
        updatedAt: now,
      });
      await tx.rc.appendLedger(
        this.newLedger({
          orderId: order.id,
          kind: 'reservation',
          amountMinor: prep.requiredMinor,
          rcOrderId: null,
          balanceBeforeMinor: prep.balanceMinor,
          balanceAfterMinor: null,
          detail: prep.costSource,
        }),
        now,
      );
    }
    this.ctx.logger.info('rc quote gate', {
      orderId: order.id,
      outcome: gate.mode,
      currency: gate.currency,
      requiredMinor: gate.requiredMinor,
      costSource: gate.costSource,
    });
    return {
      kind: 'gated',
      gate,
      snapshot: {
        balanceMinor: prep.balanceMinor,
        reservedMinor: reserved + (fits ? prep.requiredMinor : 0),
      },
    };
  }

  /**
   * Customer-facing notice for a pending_balance gate (null otherwise). Its invoice sentence follows the
   * order's billing identity the way invoicing at payment does (invoice-enqueue): only the explicit "sin
   * factura" choice drops it; with no identity recorded the invoice is still owed, so the sentence stays.
   * When the identity is required before the QR (INVOICE_REQUIRE_BILLING_IDENTITY) and not recorded yet,
   * the wording is not known: null. The identity step comes first, then the notice, then the QR.
   */
  async noticeFor(gate: RcOrderGate | null): Promise<string | null> {
    if (!gate || gate.mode !== 'pending_balance') return null;
    const billing = await this.ctx.repos.billingIdentities.get(gate.orderId);
    if (!billing && invoicingOf(this.ctx).requireBillingIdentity) return null;
    return this.noticeText(gate, billing);
  }

  /** The notice for a given (possibly not yet recorded) billing identity; null = unknown → with invoice. */
  noticeText(gate: RcOrderGate, billing: Pick<BillingIdentity, 'invoiceRequested'> | null): string {
    return pendingBalanceNoticeEs({
      eta: gate.eta ?? 'within_business_hours',
      withInvoice: !isSinFactura(billing),
    });
  }

  /**
   * After set_billing_details (before the QR): when the new invoice choice changed the wording of a notice
   * the customer already accepted, the acceptance is cleared so they hear and accept the new text.
   */
  async afterBillingChange(orderId: string, previousNotice: string | null) {
    const gate = await this.ctx.repos.rc.getGate(orderId);
    const notice = await this.noticeFor(gate);
    if (!gate || notice === null) return { notice, reacceptRequired: false };
    const changed = gate.noticeAcceptedAt !== null && previousNotice !== null && previousNotice !== notice;
    if (changed)
      await this.ctx.repos.rc.updateGate(orderId, {
        noticeAcceptedAt: null,
        updatedAt: this.ctx.clock.now(),
      });
    return { notice, reacceptRequired: gate.noticeAcceptedAt === null || changed };
  }

  async getGate(orderId: string): Promise<RcOrderGate | null> {
    return this.ctx.repos.rc.getGate(orderId);
  }

  /**
   * Records that the customer accepted the pending-balance notice (read to them by the agent) before the
   * QR. Idempotent: the first acceptance time is kept.
   */
  async acceptNotice(input: { orderId: string; quoteId: string }) {
    const { repos, clock } = this.ctx;
    const order = await loadOrder(repos, input.orderId);
    if (order.currentQuoteId !== input.quoteId)
      throw new DomainError('invalid_input', 'Quote does not belong to this order');
    const gate = await repos.rc.getGate(order.id);
    if (!gate || gate.mode !== 'pending_balance')
      throw new DomainError('conflict', 'This order has no activation notice to accept');
    if (order.state !== 'quoted' && order.state !== 'charge_issued')
      throw new DomainError('quote_not_chargeable', `Order is ${order.state}`);
    // The notice says whether an invoice is issued: the invoice choice is recorded first.
    const notice = await this.noticeFor(gate);
    if (notice === null)
      throw new DomainError(
        BILLING_ERRORS.missing,
        'Record the invoice choice first (set_billing_details); its result carries the activation_notice to read',
      );
    const at = gate.noticeAcceptedAt ?? clock.now();
    if (!gate.noticeAcceptedAt) await repos.rc.updateGate(order.id, { noticeAcceptedAt: at, updatedAt: at });
    return { orderId: order.id, acceptedAt: at, notice };
  }

  /** issue_charge precondition: a pending_balance order needs the recorded notice acceptance. */
  async assertChargeable(order: Order): Promise<void> {
    const gate = await this.ctx.repos.rc.getGate(order.id);
    if (gate?.mode === 'pending_balance' && !gate.noticeAcceptedAt) {
      throw new DomainError(
        'balance_notice_not_accepted',
        'Read the activation_notice to the customer and record the explicit acceptance (accept_activation_notice) before issue_charge',
        { notice: await this.noticeFor(gate) },
      );
    }
  }

  /** The reservation now lives until the QR expires (an expired QR is never reopened). */
  async onChargeIssued(orderId: string, expiresAt: Date | null): Promise<void> {
    if (!expiresAt) return;
    await this.ctx.repos.rc.updateReservation(orderId, { expiresAt, updatedAt: this.ctx.clock.now() });
  }

  /** Inside the payment transaction: paid time, and the reservation is pinned until the activation. */
  async onPaidInTx(tx: Repos, orderId: string, at: Date): Promise<void> {
    const gate = await tx.rc.getGate(orderId);
    if (!gate) return;
    if (!gate.paidAt) await tx.rc.updateGate(orderId, { paidAt: at, updatedAt: at });
    await tx.rc.updateReservation(orderId, { expiresAt: null, updatedAt: at });
  }

  // ---------------------------------------------------------------- activation

  /** Gate of an order quoted before the gate existed (or without one): computed now, reserved mode. */
  private async ensureGate(order: Order): Promise<RcOrderGate | null> {
    const existing = await this.ctx.repos.rc.getGate(order.id);
    if (existing) return existing;
    const quote = order.currentQuoteId ? await this.ctx.repos.quotes.get(order.currentQuoteId) : null;
    if (!quote) return null;
    const rate = (await this.limits.effective()).fx.rateMicros;
    const cost = wholesaleCost(
      this.settings.costTable,
      order,
      quoteAccountEquivalentMinor(
        // The fallback cost estimate never drops because of a discount code: the price-table total.
        { ...quote, amountMinor: quote.originalAmountMinor ?? quote.amountMinor },
        this.currency,
        rate,
        await this.limits.quoteRateMicros(quote.currency),
      ),
    );
    if (!cost) return null;
    const now = this.ctx.clock.now();
    const gate: RcOrderGate = {
      orderId: order.id,
      mode: 'reserved',
      currency: this.currency,
      ...cost,
      requiredMinor: requiredWithMargin(cost.costMinor, this.settings.marginPct),
      eta: null,
      noticeAcceptedAt: null,
      paidAt: null,
      slaDueAt: null,
      awaitingSince: null,
      slaBreachedAt: null,
      activatedAt: null,
      releasedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.ctx.repos.rc.insertGate(gate);
    } catch (e) {
      if (!(e instanceof DomainError && e.code === 'conflict')) throw e;
    }
    return this.ctx.repos.rc.getGate(order.id);
  }

  /** paid order sold with the pending-balance notice: straight to awaiting_balance (finance alerted). */
  async onPaidState(order: Order): Promise<Order> {
    if (order.state !== 'paid') return order;
    const gate = await this.ctx.repos.rc.getGate(order.id);
    if (gate?.mode !== 'pending_balance') return order;
    const balance = await this.readBalance();
    const r = await this.serialize(() =>
      this.ctx.tx.run(async (tx) => {
        await tx.rc.lockState();
        const o = await loadOrder(tx, order.id);
        if (o.state !== 'paid') return { order: o, entered: false };
        return { order: await this.enterAwaitingIn(tx, o, 'pending_balance_paid'), entered: true };
      }),
    );
    if (r.entered) await this.afterAwaiting(r.order, balance);
    return r.order;
  }

  /** Inside a locked transaction: → awaiting_balance; own reservation released; SLA from paid_at. */
  private async enterAwaitingIn(tx: Repos, order: Order, reason: string): Promise<Order> {
    const now = this.ctx.clock.now();
    const next = await transitionOrder(tx, order, 'awaiting_balance', now);
    const gate = await tx.rc.getGate(order.id);
    const paidAt = gate?.paidAt ?? (await this.paidAtOf(tx, order)) ?? now;
    if (await tx.rc.updateReservation(order.id, { status: 'released', updatedAt: now })) {
      const r = await tx.rc.getReservation(order.id);
      await tx.rc.appendLedger(
        this.newLedger({
          orderId: order.id,
          kind: 'reservation_release',
          amountMinor: r?.amountMinor ?? 0,
          rcOrderId: null,
          balanceBeforeMinor: null,
          balanceAfterMinor: null,
          detail: `awaiting_balance:${reason}`.slice(0, 120),
        }),
        now,
      );
    }
    await tx.rc.updateGate(order.id, {
      paidAt,
      awaitingSince: now,
      slaDueAt: addBusinessHours(paidAt, this.settings.slaBusinessHours, this.settings.calendar),
      updatedAt: now,
    });
    this.ctx.logger.info('order awaiting rc balance', { orderId: order.id, outcome: reason });
    return next;
  }

  private async paidAtOf(tx: Repos, order: Order): Promise<Date | null> {
    const charge = order.currentQuoteId ? await tx.charges.getByQuote(order.currentQuoteId) : null;
    if (!charge?.providerChargeId || charge.status !== 'paid') return null;
    return (await tx.ledgerReader.findPaymentForCharge(charge.provider, charge.providerChargeId))?.at ?? null;
  }

  /** Post-commit: finance alerts for an order that entered awaiting_balance, then the low-balance check. */
  private async afterAwaiting(order: Order, balance: number | null) {
    const gate = await this.ctx.repos.rc.getGate(order.id);
    if (!gate) return;
    const snap = await this.snapshot(balance);
    const billingName = await this.billingNameOf(order);
    this.alerts.track('rc.order.awaiting_balance', () =>
      this.alerts.awaitingBalance(order, gate, snap, billingName),
    );
    this.checkLowBalance(snap);
  }

  /**
   * data_confirmed → provisioning when the live balance (minus other reservations) still covers the
   * order, writing the `rc_order_attempt` intent row first (unique per order: never buy twice). Otherwise
   * awaiting_balance (balance unreadable included), or human review (over the per-order cap / already
   * attempted).
   */
  async claimActivation(order: Order): Promise<ActivationClaim> {
    const gate = await this.ensureGate(order);
    const caps = (await this.limits.effective()).caps;
    const balance = await this.readBalance();
    let entered: Order | null = null;
    const claim = await this.serialize(() =>
      this.ctx.tx.run(async (tx): Promise<ActivationClaim> => {
        const now = this.ctx.clock.now();
        await tx.rc.lockState();
        await this.sweepIn(tx, now);
        const o = await loadOrder(tx, order.id);
        if (o.state !== 'data_confirmed') return { kind: 'not_claimed', order: o };
        if (!gate)
          return { kind: 'not_claimed', order: await this.holdIn(tx, o, 'rc_cost_unknown', 'cap_review') };
        if (gate.currency !== this.currency)
          return {
            kind: 'not_claimed',
            order: await this.holdIn(tx, o, 'rc_currency_mismatch', 'cap_review'),
          };
        if (gate.requiredMinor > caps.maxOrderMinor)
          return {
            kind: 'not_claimed',
            order: await this.holdIn(tx, o, 'rc_order_usd_cap_exceeded', 'cap_review'),
          };
        if (await tx.rc.hasLedgerEntry(o.id, 'rc_order_attempt'))
          return {
            kind: 'not_claimed',
            order: await this.holdIn(tx, o, 'rc_order_already_attempted', 'provisioning_failure'),
          };
        const others = await tx.rc.sumActiveReservations(now, this.currency, o.id);
        if (balance === null || gate.requiredMinor > balance - others) {
          entered = await this.enterAwaitingIn(
            tx,
            o,
            balance === null ? 'rc_balance_unavailable' : 'insufficient',
          );
          return { kind: 'not_claimed', order: entered };
        }
        return {
          kind: 'claimed',
          order: await this.claimIn(tx, o, gate, balance, now),
          balanceBeforeMinor: balance,
        };
      }),
    );
    if (entered) await this.afterAwaiting(entered, balance);
    return claim;
  }

  /** Inside a locked transaction: → provisioning, reservation pinned/active, intent row (double-buy guard). */
  async claimIn(tx: Repos, o: Order, gate: RcOrderGate, balance: number, now: Date): Promise<Order> {
    const next = await transitionOrder(tx, o, 'provisioning', now);
    const existing = await tx.rc.getReservation(o.id);
    if (!existing) {
      await tx.rc.insertReservation({
        id: this.ctx.ids.next('rcr'),
        orderId: o.id,
        amountMinor: gate.requiredMinor,
        status: 'active',
        expiresAt: null,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await tx.rc.updateReservation(
        o.id,
        { status: 'active', expiresAt: null, amountMinor: gate.requiredMinor, updatedAt: now },
        ['active', 'released', 'expired'],
      );
    }
    if (!existing || existing.status !== 'active')
      await tx.rc.appendLedger(
        this.newLedger({
          orderId: o.id,
          kind: 'reservation',
          amountMinor: gate.requiredMinor,
          rcOrderId: null,
          balanceBeforeMinor: balance,
          balanceAfterMinor: null,
          detail: 'activation',
        }),
        now,
      );
    // Unique per order (DB index): a concurrent claimer that got this far rolls back here.
    await tx.rc.appendLedger(
      this.newLedger({
        orderId: o.id,
        kind: 'rc_order_attempt',
        amountMinor: gate.requiredMinor,
        rcOrderId: null,
        balanceBeforeMinor: balance,
        balanceAfterMinor: null,
        detail: null,
      }),
      now,
    );
    return next;
  }

  /**
   * Inside a transaction: the order will not be activated by code (e.g. a renewal held for a person) — its
   * reservation (pinned at payment or not) is released with a ledger row, and its gate stops counting toward
   * the daily cap. Idempotent.
   */
  async releaseForHoldIn(tx: Repos, orderId: string, reason: string, now: Date): Promise<void> {
    const gate = await tx.rc.getGate(orderId);
    if (!gate) return;
    const reservation = await tx.rc.getReservation(orderId);
    if (await tx.rc.updateReservation(orderId, { status: 'released', expiresAt: null, updatedAt: now }))
      await tx.rc.appendLedger(
        this.newLedger({
          orderId,
          kind: 'reservation_release',
          amountMinor: reservation?.amountMinor ?? gate.requiredMinor,
          rcOrderId: null,
          balanceBeforeMinor: null,
          balanceAfterMinor: null,
          detail: `held:${reason}`.slice(0, 120),
        }),
        now,
      );
    if (gate.releasedAt === null) await tx.rc.updateGate(orderId, { releasedAt: now, updatedAt: now });
  }

  /** Inside a transaction: → awaiting_human with a board task (never buys). */
  async holdIn(
    tx: Repos,
    o: Order,
    reason: string,
    kind: 'cap_review' | 'provisioning_failure',
  ): Promise<Order> {
    const held = await transitionOrder(tx, o, 'awaiting_human', this.ctx.clock.now(), reason);
    await createBoardTask(tx, this.ctx, {
      kind,
      reason,
      orderId: o.id,
      leadId: o.leadId,
      createdBy: ACTOR,
    });
    return held;
  }

  /**
   * Inside the provisioning finalize transaction: reservation consumed/released and the reseller provider
   * ledger.
   */
  async onProvisionedIn(
    tx: Repos,
    order: Order,
    outcome: ProvisioningOutcome,
    balanceBeforeMinor: number | null,
  ): Promise<void> {
    const now = this.ctx.clock.now();
    const gate = await tx.rc.getGate(order.id);
    if (!gate) return;
    const reservation = await tx.rc.getReservation(order.id);
    if (outcome.status === 'succeeded') {
      await tx.rc.updateReservation(order.id, { status: 'consumed', updatedAt: now });
      const reported = outcome.vendorDebitMinor;
      await tx.rc.appendLedger(
        this.newLedger({
          orderId: order.id,
          kind: 'rc_debit',
          amountMinor: reported ?? gate.costMinor,
          rcOrderId: outcome.externalRef.slice(0, 64),
          balanceBeforeMinor,
          balanceAfterMinor: null,
          detail: reported !== undefined ? 'amount:rc_reported' : `amount:estimated_${gate.costSource}`,
        }),
        now,
      );
      await tx.rc.updateGate(order.id, { activatedAt: now, updatedAt: now });
      if (outcome.vendorAutoRenew === true)
        await createBoardTask(tx, this.ctx, {
          kind: 'escalation',
          reason: RC_AUTORENEW_ON,
          orderId: order.id,
          leadId: order.leadId,
          refs: { rcOrderId: outcome.externalRef.slice(0, 64) },
          createdBy: ACTOR,
        });
      return;
    }
    if (await tx.rc.updateReservation(order.id, { status: 'released', updatedAt: now }))
      await tx.rc.appendLedger(
        this.newLedger({
          orderId: order.id,
          kind: 'reservation_release',
          amountMinor: reservation?.amountMinor ?? gate.requiredMinor,
          rcOrderId: null,
          balanceBeforeMinor: null,
          balanceAfterMinor: null,
          detail: 'activation_failed',
        }),
        now,
      );
    await tx.rc.appendLedger(
      this.newLedger({
        orderId: order.id,
        kind: 'rc_debit_failed',
        amountMinor: 0,
        rcOrderId: null,
        balanceBeforeMinor,
        balanceAfterMinor: null,
        detail: outcome.reason.replace(/[^a-z0-9_:.-]/gi, '_').slice(0, 120),
      }),
      now,
    );
    await tx.rc.updateGate(order.id, { releasedAt: now, updatedAt: now });
  }

  /**
   * Post-commit after a reseller provider call: auto-renew anomaly alert, balance snapshot row and the
   * low-balance check. Never throws.
   */
  async afterProvisioned(
    order: Order,
    balanceBeforeMinor: number | null,
    outcome?: ProvisioningOutcome,
  ): Promise<void> {
    if (outcome?.status === 'succeeded' && outcome.vendorAutoRenew === true)
      this.raiseAutoRenewOn(order, outcome.externalRef);
    try {
      const after = await this.readBalance();
      if (after !== null) {
        await this.ctx.repos.rc.appendLedger(
          this.newLedger({
            orderId: order.id,
            kind: 'balance_snapshot',
            amountMinor: after,
            rcOrderId: null,
            balanceBeforeMinor,
            balanceAfterMinor: after,
            detail: 'after_activation',
          }),
          this.ctx.clock.now(),
        );
      }
      this.checkLowBalance(await this.snapshot(after));
    } catch (err) {
      this.ctx.logger.warn('rc post-activation snapshot failed', { orderId: order.id, err });
    }
  }

  // ---------------------------------------------------------------- customer data for notices

  /**
   * Razón social for finance notices: the order's billing identity (recorded before the QR; null when the
   * customer chose "sin factura"), else the customer's billing legal name; null when unknown or erased.
   */
  async billingNameOf(order: Order): Promise<string | null> {
    const customer = await this.ctx.repos.customers.getByLead(order.leadId);
    if (customer?.erasedAt) return null;
    const identity = await this.ctx.repos.billingIdentities.get(order.id);
    if (identity) return identity.legalName;
    return customer?.legalName ?? null;
  }

  /** The customer's e-mail on file: account contacts (verified first), the confirmed admin e-mail, the lead. */
  customerEmailOf(order: Order): Promise<string | null> {
    return customerNoticeEmail(this.ctx.repos, order);
  }

  /** Read view for get_order_status / create_quote (no balance figures for customer-facing roles). */
  async present(gate: RcOrderGate | null) {
    if (!gate) return null;
    return {
      fulfillment_mode: gate.mode,
      activation_notice: await this.noticeFor(gate),
      activation_notice_accepted: gate.mode === 'pending_balance' ? gate.noticeAcceptedAt !== null : null,
      activation_sla_due_at: gate.slaDueAt?.toISOString() ?? null,
    };
  }

  /** Account-currency amount as a decimal string (finance views). */
  static dec(minor: number): string {
    return dec(minor);
  }
}

export function requireRc(rc: RcBalanceService | null): RcBalanceService {
  if (!rc) throw notFound('Reseller provider balance gate (OT_RC_ENABLED=false)');
  return rc;
}
