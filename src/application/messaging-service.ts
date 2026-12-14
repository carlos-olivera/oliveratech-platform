import { formatBoliviaDate, normalizeEmail, type Subscription } from '../domain/accounts.js';
import {
  CHARGE_EXPIRY_MISSING_ES,
  CHARGE_REFERENCE_MISSING_ES,
  licenseActiveWhatsAppCopy,
  monthsEn,
  monthsEs,
  policyLabelEs,
  renewalReminderCopy,
  transactionalEmailSubject,
  WORKSPACE_SETUP_LABELS_ES,
} from '../domain/customer-copy.js';
import { DomainError, notFound } from '../domain/errors.js';
import type { Lead, Order, OutboundKind, OutboxMessage, Thread } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import {
  decideSend,
  type SendDecision,
  type SystemTemplate,
  TRANSACTIONAL_TEMPLATES,
  type TransactionalTemplate,
} from '../domain/send-policy.js';
import { formatBoliviaDateTime } from '../domain/time.js';
import { workspaceSetupDone } from '../domain/workspace-setup.js';
import { presentCharge } from './charge-service.js';
import { issuerDisplayName } from '../domain/invoicing.js';
import { accountsOf, type AppContext, createBoardTask, invoicingOf } from './context.js';
import type { CrmService } from './crm-service.js';
import { isOrderPaid } from './orders.js';
import type { WhatsAppOutbound } from './whatsapp-outbound.js';
import { customerOrderStateLabelEs, workspaceSetupLabelEs } from './workspace-setup-views.js';

export interface SendMessageInput {
  leadId: string;
  threadId: string | null;
  kind: OutboundKind;
  /** `license_active` is a system template (order-notice worker only; MCP accepts transactional ones). */
  templateId: TransactionalTemplate | 'license_active' | null;
  orderId: string | null;
  /** Free text (replies, marketing drafts). Ignored for templates: code renders their body. */
  body: string | null;
  declaresNewCondition: boolean;
  agentId: string;
  /** Internal marker for automatic messages (e.g. the fixed unsupported-type notice); never from MCP. */
  purpose?: string | null;
  /**
   * Internal (order-notice worker only, never from MCP): deliver a `license_active` WhatsApp template to the
   * mobile the customer confirmed for this order's notices (set_contact_details) instead of the lead's handle.
   * That confirmation is the opt-in for this notice; the message is sent `auto` or not at all (a draft approved
   * later could not reach that number).
   */
  recipientPhone?: string | null;
}

interface RenderedTemplate {
  body: string;
  /** Values for channel templates with positional parameters (WhatsApp {{1}}..{{n}}), in order. */
  params: string[];
}

export type DeliveryOutcome = { status: 'sent' } | { status: 'failed'; failure: string };

/**
 * Every outbound message goes through the send policy. Templates are rendered by code from data
 * written by code (quote, charge QR links as returned by the provider, order state). Template
 * parameters are customer-facing Spanish (dates in Bolivia time, state labels, policy titles), never
 * empty, and the rendered body reuses the same strings.
 */
export class MessagingService {
  constructor(
    private readonly ctx: AppContext,
    private readonly crm: CrmService,
    private readonly whatsapp: WhatsAppOutbound | null = null,
  ) {}

