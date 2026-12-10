import { DomainError, notFound } from '../domain/errors.js';
import {
  addressHash,
  checkSender,
  decideMatch,
  type InboundEmail,
  type InboundStatus,
  isPdfAttachment,
  messageIdsFromHeaders,
  parseEmailAddress,
  parseInvoiceNumber,
} from '../domain/inbound-email.js';
import {
  FOREIGN_UNREGISTERED_NUMBER,
  type InvoiceJob,
  type InvoiceSmokeJob,
  type SmokeMatchMethod,
} from '../domain/invoicing.js';
import { checkPdf, MAX_PDF_BYTES, pdfContentCheck } from '../domain/pdf.js';
import { type InboundEmailDetail, InboundFetchError } from '../ports/invoicing.js';
import type { InboundEmailPatch, Repos } from '../ports/repositories.js';
import { type AppContext, createBoardTask, invoicingOf } from './context.js';
import { auditInvoice, safeReason } from './invoice-audit.js';
import { AWAITING_REPLY, type InvoiceIssuanceService } from './invoice-issuance-service.js';
import { SMOKE_AWAITING_REPLY, type InvoiceSmokeService } from './invoice-smoke-service.js';

const ACTOR = 'system:invoice-inbound';
const MAX_FETCH_ATTEMPTS = 6;
const EMAIL_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
/** Delivery events of our own provider e-mails that mean "the provider did not get it". */
const BOUNCE_EVENTS = new Set(['email.bounced', 'email.failed']);
const OUTBOUND_EVENTS = new Set([...BOUNCE_EVENTS, 'email.delivery_delayed', 'email.complained']);

export type WebhookResult = { status: 200; duplicate: boolean; queued: boolean } | { status: 400 | 401 };

/**
 * Replies of the invoicing provider (docs/siat-invoicing.md §5). The webhook verifies the signature over
 * the raw body, stores the delivery id (replays are no-ops) and a `pending` row, and answers at once; the
 * worker fetches the message, checks the sender (allow-list + DMARC or aligned DKIM), matches it to a request,
 * validates the single PDF and hands it to InvoiceIssuanceService.acceptDocument. Inbound content is
 * untrusted data: only the reference, the Message-IDs and an `Factura N° …` number are read from it.
 * Logs and tasks carry ids and reason codes only (never addresses, subjects, bodies or buyer data).
 */
export class InvoiceInboundService {
  constructor(
    private readonly ctx: AppContext,
    private readonly issuance: InvoiceIssuanceService,
    /** Board smoke tests (replies to `PRUEBA` requests); absent in older wiring. */
    private readonly smoke: InvoiceSmokeService | null = null,
  ) {}

  private get settings() {
    return invoicingOf(this.ctx);
  }

  get enabled(): boolean {
    const i = this.settings.inbound;
    return i.enabled && i.verifier !== null && i.source !== null;
  }

  // ---------------------------------------------------------------- webhook

  async ingestWebhook(req: {
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
  }): Promise<WebhookResult> {
    const i = this.settings.inbound;
    if (!this.enabled || !i.verifier) return { status: 401 };
    const h = (k: string) => {
      const v = req.headers[k];
      return typeof v === 'string' ? v : undefined;
    };
    const now = this.ctx.clock.now();
    const v = i.verifier.verify(
      req.rawBody,
      { id: h('svix-id'), timestamp: h('svix-timestamp'), signature: h('svix-signature') },
      now,
    );
    if (!v.ok) {
      this.ctx.logger.warn('email webhook rejected', { reason: v.reason });
      return { status: 401 };
    }
    const svixId = h('svix-id') as string;
    let body: { type?: unknown; data?: { email_id?: unknown } };
    try {
      body = JSON.parse(req.rawBody.toString('utf8')) as typeof body;
    } catch {
      return { status: 400 };
    }
    const type = typeof body?.type === 'string' ? body.type.slice(0, 60) : 'unknown';
    const emailId = typeof body?.data?.email_id === 'string' ? body.data.email_id : null;
    if (type === 'email.received' && (!emailId || !EMAIL_ID_RE.test(emailId))) return { status: 400 };
    // The delivery id is recorded in the SAME transaction as the work it stands for: if the work fails,
    // nothing is recorded and the retry of the e-mail service is processed again.
    return this.ctx.tx.run(async (tx): Promise<WebhookResult> => {
      if (!(await tx.inboundEmails.recordWebhookDelivery(svixId, type, now)))
        return { status: 200, duplicate: true, queued: false };
      if (type === 'email.received') {
        const inserted = await tx.inboundEmails.insertIfNew({
          id: this.ctx.ids.next('inb'),
          providerEmailId: emailId as string,
          svixId,
          receivedAt: now,
          fromAddress: null,
          fromHash: null,
          subject: null,
          status: 'pending',
          reason: null,
          matchedJobId: null,
          smokeJobId: null,
          attachmentSha256: null,
          fiscalDocumentRef: null,
          attempts: 0,
          lockedUntil: null,
          processedAt: null,
        });
        return { status: 200, duplicate: !inserted, queued: inserted };
      }
      if (OUTBOUND_EVENTS.has(type) && emailId && EMAIL_ID_RE.test(emailId))
        await this.onOutboundEvent(tx, type, emailId);
      return { status: 200, duplicate: false, queued: false };
    });
  }

