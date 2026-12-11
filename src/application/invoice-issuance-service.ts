import { randomBytes } from 'node:crypto';
import type { INVOICE_FAILURE_REASONS } from '../domain/analytics.js';
import { businessDeadline } from '../domain/business-hours.js';
import { monthsEs } from '../domain/customer-copy.js';
import { DomainError, notFound } from '../domain/errors.js';
import {
  addUsersRequestLines,
  type InvoiceRequest,
  newProviderReference,
  orderRequestLines,
  providerIdempotencyKey,
  providerMessageId,
} from '../domain/invoice-request.js';
import {
  type BillingIdentityInput,
  canVoid,
  fiscalBillingSnapshot,
  type InvoiceJob,
  type InvoiceJobStatus,
  isLiveJob,
  isSinFactura,
  issuerDisplayName,
  newInvoiceJob,
  type PdfContentCheck,
  retryDelayMs,
  VOID_REASON_CODES,
  voidDeadlineDay,
} from '../domain/invoicing.js';
import type { OutboxMessage } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import { PAID_OR_LATER } from '../domain/order/state-machine.js';
import { boliviaDay } from '../domain/time.js';
import type { SubmitResult } from '../ports/invoicing.js';
import type { InvoiceJobPatch, Repos } from '../ports/repositories.js';
import type { BillingIdentityService } from './billing-identity-service.js';
import {
  accountsOf,
  analyticsOf,
  type AppContext,
  createBoardTask,
  invoicingActive,
  invoicingOf,
} from './context.js';
import { auditInvoice, safeReason } from './invoice-audit.js';
import { type EnqueueInvoiceResult, enqueueInvoiceInTx } from './invoice-enqueue.js';
import type { MessagingService } from './messaging-service.js';

const ACTOR = 'system:invoicing';
const EMAIL_MAX_ATTEMPTS = 5;
const REFERENCE_ATTEMPTS = 5;
/** Transient results that prove the e-mail was NOT accepted (anything else may have left). */
const NOT_SENT_CODES = new Set(['http_429', 'provider_unavailable', 'email_not_configured']);
/** The e-mail service deduplicates an idempotency key for about 24 h; keep a margin. */
const IDEMPOTENCY_WINDOW_MS = 23 * 3_600_000;

type FailureReason = (typeof INVOICE_FAILURE_REASONS)[number];

export interface InvoiceRunSummary {
  processed: number;
  sent: number;
  needsReview: number;
  rejected: number;
  retrying: number;
  escalated: number;
  emailsRetried: number;
  inboundProcessed: number;
}

class LeaseLost extends Error {}

/** Statuses in which a reply of the provider can still become the job's invoice. */
export const AWAITING_REPLY: readonly InvoiceJobStatus[] = ['sent_to_provider', 'needs_review'];

/**
 * Automatic SIAT invoicing through an e-mail provider (docs/siat-invoicing.md). The payment transaction
 * writes an `invoice_jobs` row (outbox); this worker sends the request e-mail and the inbound path
 * (InvoiceInboundService) brings the provider's PDF back:
 *
 *   queued → sending → sent_to_provider → validated (reply accepted) → void_requested → voided
 *                    ↘ failed_retryable (→ sending …)   ↘ needs_review (a human)   ↘ rejected
 *
 * Exactly one fiscal document per paid charge: one live job per charge (unique index), one reference per
 * job, the same Message-ID and idempotency key on every retry of a send, acceptance of a reply is a
 * compare-and-set on the job status, and a second PDF for a validated job is never delivered. Anything
 * the worker cannot finish becomes an `invoice_due` task with a reason code. Resends, voids, re-issues
 * and add-users lines are board operations only.
 */
