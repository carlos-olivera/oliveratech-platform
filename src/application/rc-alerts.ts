import { randomUUID } from 'node:crypto';
import type { Order } from '../domain/model.js';
import {
  type FinanceWebhookEvent,
  type FinanceWebhookPayload,
  type RcOrderGate,
  usd,
} from '../domain/rc-balance.js';
import { accountsOf, type AppContext, type RcSettings } from './context.js';

/** Balance figures at the time of an alert (USD minor; balance null = unreadable). */
export interface BalanceSnapshot {
  balanceUsdMinor: number | null;
  reservedUsdMinor: number;
}

export const availableOf = (s: BalanceSnapshot): number | null =>
  s.balanceUsdMinor === null ? null : s.balanceUsdMinor - s.reservedUsdMinor;

/**
 * Finance alerts: e-mail to OT_FINANCE_ALERT_EMAIL (existing Resend notices sender) and the signed finance
 * webhook. Never on the money path: callers fire them after commit through `track`, failures are logged by
 * delivery id and never thrown. Content: order ref, SKU, quantity, term, USD figures and the razón social
 * only — never NIT, customer e-mail or phone.
 */
export class RcAlerts {
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    private readonly ctx: AppContext,
    private readonly rc: RcSettings,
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

  private payload(
    event: FinanceWebhookEvent,
    snap: BalanceSnapshot,
    order: { order: Order; gate: RcOrderGate } | null,
    billingName: string | null,
    shortfallUsdMinor: number | null,
  ): FinanceWebhookPayload {
    const available = availableOf(snap);
    return {
      event,
      delivery_id: randomUUID(),
      occurred_at: this.ctx.clock.now().toISOString(),
      order: order
        ? {
            ref: order.order.id,
            sku: order.order.sku,
            quantity: order.order.quantity,
            term_months: order.order.termMonths,
            required_usd: usd(order.gate.requiredUsdMinor),
            cost_source: order.gate.costSource,
            paid_at: order.gate.paidAt?.toISOString() ?? null,
            sla_due_at: order.gate.slaDueAt?.toISOString() ?? null,
          }
        : null,
      balance: {
        rc_balance_usd: snap.balanceUsdMinor === null ? null : usd(snap.balanceUsdMinor),
        reserved_usd: usd(snap.reservedUsdMinor),
        available_usd: available === null ? null : usd(available),
        shortfall_usd: shortfallUsdMinor === null ? null : usd(Math.max(0, shortfallUsdMinor)),
        low_threshold_usd: usd(this.rc.lowBalanceUsdMinor),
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
    const shortfall = available === null ? gate.requiredUsdMinor : gate.requiredUsdMinor - available;
    return [
      `Pedido: ${order.id}`,
      `Plan: ${order.sku}`,
      `Cantidad: ${order.quantity}`,
      `Plazo: ${order.termMonths ?? '-'} meses`,
      `Costo requerido (incluye margen): USD ${usd(gate.requiredUsdMinor)} (${gate.costSource})`,
      `Saldo RC actual: ${snap.balanceUsdMinor === null ? 'no disponible' : `USD ${usd(snap.balanceUsdMinor)}`}`,
      `Reservado: USD ${usd(snap.reservedUsdMinor)}`,
      `Disponible: ${available === null ? 'no disponible' : `USD ${usd(available)}`}`,
      `Faltante: USD ${usd(Math.max(0, shortfall))}`,
      `Razón social: ${billingName ?? '(pendiente)'}`,
      `Pagado: ${gate.paidAt?.toISOString() ?? '-'}`,
      `SLA de activación: ${gate.slaDueAt?.toISOString() ?? '-'}`,
    ];
  }

  async awaitingBalance(order: Order, gate: RcOrderGate, snap: BalanceSnapshot, billingName: string | null) {
    const available = availableOf(snap);
    const shortfall = available === null ? gate.requiredUsdMinor : gate.requiredUsdMinor - available;
    await Promise.all([
      this.financeEmail('rc_awaiting_balance', `[RC] Pedido pagado en espera de saldo: ${order.id}`, [
        'Un pedido pagado espera saldo en proveedor reseller para activarse.',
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
    const shortfall = available === null ? gate.requiredUsdMinor : gate.requiredUsdMinor - available;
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
    await Promise.all([
      this.financeEmail('rc_balance_low', '[RC] Saldo bajo en proveedor reseller', [
        'El saldo disponible en proveedor reseller bajó del umbral.',
        '',
        `Saldo RC actual: ${snap.balanceUsdMinor === null ? 'no disponible' : `USD ${usd(snap.balanceUsdMinor)}`}`,
        `Reservado: USD ${usd(snap.reservedUsdMinor)}`,
        `Disponible: ${available === null ? 'no disponible' : `USD ${usd(available)}`}`,
        `Umbral: USD ${usd(this.rc.lowBalanceUsdMinor)}`,
      ]),
      this.webhook(
        'rc.balance.low',
        this.payload(
          'rc.balance.low',
          snap,
          null,
          null,
          available === null ? null : this.rc.lowBalanceUsdMinor - available,
        ),
      ),
    ]);
  }

  /** Production RC calls are refused because OT_RC_PROXY_URL is not configured (no proxy details in it). */
  async proxyMissing(snap: BalanceSnapshot) {
    await Promise.all([
      this.financeEmail('rc_proxy_missing', '[RC] Proxy de salida no configurado: reseller provider bloqueado', [
        'Las llamadas a proveedor reseller están bloqueadas: falta OT_RC_PROXY_URL (proxy con IP fija).',
        'No se hace ninguna llamada directa. Los pedidos nuevos quedan en espera de saldo (pending_balance /',
        'awaiting_balance) hasta que se configure el proxy y se ejecute la liberación.',
        '',
        `Reservado: USD ${usd(snap.reservedUsdMinor)}`,
        'Código: rc_proxy_not_configured',
      ]),
      this.webhook('rc.proxy.missing', this.payload('rc.proxy.missing', snap, null, null, null)),
    ]);
  }

  async releaseCompleted(snap: BalanceSnapshot, shortfallUsdMinor: number) {
    await this.webhook(
      'rc.release.completed',
      this.payload('rc.release.completed', snap, null, null, shortfallUsdMinor),
    );
  }
}
