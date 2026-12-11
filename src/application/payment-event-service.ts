import type { Charge, PaymentEventRecord } from '../domain/model.js';
import { decimalToMinor } from '../domain/money.js';
import type { NormalizedEventData, PaymentEventVerifier, WebhookRequest } from '../ports/payments.js';
import type { Repos } from '../ports/repositories.js';
import type { PendingAnalyticsEvent } from './analytics.js';
import { analyticsOf, type AppContext, createBoardTask } from './context.js';
import { enqueueInvoiceInTx } from './invoice-enqueue.js';
import type { FulfillmentService } from './fulfillment-service.js';
import type { MessagingService } from './messaging-service.js';
import { loadOrder, transitionOrder } from './orders.js';
import type { RcBalanceService } from './rc-balance-service.js';

export type IngestResult =
  | { httpStatus: 200; accepted: true; duplicate: boolean; eventId: string }
  | { httpStatus: 401; accepted: false; reason: string };

interface ProcessOutcome {
  status: PaymentEventRecord['status'];
  outcome: string;
  /** Post-commit follow-ups (provisioning attempt, customer notification). */
  paidOrderId?: string;
  /** Any order whose payment was recorded (held or not): applied to the customer account post-commit. */
  accountOrderId?: string;
  /** Analytics events emitted only after the transaction committed. */
  analytics?: PendingAnalyticsEvent[];
  /** An invoice job was written in the payment transaction: kick the invoicing worker after commit. */
  invoiceJob?: boolean;
}

/**
 * Inbound payment events. `ingest` runs inside the HTTP request: verify signature/timestamp, then
 * persist (dedupe by provider event id) and return fast. `processPending` runs asynchronously and
 * is the ONLY code path that can transition an order to `paid` or write a payment ledger entry.
 */