export class InvoiceIssuanceService {
  private draining: Promise<InvoiceRunSummary> | null = null;
  /** Inbound processing (set by the composition root): pending replies and retention. */
  inbound: { processPending(): Promise<number>; purge(): Promise<number> } | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly accounts: { applyPaidOrder(orderId: string): Promise<unknown> },
    private readonly messaging: MessagingService,
    private readonly billing: BillingIdentityService,
  ) {}

  private get settings() {
    return invoicingOf(this.ctx);
  }

  /** Signals the worker (after a payment commit or a received reply). Errors are logged; the sweep retries. */
  kick(): void {
    void this.runOnce().catch((err: unknown) => this.ctx.logger.error('invoice worker run failed', { err }));
  }

  /** One pass: due jobs, SLA escalations, received replies, delivery e-mail retries. Shared by concurrent calls. */
  runOnce(): Promise<InvoiceRunSummary> {
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = null;
      });
    }
    return this.draining;
  }

  private async drain(): Promise<InvoiceRunSummary> {
    const sum: InvoiceRunSummary = {
      processed: 0,
      sent: 0,
      needsReview: 0,
      rejected: 0,
      retrying: 0,
      escalated: 0,
      emailsRetried: 0,
      inboundProcessed: 0,
    };
    if (!this.settings.provider.configured) return sum;
    const seen = new Set<string>();
    for (;;) {
      const ids = (await this.ctx.repos.invoiceJobs.listDue(this.ctx.clock.now(), 25)).filter(
        (id) => !seen.has(id),
      );
      if (ids.length === 0) break;
      for (const id of ids) {
        seen.add(id);
        const r = await this.processJob(id);
        if (r === 'skipped') continue;
        sum.processed++;
        if (r === 'sent') sum.sent++;
        else if (r === 'needs_review') sum.needsReview++;
        else if (r === 'rejected') sum.rejected++;
        else if (r === 'retrying') sum.retrying++;
        else if (r === 'escalated') sum.escalated++;
      }
    }
    sum.escalated += await this.escalateSla();
    if (this.inbound) {
      sum.inboundProcessed = await this.inbound.processPending();
      await this.inbound
        .purge()
        .catch((err: unknown) => this.ctx.logger.warn('inbound purge failed', { err }));
    }
    sum.emailsRetried += await this.retryEmails();
    return sum;
  }

  // ---------------------------------------------------------------- sending one request

  private async processJob(
    id: string,
  ): Promise<'skipped' | 'sent' | 'needs_review' | 'rejected' | 'retrying' | 'escalated'> {
    const now = this.ctx.clock.now();
    const token = randomBytes(16).toString('hex');
    const job = await this.ctx.repos.invoiceJobs.claim(
      id,
      now,
      new Date(now.getTime() + this.settings.leaseSeconds * 1000),
      token,
    );
    if (!job) return 'skipped';
    try {
      return await this.sendRequest(job, token);
    } catch (err) {
      if (err instanceof LeaseLost) {
        this.ctx.logger.warn('invoice job lease lost; another worker took over', { jobId: job.id });
        return 'skipped';
      }
      this.ctx.logger.error('invoice job failed', { jobId: job.id, err });
      // Outcome unknown: the next attempt reuses the same Message-ID and idempotency key. Once a reference
      // exists the request may have left (conservative).
      const fresh = await this.ctx.repos.invoiceJobs.get(job.id).catch(() => null);
      return this.afterTransient(job, token, 'internal_error', !!fresh?.providerReference).catch(
        () => 'skipped' as const,
      );
    }
  }

  /**
   * The request of a job, built only from the paid charge, the quote snapshot, the billing identity and
   * configuration. A problem a human must decide (no product code, amounts that do not reconcile, …) is
   * returned as a reason code, never guessed around.
   */
  async buildRequest(
    job: InvoiceJob,
    reference: string,
  ): Promise<{ ok: true; request: InvoiceRequest } | { ok: false; reason: string }> {
    const { repos } = this.ctx;
    const s = this.settings;
    if (!s.issuer) return { ok: false, reason: 'issuer_not_configured' };
    const charge = await repos.charges.get(job.chargeId);
    if (!charge || charge.status !== 'paid' || charge.orderId !== job.orderId)
      return { ok: false, reason: 'charge_not_paid' };
    const quote = await repos.quotes.get(charge.quoteId);
    if (!quote) return { ok: false, reason: 'quote_missing' };
    const buyer = await repos.billingIdentities.get(job.orderId);
    if (!buyer) return { ok: false, reason: 'billing_identity_missing' };
    // Defence in depth: "sin factura" never produces a request (enqueue does not create a job for it).
    if (!buyer.invoiceRequested || buyer.documentType === null || !buyer.documentNumber || !buyer.legalName)
      return { ok: false, reason: 'invoice_not_requested' };
    const lines =
      job.addUsersQuantity !== null
        ? addUsersRequestLines(s.addUsersProductCode, job.addUsersQuantity, charge)
        : orderRequestLines({ codes: s.productCodes, quote, charge });
    if (!lines.ok) return { ok: false, reason: lines.reason };
    return {
      ok: true,
      request: {
        reference,
        lines: lines.lines,
        totalMinor: lines.totalMinor,
        buyer: {
          documentType: buyer.documentType,
          documentNumber: buyer.documentNumber,
          complement: buyer.complement,
          legalName: buyer.legalName,
        },
        customerEmail: await this.messaging.invoiceRecipient(job.orderId),
        signature: issuerDisplayName(s.issuer),
      },
    };
  }

  /** Reference + Message-ID are stored (under the lease) BEFORE the first send and reused on every retry. */
  private async ensureReference(
    job: InvoiceJob,
    token: string,
  ): Promise<{ reference: string; messageId: string }> {
    if (job.providerReference && job.requestMessageId)
      return { reference: job.providerReference, messageId: job.requestMessageId };
    for (let i = 0; i < REFERENCE_ATTEMPTS; i++) {
      const reference = job.providerReference ?? newProviderReference();
      // References are shared with board smoke tests (another table): never reuse one of theirs.
      if (!job.providerReference && (await this.ctx.repos.invoiceSmokeJobs.getByReference(reference)))
        continue;
      const messageId = providerMessageId(reference, this.settings.messageIdDomain);
      try {
        const ok = await this.ctx.repos.invoiceJobs.patchLeased(job.id, token, {
          providerReference: reference,
          requestMessageId: messageId,
          lastMessageId: messageId,
        });
        if (!ok) throw new LeaseLost();
        return { reference, messageId };
      } catch (e) {
        // A reference collision (unique index): draw another one.
        if (e instanceof DomainError && e.code === 'conflict' && !job.providerReference) continue;
        throw e;
      }
    }
    throw new Error('could not allocate a unique provider reference');
  }

  private async sendRequest(job: InvoiceJob, token: string) {
    // Resolve what to ask for before allocating a reference: a job a human must fix never gets one.
    const draft = await this.buildRequest(job, job.providerReference ?? 'OT-FAC-000000');
    if (!draft.ok) return this.toReview(job, token, draft.reason);
    const { reference, messageId } = await this.ensureReference(job, token);
    const request = { ...draft.request, reference };
    let r: SubmitResult;
    try {
      r = await this.settings.provider.submit({
        kind: 'request',
        request,
        messageId,
        idempotencyKey: providerIdempotencyKey(reference, 'request', 0),
      });
    } catch {
      r = { status: 'transient_error', reasonCode: 'provider_exception' };
    }
    if (r.status === 'transient_error')
      return this.afterTransient(job, token, r.reasonCode, !NOT_SENT_CODES.has(r.reasonCode));
    if (r.status === 'rejected') return this.reject(job, token, `provider_refused:${r.reasonCode}`);
    const now = this.ctx.clock.now();
    const ok = await this.ctx.repos.invoiceJobs.finish(job.id, token, {
      status: 'sent_to_provider',
      provider: this.settings.provider.name,
      requestEmailId: r.outboundEmailId?.slice(0, 100) ?? null,
      sentAt: now,
      sendOutcomeUnknownAt: null,
      slaDueAt: this.slaDeadline(now),
      lastErrorCode: null,
      needsReviewReason: null,
      updatedAt: now,
    });
    if (!ok) throw new LeaseLost();
    await auditInvoice(this.ctx, {
      event: 'sent_to_provider',
      actor: ACTOR,
      role: 'system',
      jobId: job.id,
      chargeId: job.chargeId,
    });
    this.ctx.logger.info('invoice request sent to provider', { jobId: job.id, chargeId: job.chargeId });
    return 'sent' as const;
  }

  private slaDeadline(from: Date): Date {
    return businessDeadline(from, this.settings.schedule, this.settings.slaMinutes);
  }

  /** The job needs a human (reason code only); with a token the lease is released. */
  private async toReview(job: InvoiceJob, token: string | null, reason: string) {
    const now = this.ctx.clock.now();
    const code = safeReason(reason);
    const patch: InvoiceJobPatch = {
      status: 'needs_review',
      needsReviewReason: code,
      lastErrorCode: code,
      escalatedAt: now,
      escalationReason: code,
      updatedAt: now,
    };
    await this.ctx.tx.run(async (tx) => {
      const ok = token
        ? await tx.invoiceJobs.finish(job.id, token, patch)
        : await tx.invoiceJobs.transition(job.id, AWAITING_REPLY, patch, now);
      if (!ok) throw new LeaseLost();
      await this.raiseTask(tx, job, code);
    });
    await this.failed(job, 'needs_review', code);
    return 'needs_review' as const;
  }

  /** Inbound path: a reply that a human must look at (no PDF, invalid PDF …) for an awaiting job. */
  async markNeedsReview(job: InvoiceJob, reason: string): Promise<boolean> {
    try {
      await this.toReview(job, null, reason);
      return true;
    } catch (e) {
      if (e instanceof LeaseLost) return false;
      throw e;
    }
  }

  private async reject(job: InvoiceJob, token: string, reason: string) {
    const now = this.ctx.clock.now();
    await this.ctx.tx.run(async (tx) => {
      const ok = await tx.invoiceJobs.finish(job.id, token, {
        status: 'rejected',
        lastErrorCode: safeReason(reason),
        escalatedAt: now,
        escalationReason: safeReason(reason),
        updatedAt: now,
      });
      if (!ok) throw new LeaseLost();
      await this.raiseTask(tx, job, `invoice_rejected:${reason}`);
    });
    await this.failed(job, 'rejected', reason);
    return 'rejected' as const;
  }

  private async afterTransient(job: InvoiceJob, token: string, code: string, outcomeUnknown = false) {
    const now = this.ctx.clock.now();
    const exhausted = job.attempts >= this.settings.maxAttempts;
    await this.ctx.tx.run(async (tx) => {
      const ok = await tx.invoiceJobs.finish(job.id, token, {
        status: 'failed_retryable',
        lastErrorCode: safeReason(code),
        ...(outcomeUnknown && !job.sendOutcomeUnknownAt ? { sendOutcomeUnknownAt: now } : {}),
        nextAttemptAt: exhausted
          ? now
          : new Date(now.getTime() + retryDelayMs(job.attempts, this.settings.random ?? Math.random)),
        ...(exhausted ? { escalatedAt: now, escalationReason: 'max_attempts' } : {}),
        updatedAt: now,
      });
      if (!ok) throw new LeaseLost();
      if (exhausted) await this.raiseTask(tx, job, 'invoice_not_sent:max_attempts');
    });
    if (exhausted) {
      await this.failed(job, 'max_attempts', code);
      return 'escalated' as const;
    }
    await auditInvoice(this.ctx, {
      event: 'failed_retryable',
      actor: ACTOR,
      role: 'system',
      jobId: job.id,
      chargeId: job.chargeId,
      reason: code,
      outcome: 'error',
    });
    return 'retrying' as const;
  }

  private async failed(job: InvoiceJob, category: FailureReason, reason: string | null = null) {
    const order = await this.ctx.repos.orders.get(job.orderId);
    analyticsOf(this.ctx).emit('invoice_failed', order?.leadId ?? null, {
      product_type: order?.productType ?? 'unknown',
      reason: category,
    });
    await auditInvoice(this.ctx, {
      event:
        category === 'rejected' ? 'rejected' : category === 'needs_review' ? 'needs_review' : 'escalated',
      actor: ACTOR,
      role: 'system',
      jobId: job.id,
      chargeId: job.chargeId,
      reason: reason ?? category,
      outcome: 'error',
    });
  }

  // ---------------------------------------------------------------- accepting the provider's PDF

  private async customerIdFor(orderId: string): Promise<string | null> {
    let link = await this.ctx.repos.orderLinks.get(orderId);
    if (!link) {
      try {
        await this.accounts.applyPaidOrder(orderId);
      } catch (err) {
        this.ctx.logger.warn('customer application before invoice failed', { orderId, err });
      }
      link = await this.ctx.repos.orderLinks.get(orderId);
    }
    return link?.customerId ?? null;
  }

  /**
   * A validated PDF from the provider becomes the job's invoice: stored (immutable, sha256), then in ONE
   * transaction the job goes `validated` only if it is still awaiting a reply (compare-and-set: a second
   * reply loses), the invoice row is written, the order's `invoice_due` tasks are resolved and the delivery
   * e-mail is queued (direct send or board approval). `not_awaiting` → nothing changed, nothing delivered.
   */
  async acceptDocument(
    job: InvoiceJob,
    input: {
      pdf: Buffer;
      inboundId: string | null;
      invoiceNumber: string | null;
      contentCheck: PdfContentCheck;
      actor: string;
      role: 'system' | 'board';
    },
  ): Promise<{ status: 'accepted'; pdfRef: string; sha256: string } | { status: 'not_awaiting' }> {
    if (!AWAITING_REPLY.includes(job.status) || job.sentAt === null) return { status: 'not_awaiting' };
    const storage = accountsOf(this.ctx).storage;
    if (!storage.configured || !storage.put)
      throw new DomainError('conflict', 'Document storage is not configured');
    const stored = await storage.put({
      contentType: 'application/pdf',
      body: input.pdf,
      contentCheck: input.contentCheck,
    });
    const customerId = await this.customerIdFor(job.orderId);
    const order = await this.ctx.repos.orders.get(job.orderId);
    const now = this.ctx.clock.now();
    const invoiceNumber =
      input.invoiceNumber && /^\d{1,20}$/.test(input.invoiceNumber) ? input.invoiceNumber : null;
    let duplicateManual = false;
    const msg = await this.ctx.tx.run(async (tx) => {
      const patch: InvoiceJobPatch = {
        status: 'validated',
        invoiceNumber,
        pdfRef: stored.ref,
        pdfSha256: stored.sha256,
        pdfContentCheck: input.contentCheck,
        inboundEmailId: input.inboundId,
        validatedAt: now,
        needsReviewReason: null,
        lastErrorCode: null,
        escalatedAt: null,
        escalationReason: null,
        ...(order ? { emailQueuedAt: now } : {}),
        updatedAt: now,
      };
      if (!(await tx.invoiceJobs.transition(job.id, AWAITING_REPLY, patch, now))) return 'lost' as const;
      const current = { ...job, ...patch } as InvoiceJob;
      if (customerId) duplicateManual = !(await this.upsertInvoiceRow(tx, current, customerId, now));
      if (duplicateManual) await this.raiseTask(tx, current, 'invoice_duplicate_with_manual_invoice');
      await this.resolveInvoiceDue(tx, job.orderId, now);
      if (!customerId) await this.raiseTask(tx, current, 'invoice_issued_without_customer_record');
      return order ? this.queueDeliveryEmail(tx, current, order.leadId, now) : null;
    });
    if (msg === 'lost') return { status: 'not_awaiting' };
    await this.afterEmailQueued(msg);
    analyticsOf(this.ctx).emit('invoice_issued', order?.leadId ?? null, {
      product_type: order?.productType ?? 'unknown',
    });
    await auditInvoice(this.ctx, {
      event: 'validated',
      actor: input.actor,
      role: input.role,
      jobId: job.id,
      chargeId: job.chargeId,
      reason: duplicateManual ? 'duplicate_with_manual_invoice' : `content_${input.contentCheck}`,
    });
    this.ctx.logger.info('invoice accepted', { jobId: job.id, chargeId: job.chargeId });
    return { status: 'accepted', pdfRef: stored.ref, sha256: stored.sha256 };
  }

  /** Writes the charge's current `invoice` row. False when a different (manual) invoice already exists. */
  private async upsertInvoiceRow(
    tx: Repos,
    job: InvoiceJob,
    customerId: string,
    now: Date,
  ): Promise<boolean> {
    const fields = {
      siatNumber: job.invoiceNumber,
      cuf: null,
      // The request day: never later than the provider's emission day (void window on the safe side).
      issuedOn: boliviaDay(job.sentAt ?? now),
      pdfRef: job.pdfRef,
      status: 'validated' as const,
      provider: this.settings.provider.name,
      providerRef: job.providerReference,
      pdfSha256: job.pdfSha256,
      validatedAt: now,
      voidedAt: null,
      voidReasonCode: null,
      voidCaseId: null,
      jobId: job.id,
    };
    const snap = fiscalBillingSnapshot(await tx.billingIdentities.get(job.orderId));
    const existing = await tx.invoices.getByChargeKind(job.chargeId, 'invoice');
    if (!existing) {
      await tx.invoices.insert({
        id: this.ctx.ids.next('inv'),
        customerId,
        orderId: job.orderId,
        chargeId: job.chargeId,
        kind: 'invoice',
        createdBy: ACTOR,
        createdAt: now,
        ...fields,
        ...snap,
      });
      return true;
    }
    // The replacement of a voided/rejected automatic document (re-issue) overwrites the current row.
    if (existing.jobId && (existing.voidedAt || existing.status === 'rejected')) {
      await tx.invoices.update(existing.id, { ...fields, ...snap });
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- human hand-off

  /** `invoice_due` task with a reason code (no PII), unless the same one is already open for the order. */
  async raiseTask(tx: Repos, job: Pick<InvoiceJob, 'id' | 'orderId' | 'chargeId'>, reason: string) {
    const code = safeReason(reason);
    const open = (await tx.boardTasks.listOpen()).some(
      (t) => t.kind === 'invoice_due' && t.orderId === job.orderId && t.reason === code,
    );
    if (open) return;
    const order = await tx.orders.get(job.orderId);
    await createBoardTask(tx, this.ctx, {
      kind: 'invoice_due',
      reason: code,
      orderId: job.orderId,
      leadId: order?.leadId ?? null,
      refs: { chargeId: job.chargeId, jobId: job.id },
      createdBy: ACTOR,
    });
  }

  private async resolveInvoiceDue(tx: Repos, orderId: string, now: Date) {
    for (const t of await tx.boardTasks.listOpen())
      if (t.kind === 'invoice_due' && t.orderId === orderId) await tx.boardTasks.resolve(t.id, ACTOR, now);
  }

  /**
   * Provider SLA (business hours): a request without an accepted reply by its deadline gets ONE human
   * task. Nothing is re-sent automatically; a late reply is still accepted.
   */
  private async escalateSla(): Promise<number> {
    const now = this.ctx.clock.now();
    let n = 0;
    for (const job of await this.ctx.repos.invoiceJobs.listSlaDue(now, 500)) {
      const done = await this.ctx.tx.run(async (tx) => {
        const ok = await tx.invoiceJobs.transition(
          job.id,
          ['sent_to_provider'],
          { escalatedAt: now, escalationReason: 'provider_sla_exceeded', updatedAt: now },
          now,
        );
        if (ok) await this.raiseTask(tx, job, 'provider_sla_exceeded');
        return ok;
      });
      if (!done) continue;
      await this.failed(job, 'provider_sla_exceeded');
      n++;
    }
    return n;
  }

  // ---------------------------------------------------------------- delivery e-mail

  private queueDeliveryEmail(tx: Repos, job: InvoiceJob, leadId: string, now: Date): Promise<OutboxMessage> {
    return this.queueEmail(tx, {
      job,
      leadId,
      templateId: 'invoice_delivery',
      body: null,
      direct: this.settings.emailDirectSend,
      now,
    });
  }

  private async queueEmail(
    tx: Repos,
    o: {
      job: InvoiceJob;
      leadId: string;
      templateId: 'invoice_delivery' | 'invoice_void_notice';
      body: string | null;
      direct: boolean;
      now: Date;
    },
  ): Promise<OutboxMessage> {
    const body = o.body ?? (await this.deliveryBody(tx, o.job));
    const msg: OutboxMessage = {
      id: this.ctx.ids.next('msg'),
      leadId: o.leadId,
      threadId: null,
      channel: 'email',
      kind: 'transactional',
      templateId: o.templateId,
      orderId: o.job.orderId,
      body,
      band: o.direct ? 'auto' : 'draft_for_approval',
      reasons: o.direct ? ['invoice_delivery_direct_send'] : [`${o.templateId}_requires_approval`],
      status: o.direct ? 'approved' : 'pending_approval',
      createdBy: ACTOR,
      createdAt: o.now,
      decidedBy: o.direct ? ACTOR : null,
      decidedAt: o.direct ? o.now : null,
      invoiceJobId: o.job.id,
    };
    await tx.outbox.insert(msg);
    if (!o.direct) {
      await createBoardTask(tx, this.ctx, {
        kind: 'draft_approval',
        reason: msg.reasons.join(','),
        leadId: o.leadId,
        orderId: o.job.orderId,
        refs: { messageId: msg.id, jobId: o.job.id },
        createdBy: ACTOR,
      });
    }
    return msg;
  }

  private async deliveryBody(tx: Repos, job: InvoiceJob): Promise<string> {
    const charge = await tx.charges.get(job.chargeId);
    const order = await tx.orders.get(job.orderId);
    let title = order?.sku ?? 'Pedido';
    try {
      if (order) title = this.ctx.products.sku(order.productType, order.sku).title;
    } catch {
      // unknown SKU: keep the code
    }
    return invoiceEmailText({
      invoiceNumber: job.invoiceNumber,
      orderId: job.orderId,
      description:
        job.addUsersQuantity !== null
          ? `Usuarios adicionales × ${job.addUsersQuantity}`
          : `${title} × ${order?.quantity ?? 1}${order?.termMonths ? ` (${monthsEs(order.termMonths)})` : ''}`,
      total: charge ? formatMoney(charge) : '',
    });
  }

  /** Direct send (documented exception) right after the commit; otherwise the board approves it. */
  private async afterEmailQueued(msg: OutboxMessage | null) {
    if (!msg || msg.status !== 'approved') return;
    try {
      await this.messaging.deliverApproved(msg, ACTOR);
    } catch (err) {
      this.ctx.logger.error('invoice e-mail delivery failed; the sweep retries', { messageId: msg.id, err });
    }
  }

  /** Approved delivery e-mails that failed are retried (spaced out); a delivered one is never re-sent. */
  private async retryEmails(): Promise<number> {
    const { repos, clock } = this.ctx;
    let n = 0;
    for (const job of await repos.invoiceJobs.listEmailPending(100)) {
      const msgs = (await repos.outbox.listForInvoiceJob(job.id)).filter(
        (m) => m.templateId === 'invoice_delivery',
      );
      const last = msgs.at(-1);
      if (!last) continue;
      if (last.status === 'sent') {
        await repos.invoiceJobs.update(job.id, {
          emailedAt: last.decidedAt ?? clock.now(),
          updatedAt: clock.now(),
        });
        continue;
      }
      if (last.status !== 'failed') continue;
      if (job.emailAttempts >= EMAIL_MAX_ATTEMPTS) continue;
      const wait = job.emailAttempts * 5 * 60_000;
      if (last.decidedAt && clock.now().getTime() - last.decidedAt.getTime() < wait) continue;
      await this.messaging.deliverApproved(last, ACTOR);
      n++;
    }
    return n;
  }

  // ---------------------------------------------------------------- board operations (CLI only)

  private async requireJob(jobId: string): Promise<InvoiceJob> {
    const job = await this.ctx.repos.invoiceJobs.get(jobId);
    if (!job) throw notFound('Invoice job', jobId);
    return job;
  }

  /**
   * Manual path guard (`record-invoice`): a human may record an invoice issued elsewhere only when no
   * automatic document exists or is expected. A job that is queued, failed, needs review, or was sent but
   * passed its SLA (the human confirmed with the provider) is cancelled; anything else is refused.
   */
  async prepareManualRecord(chargeId: string, boardActor: string): Promise<void> {
    const existing = await this.ctx.repos.invoices.getByChargeKind(chargeId, 'invoice');
    if (existing)
      throw new DomainError(
        'conflict',
        existing.voidedAt
          ? 'The charge has a voided automatic invoice: use invoice-reissue'
          : 'An invoice is already recorded for this charge',
      );
    const jobs = await this.ctx.repos.invoiceJobs.listForCharge(chargeId);
    const live = jobs.find(isLiveJob);
    if (!live) return;
    if (['validated', 'void_requested', 'sending'].includes(live.status))
      throw new DomainError(
        'conflict',
        `An automatic invoice exists or is being requested for this charge (job ${live.id}, ${live.status})`,
      );
    if (live.sendOutcomeUnknownAt && live.sentAt === null && live.escalatedAt === null)
      throw new DomainError(
        'conflict',
        `Job ${live.id}: a send may have reached the provider; wait for the retries or confirm with the provider first`,
      );
    if (live.status === 'sent_to_provider' && live.escalatedAt === null)
      throw new DomainError(
        'conflict',
        `Job ${live.id} is waiting for the provider's reply (SLA ${live.slaDueAt?.toISOString() ?? '?'}): wait, or confirm with the provider and retry after the SLA`,
      );
    const now = this.ctx.clock.now();
    // Conditional: a worker or a reply that took the job meanwhile wins and the manual record is refused.
    const ok = await this.ctx.repos.invoiceJobs.transition(
      live.id,
      ['queued', 'failed_retryable', 'needs_review', 'sent_to_provider'],
      {
        status: 'cancelled',
        escalationReason: 'manual_invoice_recorded',
        escalatedAt: live.escalatedAt ?? now,
        updatedAt: now,
      },
      now,
    );
    if (!ok)
      throw new DomainError('conflict', `Job ${live.id} is being processed; try again in a few minutes`);
    await auditInvoice(this.ctx, {
      event: 'cancelled',
      actor: boardActor,
      role: 'board',
      jobId: live.id,
      chargeId,
      reason: 'manual_invoice_recorded',
    });
  }

  /** Board: resume a job whose sending was escalated (max attempts). Never for a request already sent. */
  async retry(jobId: string, boardActor: string) {
    const job = await this.requireJob(jobId);
    if (job.sentAt !== null)
      throw new DomainError('conflict', 'The request was already sent: use invoice-resend (same reference)');
    if (
      job.sendOutcomeUnknownAt &&
      this.ctx.clock.now().getTime() - job.sendOutcomeUnknownAt.getTime() >= IDEMPOTENCY_WINDOW_MS
    )
      throw new DomainError(
        'conflict',
        'An earlier send may have reached the provider and its duplicate protection expired: use invoice-resend (REENVÍO, same reference)',
      );
    if (job.status === 'needs_review')
      throw new DomainError(
        'conflict',
        `Job needs review (${job.needsReviewReason ?? '?'}): fix the cause first`,
      );
    const now = this.ctx.clock.now();
    const ok = await this.ctx.repos.invoiceJobs.transition(
      job.id,
      ['failed_retryable', 'queued', 'sending'],
      {
        status: job.attempts > 0 ? 'failed_retryable' : 'queued',
        attempts: 0,
        escalatedAt: null,
        escalationReason: null,
        nextAttemptAt: now,
        updatedAt: now,
      },
      now,
    );
    if (!ok) throw new DomainError('conflict', `Job is ${job.status} or a worker holds it right now`);
    await auditInvoice(this.ctx, {
      event: 'retry_requested',
      actor: boardActor,
      role: 'board',
      jobId,
      chargeId: job.chargeId,
    });
    return { jobId, status: 'queued_for_retry' };
  }

  /**
   * Board: REENVÍO of a request already sent (same reference, "no emitir dos veces"). Never automatic.
   * The SLA clock restarts and the job waits for the reply again.
   */
  async resend(jobId: string, boardActor: string) {
    const job = await this.requireJob(jobId);
    // A request that may have left (unknown outcome) is re-sent only as a REENVÍO, never as a second request.
    const maybeSent =
      job.status === 'failed_retryable' && job.sendOutcomeUnknownAt !== null && job.requestMessageId !== null;
    if (!((AWAITING_REPLY.includes(job.status) && job.sentAt) || maybeSent) || !job.providerReference)
      throw new DomainError(
        'conflict',
        `Job is ${job.status}: only a sent (or possibly sent) request waiting for its PDF can be re-sent`,
      );
    const built = await this.buildRequest(job, job.providerReference);
    if (!built.ok) throw new DomainError('conflict', `Request cannot be built: ${built.reason}`);
    const n = job.resendCount + 1;
    const messageId = providerMessageId(job.providerReference, this.settings.messageIdDomain);
    const now = this.ctx.clock.now();
    await this.ctx.repos.invoiceJobs.update(job.id, {
      resendCount: n,
      lastMessageId: messageId,
      updatedAt: now,
    });
    const r = await this.settings.provider
      .submit({
        kind: 'resend',
        request: built.request,
        messageId,
        idempotencyKey: providerIdempotencyKey(job.providerReference, 'request', n),
      })
      .catch((): SubmitResult => ({ status: 'transient_error', reasonCode: 'provider_exception' }));
    if (r.status !== 'submitted') {
      await auditInvoice(this.ctx, {
        event: 'resend_failed',
        actor: boardActor,
        role: 'board',
        jobId,
        chargeId: job.chargeId,
        reason: r.reasonCode,
        outcome: 'error',
      });
      throw new DomainError(
        'provider_error',
        `The request was not re-sent (${safeReason(r.reasonCode)}); try again`,
      );
    }
    const ok = await this.ctx.repos.invoiceJobs.transition(
      job.id,
      maybeSent ? ['failed_retryable'] : AWAITING_REPLY,
      {
        status: 'sent_to_provider',
        provider: this.settings.provider.name,
        requestEmailId: r.outboundEmailId?.slice(0, 100) ?? null,
        sentAt: job.sentAt ?? now,
        slaDueAt: this.slaDeadline(now),
        escalatedAt: null,
        escalationReason: null,
        needsReviewReason: null,
        updatedAt: now,
      },
      now,
    );
    await auditInvoice(this.ctx, {
      event: 'resent',
      actor: boardActor,
      role: 'board',
      jobId,
      chargeId: job.chargeId,
    });
    return {
      jobId,
      reference: job.providerReference,
      resendCount: n,
      status: ok ? 'sent_to_provider' : 'changed_meanwhile',
    };
  }

  private async openCaseFor(caseId: string, leadId: string) {
    const c = await this.ctx.repos.cases.get(caseId);
    if (!c || c.leadId !== leadId) throw notFound('Case', caseId);
    if (c.status === 'resolved')
      throw new DomainError('conflict', 'The case is resolved; open a new case first');
    return c;
  }

  /**
   * Anulación, step 1 (board CLI only, with an open case of the same customer, inside the SIN window):
   * an ANULACION e-mail with the original PDF goes to the provider and the job waits in `void_requested`.
   * Nothing is marked void until a human confirms the provider's answer (`invoice-void-confirm`).
   */
  async requestVoid(input: { jobId: string; reasonCode: number; caseId: string; boardActor: string }) {
    const { repos, clock } = this.ctx;
    const job = await this.requireJob(input.jobId);
    if (job.status !== 'validated' || !job.pdfRef || !job.providerReference)
      throw new DomainError('conflict', `Job is ${job.status}: only a validated invoice can be voided`);
    if (!(VOID_REASON_CODES as readonly number[]).includes(input.reasonCode))
      throw new DomainError(
        'invalid_input',
        `Reason code must be one of ${VOID_REASON_CODES.join(', ')} (SIN catalogue)`,
      );
    const inv = await repos.invoices.getByChargeKind(job.chargeId, 'invoice');
    const order = await repos.orders.get(job.orderId);
    if (!order) throw notFound('Order', job.orderId);
    await this.openCaseFor(input.caseId, order.leadId);
    const now = clock.now();
    const issuedOn = inv?.jobId === job.id ? inv.issuedOn : boliviaDay(job.sentAt ?? job.validatedAt ?? now);
    if (!canVoid(issuedOn, now)) {
      await auditInvoice(this.ctx, {
        event: 'void_refused',
        actor: input.boardActor,
        role: 'board',
        jobId: job.id,
        chargeId: job.chargeId,
        reason: 'void_window_closed',
        outcome: 'denied',
      });
      throw new DomainError(
        'invoice_void_window_closed',
        `Void window closed on ${voidDeadlineDay(issuedOn)} (5th business day of the following month; holidays not counted): ` +
          'issue a credit/debit note instead (out of scope of the platform)',
      );
    }
    const pdf = await accountsOf(this.ctx).storage.get(job.pdfRef);
    if (!pdf) throw new DomainError('conflict', 'The stored invoice PDF is not available');
    // Stored before sending: a retried command reuses the same Message-ID and idempotency key.
    const messageId =
      job.voidMessageId ?? providerMessageId(job.providerReference, this.settings.messageIdDomain);
    if (!job.voidMessageId)
      await repos.invoiceJobs.update(job.id, { voidMessageId: messageId, updatedAt: now });
    const r = await this.settings.provider
      .requestVoid({
        reference: job.providerReference,
        invoiceNumber: job.invoiceNumber,
        reasonCode: input.reasonCode,
        signature: issuerDisplayName(this.settings.issuer),
        pdf: pdf.body,
        messageId,
        idempotencyKey: providerIdempotencyKey(job.providerReference, 'void', 0),
      })
      .catch((): SubmitResult => ({ status: 'transient_error', reasonCode: 'provider_exception' }));
    if (r.status !== 'submitted') {
      await auditInvoice(this.ctx, {
        event: 'void_failed',
        actor: input.boardActor,
        role: 'board',
        jobId: job.id,
        chargeId: job.chargeId,
        reason: r.reasonCode,
        outcome: 'error',
      });
      throw new DomainError(
        'provider_error',
        `The void request was not sent (${safeReason(r.reasonCode)}); try again`,
      );
    }
    const ok = await repos.invoiceJobs.transition(
      job.id,
      ['validated'],
      {
        status: 'void_requested',
        voidRequestedAt: now,
        voidEmailId: r.outboundEmailId?.slice(0, 100) ?? null,
        voidReasonCode: input.reasonCode,
        voidCaseId: input.caseId,
        updatedAt: now,
      },
      now,
    );
    if (!ok) throw new DomainError('conflict', 'The job changed meanwhile');
    await auditInvoice(this.ctx, {
      event: 'void_requested',
      actor: input.boardActor,
      role: 'board',
      jobId: job.id,
      chargeId: job.chargeId,
      reason: `void_reason_${input.reasonCode}`,
    });
    return { jobId: job.id, status: 'void_requested', reference: job.providerReference };
  }

  /**
   * Anulación, step 2: a human read the provider's answer (never interpreted automatically) and confirms
   * the void. The invoice row is marked voided; the customer notice is a draft for approval.
   */
  async confirmVoid(jobId: string, boardActor: string) {
    const { repos, clock } = this.ctx;
    const job = await this.requireJob(jobId);
    if (job.status !== 'void_requested')
      throw new DomainError('conflict', `Job is ${job.status}: run invoice-void first`);
    const order = await repos.orders.get(job.orderId);
    if (!order) throw notFound('Order', job.orderId);
    const now = clock.now();
    const msg = await this.ctx.tx.run(async (tx) => {
      const ok = await tx.invoiceJobs.transition(
        job.id,
        ['void_requested'],
        { status: 'voided', voidedAt: now, updatedAt: now },
        now,
      );
      if (!ok) throw new DomainError('conflict', 'The job changed meanwhile');
      const inv = await tx.invoices.getByChargeKind(job.chargeId, 'invoice');
      if (inv?.jobId === job.id)
        await tx.invoices.update(inv.id, {
          status: 'voided',
          voidedAt: now,
          voidReasonCode: job.voidReasonCode,
          voidCaseId: job.voidCaseId,
        });
      for (const t of await tx.boardTasks.listOpen())
        if (t.kind === 'invoice_due' && t.refs.jobId === job.id && t.reason === 'invoice_void_reply')
          await tx.boardTasks.resolve(t.id, boardActor, now);
      return this.queueEmail(tx, {
        job,
        leadId: order.leadId,
        templateId: 'invoice_void_notice',
        body:
          `Te informamos que la factura${job.invoiceNumber ? ` N° ${job.invoiceNumber}` : ''} de tu pedido ${order.id} fue anulada. ` +
          'Si corresponde, recibirás una nueva factura por este medio. Ante cualquier duda, responde a este correo.',
        direct: false,
        now,
      });
    });
    await auditInvoice(this.ctx, {
      event: 'voided',
      actor: boardActor,
      role: 'board',
      jobId: job.id,
      chargeId: job.chargeId,
      reason: job.voidReasonCode ? `void_reason_${job.voidReasonCode}` : null,
    });
    return { jobId, status: 'voided', customerNoticeDraft: msg.id };
  }

  /**
   * Re-issue for the same charge after a void or a rejection (e.g. wrong NIT): a new job (key
   * `<chargeId>-r<n>`, new reference), optionally with a corrected billing identity. Board CLI only.
   */
  async reissue(input: {
    chargeId: string;
    caseId: string;
    billing: BillingIdentityInput | null;
    boardActor: string;
  }) {
    const { repos, clock } = this.ctx;
    if (!invoicingActive(this.ctx)) throw new DomainError('conflict', 'Invoicing is not enabled');
    const charge = await repos.charges.get(input.chargeId);
    if (!charge || charge.status !== 'paid') throw notFound('Paid charge', input.chargeId);
    const order = await repos.orders.get(charge.orderId);
    if (!order) throw notFound('Order', charge.orderId);
    await this.openCaseFor(input.caseId, order.leadId);
    const jobs = await repos.invoiceJobs.listForCharge(charge.id);
    const live = jobs.find(isLiveJob);
    if (live)
      throw new DomainError(
        'conflict',
        `Job ${live.id} is ${live.status}: void it first (invoice-void + invoice-void-confirm)`,
      );
    const manual = await repos.invoices.getByChargeKind(charge.id, 'invoice');
    if (manual && !manual.jobId && !manual.voidedAt)
      throw new DomainError('conflict', 'A manually recorded invoice exists for this charge');
    if (!input.billing && isSinFactura(await repos.billingIdentities.get(order.id)))
      throw new DomainError(
        'conflict',
        'The order is recorded "sin factura": use invoice-request-late (or pass the billing identity)',
      );
    if (input.billing) await this.billing.boardReplace(order.id, input.billing, input.boardActor);
    const now = clock.now();
    const seq = jobs.reduce((m, j) => Math.max(m, j.seq), -1) + 1;
    const previous = jobs.at(-1);
    const job = newInvoiceJob({
      id: this.ctx.ids.next('ivj'),
      chargeId: charge.id,
      orderId: order.id,
      seq,
      paidAt: now,
      createdBy: input.boardActor,
      now,
      addUsersQuantity: previous?.addUsersQuantity ?? null,
    });
    await repos.invoiceJobs.insertIfNew(job);
    await auditInvoice(this.ctx, {
      event: 'reissue_requested',
      actor: input.boardActor,
      role: 'board',
      jobId: job.id,
      chargeId: charge.id,
    });
    return { jobId: job.id, idempotencyKey: job.idempotencyKey, status: job.status };
  }

  /**
   * Board `invoice-add-users`: invoice a verified paid charge as GWS-ADD-USR × quantity. The amount typed
   * by the human must equal the charge exactly and divide into an exact unit price; the line is always
   * re-derived from the charge (never from the typed value). Only before any request for the charge was
   * sent: an unsent job waiting for review is cancelled and replaced.
   */
  async addUsers(input: { chargeId: string; quantity: number; amountMinor: number; boardActor: string }) {
    const { repos, clock } = this.ctx;
    if (!invoicingActive(this.ctx)) throw new DomainError('conflict', 'Invoicing is not enabled');
    const charge = await repos.charges.get(input.chargeId);
    if (!charge || charge.status !== 'paid') throw notFound('Paid charge', input.chargeId);
    if (charge.currency !== 'BOB' || input.amountMinor !== charge.amountMinor)
      throw new DomainError('invalid_input', 'The amount must equal the verified paid charge exactly (BOB)');
    const lines = addUsersRequestLines(this.settings.addUsersProductCode, input.quantity, charge);
    if (!lines.ok)
      throw new DomainError('invalid_input', 'The amount does not divide into an exact unit price per user');
    const manual = await repos.invoices.getByChargeKind(charge.id, 'invoice');
    if (manual) throw new DomainError('conflict', 'An invoice is already recorded for this charge');
    if (isSinFactura(await repos.billingIdentities.get(charge.orderId)))
      throw new DomainError(
        'conflict',
        'The order is recorded "sin factura": use invoice-request-late first',
      );
    const jobs = await repos.invoiceJobs.listForCharge(charge.id);
    if (jobs.some((j) => j.sentAt !== null || j.status === 'validated'))
      throw new DomainError('conflict', 'A request for this charge was already sent to the provider');
    const now = clock.now();
    const live = jobs.find(isLiveJob);
    if (live) {
      if (live.status !== 'needs_review')
        throw new DomainError('conflict', `Job ${live.id} is ${live.status}: wait for it or cancel it first`);
      const ok = await repos.invoiceJobs.transition(
        live.id,
        ['needs_review'],
        { status: 'cancelled', escalationReason: 'replaced_by_add_users', updatedAt: now },
        now,
      );
      if (!ok) throw new DomainError('conflict', `Job ${live.id} changed meanwhile`);
    }
    const job = newInvoiceJob({
      id: this.ctx.ids.next('ivj'),
      chargeId: charge.id,
      orderId: charge.orderId,
      seq: jobs.reduce((m, j) => Math.max(m, j.seq), -1) + 1,
      paidAt: now,
      createdBy: input.boardActor,
      now,
      addUsersQuantity: input.quantity,
    });
    await repos.invoiceJobs.insertIfNew(job);
    await auditInvoice(this.ctx, {
      event: 'add_users_requested',
      actor: input.boardActor,
      role: 'board',
      jobId: job.id,
      chargeId: charge.id,
    });
    return { jobId: job.id, status: job.status, line: lines.lines[0] };
  }

  /**
   * Application entry point (docs/siat-invoicing.md §1a): start the tax invoice of an order whose payment
   * was confirmed by the verified payment webhook. Independent of activation/fulfillment (pending, held,
   * failed, wholesaler not configured — the invoice is owed because the money was received). Idempotent:
   * returns the existing job (or open human task) instead of creating another; `no_paid_charge` when the
   * order has no verified paid charge (status `paid` AND a `payment_received` ledger entry not reversed).
   * The same function runs inside the payment transaction, so there is one code path.
   */
  async enqueueInvoice(orderId: string, createdBy = 'system:invoicing'): Promise<EnqueueInvoiceResult> {
    const { repos } = this.ctx;
    const none = { status: 'no_paid_charge', jobId: null, taskId: null } as const;
    const order = await repos.orders.get(orderId);
    if (!order?.currentQuoteId) return none;
    const charge = await repos.charges.getByQuote(order.currentQuoteId);
    if (!charge || charge.status !== 'paid' || charge.orderId !== order.id || !charge.providerChargeId)
      return none;
    const payment = await repos.ledgerReader.findPaymentForCharge(charge.provider, charge.providerChargeId);
    if (!payment || (await repos.ledgerReader.findReversalOf(payment.id))) return none;
    const r = await this.ctx.tx.run((tx) =>
      enqueueInvoiceInTx(tx, this.ctx, {
        orderId: order.id,
        chargeId: charge.id,
        paidAt: payment.at,
        createdBy,
      }),
    );
    if (r.status === 'enqueued') {
      await auditInvoice(this.ctx, {
        event: 'enqueued',
        actor: createdBy,
        role: createdBy.startsWith('board:') ? 'board' : 'system',
        jobId: r.jobId,
        chargeId: charge.id,
      });
      this.kick();
    }
    return r;
  }

  /**
   * Board `invoice-request-late`: the customer chose "sin factura" before the QR and asks for the invoice
   * after paying. A human completes the billing identity (with an open case of the same customer) and the
   * invoice starts through the normal entry point (`enqueueInvoice`: a job, or the human task when
   * invoicing is off). Only for an order recorded "sin factura" that has no invoice job yet.
   */
  async requestLateInvoice(input: {
    orderId: string;
    caseId: string;
    billing: BillingIdentityInput;
    boardActor: string;
  }) {
    const { repos } = this.ctx;
    const order = await repos.orders.get(input.orderId);
    if (!order) throw notFound('Order', input.orderId);
    await this.openCaseFor(input.caseId, order.leadId);
    const charge = order.currentQuoteId ? await repos.charges.getByQuote(order.currentQuoteId) : null;
    if (!charge || charge.status !== 'paid' || !charge.providerChargeId)
      throw new DomainError('conflict', 'Order has no verified payment');
    // The same verified-payment rule as enqueueInvoice, checked BEFORE the identity changes.
    const payment = await repos.ledgerReader.findPaymentForCharge(charge.provider, charge.providerChargeId);
    if (!payment || (await repos.ledgerReader.findReversalOf(payment.id)))
      throw new DomainError('conflict', 'Order has no verified payment (missing or reversed)');
    if ((await repos.invoiceJobs.listForCharge(charge.id)).length > 0)
      throw new DomainError('conflict', 'The charge already has an invoice job');
    const current = await repos.billingIdentities.get(order.id);
    // A re-run after an interrupted late request (identity already completed by the board) is allowed.
    const interrupted = current?.invoiceRequested === true && current.source === 'board';
    if (!current || (current.invoiceRequested && !interrupted))
      throw new DomainError(
        'conflict',
        'The order is not recorded "sin factura": its invoice already follows the normal path',
      );
    await this.billing.boardReplace(order.id, input.billing, input.boardActor);
    await auditInvoice(this.ctx, {
      event: 'late_request',
      actor: input.boardActor,
      role: 'board',
      orderId: order.id,
      chargeId: charge.id,
    });
    const r = await this.enqueueInvoice(order.id, input.boardActor);
    return { orderId: order.id, ...r };
  }

  /** Board: paid orders recorded "sin factura" (ids only, no buyer data). */
  async listNotRequested(limit = 100) {
    const out = [];
    for (const b of await this.ctx.repos.billingIdentities.listNotRequested(limit)) {
      const order = await this.ctx.repos.orders.get(b.orderId);
      if (!order || !PAID_OR_LATER.includes(order.state)) continue;
      out.push({
        orderId: b.orderId,
        orderState: order?.state ?? null,
        invoice: 'sin_factura' as const,
        recordedAt: b.updatedAt.toISOString(),
        source: b.source,
      });
    }
    return out;
  }

  async health() {
    const s = this.settings;
    const h = await s.provider.health().catch(() => ({ ok: false, detail: 'provider_exception' }));
    return {
      enabled: invoicingActive(this.ctx),
      provider: s.provider.name,
      inbound: s.inbound.enabled,
      ...h,
    };
  }

  /** Counts only (ops report / finance views). */
  async metrics() {
    const byStatus = await this.ctx.repos.invoiceJobs.countByStatus();
    return {
      enabled: invoicingActive(this.ctx),
      jobs: Object.fromEntries(byStatus.map((x) => [x.status, x.count])),
      escalated: byStatus.reduce((n, x) => n + x.escalated, 0),
      inbound: Object.fromEntries(
        (await this.ctx.repos.inboundEmails.countByStatus()).map((x) => [x.status, x.count]),
      ),
    };
  }

  /** Board listing: ids, status, reference and codes only (no buyer data). */
  async listJobs(status: InvoiceJobStatus | null, limit = 100) {
    return (await this.ctx.repos.invoiceJobs.list({ status, limit })).map((j) => ({
      jobId: j.id,
      chargeId: j.chargeId,
      orderId: j.orderId,
      seq: j.seq,
      status: j.status,
      providerReference: j.providerReference,
      attempts: j.attempts,
      sentAt: j.sentAt?.toISOString() ?? null,
      slaDueAt: j.slaDueAt?.toISOString() ?? null,
      resendCount: j.resendCount,
      addUsersQuantity: j.addUsersQuantity,
      invoiceNumber: j.invoiceNumber,
      contentCheck: j.pdfContentCheck,
      needsReviewReason: j.needsReviewReason,
      lastErrorCode: j.lastErrorCode,
      escalationReason: j.escalationReason,
      emailed: j.emailedAt !== null,
      voided: j.voidedAt !== null,
    }));
  }
}

/** Spanish delivery e-mail (fixed template: order summary; no links, no marketing, no promised hour). */
export function invoiceEmailText(o: {
  invoiceNumber: string | null;
  orderId: string;
  description: string;
  total: string;
}): string {
  return [
    'Hola:',
    '',
    `Adjuntamos en PDF la factura${o.invoiceNumber ? ` N° ${o.invoiceNumber}` : ''} de tu compra.`,
    '',
    `Pedido: ${o.orderId}`,
    `Detalle: ${o.description}`,
    `Total: ${o.total}`,
    '',
    'La factura fue emitida por nuestro sistema de facturación autorizado. También puedes descargarla en Mi cuenta.',
    '',
    'Este es un aviso automático sobre tu compra. No contiene publicidad.',
  ].join('\n');
}
