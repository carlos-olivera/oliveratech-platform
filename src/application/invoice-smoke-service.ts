import { normalizeEmail } from '../domain/accounts.js';
import { DomainError, notFound } from '../domain/errors.js';
import {
  newProviderReference,
  providerMessageId,
  referenceSlug,
  smokeRequest,
} from '../domain/invoice-request.js';
import { type InvoiceSmokeJob, issuerDisplayName, type SmokeMatchMethod } from '../domain/invoicing.js';
import type { SubmitResult } from '../ports/invoicing.js';
import { accountsOf, type AppContext, createBoardTask, invoicingOf } from './context.js';
import { auditInvoice, safeReason } from './invoice-audit.js';

const REFERENCE_ATTEMPTS = 5;
/** Smoke jobs that can still take a reply (same rule as AWAITING_REPLY of real jobs). */
export const SMOKE_AWAITING_REPLY: readonly InvoiceSmokeJob['status'][] = [
  'sent_to_provider',
  'needs_review',
];

/**
 * Production smoke test of the e-mail invoicing round-trip (docs/siat-invoicing.md §16), board CLI only.
 * Works before invoicing is enabled and before the issuer data exists: it needs only the e-mail provider
 * (INVOICING_PROVIDER=email with its addresses and Resend) and the inbound webhook.
 *
 * A smoke job lives in its own table (`invoice_smoke_jobs`): no charge, no order, no customer, no
 * invoices row — nothing here can touch a real order. The request goes to the configured provider
 * address only, marked `PRUEBA` (subject and first line) with a synthetic Bs 1,00 line and the buyer
 * `PRUEBA`. The provider's reply goes through the same inbound checks as a real one (signature, sender
 * allow-list + DMARC/aligned DKIM, matching, PDF validation; the content check against the issuer is
 * skipped); the accepted PDF is stored marked as a test and sent to the operator's own address given on
 * the command line. Output and logs carry ids, the reference and codes only (never addresses).
 */
export class InvoiceSmokeService {
  constructor(private readonly ctx: AppContext) {}

  private get settings() {
    return invoicingOf(this.ctx);
  }

  /** Creates the smoke job and sends the request e-mail to the provider (synchronously). */
  async create(input: { deliveryEmail: string; boardActor: string }) {
    const { repos, clock, ids } = this.ctx;
    const s = this.settings;
    if (s.provider.name !== 'email' || !s.provider.configured)
      throw new DomainError(
        'conflict',
        'invoice-smoke-test requires INVOICING_PROVIDER=email with INVOICE_PROVIDER_EMAIL, INVOICE_PROVIDER_FROM and RESEND_API_KEY',
      );
    if (!s.inbound.enabled)
      throw new DomainError(
        'conflict',
        'invoice-smoke-test requires INVOICE_INBOUND_ENABLED=true and RESEND_WEBHOOK_SECRET (the reply comes back through it)',
      );
    const deliveryEmail = normalizeEmail(input.deliveryEmail);
    if (!deliveryEmail) throw new DomainError('invalid_input', '--customer-email is not a valid address');

    let job: InvoiceSmokeJob | null = null;
    for (let i = 0; i < REFERENCE_ATTEMPTS && !job; i++) {
      const reference = newProviderReference();
      // One reference space with the real jobs: never reuse one of theirs.
      if (await repos.invoiceJobs.getByReference(reference)) continue;
      const now = clock.now();
      const candidate: InvoiceSmokeJob = {
        id: ids.next('ivs'),
        providerReference: reference,
        idempotencyKey: `ot-fac-${referenceSlug(reference)}-smoke-0`,
        requestMessageId: providerMessageId(reference, s.messageIdDomain),
        requestEmailId: null,
        status: 'sending',
        lastErrorCode: null,
        deliveryEmail,
        sentAt: null,
        matchMethod: null,
        needsReviewReason: null,
        pdfRef: null,
        pdfSha256: null,
        inboundEmailId: null,
        validatedAt: null,
        deliveryStatus: null,
        deliveryEmailId: null,
        deliveredAt: null,
        createdBy: input.boardActor,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await repos.invoiceSmokeJobs.insert(candidate);
        job = candidate;
      } catch (e) {
        if (e instanceof DomainError && e.code === 'conflict') continue;
        throw e;
      }
    }
    if (!job) throw new Error('could not allocate a unique provider reference');

    const r: SubmitResult = await s.provider
      .submit({
        kind: 'smoke',
        request: smokeRequest(job.providerReference, issuerDisplayName(s.issuer)),
        messageId: job.requestMessageId,
        idempotencyKey: job.idempotencyKey,
      })
      .catch((): SubmitResult => ({ status: 'transient_error', reasonCode: 'provider_exception' }));
    const now = clock.now();
    if (r.status === 'submitted') {
      const emailId = r.outboundEmailId?.slice(0, 100) ?? null;
      await repos.invoiceSmokeJobs.update(job.id, {
        status: 'sent_to_provider',
        requestEmailId: emailId,
        sentAt: now,
        updatedAt: now,
      });
      await this.audit('smoke_sent', input.boardActor, 'board', job.id);
      return {
        jobId: job.id,
        reference: job.providerReference,
        resendEmailId: emailId,
        status: 'sent_to_provider',
      };
    }
    const code = safeReason(r.reasonCode);
    await repos.invoiceSmokeJobs.update(job.id, {
      status: 'send_failed',
      lastErrorCode: code,
      updatedAt: now,
    });
    await this.audit('smoke_send_failed', input.boardActor, 'board', job.id, code, 'error');
    return {
      jobId: job.id,
      reference: job.providerReference,
      resendEmailId: null,
      status: 'send_failed',
      reason: code,
    };
  }