  /** Delivery events of our provider requests: a bounce means the provider never got it → a human. */
  private async onOutboundEvent(tx: Repos, type: string, emailId: string) {
    const job = await tx.invoiceJobs.findByOutboundEmailId(emailId);
    if (!job) {
      const smoke = this.smoke ? await tx.invoiceSmokeJobs.findByOutboundEmailId(emailId) : null;
      if (smoke && BOUNCE_EVENTS.has(type)) await this.smoke?.onBounce(smoke, type);
      return; // otherwise another e-mail of the platform (OTP, reminders): not ours to handle here
    }
    await auditInvoice(this.ctx, {
      event: 'provider_email_event',
      actor: ACTOR,
      role: 'system',
      jobId: job.id,
      chargeId: job.chargeId,
      reason: type,
      outcome: BOUNCE_EVENTS.has(type) ? 'error' : 'ok',
    });
    if (!BOUNCE_EVENTS.has(type)) return;
    await this.issuance.raiseTask(tx, job, 'provider_request_bounced');
    this.ctx.logger.warn('invoice provider e-mail bounced', { jobId: job.id, event: type });
  }

  // ---------------------------------------------------------------- processing

  /** Processes pending replies (bounded pass). Returns how many reached a final state. */
  async processPending(limit = 50): Promise<number> {
    if (!this.enabled) return 0;
    const now = this.ctx.clock.now();
    let n = 0;
    for (const id of await this.ctx.repos.inboundEmails.listPending(now, limit)) {
      const row = await this.ctx.repos.inboundEmails.claim(
        id,
        now,
        new Date(now.getTime() + this.settings.leaseSeconds * 1000),
      );
      if (!row) continue;
      try {
        if (await this.processOne(row)) n++;
      } catch (err) {
        this.ctx.logger.error('inbound e-mail processing failed', { inboundId: row.id, err });
        await this.retryLater(row, 'internal_error');
      }
    }
    return n;
  }

  /** Final state, only while this worker still holds the row's lease (another worker may have taken it). */
  private async finish(row: InboundEmail, status: InboundStatus, patch: InboundEmailPatch = {}) {
    const ok = await this.ctx.repos.inboundEmails.updateIf(
      row.id,
      { status: 'processing', lockedUntil: row.lockedUntil },
      { ...patch, status, lockedUntil: null, processedAt: this.ctx.clock.now() },
    );
    if (!ok) {
      this.ctx.logger.warn('inbound e-mail lease lost; another worker took over', { inboundId: row.id });
      return;
    }
    this.ctx.logger.info('inbound e-mail processed', {
      inboundId: row.id,
      status,
      reason: patch.reason ?? null,
      jobId: patch.matchedJobId ?? null,
    });
  }

  /** Transient failure of the inbound service: back to pending with a back-off, then to a human. */
  private async retryLater(row: InboundEmail, code: string): Promise<false> {
    const attempts = row.attempts + 1;
    if (attempts >= MAX_FETCH_ATTEMPTS) {
      await this.finish(row, 'needs_review', { attempts, reason: safeReason(`fetch_failed:${code}`) });
      await this.unmatchedTask();
      return false;
    }
    const wait = Math.min(60_000 * 2 ** attempts, 3_600_000);
    await this.ctx.repos.inboundEmails.updateIf(
      row.id,
      { status: 'processing', lockedUntil: row.lockedUntil },
      {
        status: 'pending',
        attempts,
        reason: safeReason(code),
        lockedUntil: new Date(this.ctx.clock.now().getTime() + wait),
      },
    );
    return false;
  }

