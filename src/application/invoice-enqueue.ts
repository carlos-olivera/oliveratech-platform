import { isSinFactura, newInvoiceJob } from '../domain/invoicing.js';
import type { Repos } from '../ports/repositories.js';
import { type AppContext, createBoardTask, invoicingActive } from './context.js';

/**
 * The single entry point that starts a tax invoice (docs/siat-invoicing.md §1a). The trigger is the
 * **confirmed payment** (verified QR payment webhook) — never activation, fulfillment or provisioning: a
 * paid order may wait for a long time (e.g. the wholesaler balance) or fail to activate, and the invoice is
 * still owed because the money was received.
 *
 * - invoicing active (`INVOICING_ENABLED`, provider and issuer configured): one `invoice_jobs` row for the
 *   charge (seq 0, idempotency key = charge id); the worker sends the request e-mail to the provider;
 * - invoicing inactive: the human path, an `invoice_due` task `payment_received_issue_tax_invoice`, opened once;
 * - the order's billing identity says "sin factura" (the customer left NIT and razón social blank): nothing —
 *   no job, no task (`not_requested`). Only an explicit stored choice does this: an order WITHOUT any billing
 *   identity (legacy orders, or INVOICE_REQUIRE_BILLING_IDENTITY=false) keeps the job / human task above.
 *
 * Idempotent: a second call (or a call after the payment webhook) returns the existing job/task and never
 * creates a second one. The payment transaction and `InvoiceIssuanceService.enqueueInvoice` use this same
 * function.
 */
export type EnqueueInvoiceResult =
  | { status: 'enqueued'; jobId: string; taskId: null }
  | { status: 'already_enqueued'; jobId: string; taskId: null }
  | { status: 'human_task'; jobId: null; taskId: string }
  /** The customer chose "sin factura" (no NIT, no razón social): no invoice is requested, no task. */
  | { status: 'not_requested'; jobId: null; taskId: null }
  /** A human already recorded the invoice of this charge (manual path): nothing to do. */
  | { status: 'already_invoiced'; jobId: null; taskId: null }
  /** The order has no verified paid charge (or the given charge is not that). */
  | { status: 'no_paid_charge'; jobId: null; taskId: null };

export const HUMAN_INVOICE_TASK_REASON = 'payment_received_issue_tax_invoice';

const noPaidCharge = { status: 'no_paid_charge', jobId: null, taskId: null } as const;

/**
 * Transaction-scoped variant: call it inside the transaction that recorded (or verified) the payment.
 * `chargeId` must be the order's charge with status `paid`. `refs` are extra task references (e.g. the
 * payment event id) for the human path. The caller kicks the invoicing worker after the commit when the
 * result is `enqueued`.
 */
export async function enqueueInvoiceInTx(
  tx: Repos,
  ctx: AppContext,
  input: {
    orderId: string;
    chargeId: string;
    paidAt: Date;
    createdBy: string;
    refs?: Record<string, string>;
  },
): Promise<EnqueueInvoiceResult> {
  const charge = await tx.charges.get(input.chargeId);
  if (!charge || charge.status !== 'paid' || charge.orderId !== input.orderId) return noPaidCharge;
  const jobs = await tx.invoiceJobs.listForCharge(charge.id);
  // Any job (live or not) means the charge is already in the invoicing pipeline: never a second one here.
  const existing =
    jobs.find((j) => j.voidedAt === null && !['rejected', 'cancelled'].includes(j.status)) ?? jobs.at(-1);
  if (existing) return { status: 'already_enqueued', jobId: existing.id, taskId: null };
  if (await tx.invoices.getByChargeKind(charge.id, 'invoice'))
    return { status: 'already_invoiced', jobId: null, taskId: null };
  // The explicit "sin factura" choice only; a missing identity never skips the invoice.
  if (isSinFactura(await tx.billingIdentities.get(input.orderId)))
    return { status: 'not_requested', jobId: null, taskId: null };

  if (!invoicingActive(ctx)) {
    const open = (await tx.boardTasks.listOpen()).find(
      (t) =>
        t.kind === 'invoice_due' &&
        t.orderId === input.orderId &&
        t.reason === HUMAN_INVOICE_TASK_REASON &&
        (t.refs.chargeId === undefined || t.refs.chargeId === charge.id),
    );
    if (open) return { status: 'human_task', jobId: null, taskId: open.id };
    const task = await createBoardTask(tx, ctx, {
      kind: 'invoice_due',
      reason: HUMAN_INVOICE_TASK_REASON,
      orderId: input.orderId,
      refs: { ...input.refs, chargeId: charge.id },
      createdBy: input.createdBy,
    });
    return { status: 'human_task', jobId: null, taskId: task.id };
  }

  const job = newInvoiceJob({
    id: ctx.ids.next('ivj'),
    chargeId: charge.id,
    orderId: input.orderId,
    seq: 0,
    paidAt: input.paidAt,
    createdBy: input.createdBy,
    now: ctx.clock.now(),
  });
  if (await tx.invoiceJobs.insertIfNew(job)) return { status: 'enqueued', jobId: job.id, taskId: null };
  // Lost a race with a concurrent caller: return the winner's job.
  const winner = (await tx.invoiceJobs.listForCharge(charge.id)).find((j) => j.seq === 0);
  return winner ? { status: 'already_enqueued', jobId: winner.id, taskId: null } : noPaidCharge;
}