  private async renderTemplate(
    templateId: TransactionalTemplate | 'license_active',
    order: Order,
    lead: Lead,
  ): Promise<RenderedTemplate> {
    const { repos } = this.ctx;
    const quote = order.currentQuoteId ? await repos.quotes.get(order.currentQuoteId) : null;
    const charge = quote ? await repos.charges.getByQuote(quote.id) : null;
    const es = lead.locale.startsWith('es');
    switch (templateId) {
      case 'quote_summary': {
        if (!quote) throw new DomainError('invalid_input', 'Order has no quote');
        const labels: string[] = [];
        for (const p of quote.policyRefs) {
          const doc = await repos.kb.getActive(p.docId);
          labels.push(policyLabelEs(p, doc?.title ?? null));
        }
        const policies = labels.join(', ');
        const item = `${order.productType}/${order.sku} × ${quote.quantity}`;
        const until = formatBoliviaDateTime(quote.validUntil);
        const params = [quote.id, item, formatMoney(quote), until, policies];
        const body = es
          ? `Cotización ${quote.id}: ${order.productType}/${order.sku} × ${quote.quantity}${quote.termMonths ? ` (${monthsEs(quote.termMonths)})` : ''}. Total: ${formatMoney(quote)}. Válida hasta ${until}. Condiciones aplicables: ${policies}.`
          : `Quote ${quote.id}: ${order.productType}/${order.sku} × ${quote.quantity}${quote.termMonths ? ` (${monthsEn(quote.termMonths)})` : ''}. Total: ${formatMoney(quote)}. Valid until ${until}. Applicable conditions: ${policies}.`;
        return { body, params };
      }
      case 'charge_qr_link': {
        if (!charge || charge.status !== 'qr_issued' || order.state !== 'charge_issued')
          throw new DomainError('invalid_input', 'Order has no active charge');
        // Never send an expired QR or a QR for an expired quote: a new quote is required.
        const now = this.ctx.clock.now();
        if (!quote || now >= quote.validUntil || (charge.expiresAt && now >= charge.expiresAt)) {
          throw new DomainError(
            'quote_not_chargeable',
            'The QR or its quote has expired; create a new quote',
          );
        }
        const c = presentCharge(charge);
        const link = c.qr_page_url ?? c.qr_image_url;
        if (!link) throw new DomainError('invalid_input', 'Provider returned no QR link for this charge');
        const reference = c.provider_reference?.trim() || CHARGE_REFERENCE_MISSING_ES;
        const expires = charge.expiresAt ? formatBoliviaDateTime(charge.expiresAt) : CHARGE_EXPIRY_MISSING_ES;
        const body = es
          ? `Para pagar ${c.display}, abre tu QR: ${link} (referencia ${reference}, vence ${expires}).`
          : `To pay ${c.display}, open your QR: ${link} (reference ${reference}, expires ${expires}).`;
        return { body, params: [c.display, link, reference, expires] };
      }
      case 'quote_reminder': {
        if (!quote) throw new DomainError('invalid_input', 'Order has no quote');
        const until = formatBoliviaDateTime(quote.validUntil);
        return {
          body: es
            ? `Recordatorio: tu cotización ${quote.id} vence el ${until}.`
            : `Reminder: your quote ${quote.id} expires on ${until}.`,
          params: [quote.id, until],
        };
      }
      case 'payment_confirmed':
        return {
          body: es
            ? `Pago confirmado para tu pedido ${order.id}. Te avisaremos cuando el servicio esté listo.`
            : `Payment confirmed for your order ${order.id}. We will let you know when the service is ready.`,
          params: [order.id],
        };
      case 'purchase_details': {
        const item = `${order.productType}/${order.sku} × ${order.quantity}`;
        const state = customerOrderStateLabelEs(
          order.state,
          await this.ctx.repos.workspaceSetups.get(order.id),
        );
        return {
          body: es
            ? `Detalle de tu pedido ${order.id}: ${item}. Estado: ${state}.`
            : `Your order ${order.id}: ${item}. Status: ${state}.`,
          params: [order.id, item, state],
        };
      }
      case 'license_active': {
        if (order.state !== 'active') throw new DomainError('invalid_input', 'Order is not active');
        // Workspace admin setup not finished (admin pending/failed, or DNS steps pending): the customer is never
        // told it is active (docs/workspace-admin-setup.md).
        const setup = await this.ctx.repos.workspaceSetups.get(order.id);
        if (!workspaceSetupDone(setup))
          throw new DomainError(
            'invalid_input',
            workspaceSetupLabelEs(setup) === WORKSPACE_SETUP_LABELS_ES.in_setup
              ? 'The Workspace account is still being set up (en configuración)'
              : 'The Workspace account is created but its DNS steps are pending (not active yet)',
          );
        let plan = order.sku;
        try {
          plan = this.ctx.products.sku(order.productType, order.sku).title;
        } catch {
          // unknown SKU: keep the code
        }
        const copy = licenseActiveWhatsAppCopy({
          name: await this.customerNameOf(order, lead),
          domain: typeof order.facts.domain === 'string' ? order.facts.domain : null,
          plan,
          seats: order.quantity,
        });
        return { body: copy.text, params: copy.params };
      }
    }
  }