  /** One aggregated task for replies a human must route (no order, no PII). */
  private async unmatchedTask() {
    await this.ctx.tx.run(async (tx) => {
      const open = (await tx.boardTasks.listOpen()).some(
        (t) => t.kind === 'invoice_due' && t.reason === 'invoice_inbound_unmatched',
      );
      if (!open)
        await createBoardTask(tx, this.ctx, {
          kind: 'invoice_due',
          reason: 'invoice_inbound_unmatched',
          createdBy: ACTOR,
        });
    });
  }

  private async jobTask(job: InvoiceJob, reason: string) {
    await this.ctx.tx.run((tx) => this.issuance.raiseTask(tx, job, reason));
  }

  private async fetchEmail(row: InboundEmail): Promise<InboundEmailDetail | null | 'retry'> {
    try {
      return await (this.settings.inbound.source?.getEmail(row.providerEmailId) ?? null);
    } catch (e) {
      if (e instanceof InboundFetchError && e.transient) return 'retry';
      throw e;
    }
  }

  private async processOne(row: InboundEmail): Promise<boolean> {
    const i = this.settings.inbound;
    let email: InboundEmailDetail | null | 'retry';
    try {
      email = await this.fetchEmail(row);
    } catch (e) {
      const code = e instanceof InboundFetchError ? e.code : 'fetch_error';
      await this.finish(row, 'needs_review', { reason: safeReason(`fetch_failed:${code}`) });
      await this.unmatchedTask();
      return true;
    }
    if (email === 'retry') return this.retryLater(row, 'fetch_transient');
    if (!email) {
      await this.finish(row, 'ignored', { reason: 'email_not_found' });
      return true;
    }

    // Sender: allow-listed business address AND DMARC or aligned DKIM pass. Failing mail: metadata only, no task.
    const from = parseEmailAddress(email.from);
    const sender = checkSender({
      from,
      allowedSenders: i.allowedSenders,
      requireAuth: i.requireAuth,
      dkim: email.dkim,
      dkimDomain: email.dkimDomain,
      dmarc: email.dmarc,
    });
    if (!sender.ok) {
      await this.finish(row, 'rejected_sender', {
        reason: sender.reason,
        fromHash: from ? addressHash(from) : null,
      });
      return true;
    }
    const meta: InboundEmailPatch = { fromAddress: from, subject: email.subject?.slice(0, 200) ?? null };

    // Match: stored Message-ID in In-Reply-To/References → subject → body.
    const ids = messageIdsFromHeaders(email.inReplyTo, email.references);
    const headerJobs = ids.length ? await this.ctx.repos.invoiceJobs.findByMessageIds(ids) : [];
    const headerSmoke =
      ids.length && this.smoke ? await this.ctx.repos.invoiceSmokeJobs.findByMessageIds(ids) : [];
    const decision = decideMatch({
      headerRefs: [
        ...headerJobs.map((j) => j.providerReference).filter((r): r is string => !!r),
        ...headerSmoke.map((j) => j.providerReference),
      ],
      subject: email.subject,
      text: email.text,
    });
    const job =
      decision.kind === 'match' ? await this.ctx.repos.invoiceJobs.getByReference(decision.reference) : null;
    // A reply to a board smoke test: same checks, its own outcome (never an order or an invoice row).
    const smokeJob =
      !job && decision.kind === 'match' && this.smoke
        ? await this.ctx.repos.invoiceSmokeJobs.getByReference(decision.reference)
        : null;
    if (smokeJob && decision.kind === 'match')
      return this.processSmokeReply(row, email, smokeJob, decision.via, meta);
    if (!job) {
      await this.finish(row, 'needs_review', {
        ...meta,
        reason: decision.kind === 'conflict' ? 'match_conflict' : 'unmatched',
      });
      await this.unmatchedTask();
      return true;
    }
    const matched: InboundEmailPatch = { ...meta, matchedJobId: job.id };
    const pdfs = email.attachments.filter(isPdfAttachment);

    if (job.status === 'validated') {
      if (pdfs.length === 0) {
        await this.finish(row, 'ignored', { ...matched, reason: 'reply_after_validation' });
        return true;
      }
      // A second document for an invoice already delivered: never delivered again; a human checks it.
      await this.finish(row, 'duplicate', { ...matched, reason: 'duplicate_reply' });
      await this.jobTask(job, 'invoice_duplicate_reply');
      return true;
    }
    if (job.status === 'void_requested') {
      // Never interpreted automatically: a human reads it and runs invoice-void-confirm.
      await this.finish(row, 'needs_review', { ...matched, reason: 'void_reply' });
      await this.jobTask(job, 'invoice_void_reply');
      return true;
    }
    if (!AWAITING_REPLY.includes(job.status) || job.sentAt === null) {
      await this.finish(row, 'needs_review', { ...matched, reason: 'job_not_awaiting_reply' });
      await this.jobTask(job, 'invoice_reply_for_job_not_awaiting');
      return true;
    }

    const v = await this.validatedPdf(row, email, job);
    if (v === 'retry') return this.retryLater(row, 'attachment_transient');
    if (!v.ok) {
      await this.finish(row, 'needs_review', {
        ...matched,
        reason: v.reason,
        attachmentSha256: v.sha256 ?? null,
      });
      if (await this.issuance.markNeedsReview(job, v.reason)) return true;
      await this.jobTask(job, v.reason);
      return true;
    }
    const r = await this.issuance.acceptDocument(job, {
      pdf: v.pdf,
      inboundId: row.id,
      invoiceNumber: parseInvoiceNumber(email.subject, email.text),
      contentCheck: v.contentCheck,
      actor: ACTOR,
      role: 'system',
    });
    if (r.status === 'not_awaiting') {
      // This very reply was accepted by a worker whose lease ran out: record it as accepted.
      const current = await this.ctx.repos.invoiceJobs.get(job.id);
      if (current?.inboundEmailId === row.id) {
        await this.finish(row, 'accepted', {
          ...matched,
          reason: `content_${v.contentCheck}`,
          attachmentSha256: current.pdfSha256,
          fiscalDocumentRef: current.pdfRef,
        });
        return true;
      }
      // Another reply won the race: this one is a duplicate and is never delivered.
      await this.finish(row, 'duplicate', {
        ...matched,
        reason: 'duplicate_reply',
        attachmentSha256: v.sha256,
      });
      await this.jobTask(job, 'invoice_duplicate_reply');
      return true;
    }
    await this.finish(row, 'accepted', {
      ...matched,
      reason: `content_${v.contentCheck}`,
      attachmentSha256: r.sha256,
      fiscalDocumentRef: r.pdfRef,
    });
    return true;
  }

