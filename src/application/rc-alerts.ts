import { randomUUID } from 'node:crypto';
import { monthsEs } from '../domain/customer-copy.js';
import type { Order } from '../domain/model.js';
import {
  accountToUsdMinorFloor,
  dec,
  type FinanceWebhookEvent,
  type FinanceWebhookFx,
  type FinanceWebhookLimits,
  type FinanceWebhookPayload,
  type RcOrderGate,
} from '../domain/rc-balance.js';
import { accountsOf, type AppContext, type RcSettings } from './context.js';

/** Balance figures at the time of an alert (account-currency minor; balance null = unreadable). */
export interface BalanceSnapshot {
  balanceMinor: number | null;
  reservedMinor: number;
}

export const availableOf = (s: BalanceSnapshot): number | null =>
  s.balanceMinor === null ? null : s.balanceMinor - s.reservedMinor;

/** Dynamic figures the alerts need (they follow the stored FX rate). */
export interface RcAlertHooks {
  /** Low-balance threshold in account-currency minor units. */
  lowThresholdMinor(): number;
  /** Current USD→account rate (micros), for the USD equivalents shown in e-mails. */
  usdRateMicros(): bigint;
}

/**
 * Finance alerts: e-mail to OT_FINANCE_ALERT_EMAIL (existing Resend notices sender) and the signed finance
 * webhook. Never on the money path: callers fire them after commit through `track`, failures are logged by
 * delivery id and never thrown. Content: order ref, SKU, quantity, term, amounts in the reseller provider
 * account currency (with the USD equivalent in e-mails) and the razón social only — never NIT, customer
 * e-mail, phone or any secret.
 */