  /** Greeting name: the order's billing legal name, else the customer's, else the lead's display name. */
  private async customerNameOf(order: Order, lead: Lead): Promise<string | null> {
    if (lead.erasedAt) return null;
    const { repos } = this.ctx;
    const identity = await repos.billingIdentities.get(order.id);
    if (identity?.legalName) return identity.legalName;
    const customer = await repos.customers.getByLead(order.leadId);
    if (customer && !customer.erasedAt && customer.legalName) return customer.legalName;
    return lead.displayName;
  }

  async send(input: SendMessageInput): Promise<{
    messageId: string;
    band: SendDecision['band'];
    reasons: string[];
    status: OutboxMessage['status'];
    /** Set when the channel refused or could not deliver an approved message. */
    failure?: string;
  }> {
    const { repos, clock, ids } = this.ctx;
    const lead = await this.crm.requireLead(input.leadId);
    let thread: Thread | null = null;
    if (input.threadId) {
      thread = await repos.threads.get(input.threadId);
      if (!thread || thread.leadId !== lead.id) throw notFound('Thread', input.threadId);
    }
    let order: Order | null = null;
    if (input.orderId) {
      order = await repos.orders.get(input.orderId);
      if (!order || order.leadId !== lead.id) throw notFound('Order', input.orderId);
    }
    if (input.templateId && !order) throw new DomainError('invalid_input', 'Templates require orderId');
    const body =
      input.templateId && order
        ? (await this.renderTemplate(input.templateId, order, lead)).body
        : (input.body ?? '').trim();
    if (!body) throw new DomainError('invalid_input', 'Message body is empty');

    const openCases = await repos.cases.listOpenForLead(lead.id);
    const toContactPhone = !!input.recipientPhone && input.templateId === 'license_active';
    if (input.recipientPhone && !toContactPhone)
      throw new DomainError('invalid_input', 'recipientPhone is only for the licence-active notice');
    if (toContactPhone) thread = null;
    const channel = toContactPhone ? 'whatsapp' : (thread?.channel ?? lead.contactChannel);
    // The contact e-mail confirmed before the QR was given for exactly this notice («Solo los usamos para esos
    // avisos»): on a channel without an outbound adapter (it goes by e-mail to that address) it is the transactional
    // opt-in of the payment confirmation — as the confirmed mobile is for the licence-active WhatsApp notice.
    const toContactEmail =
      input.templateId === 'payment_confirmed' &&
      order !== null &&
      !(channel === 'whatsapp' && this.whatsapp) &&
      !!(await repos.orderContacts.get(order.id))?.email;
    let decision = decideSend({
      kind: input.kind,
      templateId: input.templateId,
      body,
      thread,
      orderState: order?.state ?? null,
      orderPaid: order ? await isOrderPaid(repos, order) : false,
      hasMarketingConsent: await this.crm.hasConsent(lead.id, 'marketing'),
      hasTransactionalOptIn:
        toContactPhone || toContactEmail || (await this.crm.hasConsent(lead.id, 'transactional')),
      openMoneyOrLegalCase: openCases.some((c) => c.involvesMoneyOrLegal),
      declaresNewCondition: input.declaresNewCondition,
      now: clock.now(),
      replyWindowHours: this.ctx.rules.replyWindowHours,
      channelRules: this.channelRulesFor(channel, thread),
    });
    if (toContactPhone && decision.band === 'draft_for_approval')
      decision = { band: 'never', reasons: [...decision.reasons, 'contact_phone_notice_requires_auto'] };
    const msg: OutboxMessage = {
      id: ids.next('msg'),
      leadId: lead.id,
      threadId: thread?.id ?? null,
      channel,
      kind: input.kind,
      templateId: input.templateId,
      orderId: order?.id ?? null,
      body,
      band: decision.band,
      reasons: decision.reasons,
      status:
        decision.band === 'auto' ? 'approved' : decision.band === 'never' ? 'blocked' : 'pending_approval',
      createdBy: input.agentId,
      createdAt: clock.now(),
      decidedBy: decision.band === 'auto' ? 'system:send-policy' : null,
      decidedAt: decision.band === 'auto' ? clock.now() : null,
    };
    await repos.outbox.insert(msg);
    if (decision.band === 'draft_for_approval') {
      await createBoardTask(repos, this.ctx, {
        kind: 'draft_approval',
        reason: decision.reasons.join(','),
        leadId: lead.id,
        orderId: msg.orderId,
        refs: { messageId: msg.id },
        createdBy: input.agentId,
      });
    }
    if (decision.band === 'auto') {
      // The confirmed contact mobile replaces the handle for this delivery only (it is not stored on the message).
      const to = toContactPhone ? { ...lead, contactHandle: input.recipientPhone ?? null } : lead;
      const outcome = await this.deliver(msg, to, 'system:send-policy', input.purpose ?? null);
      msg.status = outcome.status;
      if (outcome.status === 'failed')
        return {
          messageId: msg.id,
          band: decision.band,
          reasons: decision.reasons,
          status: msg.status,
          failure: outcome.failure,
        };
    }
    return { messageId: msg.id, band: decision.band, reasons: decision.reasons, status: msg.status };
  }