  /**
   * A reply to a smoke-test request: the sender was already checked; the PDF gets the same validation as
   * for a real job (without the content check against buyer and issuer, which a test has not got).
   */
  private async processSmokeReply(
    row: InboundEmail,
    email: InboundEmailDetail,
    job: InvoiceSmokeJob,
    via: SmokeMatchMethod,
    meta: InboundEmailPatch,
  ): Promise<boolean> {
    const smoke = this.smoke as InvoiceSmokeService;
    const matched: InboundEmailPatch = { ...meta, smokeJobId: job.id };
    const pdfs = email.attachments.filter(isPdfAttachment);
    if (job.status === 'validated') {
      if (pdfs.length === 0) {
        await this.finish(row, 'ignored', { ...matched, reason: 'reply_after_validation' });
        return true;
      }
      await this.finish(row, 'duplicate', { ...matched, reason: 'duplicate_reply' });
      await smoke.duplicateTask(job);
      return true;
    }
    if (!SMOKE_AWAITING_REPLY.includes(job.status)) {
      await this.finish(row, 'needs_review', { ...matched, reason: 'job_not_awaiting_reply' });
      return true;
    }
    const v = await this.fetchPdf(row, email);
    if (v === 'retry') return this.retryLater(row, 'attachment_transient');
    if (!v.ok) {
      await this.finish(row, 'needs_review', {
        ...matched,
        reason: v.reason,
        attachmentSha256: v.sha256 ?? null,
      });
      await smoke.markNeedsReview(job, v.reason, via);
      return true;
    }
    const r = await smoke.accept(job, { pdf: v.pdf, sha256: v.sha256, inboundId: row.id, via });
    if (r.status === 'not_awaiting') {
      const current = await this.ctx.repos.invoiceSmokeJobs.get(job.id);
      if (current?.inboundEmailId === row.id) {
        await this.finish(row, 'accepted', {
          ...matched,
          reason: 'smoke_test',
          attachmentSha256: current.pdfSha256,
          fiscalDocumentRef: current.pdfRef,
        });
        return true;
      }
      await this.finish(row, 'duplicate', {
        ...matched,
        reason: 'duplicate_reply',
        attachmentSha256: v.sha256,
      });
      if (current) await smoke.duplicateTask(current);
      return true;
    }
    await this.finish(row, 'accepted', {
      ...matched,
      reason: 'smoke_test',
      attachmentSha256: r.sha256,
      fiscalDocumentRef: r.pdfRef,
    });
    return true;
  }