export class RcAlerts {
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    private readonly ctx: AppContext,
    private readonly rc: RcSettings,
    private readonly hooks: RcAlertHooks,
  ) {}

  /** Runs `fn` detached; errors are logged. `flush()` waits for everything started so far. */
  track(what: string, fn: () => Promise<unknown>): void {
    const p = fn()
      .catch((err: unknown) => this.ctx.logger.error('rc notification failed', { event: what, err }))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  async flush(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /** `BOB 2.10 (≈ USD 0.17)`; plain `USD 2.10` for a USD account. */
  money(minor: number): string {
    const cur = this.rc.accountCurrency;
    if (cur === 'USD') return `USD ${dec(minor)}`;
    return `${cur} ${dec(minor)} (≈ USD ${dec(accountToUsdMinorFloor(minor, this.hooks.usdRateMicros()))})`;
  }

  private payload(
    event: FinanceWebhookEvent,
    snap: BalanceSnapshot,
    order: { order: Order; gate: RcOrderGate } | null,
    billingName: string | null,
    shortfallMinor: number | null,
  ): FinanceWebhookPayload {
    const available = availableOf(snap);
    return {
      event,
      delivery_id: randomUUID(),
      occurred_at: this.ctx.clock.now().toISOString(),
      currency: this.rc.accountCurrency,
      order: order
        ? {
            ref: order.order.id,
            sku: order.order.sku,
            quantity: order.order.quantity,
            term_months: order.order.termMonths,
            required: dec(order.gate.requiredMinor),
            cost_source: order.gate.costSource,
            paid_at: order.gate.paidAt?.toISOString() ?? null,
            sla_due_at: order.gate.slaDueAt?.toISOString() ?? null,
          }
        : null,
      balance: {
        rc_balance: snap.balanceMinor === null ? null : dec(snap.balanceMinor),
        reserved: dec(snap.reservedMinor),
        available: available === null ? null : dec(available),
        shortfall: shortfallMinor === null ? null : dec(Math.max(0, shortfallMinor)),
        low_threshold: dec(this.hooks.lowThresholdMinor()),
      },
      billing_name: billingName,
    };
  }

  private async webhook(event: FinanceWebhookEvent, payload: FinanceWebhookPayload) {
    if (!this.rc.webhook) {
      this.ctx.logger.info('finance webhook not configured; skipped', { event });
      return;
    }
    const r = await this.rc.webhook.send(event, payload);
    this.ctx.logger.info('finance webhook outcome', {
      event,
      deliveryId: r.deliveryId,
      outcome: r.ok ? 'delivered' : r.status,
    });
  }

  private async financeEmail(tag: string, subject: string, lines: string[]) {
    const to = this.rc.financeAlertEmail;
    if (!to) {
      this.ctx.logger.warn('OT_FINANCE_ALERT_EMAIL not set; finance alert e-mail skipped', { event: tag });
      return;
    }
    const r = await accountsOf(this.ctx).email.send({
      to,
      subject,
      text: lines.join('\n'),
      tag,
      from: 'notices',
    });
    if (!r.ok) this.ctx.logger.warn('finance alert e-mail failed', { event: tag, outcome: r.reason });
  }

  private orderLines(order: Order, gate: RcOrderGate, snap: BalanceSnapshot, billingName: string | null) {
    const available = availableOf(snap);
    const shortfall = available === null ? gate.requiredMinor : gate.requiredMinor - available;
    return [
      `Pedido: ${order.id}`,
      `Plan: ${order.sku}`,
      `Cantidad: ${order.quantity}`,
      `Plazo: ${order.termMonths ? monthsEs(order.termMonths) : '-'}`,
      `Costo requerido (incluye margen): ${this.money(gate.requiredMinor)} (${gate.costSource})`,
      `Saldo actual del proveedor reseller: ${snap.balanceMinor === null ? 'no disponible' : this.money(snap.balanceMinor)}`,
      `Reservado: ${this.money(snap.reservedMinor)}`,
      `Disponible: ${available === null ? 'no disponible' : this.money(available)}`,
      `Faltante: ${this.money(Math.max(0, shortfall))}`,
      `Razón social: ${billingName ?? '(pendiente)'}`,
      `Pagado: ${gate.paidAt?.toISOString() ?? '-'}`,
      `SLA de activación: ${gate.slaDueAt?.toISOString() ?? '-'}`,
    ];
  }

  async awaitingBalance(order: Order, gate: RcOrderGate, snap: BalanceSnapshot, billingName: string | null) {
    const available = availableOf(snap);
    const shortfall = available === null ? gate.requiredMinor : gate.requiredMinor - available;
    await Promise.all([
      this.financeEmail('rc_awaiting_balance', `[RC] Pedido pagado en espera de saldo: ${order.id}`, [
        'Un pedido pagado espera saldo en el proveedor reseller para activarse.',
        '',
        ...this.orderLines(order, gate, snap, billingName),
        '',
        'Después de recargar: POST /admin/rc/release-pending o pnpm rc:release.',
      ]),
      this.webhook(
        'rc.order.awaiting_balance',
        this.payload('rc.order.awaiting_balance', snap, { order, gate }, billingName, shortfall),
      ),
    ]);
  }

  async slaBreached(order: Order, gate: RcOrderGate, snap: BalanceSnapshot, billingName: string | null) {
    const available = availableOf(snap);
    const shortfall = available === null ? gate.requiredMinor : gate.requiredMinor - available;
    await Promise.all([
      this.financeEmail('rc_sla_breached', `[RC] SLA de activación vencido: ${order.id}`, [
        'Un pedido pagado superó el plazo de activación prometido al cliente.',
        '',
        ...this.orderLines(order, gate, snap, billingName),
        '',
        'Se avisó al cliente de la demora con la opción de devolución y se creó la tarea refund_option',
        '(decisión manual; el sistema no mueve dinero).',
      ]),
      this.webhook(
        'rc.order.sla_breached',
        this.payload('rc.order.sla_breached', snap, { order, gate }, billingName, shortfall),
      ),
    ]);
  }

  async balanceLow(snap: BalanceSnapshot) {
    const available = availableOf(snap);
    const threshold = this.hooks.lowThresholdMinor();
    await Promise.all([
      this.financeEmail('rc_balance_low', '[RC] Saldo bajo en el proveedor reseller', [
        'El saldo disponible en el proveedor reseller bajó del umbral.',
        '',
        `Saldo actual del proveedor reseller: ${snap.balanceMinor === null ? 'no disponible' : this.money(snap.balanceMinor)}`,
        `Reservado: ${this.money(snap.reservedMinor)}`,
        `Disponible: ${available === null ? 'no disponible' : this.money(available)}`,
        `Umbral: ${this.money(threshold)}`,
      ]),
      this.webhook(
        'rc.balance.low',
        this.payload('rc.balance.low', snap, null, null, available === null ? null : threshold - available),
      ),
    ]);
  }

  /**
   * Production reseller provider calls are refused because OT_RC_PROXY_URL is not configured (no proxy
   * details in it).
   */
  async proxyMissing(snap: BalanceSnapshot) {
    await Promise.all([
      this.financeEmail(
        'rc_proxy_missing',
        '[RC] Proxy de salida no configurado: proveedor reseller bloqueado',
        [
          'Las llamadas al proveedor reseller están bloqueadas: falta OT_RC_PROXY_URL (proxy con IP fija).',
          'No se hace ninguna llamada directa. Los pedidos nuevos quedan en espera de saldo (pending_balance /',
          'awaiting_balance) hasta que se configure el proxy y se ejecute la liberación.',
          '',
          `Reservado: ${this.money(snap.reservedMinor)}`,
          'Código: rc_proxy_not_configured',
        ],
      ),
      this.webhook('rc.proxy.missing', this.payload('rc.proxy.missing', snap, null, null, null)),
    ]);
  }

  /** The reseller provider reported auto-renew ON for an order we placed with auto-renew=false. */
  async autoRenewOn(order: Order, gate: RcOrderGate, rcOrderId: string, snap: BalanceSnapshot) {
    await Promise.all([
      this.financeEmail(
        'rc_autorenew_on',
        `[RC] Renovación automática ACTIVA en el proveedor reseller: ${order.id}`,
        [
          'El proveedor reseller informó la renovación automática ACTIVADA para un pedido que creamos con auto-renew=false.',
          'El proveedor reseller debitaría el saldo antes del vencimiento. Desactivarla a mano en el panel del proveedor y revisar la tarea',
          'escalation (rc_autorenew_on) del board. El sistema no llama a ningún endpoint del proveedor reseller para cambiarla.',
          '',
          `Pedido: ${order.id}`,
          `Pedido en el proveedor reseller: ${rcOrderId}`,
          `Plan: ${order.sku}`,
          `Cantidad: ${order.quantity}`,
          `Plazo: ${order.termMonths ? monthsEs(order.termMonths) : '-'}`,
          'Código: rc_autorenew_on',
        ],
      ),
      this.webhook(
        'rc.order.autorenew_on',
        this.payload('rc.order.autorenew_on', snap, { order, gate }, null, null),
      ),
    ]);
  }

  async releaseCompleted(snap: BalanceSnapshot, shortfallMinor: number) {
    await this.webhook(
      'rc.release.completed',
      this.payload('rc.release.completed', snap, null, null, shortfallMinor),
    );
  }

  // ---------------------------------------------------------------- caps and FX changes

  /** Caps changed (admin endpoint / CLI) or a temporary raise expired and was reverted. */
  async limitsChanged(limits: FinanceWebhookLimits, reservedMinor: number) {
    const reverted = limits.kind === 'limits_revert_expired';
    const event: FinanceWebhookEvent = reverted ? 'rc.limits.reverted' : 'rc.limits.changed';
    const cur = this.rc.accountCurrency;
    const until = (v: string | null) => (v ? ` (temporal hasta ${v})` : '');
    await Promise.all([
      this.financeEmail(
        reverted ? 'rc_limits_reverted' : 'rc_limits_changed',
        reverted
          ? '[RC] Venció el aumento temporal de topes: se restauraron los anteriores'
          : '[RC] Topes de compra automática modificados',
        [
          reverted
            ? 'Un aumento temporal de los topes de compra en el proveedor reseller venció; rigen otra vez los permanentes.'
            : 'Se modificaron los topes de compra automática en el proveedor reseller (definidos en USD).',
          '',
          `Tope por pedido: USD ${limits.old.max_order_usd} → USD ${limits.new.max_order_usd}`,
          `Tope por día: USD ${limits.old.max_day_usd} → USD ${limits.new.max_day_usd}${until(limits.new.effective_until)}`,
          `Equivalente con el tipo de cambio ${limits.fx_rate}: ${cur} ${limits.order_cap} por pedido, ${cur} ${limits.day_cap} por día`,
          `Pedido por: ${limits.requested_by}`,
          `Motivo: ${limits.reason}`,
          `Request id: ${limits.request_id}`,
          `Origen: ${limits.actor}`,
          '',
          'Para revertir: POST /admin/rc/limits con los valores anteriores (o pnpm rc:limits set).',
        ],
      ),
      this.webhook(event, {
        ...this.payload(event, { balanceMinor: null, reservedMinor }, null, null, null),
        limits,
      }),
    ]);
  }

  async fxChanged(fx: FinanceWebhookFx, reservedMinor: number) {
    await Promise.all([
      this.financeEmail(
        'rc_fx_rate_changed',
        `[RC] Tipo de cambio ${fx.pair} actualizado: ${fx.old_rate} → ${fx.rate}`,
        [
          `Se actualizó el tipo de cambio ${fx.pair} usado para convertir los topes (USD) a la moneda de la cuenta del proveedor reseller.`,
          '',
          `Tipo de cambio: ${fx.old_rate ?? '-'} → ${fx.rate} (${fx.change_pct ?? '-'} %)${fx.forced ? ' — FORZADO (fuera de ±10 %)' : ''}`,
          `Fuente: ${fx.source_url ?? '-'}`,
          `Fecha del tipo de cambio: ${fx.rate_date ?? '-'}`,
          `Pedido por: ${fx.requested_by ?? '-'}`,
          `Motivo: ${fx.reason ?? '-'}`,
          `Request id: ${fx.request_id ?? '-'}`,
          `Origen: ${fx.actor ?? '-'}`,
        ],
      ),
      this.webhook('rc.fx_rate.changed', {
        ...this.payload('rc.fx_rate.changed', { balanceMinor: null, reservedMinor }, null, null, null),
        fx,
      }),
    ]);
  }

  /** The stored rate is older than 72 h: it still applies (sales continue), finance should refresh it. */
  async fxStale(fx: FinanceWebhookFx, reservedMinor: number) {
    await Promise.all([
      this.financeEmail('rc_fx_rate_stale', `[RC] Tipo de cambio ${fx.pair} desactualizado`, [
        `El tipo de cambio ${fx.pair} guardado tiene más de 72 horas. Se sigue usando (las ventas continúan),`,
        'pero hay que actualizarlo con la cotización oficial del BCB (runbook docs/runbooks/cambiar-limites-rc.md).',
        '',
        `Tipo de cambio: ${fx.rate}`,
        `Fecha del tipo de cambio: ${fx.rate_date ?? '-'}`,
        `Última actualización: ${fx.updated_at ?? '-'} (${fx.age_hours ?? '-'} h)`,
        `Fuente: ${fx.source_url ?? '-'}`,
      ]),
      this.webhook('rc.fx_rate.stale', {
        ...this.payload('rc.fx_rate.stale', { balanceMinor: null, reservedMinor }, null, null, null),
        fx,
      }),
    ]);
  }
}