  /** Channel constraints for the send policy; only channels with a real adapter have them. */
  private channelRulesFor(channel: OutboxMessage['channel'], thread: Thread | null) {
    return channel === 'whatsapp' && this.whatsapp ? this.whatsapp.channelRules(thread) : null;
  }

  /** Renewal reminder copy for a subscription (same rendering at creation and at delivery). */
  reminderCopy(sub: Subscription) {
    let plan = sub.productSku;
    try {
      plan = this.ctx.products.sku(sub.productType, sub.productSku).title;
    } catch {
      // unknown SKU: keep the code
    }
    return renewalReminderCopy({
      plan,
      seats: sub.seats,
      domain: sub.domain,
      expiresOn: formatBoliviaDate(sub.expiresAt),
      portalUrl: `${accountsOf(this.ctx).portalOrigin}/cuenta`,
    });
  }

  /**
   * Delivers an outbox message the policy (or the board) approved. Exposed for deterministic jobs that
   * build their own outbox items (renewal reminders); everything else goes through `send`.
   */
  async deliverApproved(msg: OutboxMessage, by: string): Promise<DeliveryOutcome> {
    const lead = await this.crm.requireLead(msg.leadId);
    return this.deliver(msg, lead, by);
  }

  /**
   * Renewal reminders: refused if the subscription was renewed, cancelled or already expired since the
   * reminder was created (stale), or if the contact was removed. E-mail goes to the customer contact
   * through the EmailSender port; WhatsApp uses the configured utility template.
   */
  private async deliverReminder(msg: OutboxMessage, lead: Lead, by: string): Promise<DeliveryOutcome> {
    const { repos, clock } = this.ctx;
    const failed = async (failure: string): Promise<DeliveryOutcome> => {
      await repos.outbox.decide(msg.id, 'failed', by, clock.now());
      return { status: 'failed', failure };
    };
    const sub = msg.subscriptionId ? await repos.subscriptions.get(msg.subscriptionId) : null;
    const reminder = sub
      ? (await repos.reminders.listForSubscription(sub.id)).find((r) => r.outboxId === msg.id)
      : undefined;
    if (
      !sub ||
      !reminder ||
      sub.status === 'cancelled' ||
      sub.expiresAt.getTime() !== reminder.cycleExpiresAt.getTime() ||
      clock.now().getTime() >= sub.expiresAt.getTime()
    )
      return failed('reminder_stale');
    const copy = this.reminderCopy(sub);
    if (msg.channel === 'email') {
      const contact = msg.contactId ? await repos.contacts.get(msg.contactId) : null;
      if (!contact || contact.removedAt || contact.kind !== 'email' || contact.customerId !== sub.customerId)
        return failed('contact_removed');
      const r = await accountsOf(this.ctx).email.send({
        to: contact.value,
        from: 'notices',
        tag: 'renewal_reminder',
        subject: copy.subject,
        text: msg.body,
      });
      if (!r.ok) return failed(r.reason);
    } else if (msg.channel === 'whatsapp') {
      if (!this.whatsapp) return failed('whatsapp_disabled');
      const thread = msg.threadId ? await repos.threads.get(msg.threadId) : null;
      const r = await this.whatsapp.deliver({
        msg,
        lead,
        thread,
        templateParams: copy.whatsappParams,
        purpose: 'renewal_reminder',
      });
      if (!r.ok) return failed(r.reason);
    } else return failed('channel_not_supported');
    await repos.outbox.decide(msg.id, 'sent', by, clock.now());
    return { status: 'sent' };
  }