  /**
   * Exactly one PDF attachment, ≤ 5 MB, magic bytes, not encrypted; content check against the job's buyer
   * document number and the issuer NIT (`INVOICE_PDF_REQUIRE_CONTENT_MATCH` makes a miss a human matter).
   */
  private async validatedPdf(
    row: Pick<InboundEmail, 'providerEmailId'>,
    email: InboundEmailDetail,
    job: InvoiceJob,
    enforceContent = this.settings.inbound.requireContentMatch,
  ): Promise<
    | { ok: true; pdf: Buffer; sha256: string; contentCheck: 'verified' | 'not_found' | 'unreadable' }
    | { ok: false; reason: string; sha256?: string }
    | 'retry'
  > {
    const f = await this.fetchPdf(row, email);
    if (f === 'retry' || !f.ok) return f;
    const { pdf, sha256 } = f;
    const buyer = await this.ctx.repos.billingIdentities.get(job.orderId);
    const needles = [
      ...(buyer?.documentNumber && buyer.documentNumber !== FOREIGN_UNREGISTERED_NUMBER
        ? [buyer.documentNumber]
        : []),
      ...(this.settings.issuer ? [this.settings.issuer.nit] : []),
    ];
    const contentCheck = pdfContentCheck(pdf, needles);
    if (enforceContent && contentCheck !== 'verified')
      return { ok: false, reason: `pdf_content_${contentCheck}`, sha256 };
    return { ok: true, pdf, sha256, contentCheck };
  }

  /** Exactly one PDF attachment, ≤ 5 MB, magic bytes, `%%EOF`, not encrypted (no content check). */
  private async fetchPdf(
    row: Pick<InboundEmail, 'providerEmailId'>,
    email: InboundEmailDetail,
  ): Promise<
    { ok: true; pdf: Buffer; sha256: string } | { ok: false; reason: string; sha256?: string } | 'retry'
  > {
    const source = this.settings.inbound.source;
    if (!source) return { ok: false, reason: 'inbound_not_configured' };
    const pdfs = email.attachments.filter(isPdfAttachment);
    if (pdfs.length === 0) return { ok: false, reason: 'reply_without_pdf' };
    if (pdfs.length > 1) return { ok: false, reason: 'multiple_pdfs' };
    const att = pdfs[0] as (typeof pdfs)[number];
    if (att.size !== null && att.size > MAX_PDF_BYTES) return { ok: false, reason: 'pdf_too_large' };
    let pdf: Buffer;
    try {
      pdf = await source.downloadAttachment(row.providerEmailId, att.id, MAX_PDF_BYTES);
    } catch (e) {
      if (e instanceof InboundFetchError) {
        if (e.transient) return 'retry';
        return {
          ok: false,
          reason: e.code === 'attachment_too_large' ? 'pdf_too_large' : safeReason(`attachment_${e.code}`),
        };
      }
      throw e;
    }
    const check = checkPdf(pdf);
    if (!check.ok) return { ok: false, reason: check.reason };
    return { ok: true, pdf, sha256: check.sha256 };
  }

  // ---------------------------------------------------------------- board

  /** Board listing (no addresses, no subjects: ids, status and reason codes). */
  async list(status: InboundStatus | null, limit = 100) {
    return (await this.ctx.repos.inboundEmails.list({ status, limit })).map((r) => ({
      inboundId: r.id,
      receivedAt: r.receivedAt.toISOString(),
      status: r.status,
      reason: r.reason,
      matchedJobId: r.matchedJobId,
      smokeJobId: r.smokeJobId,
      senderAllowed: r.fromAddress !== null,
      attachmentSha256: r.attachmentSha256,
    }));
  }

