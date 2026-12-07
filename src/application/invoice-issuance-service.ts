import { randomBytes } from 'node:crypto';
import type { InvoiceStatus } from '../domain/accounts.js';
import type { INVOICE_FAILURE_REASONS } from '../domain/analytics.js';
import { DomainError, notFound } from '../domain/errors.js';
import {
  buildInvoiceDraft,
  canVoid,
  DraftRefused,
  fiscalBillingSnapshot,
  GRAPHIC_REPRESENTATION_LEGEND,
  type InvoiceDraft,
  type InvoiceJob,
  type BillingIdentityInput,
  newInvoiceJob,
  retryDelayMs,
  slaBreach,
  VOID_REASON_CODES,
  voidDeadlineDay,
} from '../domain/invoicing.js';
import type { OutboxMessage } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import { boliviaDay, formatBoliviaDateTime } from '../domain/time.js';
import {
  type FiscalDocumentResult,
  InvoicingPermanentError,
  InvoicingTransientError,
  type StatusResult,
} from '../ports/invoicing.js';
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
import type { MessagingService } from './messaging-service.js';

const ACTOR = 'system:invoicing';
const EMAIL_MAX_ATTEMPTS = 5;

type FailureReason = (typeof INVOICE_FAILURE_REASONS)[number];

export interface InvoiceRunSummary {
  processed: number;
  validated: number;
  contingency: number;
  rejected: number;
  retrying: number;
  escalated: number;
  emailsRetried: number;
}

class LeaseLost extends Error {}

/**
 * Automatic SIAT invoicing after a verified payment (docs/siat-invoicing.md). The payment transaction
 * writes an `invoice_jobs` row (outbox); this worker issues it through the InvoicingProvider port:
 *
 *   queued → issuing → validated | contingency | rejected | failed_retryable (→ issuing …)
 *
 * Exactly one fiscal document per paid charge: the idempotency key is the charge id; every retry after
 * an unknown outcome first queries the provider by that key; workers hold a lease (FOR UPDATE SKIP
 * LOCKED). Anything the worker cannot finish (rejected, max attempts, SLA, same-day cutoff) becomes an
 * `invoice_due` task for a human and automatic issuance stops for that job. Voids and re-issues are board
 * operations only.
 */