  /**
   * Where an invoice e-mail goes: the billing identity's invoice e-mail (verified when recorded), else the order's
   * verified contact e-mail (the address proven by a code before the QR), else the customer's verified billing
   * contact, else its verified admin contact, else the lead's own e-mail handle (orders before 14 Dec 2026 only:
   * newer orders always have a verified contact e-mail).
   */
  async invoiceRecipient(orderId: string): Promise<string | null> {
    const { repos } = this.ctx;
    const b = await repos.billingIdentities.get(orderId);
    if (b?.invoiceEmail) return b.invoiceEmail;
    const order = await repos.orders.get(orderId);
    if (!order) return null;
    const contact = await repos.orderContacts.get(orderId);
    if (contact?.email && contact.emailVerifiedAt) return contact.email;
    const customer = await repos.customers.getByLead(order.leadId);
    if (customer && !customer.erasedAt) {
      const emails = (await repos.contacts.listForCustomer(customer.id)).filter(
        (c) => c.kind === 'email' && c.verifiedAt !== null,
      );
      const pick = emails.find((c) => c.role === 'billing') ?? emails.find((c) => c.role === 'admin');
      if (pick) return pick.value;
    }
    const lead = await repos.leads.get(order.leadId);
    return lead && !lead.erasedAt && lead.contactChannel === 'email' && lead.contactHandle
      ? lead.contactHandle
      : null;
  }

  /**
   * Invoice e-mails (the provider's PDF attached / void notice) through the EmailSender port. A delivery
   * e-mail is never sent twice (job.emailedAt); failures are retried by the invoicing worker.
   */
  private async deliverInvoiceEmail(msg: OutboxMessage, by: string): Promise<DeliveryOutcome> {
    const { repos, clock } = this.ctx;
    const delivery = msg.templateId === 'invoice_delivery';
    const job = msg.invoiceJobId ? await repos.invoiceJobs.get(msg.invoiceJobId) : null;
    const failed = async (failure: string): Promise<DeliveryOutcome> => {
      await repos.outbox.decide(msg.id, 'failed', by, clock.now());
      if (job && delivery) {
        const attempts = job.emailAttempts + 1;
        await repos.invoiceJobs.update(job.id, { emailAttempts: attempts, updatedAt: clock.now() });
        if (failure === 'no_invoice_email' || attempts >= 5) {
          const open = (await repos.boardTasks.listOpen()).some(
            (t) =>
              t.kind === 'invoice_due' &&
              t.refs.jobId === job.id &&
              t.reason.startsWith('invoice_delivery_failed'),
          );
          if (!open)
            await createBoardTask(repos, this.ctx, {
              kind: 'invoice_due',
              reason: `invoice_delivery_failed:${failure}`,
              orderId: job.orderId,
              leadId: msg.leadId,
              refs: { jobId: job.id, messageId: msg.id },
              createdBy: 'system:invoicing',
            });
        }
      }
      return { status: 'failed', failure };
    };
    if (!job || !job.pdfRef) return failed('invoice_job_missing');
    if (delivery && job.emailedAt) return failed('already_delivered');
    const to = await this.invoiceRecipient(job.orderId);
    if (!to) return failed('no_invoice_email');
    const brand = issuerDisplayName(invoicingOf(this.ctx).issuer);
    const numberPart = job.invoiceNumber ? ` N° ${job.invoiceNumber}` : '';
    const attachments: Array<{ filename: string; contentType: string; content: Buffer }> = [];
    if (delivery) {
      const pdf = await accountsOf(this.ctx).storage.get(job.pdfRef);
      if (!pdf || pdf.contentType !== 'application/pdf') return failed('document_unavailable');
      attachments.push({
        filename: `factura-${job.invoiceNumber ?? job.providerReference ?? job.id}.pdf`,
        contentType: 'application/pdf',
        content: pdf.body,
      });
    }
    const r = await accountsOf(this.ctx).email.send({
      to,
      from: 'notices',
      tag: delivery ? 'invoice' : 'invoice_void',
      subject: delivery
        ? `Tu factura de ${brand}${numberPart}`
        : `Anulación de tu factura de ${brand}${numberPart}`,
      text: msg.body,
      ...(attachments.length ? { attachments } : {}),
    });
    if (!r.ok) return failed(r.reason);
    await repos.outbox.decide(msg.id, 'sent', by, clock.now());
    if (delivery)
      await repos.invoiceJobs.update(job.id, {
        emailedAt: clock.now(),
        emailAttempts: job.emailAttempts + 1,
        updatedAt: clock.now(),
      });
    this.ctx.logger.info('invoice e-mail delivered', {
      jobId: job.id,
      messageId: msg.id,
      tag: delivery ? 'invoice' : 'invoice_void',
    });
    return { status: 'sent' };
  }