  /** Board `invoice-smoke-status`: state, match method, checks, sha256, delivery (no addresses). */
  async status(jobId: string) {
    const j = await this.ctx.repos.invoiceSmokeJobs.get(jobId);
    if (!j) throw notFound('Smoke job', jobId);
    return {
      jobId: j.id,
      reference: j.providerReference,
      status: j.status,
      sentAt: j.sentAt?.toISOString() ?? null,
      resendEmailId: j.requestEmailId,
      lastErrorCode: j.lastErrorCode,
      matchMethod: j.matchMethod,
      pdfCheck: j.status === 'validated' ? 'ok' : j.needsReviewReason,
      contentCheck: 'skipped_for_test',
      sha256: j.pdfSha256,
      validatedAt: j.validatedAt?.toISOString() ?? null,
      delivery: j.deliveryStatus,
      delivered: j.deliveryStatus === 'sent',
      deliveredAt: j.deliveredAt?.toISOString() ?? null,
    };
  }

  // ---------------------------------------------------------------- inbound (called by InvoiceInboundService)

  /** A reply that a human must look at (no PDF, invalid PDF …) while the smoke job awaits one. */
  async markNeedsReview(job: InvoiceSmokeJob, reason: string, via: SmokeMatchMethod | null) {
    const now = this.ctx.clock.now();
    const ok = await this.ctx.repos.invoiceSmokeJobs.transition(job.id, SMOKE_AWAITING_REPLY, {
      status: 'needs_review',
      needsReviewReason: safeReason(reason),
      ...(via ? { matchMethod: via } : {}),
      updatedAt: now,
    });
    if (ok)
      await this.audit('smoke_needs_review', 'system:invoice-inbound', 'system', job.id, reason, 'error');
    return ok;
  }

  /** Delivery event of the smoke request (bounce): recorded on the smoke job, no task. */
  async onBounce(job: InvoiceSmokeJob, type: string) {
    await this.markNeedsReview(job, 'provider_request_bounced', null);
    await this.audit('smoke_provider_email_event', 'system:invoice-inbound', 'system', job.id, type, 'error');
  }