export class PaymentEventService {
  private draining: Promise<number> | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly verifier: PaymentEventVerifier,
    private readonly fulfillment: FulfillmentService,
    private readonly messaging: MessagingService,
    /** Customer accounts (customer + subscription from the paid order); absent in older wiring. */
    private readonly accounts: { applyPaidOrder(orderId: string): Promise<unknown> } | null = null,
    /** SIAT invoicing worker (kicked after the commit that wrote an invoice job). */
    private readonly invoicing: { kick(): void } | null = null,
    /** Wholesaler balance gate (OT_RC_ENABLED=true): paid time and reservation pinning, in the payment tx. */
    private readonly rc: RcBalanceService | null = null,
  ) {}

  async ingest(req: WebhookRequest): Promise<IngestResult> {
    const v = this.verifier.verify(req);
    if (!v.ok) {
      this.ctx.logger.warn('payment webhook rejected', {
        provider: this.verifier.provider,
        reason: v.reason,
      });
      return { httpStatus: 401, accepted: false, reason: v.reason };
    }
    const e = v.event;
    const inserted = await this.ctx.repos.paymentEvents.insertIfNew({
      id: this.ctx.ids.next('pev'),
      provider: e.provider,
      eventId: e.eventId,
      eventType: e.eventType,
      data: e.data as unknown as Record<string, unknown>,
      signedAt: e.signedAt,
      receivedAt: req.receivedAt,
      status: 'pending',
      outcome: null,
      processedAt: null,
    });
    if (!inserted) this.ctx.logger.info('duplicate payment event ignored', { eventId: e.eventId });
    return { httpStatus: 200, accepted: true, duplicate: !inserted, eventId: e.eventId };
  }

  /** Signals the in-process worker. Errors are logged; events stay pending for the next drain. */
  kick(): void {
    void this.processPending().catch((err: unknown) =>
      this.ctx.logger.error('payment event drain failed', { err }),
    );
  }

  /** Processes pending events sequentially. Concurrent calls share one drain. */
  processPending(): Promise<number> {
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = null;
      });
    }
    return this.draining;
  }

  private async drain(): Promise<number> {
    let processed = 0;
    const skipped = new Set<string>();
    for (;;) {
      const batch = await this.ctx.repos.paymentEvents.listPending(25);
      if (batch.length === 0) return processed;
      const fresh = batch.filter((ev) => !skipped.has(ev.id));
      if (fresh.length === 0) return processed;
      for (const ev of fresh) {
        let result: ProcessOutcome | null;
        try {
          result = await this.ctx.tx.run(async (tx) => {
            // Another worker/replica holds or finished it → skip (no double processing).
            if (!(await tx.paymentEvents.claim(ev.id))) return null;
            const r = await this.processOne(tx, ev);
            await tx.paymentEvents.markDone(ev.id, r.status, r.outcome, this.ctx.clock.now());
            return r;
          });
          if (!result) {
            skipped.add(ev.id);
            continue;
          }
        } catch (err) {
          this.ctx.logger.error('payment event processing failed', { eventId: ev.eventId, err });
          await this.ctx.tx.run(async (tx) => {
            await tx.paymentEvents.markDone(ev.id, 'rejected', 'processing_error', this.ctx.clock.now());
            await createBoardTask(tx, this.ctx, {
              kind: 'payment_review',
              reason: 'payment_event_processing_error',
              refs: { eventId: ev.eventId },
              createdBy: 'system:payment-events',
            });
          });
          continue;
        }
        processed++;
        analyticsOf(this.ctx).emitAll(result.analytics);
        if (result.accountOrderId) await this.applyToAccount(result.accountOrderId);
        // After the customer exists (the invoice row belongs to it); the job is durable either way.
        if (result.invoiceJob) this.invoicing?.kick();
        if (result.paidOrderId) await this.afterPaid(result.paidOrderId);
      }
    }
  }

  /**
   * Post-commit and idempotent: a failure here never affects the recorded payment; the periodic
   * account sweep (`AccountService.sync`) retries orders that were not applied.
   */
  private async applyToAccount(orderId: string) {
    if (!this.accounts) return;
    try {
      await this.accounts.applyPaidOrder(orderId);
    } catch (err) {
      this.ctx.logger.error('customer account application failed; the sweep will retry', { orderId, err });
    }
  }

  private async afterPaid(orderId: string) {
    // Confirm the payment first (the order is verifiably paid), independent of provisioning outcome.
    try {
      const order = await loadOrder(this.ctx.repos, orderId);
      const thread = (await this.ctx.repos.threads.listForLead(order.leadId))[0] ?? null;
      await this.messaging.send({
        leadId: order.leadId,
        threadId: thread?.id ?? null,
        kind: 'transactional',
        templateId: 'payment_confirmed',
        orderId,
        body: null,
        declaresNewCondition: false,
        agentId: 'system:payment-events',
      });
    } catch (err) {
      this.ctx.logger.error('payment confirmation message failed', { orderId, err });
    }
    try {
      await this.fulfillment.advance(orderId);
    } catch (err) {
      this.ctx.logger.error('post-payment provisioning step failed', { orderId, err });
    }
  }

  private async processOne(tx: Repos, ev: PaymentEventRecord): Promise<ProcessOutcome> {
    const data = ev.data as unknown as NormalizedEventData;
    switch (ev.eventType) {
      case 'charge.paid':
        return this.onPaid(tx, ev, data);
      case 'charge.expired':
      case 'charge.failed':
      case 'charge.cancelled':
        return this.onChargeEnded(tx, ev, data);
      case 'settlement.confirmed':
        return this.onSettlementConfirmed(tx, ev, data);
      case 'settlement.rejected':
        await this.task(tx, 'settlement_alert', 'settlement_rejected', null, {
          eventId: ev.eventId,
          dispersionId: data.settlement?.dispersionId ?? 'unknown',
        });
        return { status: 'processed', outcome: 'settlement_rejected_alerted' };
      case 'merchant.status_changed':
        await this.task(tx, 'merchant_status', `merchant_status:${data.merchantStatus ?? 'unknown'}`, null, {
          eventId: ev.eventId,
        });
        return { status: 'processed', outcome: 'merchant_status_alerted' };
      case 'webhook.test':
        return { status: 'processed', outcome: 'test_event' };
      case 'charge.created':
        return { status: 'ignored', outcome: 'informational' };
      default:
        return { status: 'ignored', outcome: 'unknown_event_type' };
    }
  }

  private async task(
    tx: Repos,
    kind: Parameters<typeof createBoardTask>[2]['kind'],
    reason: string,
    orderId: string | null,
    refs: Record<string, string>,
  ) {
    await createBoardTask(tx, this.ctx, { kind, reason, orderId, refs, createdBy: 'system:payment-events' });
  }

  private async findCharge(
    tx: Repos,
    ev: PaymentEventRecord,
    data: NormalizedEventData,
  ): Promise<Charge | null> {
    const c = data.charge;
    if (!c) return null;
    const byId = c.chargeId ? await tx.charges.getByProviderChargeId(ev.provider, c.chargeId) : null;
    const byRef = c.reference ? await tx.charges.getByProviderReference(ev.provider, c.reference) : null;
    if (byId && byRef && byId.id !== byRef.id) return null;
    if (c.chargeId && c.reference && (!byId || !byRef)) return null;
    return byId ?? byRef;
  }

  private async onPaid(
    tx: Repos,
    ev: PaymentEventRecord,
    data: NormalizedEventData,
  ): Promise<ProcessOutcome> {
    const c = data.charge;
    const charge = await this.findCharge(tx, ev, data);
    if (!c || !charge) {
      await this.task(tx, 'payment_review', 'paid_event_for_unknown_charge', null, { eventId: ev.eventId });
      return { status: 'rejected', outcome: 'unknown_charge' };
    }

    // Fail closed on any status other than the two documented paid statuses (contract provisional).
    if (c.status !== 'paid' && c.status !== 'paid_late') {
      await this.task(tx, 'payment_review', 'paid_event_unexpected_status', charge.orderId, {
        eventId: ev.eventId,
        chargeId: charge.id,
        status: c.status ?? 'missing',
      });
      return { status: 'rejected', outcome: 'unexpected_status' };
    }

    // Exact amount/currency match against the charge we issued (= the quoted amount), in cents.
    let decimalMinor: number | null;
    try {
      decimalMinor = c.amount === null ? null : decimalToMinor(c.amount);
    } catch {
      decimalMinor = null;
    }
    const quote = await tx.quotes.get(charge.quoteId);
    const matches =
      !c.amountMismatch &&
      c.amountCents === charge.amountMinor &&
      decimalMinor === charge.amountMinor &&
      c.currency === charge.currency &&
      quote !== null &&
      quote.amountMinor === charge.amountMinor &&
      quote.currency === charge.currency;
    if (!matches) {
      await this.task(tx, 'payment_review', 'paid_event_amount_or_currency_mismatch', charge.orderId, {
        eventId: ev.eventId,
        chargeId: charge.id,
      });
      return { status: 'rejected', outcome: 'amount_mismatch' };
    }

    if (
      await tx.ledgerReader.findPaymentForCharge(ev.provider, c.chargeId ?? charge.providerChargeId ?? '')
    ) {
      return { status: 'processed', outcome: 'already_recorded' };
    }

    const now = this.ctx.clock.now();
    const late = c.late || c.status === 'paid_late';
    // Ledger: GROSS amount only. Commission and net are known only from settlements.
    await tx.ledger.append(
      {
        kind: 'payment_received',
        orderId: charge.orderId,
        amountMinor: charge.amountMinor,
        currency: charge.currency,
        refs: {
          paymentProvider: ev.provider,
          chargeId: c.chargeId ?? charge.providerChargeId,
          reference: c.reference ?? charge.providerReference,
          externalReference: c.externalReference,
          amount: c.amount,
          amountCents: c.amountCents,
          currency: c.currency,
          status: late ? 'paid_late' : 'paid',
          paidAt: c.paidAt,
          eventId: ev.eventId,
          late,
          // Optional fields, only when the provider sends them (TODO-sync-with-kaia-pay for others).
          ...(c.rail ? { rail: c.rail } : {}),
          ...(c.providerPaymentId ? { providerPaymentId: c.providerPaymentId } : {}),
          ...(c.payerProviderTxId ? { payerProviderTxId: c.payerProviderTxId } : {}),
        },
        reversesEntryId: null,
        memo: 'verified charge.paid webhook',
        createdBy: 'system:payment-events',
      },
      now,
    );
    await tx.charges.update(charge.id, { status: 'paid', updatedAt: now });

    const order = await loadOrder(tx, charge.orderId);
    // Tax invoice at CONFIRMED PAYMENT (not at activation): the shared entry point, in THIS transaction —
    // an invoice job (outbox, exactly one per charge) or, with invoicing off, one task for a human. Every
    // outcome below (paid, held for review, unexpected state) is invoiced: the money was received.
    const invoice = await enqueueInvoiceInTx(tx, this.ctx, {
      orderId: order.id,
      chargeId: charge.id,
      paidAt: now,
      createdBy: 'system:payment-events',
      refs: { eventId: ev.eventId },
    });
    const invoiceJob = invoice.status === 'enqueued';

    // Same expiry rule as everywhere else (`now >= validUntil`). The quote is the window in which the
    // price/FX and conditions hold, so ANY payment after it (late flag or not, order expired or still
    // charge_issued because no charge.expired arrived) is recorded but held for human review.
    const quoteExpired = quote !== null && now.getTime() >= quote.validUntil.getTime();
    const confirmed = (held: boolean): PendingAnalyticsEvent[] => [
      {
        name: 'payment_confirmed',
        leadId: order.leadId,
        props: {
          product_type: order.productType,
          amount_minor: charge.amountMinor,
          currency: charge.currency,
          late,
          held,
        },
      },
      // "Sin factura" (the customer gave no NIT and no razón social): counted, nothing else (no PII).
      ...(invoice.status === 'not_requested'
        ? [
            {
              name: 'invoice_not_requested' as const,
              leadId: order.leadId,
              props: { product_type: order.productType },
            },
          ]
        : []),
    ];
    if (order.state === 'charge_issued' || order.state === 'expired') {
      const paid = await transitionOrder(tx, order, 'paid', now);
      if (quoteExpired || order.state === 'expired') {
        const reason = late ? 'late_payment_on_expired_quote' : 'payment_after_quote_expired';
        await transitionOrder(tx, paid, 'awaiting_human', now, reason);
        await this.task(tx, 'payment_review', reason, order.id, { eventId: ev.eventId });
        // A held order's reservation (if any) is not pinned: it expires with its QR and the sweep frees it.
        return {
          status: 'processed',
          outcome: 'paid_held_for_review',
          analytics: confirmed(true),
          accountOrderId: order.id,
          invoiceJob,
        };
      }
      // Renewals completed by a person (workspace): held here, in the payment transaction, so the account
      // step records `held_for_review` (the subscription is extended only after the manual renewal, by
      // `pnpm board subscription-apply-order`) and no reservation is pinned. The invoice job above stands.
      if (this.fulfillment.requiresManualRenewal(paid)) {
        await this.fulfillment.holdManualRenewalIn(tx, paid, now);
        return {
          status: 'processed',
          outcome: 'paid_renewal_held_manual',
          // Post-commit: the payment confirmation to the customer (`advance` leaves the held order alone).
          paidOrderId: order.id,
          accountOrderId: order.id,
          analytics: confirmed(true),
          invoiceJob,
        };
      }
      // Wholesaler gate: paid time (SLA base) and the reservation pinned until the activation.
      if (this.rc?.appliesTo(order.productType)) await this.rc.onPaidInTx(tx, order.id, now);
      return {
        status: 'processed',
        outcome: late ? 'paid_late' : 'paid',
        paidOrderId: order.id,
        accountOrderId: order.id,
        analytics: confirmed(false),
        invoiceJob,
      };
    }
    await this.task(tx, 'payment_review', `payment_received_in_state_${order.state}`, order.id, {
      eventId: ev.eventId,
    });
    return {
      status: 'processed',
      outcome: 'paid_in_unexpected_state',
      analytics: confirmed(true),
      accountOrderId: order.id,
      invoiceJob,
    };
  }

  private async onChargeEnded(
    tx: Repos,
    ev: PaymentEventRecord,
    data: NormalizedEventData,
  ): Promise<ProcessOutcome> {
    const charge = await this.findCharge(tx, ev, data);
    if (!charge) return { status: 'ignored', outcome: 'unknown_charge' };
    if (charge.status === 'paid') return { status: 'ignored', outcome: 'charge_already_paid' };
    const now = this.ctx.clock.now();
    const status =
      ev.eventType === 'charge.expired'
        ? 'expired'
        : ev.eventType === 'charge.failed'
          ? 'failed'
          : 'cancelled';
    await tx.charges.update(charge.id, { status, updatedAt: now });
    const order = await loadOrder(tx, charge.orderId);
    if (order.state !== 'charge_issued') return { status: 'processed', outcome: `charge_${status}` };
    if (status === 'expired') await transitionOrder(tx, order, 'expired', now);
    else if (status === 'cancelled') await transitionOrder(tx, order, 'cancelled', now);
    else {
      await transitionOrder(tx, order, 'awaiting_human', now, 'charge_failed');
      await this.task(tx, 'payment_review', 'charge_failed', order.id, {
        eventId: ev.eventId,
        chargeId: charge.id,
      });
    }
    return { status: 'processed', outcome: `charge_${status}` };
  }

  /**
   * Settlement (dispersión): the only place where commission and net appear. One ledger entry per
   * dispersionId with the provider-reported figures; batch-level reconciliation against our verified
   * payments. Discrepancies raise alerts and are never auto-corrected.
   */
  private async onSettlementConfirmed(
    tx: Repos,
    ev: PaymentEventRecord,
    data: NormalizedEventData,
  ): Promise<ProcessOutcome> {
    const s = data.settlement;
    if (
      !s?.dispersionId ||
      s.grossMinor === null ||
      s.commissionMinor === null ||
      s.netMinor === null ||
      s.count === null ||
      s.grossMinor < 0 ||
      s.commissionMinor < 0 ||
      s.netMinor < 0 ||
      s.count < 0
    ) {
      await this.task(tx, 'settlement_alert', 'settlement_event_unparseable', null, { eventId: ev.eventId });
      return { status: 'rejected', outcome: 'settlement_unparseable' };
    }
    if (await tx.ledgerReader.findSettlement(ev.provider, s.dispersionId)) {
      return { status: 'processed', outcome: 'settlement_already_recorded' };
    }
    // Kaia Pay settles in BOB only; an explicit currency in the event takes precedence.
    const currency = s.currency && /^[A-Z]{3}$/.test(s.currency) ? s.currency : 'BOB';
    const before = await tx.ledgerReader.reconciliationTotals(ev.provider, currency);
    await tx.ledger.append(
      {
        kind: 'settlement_reported',
        orderId: null,
        amountMinor: s.netMinor,
        currency,
        refs: {
          paymentProvider: ev.provider,
          dispersionId: s.dispersionId,
          grossMinor: s.grossMinor,
          commissionMinor: s.commissionMinor,
          netMinor: s.netMinor,
          count: s.count,
          status: s.status,
          lastSyncedAt: s.lastSyncedAt,
          eventId: ev.eventId,
        },
        reversesEntryId: null,
        memo: 'provider-reported settlement (figures as reported; binding proof = settlement + bank statement)',
        createdBy: 'system:payment-events',
      },
      this.ctx.clock.now(),
    );

    const discrepancies: string[] = [];
    if (s.grossMinor - s.commissionMinor !== s.netMinor) discrepancies.push('gross_minus_commission_ne_net');
    const unsettledGross = before.paymentsGrossMinor - before.settledGrossMinor;
    const unsettledCount = before.paymentsCount - before.settledCount;
    if (s.grossMinor !== unsettledGross) discrepancies.push('gross_ne_unsettled_payments');
    if (s.count !== unsettledCount) discrepancies.push('count_ne_unsettled_payments');
    if (discrepancies.length > 0) {
      await this.task(tx, 'settlement_alert', `settlement_discrepancy:${discrepancies.join(',')}`, null, {
        dispersionId: s.dispersionId,
        reportedGrossMinor: String(s.grossMinor),
        reportedCount: String(s.count),
        expectedGrossMinor: String(unsettledGross),
        expectedCount: String(unsettledCount),
      });
      return { status: 'processed', outcome: 'settlement_recorded_with_discrepancy' };
    }
    return { status: 'processed', outcome: 'settlement_recorded_reconciled' };
  }
}