  private async deliver(
    msg: OutboxMessage,
    lead: Lead,
    by: string,
    purpose: string | null = null,
  ): Promise<DeliveryOutcome> {
    if (msg.templateId === 'renewal_reminder') return this.deliverReminder(msg, lead, by);
    if (msg.templateId === 'invoice_delivery' || msg.templateId === 'invoice_void_notice')
      return this.deliverInvoiceEmail(msg, by);
    if (msg.channel === 'whatsapp' && this.whatsapp) {
      const { repos } = this.ctx;
      const thread = msg.threadId ? await repos.threads.get(msg.threadId) : null;
      let templateParams: string[] | null = null;
      try {
        const order = msg.orderId ? await repos.orders.get(msg.orderId) : null;
        if (msg.templateId && order)
          templateParams = (
            await this.renderTemplate(msg.templateId as TransactionalTemplate | 'license_active', order, lead)
          ).params;
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        await repos.outbox.decide(msg.id, 'failed', by, this.ctx.clock.now());
        return { status: 'failed', failure: e.code };
      }
      const r = await this.whatsapp.deliver({ msg, lead, thread, templateParams, purpose });
      if (!r.ok) {
        await repos.outbox.decide(msg.id, 'failed', by, this.ctx.clock.now());
        return { status: 'failed', failure: r.reason };
      }
    } else {
      // No real outbound adapter for this channel (web chat/voice, or WhatsApp while it is off): an order notice
      // goes by e-mail; anything else fails. A log line is never counted as a delivery.
      const r = await this.deliverByEmail(msg, lead);
      if (!r.ok) {
        await this.ctx.repos.outbox.decide(msg.id, 'failed', by, this.ctx.clock.now());
        // Ids and reason only (never the address or the body).
        this.ctx.logger.warn('outbound message not delivered', {
          messageId: msg.id,
          channel: msg.channel,
          templateId: msg.templateId,
          reason: r.reason,
        });
        return { status: 'failed', failure: r.reason };
      }
    }
    await this.ctx.repos.outbox.decide(msg.id, 'sent', by, this.ctx.clock.now());
    if (msg.threadId) {
      await this.ctx.repos.interactions.insert({
        id: this.ctx.ids.next('int'),
        threadId: msg.threadId,
        leadId: msg.leadId,
        direction: 'outbound',
        summary: msg.templateId ? `template:${msg.templateId}` : 'outbound message',
        agentId: msg.createdBy,
        at: this.ctx.clock.now(),
      });
    }
    return { status: 'sent' };
  }