  /** A second document for a validated smoke job: never delivered again; one aggregated task. */
  async duplicateTask(job: InvoiceSmokeJob) {
    await this.ctx.tx.run(async (tx) => {
      const open = (await tx.boardTasks.listOpen()).some(
        (t) =>
          t.kind === 'invoice_due' &&
          t.reason === 'invoice_smoke_duplicate_reply' &&
          t.refs.smokeJobId === job.id,
      );
      if (!open)
        await createBoardTask(tx, this.ctx, {
          kind: 'invoice_due',
          reason: 'invoice_smoke_duplicate_reply',
          refs: { smokeJobId: job.id },
          createdBy: 'system:invoice-inbound',
        });
    });
  }

  /**
   * The validated test PDF: stored marked as a test, the smoke job goes `validated` only if it still
   * awaits a reply (compare-and-set: a second reply loses and is a duplicate), then the PDF is sent to the
   * operator's test address stored on the job. No invoices row, no order, no customer is touched.
   */
  async accept(
    job: InvoiceSmokeJob,
    input: { pdf: Buffer; sha256: string; inboundId: string; via: SmokeMatchMethod },
  ): Promise<{ status: 'accepted'; pdfRef: string; sha256: string } | { status: 'not_awaiting' }> {
    if (!SMOKE_AWAITING_REPLY.includes(job.status)) return { status: 'not_awaiting' };
    const storage = accountsOf(this.ctx).storage;
    if (!storage.configured || !storage.put)
      throw new DomainError('conflict', 'Document storage is not configured');
    const stored = await storage.put({ contentType: 'application/pdf', body: input.pdf, isTest: true });
    const now = this.ctx.clock.now();
    const ok = await this.ctx.repos.invoiceSmokeJobs.transition(job.id, SMOKE_AWAITING_REPLY, {
      status: 'validated',
      matchMethod: input.via,
      needsReviewReason: null,
      pdfRef: stored.ref,
      pdfSha256: stored.sha256,
      inboundEmailId: input.inboundId,
      validatedAt: now,
      updatedAt: now,
    });
    if (!ok) return { status: 'not_awaiting' };
    await this.audit('smoke_validated', 'system:invoice-inbound', 'system', job.id, `via_${input.via}`);
    await this.deliver({ ...job, pdfSha256: stored.sha256 }, input.pdf);
    return { status: 'accepted', pdfRef: stored.ref, sha256: stored.sha256 };
  }

  /** Sends the test PDF to the operator's address (the only recipient of a smoke delivery). */
  private async deliver(job: InvoiceSmokeJob, pdf: Buffer) {
    const email = accountsOf(this.ctx).email;
    const r = await email
      .send({
        to: job.deliveryEmail,
        from: 'notices',
        subject: `PRUEBA - Factura de prueba ${job.providerReference}`,
        text: [
          'PRUEBA: documento de prueba del circuito de facturación, sin valor para el cliente.',
          '',
          `Referencia: ${job.providerReference}`,
          `SHA-256 del PDF: ${job.pdfSha256 ?? ''}`,
          '',
          'Este correo lo generó la prueba de humo del directorio (invoice-smoke-test).',
        ].join('\n'),
        attachments: [
          { filename: `prueba-${job.providerReference}.pdf`, contentType: 'application/pdf', content: pdf },
        ],
        tag: 'invoice_smoke',
        idempotencyKey: `ot-fac-${referenceSlug(job.providerReference)}-smoke-delivery`,
      })
      .catch(() => ({ ok: false as const, reason: 'exception' }));
    const now = this.ctx.clock.now();
    await this.ctx.repos.invoiceSmokeJobs.update(job.id, {
      deliveryStatus: r.ok ? 'sent' : 'failed',
      deliveryEmailId: r.ok ? r.providerId.slice(0, 100) : null,
      deliveredAt: r.ok ? now : null,
      updatedAt: now,
    });
    await this.audit(
      r.ok ? 'smoke_delivered' : 'smoke_delivery_failed',
      'system:invoice-inbound',
      'system',
      job.id,
      r.ok ? null : r.reason,
      r.ok ? 'ok' : 'error',
    );
  }

  private audit(
    event: string,
    actor: string,
    role: 'system' | 'board',
    jobId: string,
    reason: string | null = null,
    outcome: 'ok' | 'error' = 'ok',
  ) {
    return auditInvoice(this.ctx, { event, actor, role, jobId, reason, outcome });
  }
}