  /**
   * Board `invoice-accept-inbound`: a human routes a reply that needed review (unmatched, conflicting,
   * content mismatch …) to a job waiting for its PDF. The sender checks still apply and the PDF is fetched
   * again and fully validated; the human's decision replaces only the matching step.
   */
  async acceptInbound(input: { inboundId: string; jobId: string; boardActor: string }) {
    const row = await this.ctx.repos.inboundEmails.get(input.inboundId);
    if (!row) throw notFound('Inbound e-mail', input.inboundId);
    if (row.status !== 'needs_review')
      throw new DomainError(
        'conflict',
        `Inbound e-mail is ${row.status}: only replies that need review can be routed`,
      );
    // A reply to a smoke test (PRUEBA) never becomes a customer's invoice.
    if (row.smokeJobId !== null)
      throw new DomainError(
        'conflict',
        'This reply belongs to a smoke test; it cannot be routed to an invoice job',
      );
    // Take the row (compare-and-set): two concurrent board commands can never route one reply twice.
    const lease = new Date(this.ctx.clock.now().getTime() + this.settings.leaseSeconds * 1000);
    const taken = await this.ctx.repos.inboundEmails.updateIf(
      row.id,
      { status: 'needs_review' },
      { status: 'processing', lockedUntil: lease },
    );
    if (!taken) throw new DomainError('conflict', 'The reply is being handled by someone else');
    try {
      return await this.routeInbound({ ...row, status: 'processing', lockedUntil: lease }, input);
    } catch (e) {
      await this.ctx.repos.inboundEmails.updateIf(
        row.id,
        { status: 'processing', lockedUntil: lease },
        { status: 'needs_review', lockedUntil: null },
      );
      throw e;
    }
  }

  private async routeInbound(
    row: InboundEmail,
    input: { inboundId: string; jobId: string; boardActor: string },
  ) {
    const job = await this.ctx.repos.invoiceJobs.get(input.jobId);
    if (!job) throw notFound('Invoice job', input.jobId);
    if (!AWAITING_REPLY.includes(job.status) || job.sentAt === null)
      throw new DomainError('conflict', `Job is ${job.status}: it is not waiting for a PDF`);
    const source = this.settings.inbound.source;
    if (!this.enabled || !source) throw new DomainError('conflict', 'Inbound e-mail is not enabled');
    const email = await source.getEmail(row.providerEmailId);
    if (!email) throw new DomainError('conflict', 'The e-mail is no longer available at the inbound service');
    const sender = checkSender({
      from: parseEmailAddress(email.from),
      allowedSenders: this.settings.inbound.allowedSenders,
      requireAuth: this.settings.inbound.requireAuth,
      dkim: email.dkim,
      dkimDomain: email.dkimDomain,
      dmarc: email.dmarc,
    });
    if (!sender.ok) throw new DomainError('conflict', `Sender check failed (${sender.reason})`);
    // The human decides the match, so a content miss is recorded but does not block.
    const pdf = await this.validatedPdf(row, email, job, false);
    if (pdf === 'retry')
      throw new DomainError('provider_error', 'The inbound service is unavailable; try again');
    if (!pdf.ok) throw new DomainError('conflict', `PDF refused (${pdf.reason})`);
    const r = await this.issuance.acceptDocument(job, {
      pdf: pdf.pdf,
      inboundId: row.id,
      invoiceNumber: parseInvoiceNumber(email.subject, email.text),
      contentCheck: pdf.contentCheck,
      actor: input.boardActor,
      role: 'board',
    });
    if (r.status === 'not_awaiting') throw new DomainError('conflict', 'The job changed meanwhile');
    await this.ctx.repos.inboundEmails.updateIf(
      row.id,
      { status: 'processing', lockedUntil: row.lockedUntil },
      {
        status: 'accepted',
        matchedJobId: job.id,
        reason: 'accepted_by_board',
        attachmentSha256: r.sha256,
        fiscalDocumentRef: r.pdfRef,
        lockedUntil: null,
        processedAt: this.ctx.clock.now(),
      },
    );
    await auditInvoice(this.ctx, {
      event: 'inbound_accepted',
      actor: input.boardActor,
      role: 'board',
      jobId: job.id,
      chargeId: job.chargeId,
    });
    return { inboundId: row.id, jobId: job.id, status: 'validated', contentCheck: pdf.contentCheck };
  }

  /** Retention: webhook delivery ids after 7 days; unaccepted reply metadata after 180 days. */
  async purge(): Promise<number> {
    const now = this.ctx.clock.now().getTime();
    return this.ctx.repos.inboundEmails.purge({
      webhookEventsBefore: new Date(now - 7 * 86_400_000),
      inboundBefore: new Date(now - 180 * 86_400_000),
    });
  }
}