  /**
   * Delivery for channels without a real outbound adapter. The web chat cannot push a message once the
   * conversation is over (the widget only shows replies inside a live conversation), so:
   *  - a transactional template tied to an order (TRANSACTIONAL_TEMPLATES: quote summary, QR link, reminder,
   *    payment confirmation, purchase details) goes by e-mail to the order's confirmed contact e-mail
   *    (set_contact_details; for an e-mail lead, its own address) through the EmailSender port;
   *  - on the e-mail channel, any other approved message goes to the lead's address;
   *  - anything else fails with `channel_not_supported` (never "sent" after a log line).
   * `license_active` is excluded: the licence-active notice e-mails the customer itself (LicenseActiveNotifier),
   * so a WhatsApp licence notice that cannot go out never becomes a second e-mail.
   * Failure reasons: no_contact_email, email_not_configured, channel_not_supported, or the e-mail provider's code.
   */
  private async deliverByEmail(
    msg: OutboxMessage,
    lead: Lead,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const leadEmail =
      !lead.erasedAt && lead.contactChannel === 'email' && lead.contactHandle
        ? normalizeEmail(lead.contactHandle)
        : null;
    const orderNotice =
      msg.orderId !== null && (TRANSACTIONAL_TEMPLATES as readonly string[]).includes(msg.templateId ?? '');
    let to: string | null;
    if (orderNotice) to = (await this.ctx.repos.orderContacts.get(msg.orderId as string))?.email ?? leadEmail;
    else if (msg.channel === 'email') to = leadEmail;
    else return { ok: false, reason: 'channel_not_supported' };
    if (!to) return { ok: false, reason: 'no_contact_email' };
    const r = await accountsOf(this.ctx).email.send({
      to,
      from: 'notices',
      tag: orderNotice ? `order_${msg.templateId}` : 'message',
      subject: transactionalEmailSubject(msg.templateId, lead.locale),
      text: msg.body,
      // The same outbox message is delivered once even if a retry follows a lost answer.
      idempotencyKey: `outbox-${msg.id}`,
    });
    return r.ok ? { ok: true } : { ok: false, reason: r.reason.slice(0, 80) };
  }

  /**
   * Board-only (CLI with board credential): approves a pending draft. `never` rules are re-checked
   * against current state and cannot be overridden by approval.
   */
  async approveDraft(messageId: string, boardActor: string) {
    const { repos } = this.ctx;
    const msg = await repos.outbox.get(messageId);
    if (!msg) throw notFound('Message', messageId);
    if (msg.status !== 'pending_approval') throw new DomainError('conflict', `Message is ${msg.status}`);
    const lead = await this.crm.requireLead(msg.leadId);
    const thread = msg.threadId ? await repos.threads.get(msg.threadId) : null;
    const order = msg.orderId ? await repos.orders.get(msg.orderId) : null;
    const recheck = decideSend({
      kind: msg.kind,
      templateId: (msg.templateId as TransactionalTemplate | SystemTemplate | null) ?? null,
      body: msg.body,
      thread,
      orderState: order?.state ?? null,
      orderPaid: order ? await isOrderPaid(repos, order) : false,
      hasMarketingConsent: await this.crm.hasConsent(lead.id, 'marketing'),
      hasTransactionalOptIn: await this.crm.hasConsent(lead.id, 'transactional'),
      openMoneyOrLegalCase: false,
      declaresNewCondition: false,
      now: this.ctx.clock.now(),
      replyWindowHours: this.ctx.rules.replyWindowHours,
      channelRules: this.channelRulesFor(msg.channel, thread),
    });
    if (recheck.band === 'never') {
      await repos.outbox.decide(msg.id, 'rejected', boardActor, this.ctx.clock.now());
      throw new DomainError('send_blocked', `Message can never be sent: ${recheck.reasons.join(',')}`);
    }
    await repos.outbox.decide(msg.id, 'approved', boardActor, this.ctx.clock.now());
    const outcome = await this.deliver(msg, lead, boardActor);
    return { messageId: msg.id, ...outcome };
  }

  async rejectDraft(messageId: string, boardActor: string) {
    const msg = await this.ctx.repos.outbox.get(messageId);
    if (!msg) throw notFound('Message', messageId);
    if (msg.status !== 'pending_approval') throw new DomainError('conflict', `Message is ${msg.status}`);
    await this.ctx.repos.outbox.decide(msg.id, 'rejected', boardActor, this.ctx.clock.now());
    return { messageId: msg.id, status: 'rejected' as const };
  }
}