export class InvoiceIssuanceService {
  private draining: Promise<InvoiceRunSummary> | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly accounts: { applyPaidOrder(orderId: string): Promise<unknown> },
    private readonly messaging: MessagingService,
    private readonly billing: BillingIdentityService,
  ) {}

  private get settings() {
    return invoicingOf(this.ctx);
  }

  /** Signals the worker (after a payment commit). Errors are logged; jobs stay queued for the sweep. */
  kick(): void {
    void this.runOnce().catch((err: unknown) => this.ctx.logger.error('invoice worker run failed', { err }));
  }

  /** One pass: due jobs, SLA/cutoff escalations, delivery e-mail retries. Concurrent calls share a pass. */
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
      validated: 0,
      contingency: 0,
      rejected: 0,
      retrying: 0,
      escalated: 0,
      emailsRetried: 0,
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
        if (r === 'validated') sum.validated++;
        else if (r === 'contingency') sum.contingency++;
        else if (r === 'rejected') sum.rejected++;
        else if (r === 'retrying') sum.retrying++;
        else if (r === 'escalated') sum.escalated++;
      }
    }
    sum.escalated += await this.escalateOverdue();
    sum.emailsRetried += await this.retryEmails();
    return sum;
  }

  // ---------------------------------------------------------------- one job

  private async processJob(
    id: string,
  ): Promise<'skipped' | 'validated' | 'contingency' | 'rejected' | 'retrying' | 'escalated' | 'polled'> {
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
      if (job.status === 'contingency') return await this.pollContingency(job, token);
      return await this.issueOrRecover(job, token);
    } catch (err) {
      if (err instanceof LeaseLost) {
        this.ctx.logger.warn('invoice job lease lost; another worker took over', { jobId: job.id });
        return 'skipped';
      }
      this.ctx.logger.error('invoice job failed', { jobId: job.id, err });
      // Outcome unknown: the next attempt queries the provider by the idempotency key first.
      return this.afterTransient(job, token, 'internal_error').catch(() => 'skipped' as const);
    }
  }

  private async buildDraft(job: InvoiceJob): Promise<InvoiceDraft> {
    const { repos, products } = this.ctx;
    const issuer = this.settings.issuer;
    if (!issuer) throw new DraftRefused('issuer_not_configured');
    const charge = await repos.charges.get(job.chargeId);
    if (!charge || charge.status !== 'paid' || charge.orderId !== job.orderId)
      throw new DraftRefused('charge_not_paid');
    const quote = await repos.quotes.get(charge.quoteId);
    if (!quote) throw new DraftRefused('quote_missing');
    const buyer = await repos.billingIdentities.get(job.orderId);
    if (!buyer) throw new DraftRefused('billing_identity_missing');
    let skuTitle = quote.sku;
    try {
      skuTitle = products.sku(quote.productType, quote.sku).title;
    } catch {
      // unknown SKU: keep the code
    }
    return buildInvoiceDraft({
      externalReference: job.idempotencyKey,
      taxModel: this.settings.taxModel,
      issuer,
      charge,
      quote,
      skuTitle,
      buyer,
      paidAt: job.paidAt,
    });
  }

  private async issueOrRecover(job: InvoiceJob, token: string) {
    const provider = this.settings.provider;
    let r: StatusResult;
    try {
      // A previous attempt may have reached the provider (timeout, crash): never issue twice — ask first,
      // before anything else (a draft that can no longer be built must not hide an issued document).
      r =
        job.attempts > 1
          ? await provider.getStatus({ idempotencyKey: job.idempotencyKey })
          : { status: 'not_found' };
      if (r.status === 'not_found') {
        let draft: InvoiceDraft;
        try {
          draft = await this.buildDraft(job);
        } catch (e) {
          if (e instanceof DraftRefused) return this.reject(job, token, `draft_${e.reason}`, 'draft_refused');
          throw e;
        }
        r = await provider.issue(draft, job.idempotencyKey);
      }
    } catch (e) {
      r =
        e instanceof InvoicingPermanentError
          ? { status: 'rejected', reasonCode: e.code }
          : {
              status: 'transient_error',
              reasonCode: e instanceof InvoicingTransientError ? e.code : 'provider_exception',
            };
    }
    switch (r.status) {
      case 'validated':
      case 'pending_contingency':
        return this.onIssued(job, token, r.document, r.status === 'validated' ? 'validated' : 'contingency');
      case 'rejected':
        return this.reject(job, token, `provider_rejected:${r.reasonCode}`, 'rejected');
      case 'transient_error':
        return this.afterTransient(job, token, r.reasonCode);
      default:
        return this.afterTransient(job, token, 'unexpected_status');
    }
  }

  /** Provider data must fit the fiscal columns; anything else is a human matter (the document may exist). */
  private validDocument(doc: FiscalDocumentResult): boolean {
    return (
      /^\d{1,20}$/.test(doc.invoiceNumber) &&
      /^[0-9A-Za-z]{10,100}$/.test(doc.cuf) &&
      /^[\x21-\x7e]{1,120}$/.test(doc.providerRef)
    );
  }

  private async storeDocuments(doc: FiscalDocumentResult, job: InvoiceJob) {
    const storage = accountsOf(this.ctx).storage;
    const out = {
      pdfRef: job.pdfRef,
      pdfSha256: job.pdfSha256,
      xmlRef: job.xmlRef,
      xmlSha256: job.xmlSha256,
    };
    if (!storage.configured || !storage.put) {
      this.ctx.logger.warn('document storage not configured; fiscal documents not stored', { jobId: job.id });
      return out;
    }
    if (doc.pdf && !out.pdfRef) {
      const r = await storage.put({ contentType: 'application/pdf', body: doc.pdf });
      out.pdfRef = r.ref;
      out.pdfSha256 = r.sha256;
    }
    if (doc.xml && !out.xmlRef) {
      const r = await storage.put({ contentType: 'application/xml', body: doc.xml });
      out.xmlRef = r.ref;
      out.xmlSha256 = r.sha256;
    }
    return out;
  }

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

  private async onIssued(
    job: InvoiceJob,
    token: string,
    doc: FiscalDocumentResult,
    kind: 'validated' | 'contingency',
  ) {
    if (!this.validDocument(doc)) {
      // The provider may have issued a real document we cannot record: keep the job LIVE (blocks re-issue
      // and manual record) and hand it to a human.
      const now = this.ctx.clock.now();
      await this.ctx.tx.run(async (tx) => {
        const ok = await tx.invoiceJobs.finish(job.id, token, {
          status: 'failed_retryable',
          lastErrorCode: 'provider_response_invalid',
          escalatedAt: now,
          escalationReason: 'provider_response_invalid',
          updatedAt: now,
        });
        if (!ok) throw new LeaseLost();
        await this.raiseTask(tx, job, 'invoice_not_issued:provider_response_invalid');
      });
      await this.failed(job, 'rejected', 'provider_response_invalid');
      return 'escalated' as const;
    }
    let stored: Awaited<ReturnType<InvoiceIssuanceService['storeDocuments']>>;
    try {
      stored = await this.storeDocuments(doc, job);
    } catch (err) {
      this.ctx.logger.error('fiscal document storage failed', { jobId: job.id, err });
      // Retried: the next attempt gets the same document back from the provider (status by key).
      return this.afterTransient(job, token, 'document_storage_failed');
    }
    const customerId = await this.customerIdFor(job.orderId);
    const now = this.ctx.clock.now();
    const order = await this.ctx.repos.orders.get(job.orderId);
    const queueEmail = job.emailQueuedAt === null && stored.pdfRef !== null && !!order;
    let duplicate = false;
    const msg = await this.ctx.tx.run(async (tx) => {
      const patch: InvoiceJobPatch = {
        status: kind,
        provider: this.settings.provider.name,
        providerRef: doc.providerRef,
        invoiceNumber: doc.invoiceNumber,
        cuf: doc.cuf,
        emissionType: doc.emissionType,
        ...stored,
        lastErrorCode: null,
        updatedAt: now,
        ...(kind === 'validated'
          ? { validatedAt: now }
          : {
              contingencyAt: job.contingencyAt ?? now,
              nextAttemptAt: new Date(now.getTime() + this.settings.contingencyPollMinutes * 60_000),
            }),
        ...(queueEmail ? { emailQueuedAt: now } : {}),
      };
      if (!(await tx.invoiceJobs.finish(job.id, token, patch))) throw new LeaseLost();
      if (customerId) duplicate = !(await this.upsertInvoiceRow(tx, job, customerId, patch, kind, now));
      if (duplicate) await this.escalate(tx, job, 'duplicate_with_manual_invoice');
      if (kind === 'validated') await this.resolveInvoiceDue(tx, job.orderId, now);
      if (!customerId) await this.raiseTask(tx, job, 'invoice_issued_without_customer_record');
      return queueEmail && order ? this.queueDeliveryEmail(tx, job, order.leadId, doc, kind, now) : null;
    });
    await this.afterEmailQueued(msg);
    const productType = order?.productType ?? 'unknown';
    if (kind === 'validated') {
      analyticsOf(this.ctx).emit('invoice_issued', order?.leadId ?? null, {
        product_type: productType,
        emission_type: doc.emissionType,
        tax_model: this.settings.taxModel,
      });
    } else
      analyticsOf(this.ctx).emit('invoice_contingency', order?.leadId ?? null, { product_type: productType });
    await auditInvoice(this.ctx, {
      event: kind,
      actor: ACTOR,
      role: 'system',
      jobId: job.id,
      chargeId: job.chargeId,
      reason: duplicate ? 'duplicate_with_manual_invoice' : null,
    });
    this.ctx.logger.info('invoice issued', { jobId: job.id, chargeId: job.chargeId, status: kind });
    return kind;
  }

  /** Writes the charge's current `invoice` row. False when a different (manual) invoice already exists. */
  private async upsertInvoiceRow(
    tx: Repos,
    job: InvoiceJob,
    customerId: string,
    p: InvoiceJobPatch,
    status: InvoiceStatus,
    now: Date,
  ): Promise<boolean> {
    const fields = {
      siatNumber: p.invoiceNumber ?? job.invoiceNumber,
      cuf: p.cuf ?? job.cuf,
      issuedOn: boliviaDay(job.paidAt),
      pdfRef: p.pdfRef ?? job.pdfRef,
      status,
      provider: p.provider ?? job.provider,
      providerRef: p.providerRef ?? job.providerRef,
      emissionType: p.emissionType ?? job.emissionType,
      xmlRef: p.xmlRef ?? job.xmlRef,
      pdfSha256: p.pdfSha256 ?? job.pdfSha256,
      xmlSha256: p.xmlSha256 ?? job.xmlSha256,
      validatedAt: status === 'validated' ? now : null,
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
    // A voided document is never brought back (its job is final).
    if (existing.jobId === job.id && existing.voidedAt) return true;
    // Same job (contingency → validated), or the replacement of a voided/rejected document (re-issue).
    if (existing.jobId === job.id || existing.voidedAt || existing.status === 'rejected') {
      // Re-issue (new billing identity) overwrites the current row's snapshot; same-job updates do not.
      const replacing = existing.voidedAt || existing.status === 'rejected';
      await tx.invoices.update(existing.id, replacing ? { ...fields, ...snap } : fields);
      return true;
    }
    return false;
  }

  private async pollContingency(job: InvoiceJob, token: string) {
    const provider = this.settings.provider;
    let r: StatusResult;
    try {
      r = await provider.getStatus(
        job.providerRef ? { providerRef: job.providerRef } : { idempotencyKey: job.idempotencyKey },
      );
    } catch (e) {
      r = {
        status: 'transient_error',
        reasonCode: e instanceof InvoicingTransientError ? e.code : 'provider_exception',
      };
    }
    const now = this.ctx.clock.now();
    const later = new Date(now.getTime() + this.settings.contingencyPollMinutes * 60_000);
    if (r.status === 'validated') return this.onIssued(job, token, r.document, 'validated');
    if (r.status === 'rejected') {
      // The SIN refused the offline document: the customer holds an invalid representation → human.
      await this.ctx.tx.run(async (tx) => {
        const ok = await tx.invoiceJobs.finish(job.id, token, {
          status: 'rejected',
          lastErrorCode: safeReason(`contingency_rejected:${r.reasonCode}`),
          escalatedAt: now,
          escalationReason: 'contingency_rejected',
          updatedAt: now,
        });
        if (!ok) throw new LeaseLost();
        const inv = await tx.invoices.getByChargeKind(job.chargeId, 'invoice');
        if (inv?.jobId === job.id) await tx.invoices.update(inv.id, { status: 'rejected' });
        await this.raiseTask(tx, job, 'contingency_rejected');
      });
      await this.failed(job, 'contingency_rejected');
      return 'rejected' as const;
    }
    const ok = await this.ctx.repos.invoiceJobs.finish(job.id, token, {
      nextAttemptAt: later,
      lastErrorCode: r.status === 'transient_error' ? safeReason(r.reasonCode) : null,
      updatedAt: now,
    });
    if (!ok) throw new LeaseLost();
    return 'polled' as const;
  }

  private async reject(job: InvoiceJob, token: string, reason: string, category: FailureReason) {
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
    await this.failed(job, category, reason);
    return 'rejected' as const;
  }

  private async afterTransient(job: InvoiceJob, token: string, code: string) {
    const now = this.ctx.clock.now();
    const exhausted = job.attempts >= this.settings.maxAttempts;
    await this.ctx.tx.run(async (tx) => {
      const ok = await tx.invoiceJobs.finish(job.id, token, {
        status: 'failed_retryable',
        lastErrorCode: safeReason(code),
        nextAttemptAt: exhausted
          ? now
          : new Date(now.getTime() + retryDelayMs(job.attempts, this.settings.random ?? Math.random)),
        ...(exhausted ? { escalatedAt: now, escalationReason: 'max_attempts' } : {}),
        updatedAt: now,
      });
      if (!ok) throw new LeaseLost();
      if (exhausted) await this.raiseTask(tx, job, 'invoice_not_issued:max_attempts');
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
        category === 'rejected' || category === 'draft_refused' || category === 'contingency_rejected'
          ? 'rejected'
          : 'escalated',
      actor: ACTOR,
      role: 'system',
      jobId: job.id,
      chargeId: job.chargeId,
      reason: reason ?? category,
      outcome: 'error',
    });
  }

  // ---------------------------------------------------------------- human hand-off

  /** `invoice_due` task with a reason code (no PII), unless one is already open for the order. */
  private async raiseTask(tx: Repos, job: InvoiceJob, reason: string) {
    const open = (await tx.boardTasks.listOpen()).some(
      (t) => t.kind === 'invoice_due' && t.orderId === job.orderId,
    );
    if (open) return;
    const order = await tx.orders.get(job.orderId);
    await createBoardTask(tx, this.ctx, {
      kind: 'invoice_due',
      reason: safeReason(reason),
      orderId: job.orderId,
      leadId: order?.leadId ?? null,
      refs: { chargeId: job.chargeId, jobId: job.id },
      createdBy: ACTOR,
    });
  }

  private async escalate(tx: Repos, job: InvoiceJob, reason: string) {
    const now = this.ctx.clock.now();
    await tx.invoiceJobs.update(job.id, {
      escalatedAt: now,
      escalationReason: safeReason(reason),
      updatedAt: now,
    });
    await this.raiseTask(tx, job, `invoice_not_issued:${reason}`);
  }

  private async resolveInvoiceDue(tx: Repos, orderId: string, now: Date) {
    for (const t of await tx.boardTasks.listOpen())
      if (t.kind === 'invoice_due' && t.orderId === orderId) await tx.boardTasks.resolve(t.id, ACTOR, now);
  }

  /**
   * Same-day obligation: jobs still not validated SLA minutes after the payment, or at the cutoff hour of
   * the payment's La Paz day, go to a human (and automatic issuance stops for them until `invoice-retry`).
   * Contingency documents whose SIN package is not validated within the window raise an alert too.
   */
  private async escalateOverdue(): Promise<number> {
    const now = this.ctx.clock.now();
    let n = 0;
    for (const job of await this.ctx.repos.invoiceJobs.listOpenUnescalated(500)) {
      let reason: 'sla_exceeded' | 'same_day_cutoff' | 'contingency_overdue' | null;
      if (job.status === 'contingency') {
        const since = job.contingencyAt ?? job.updatedAt;
        reason =
          now.getTime() - since.getTime() >= this.settings.contingencyMaxHours * 3_600_000
            ? 'contingency_overdue'
            : null;
      } else {
        reason = slaBreach(job.paidAt, now, {
          slaMinutes: this.settings.slaMinutes,
          cutoffHour: this.settings.cutoffHour,
        });
      }
      if (!reason) continue;
      const r = reason;
      await this.ctx.tx.run((tx) => this.escalate(tx, job, r));
      await this.failed(job, r);
      n++;
    }
    return n;
  }

  // ---------------------------------------------------------------- delivery e-mail

  private queueDeliveryEmail(
    tx: Repos,
    job: InvoiceJob,
    leadId: string,
    doc: FiscalDocumentResult,
    kind: 'validated' | 'contingency',
    now: Date,
  ): Promise<OutboxMessage> {
    return this.queueEmail(tx, {
      job: { ...job, invoiceNumber: doc.invoiceNumber, cuf: doc.cuf },
      leadId,
      templateId: 'invoice_delivery',
      body: null,
      contingency: kind === 'contingency',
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
      contingency: boolean;
      direct: boolean;
      now: Date;
    },
  ): Promise<OutboxMessage> {
    const body = o.body ?? (await this.deliveryBody(tx, o.job, o.contingency));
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

  private async deliveryBody(tx: Repos, job: InvoiceJob, contingency: boolean): Promise<string> {
    const charge = await tx.charges.get(job.chargeId);
    const order = await tx.orders.get(job.orderId);
    let title = order?.sku ?? 'Pedido';
    try {
      if (order) title = this.ctx.products.sku(order.productType, order.sku).title;
    } catch {
      // unknown SKU: keep the code
    }
    return invoiceEmailText({
      invoiceNumber: job.invoiceNumber ?? '',
      cuf: job.cuf ?? '',
      orderId: job.orderId,
      description: `${title} × ${order?.quantity ?? 1}${order?.termMonths ? ` (${order.termMonths} meses)` : ''}`,
      total: charge ? formatMoney(charge) : '',
      emittedAt: job.paidAt,
      contingency,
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

  /**
   * Manual path guard (`record-invoice`): a human may record an invoice issued elsewhere only when no
   * automatic document exists or can exist for the charge. Jobs that never reached the provider are
   * cancelled; anything in flight or already issued is refused.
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
    const live = jobs.find((j) => j.voidedAt === null && j.status !== 'rejected' && j.status !== 'cancelled');
    if (!live) return;
    if (live.status === 'validated' || live.status === 'contingency' || live.status === 'issuing')
      throw new DomainError(
        'conflict',
        `An automatic invoice exists or is being issued for this charge (job ${live.id}, ${live.status})`,
      );
    if (live.attempts > 0 && this.settings.provider.configured) {
      const r = await this.settings.provider.getStatus({ idempotencyKey: live.idempotencyKey });
      if (r.status !== 'not_found')
        throw new DomainError(
          'conflict',
          `The invoicing provider has (or may have) a document for this charge (${r.status}); run invoice-retry instead`,
        );
    }
    const now = this.ctx.clock.now();
    // Conditional: a worker that claimed the job meanwhile wins and the manual record is refused.
    if (!(await this.ctx.repos.invoiceJobs.cancelIfIdle(live.id, now)))
      throw new DomainError('conflict', `Job ${live.id} is being processed; try again in a few minutes`);
    await this.ctx.repos.invoiceJobs.update(live.id, {
      escalationReason: 'manual_invoice_recorded',
      escalatedAt: live.escalatedAt ?? now,
      updatedAt: now,
    });
    await auditInvoice(this.ctx, {
      event: 'cancelled',
      actor: boardActor,
      role: 'board',
      jobId: live.id,
      chargeId,
      reason: 'manual_invoice_recorded',
    });
  }

  /** Board: resume automatic issuance of an escalated job (probes the provider by key first). */
  async retry(jobId: string, boardActor: string) {
    const job = await this.ctx.repos.invoiceJobs.get(jobId);
    if (!job) throw notFound('Invoice job', jobId);
    if (job.status !== 'failed_retryable' && job.status !== 'issuing' && job.status !== 'queued')
      throw new DomainError(
        'conflict',
        `Job is ${job.status}; rejected or voided documents need invoice-reissue`,
      );
    const now = this.ctx.clock.now();
    if (job.voidedAt) throw new DomainError('conflict', 'Job was voided; use invoice-reissue');
    if (job.lockedUntil && job.lockedUntil.getTime() > now.getTime())
      throw new DomainError('conflict', 'A worker holds this job right now; retry after its lease expires');
    await this.ctx.repos.invoiceJobs.update(job.id, {
      status: job.attempts > 0 ? 'failed_retryable' : 'queued',
      // ≥ 1 previous attempt → the next claim counts 2 and queries the provider before issuing.
      attempts: Math.min(job.attempts, 1),
      escalatedAt: null,
      escalationReason: null,
      nextAttemptAt: now,
      lockedUntil: null,
      lockToken: null,
      updatedAt: now,
    });
    await auditInvoice(this.ctx, {
      event: 'retry_requested',
      actor: boardActor,
      role: 'board',
      jobId,
      chargeId: job.chargeId,
    });
    return { jobId, status: 'queued_for_retry' };
  }

  private async openCaseFor(caseId: string, leadId: string) {
    const c = await this.ctx.repos.cases.get(caseId);
    if (!c || c.leadId !== leadId) throw notFound('Case', caseId);
    if (c.status === 'resolved')
      throw new DomainError('conflict', 'The case is resolved; open a new case first');
    return c;
  }

  /**
   * Anulación (board CLI only, with an open case of the same customer). Enforces the SIN window: until the
   * 5th business day of the month after issuance; later → a credit/debit note (out of scope). The customer
   * notice is a draft waiting for approval, never sent automatically.
   */
  async voidInvoice(input: { invoiceId: string; reasonCode: number; caseId: string; boardActor: string }) {
    const { repos, clock } = this.ctx;
    const inv = await repos.invoices.get(input.invoiceId);
    if (!inv || inv.kind !== 'invoice') throw notFound('Invoice', input.invoiceId);
    if (inv.voidedAt) throw new DomainError('conflict', 'Invoice is already voided');
    const job = inv.jobId ? await repos.invoiceJobs.get(inv.jobId) : null;
    if (!job || !job.providerRef || !job.cuf || !inv.cuf)
      throw new DomainError(
        'conflict',
        'Manually recorded invoice: void it in the invoicing system used to issue it (not automated)',
      );
    if (inv.status !== 'validated' && inv.status !== 'contingency')
      throw new DomainError('conflict', `Invoice is ${inv.status ?? 'not issued'}`);
    if (!(VOID_REASON_CODES as readonly number[]).includes(input.reasonCode))
      throw new DomainError(
        'invalid_input',
        `Reason code must be one of ${VOID_REASON_CODES.join(', ')} (SIN catalogue)`,
      );
    const order = await repos.orders.get(inv.orderId);
    if (!order) throw notFound('Order', inv.orderId);
    await this.openCaseFor(input.caseId, order.leadId);
    const now = clock.now();
    if (!canVoid(inv.issuedOn, now)) {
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
        `Void window closed on ${voidDeadlineDay(inv.issuedOn)} (5th business day of the following month; holidays not counted): ` +
          'issue a credit/debit note instead (out of scope of the platform)',
      );
    }
    const r = await this.settings.provider.void(
      { providerRef: job.providerRef, cuf: job.cuf },
      input.reasonCode,
    );
    if (r.status !== 'voided') {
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
        `The invoicing provider did not void the invoice (${safeReason(r.reasonCode)})`,
      );
    }
    const msg = await this.ctx.tx.run(async (tx) => {
      await tx.invoices.update(inv.id, {
        status: 'voided',
        voidedAt: now,
        voidReasonCode: input.reasonCode,
        voidCaseId: input.caseId,
      });
      await tx.invoiceJobs.update(job.id, {
        voidedAt: now,
        voidReasonCode: input.reasonCode,
        voidCaseId: input.caseId,
        updatedAt: now,
      });
      return this.queueEmail(tx, {
        job,
        leadId: order.leadId,
        templateId: 'invoice_void_notice',
        body:
          `Te informamos que la factura N° ${job.invoiceNumber} (CUF ${job.cuf}) de tu pedido ${order.id} fue anulada. ` +
          'Si corresponde, recibirás una nueva factura por este medio. Ante cualquier duda, responde a este correo.',
        contingency: false,
        direct: false,
        now,
      });
    });
    await auditInvoice(this.ctx, {
      event: 'voided',
      actor: input.boardActor,
      role: 'board',
      jobId: job.id,
      chargeId: job.chargeId,
      reason: `void_reason_${input.reasonCode}`,
    });
    return { invoiceId: inv.id, status: 'voided', customerNoticeDraft: msg.id };
  }

  /**
   * Re-issue for the same charge after a void or a rejection (e.g. wrong NIT): a new job with key
   * `<chargeId>-r<n>`, optionally with a corrected billing identity. Board CLI only, with an open case.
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
    const live = jobs.find((j) => j.voidedAt === null && j.status !== 'rejected' && j.status !== 'cancelled');
    if (live)
      throw new DomainError('conflict', `Job ${live.id} is ${live.status}: void it first (invoice-void)`);
    const manual = await repos.invoices.getByChargeKind(charge.id, 'invoice');
    if (manual && !manual.jobId && !manual.voidedAt)
      throw new DomainError('conflict', 'A manually recorded invoice exists for this charge');
    if (input.billing) await this.billing.boardReplace(order.id, input.billing, input.boardActor);
    const now = clock.now();
    const seq = jobs.reduce((m, j) => Math.max(m, j.seq), -1) + 1;
    const job = newInvoiceJob({
      id: this.ctx.ids.next('ivj'),
      chargeId: charge.id,
      orderId: order.id,
      seq,
      // A re-issue is a new emission: dated when the board requests it.
      paidAt: now,
      createdBy: input.boardActor,
      now,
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

  async health() {
    const s = this.settings;
    const h = await s.provider.health().catch(() => ({ ok: false, detail: 'provider_exception' }));
    return { enabled: invoicingActive(this.ctx), provider: s.provider.name, taxModel: s.taxModel, ...h };
  }

  /** Counts only (ops report / finance views). */
  async metrics() {
    const byStatus = await this.ctx.repos.invoiceJobs.countByStatus();
    return {
      enabled: invoicingActive(this.ctx),
      jobs: Object.fromEntries(byStatus.map((x) => [x.status, x.count])),
      escalated: byStatus.reduce((n, x) => n + x.escalated, 0),
    };
  }

  /** Board listing: ids, status and codes only (no buyer data). */
  async listJobs(status: InvoiceJob['status'] | null, limit = 100) {
    return (await this.ctx.repos.invoiceJobs.list({ status, limit })).map((j) => ({
      jobId: j.id,
      chargeId: j.chargeId,
      orderId: j.orderId,
      seq: j.seq,
      status: j.status,
      attempts: j.attempts,
      invoiceNumber: j.invoiceNumber,
      emissionType: j.emissionType,
      lastErrorCode: j.lastErrorCode,
      escalationReason: j.escalationReason,
      paidAt: j.paidAt.toISOString(),
      emailed: j.emailedAt !== null,
      voided: j.voidedAt !== null,
    }));
  }
}

/** Spanish delivery e-mail (fixed template: order summary, CUF, legends; no links, no marketing). */
export function invoiceEmailText(o: {
  invoiceNumber: string;
  cuf: string;
  orderId: string;
  description: string;
  total: string;
  emittedAt: Date;
  contingency: boolean;
}): string {
  return [
    'Hola:',
    '',
    `Adjuntamos la factura N° ${o.invoiceNumber} de tu compra.`,
    '',
    `Pedido: ${o.orderId}`,
    `Detalle: ${o.description}`,
    `Total: ${o.total}`,
    `Fecha de emisión: ${formatBoliviaDateTime(o.emittedAt)}`,
    `CUF: ${o.cuf}`,
    ...(o.contingency
      ? [
          '',
          'Esta factura se emitió fuera de línea (contingencia) y el sistema de facturación la enviará al SIN para su validación; no necesitas hacer nada.',
        ]
      : []),
    '',
    'El archivo XML adjunto es el documento fiscal digital; el PDF es su representación gráfica.',
    `${GRAPHIC_REPRESENTATION_LEGEND}.`,
    '',
    'Este es un aviso automático sobre tu compra. No contiene publicidad.',
  ].join('\n');
}
