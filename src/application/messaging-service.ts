import { DomainError, notFound } from '../domain/errors.js';
import type { Lead, Order, OutboundKind, OutboxMessage, Thread } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import { decideSend, type SendDecision, type TransactionalTemplate } from '../domain/send-policy.js';
import { presentCharge } from './charge-service.js';
import { type AppContext, createBoardTask } from './context.js';
import type { CrmService } from './crm-service.js';
import { isOrderPaid } from './orders.js';

export interface SendMessageInput {
  leadId: string;
  threadId: string | null;
  kind: OutboundKind;
  templateId: TransactionalTemplate | null;
  orderId: string | null;
  /** Free text (replies, marketing drafts). Ignored for templates: code renders their body. */
  body: string | null;
  declaresNewCondition: boolean;
  agentId: string;
}

/**
 * Every outbound message goes through the send policy. Templates are rendered by code from data
 * written by code (quote, charge QR links as returned by the provider, order state).
 */
export class MessagingService {
  constructor(
    private readonly ctx: AppContext,
    private readonly crm: CrmService,
  ) {}

  private async renderTemplate(templateId: TransactionalTemplate, order: Order, lead: Lead): Promise<string> {
    const { repos } = this.ctx;
    const quote = order.currentQuoteId ? await repos.quotes.get(order.currentQuoteId) : null;
    const charge = quote ? await repos.charges.getByQuote(quote.id) : null;
    const es = lead.locale.startsWith('es');
    switch (templateId) {
      case 'quote_summary': {
        if (!quote) throw new DomainError('invalid_input', 'Order has no quote');
        const policies = quote.policyRefs.map((p) => `${p.docId} v${p.version}`).join(', ');
        return es
          ? `Cotización ${quote.id}: ${order.productType}/${order.sku} × ${quote.quantity}${quote.termMonths ? ` (${quote.termMonths} meses)` : ''}. Total: ${formatMoney(quote)}. Válida hasta ${quote.validUntil.toISOString()}. Condiciones aplicables: ${policies}.`
          : `Quote ${quote.id}: ${order.productType}/${order.sku} × ${quote.quantity}${quote.termMonths ? ` (${quote.termMonths} months)` : ''}. Total: ${formatMoney(quote)}. Valid until ${quote.validUntil.toISOString()}. Applicable conditions: ${policies}.`;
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
        return es
          ? `Para pagar ${c.display}, abre tu QR: ${link} (referencia ${c.provider_reference}, vence ${c.expires_at}).`
          : `To pay ${c.display}, open your QR: ${link} (reference ${c.provider_reference}, expires ${c.expires_at}).`;
      }
      case 'quote_reminder': {
        if (!quote) throw new DomainError('invalid_input', 'Order has no quote');
        return es
          ? `Recordatorio: tu cotización ${quote.id} vence el ${quote.validUntil.toISOString()}.`
          : `Reminder: your quote ${quote.id} expires on ${quote.validUntil.toISOString()}.`;
      }
      case 'payment_confirmed':
        return es
          ? `Pago confirmado para tu pedido ${order.id}. Te avisaremos cuando el servicio esté listo.`
          : `Payment confirmed for your order ${order.id}. We will let you know when the service is ready.`;
      case 'purchase_details':
        return es
          ? `Detalle de tu pedido ${order.id}: ${order.productType}/${order.sku} × ${order.quantity}. Estado: ${order.state}.`
          : `Your order ${order.id}: ${order.productType}/${order.sku} × ${order.quantity}. Status: ${order.state}.`;
    }
  }

  async send(input: SendMessageInput): Promise<{
    messageId: string;
    band: SendDecision['band'];
    reasons: string[];
    status: OutboxMessage['status'];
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
        ? await this.renderTemplate(input.templateId, order, lead)
        : (input.body ?? '').trim();
    if (!body) throw new DomainError('invalid_input', 'Message body is empty');

    const openCases = await repos.cases.listOpenForLead(lead.id);
    const decision = decideSend({
      kind: input.kind,
      templateId: input.templateId,
      body,
      thread,
      orderState: order?.state ?? null,
      orderPaid: order ? await isOrderPaid(repos, order) : false,
      hasMarketingConsent: await this.crm.hasConsent(lead.id, 'marketing'),
      hasTransactionalOptIn: await this.crm.hasConsent(lead.id, 'transactional'),
      openMoneyOrLegalCase: openCases.some((c) => c.involvesMoneyOrLegal),
      declaresNewCondition: input.declaresNewCondition,
      now: clock.now(),
      replyWindowHours: this.ctx.rules.replyWindowHours,
    });
    const msg: OutboxMessage = {
      id: ids.next('msg'),
      leadId: lead.id,
      threadId: thread?.id ?? null,
      channel: thread?.channel ?? lead.contactChannel,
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
      await this.deliver(msg, lead, 'system:send-policy');
      msg.status = 'sent';
    }
    return { messageId: msg.id, band: decision.band, reasons: decision.reasons, status: msg.status };
  }

  private async deliver(msg: OutboxMessage, lead: Lead, by: string) {
    await this.ctx.channels.deliver({
      channel: msg.channel,
      to: lead.contactHandle ?? lead.id,
      body: msg.body,
      messageId: msg.id,
    });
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
      templateId: (msg.templateId as TransactionalTemplate | null) ?? null,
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
    });
    if (recheck.band === 'never') {
      await repos.outbox.decide(msg.id, 'rejected', boardActor, this.ctx.clock.now());
      throw new DomainError('send_blocked', `Message can never be sent: ${recheck.reasons.join(',')}`);
    }
    await repos.outbox.decide(msg.id, 'approved', boardActor, this.ctx.clock.now());
    await this.deliver(msg, lead, boardActor);
    return { messageId: msg.id, status: 'sent' as const };
  }

  async rejectDraft(messageId: string, boardActor: string) {
    const msg = await this.ctx.repos.outbox.get(messageId);
    if (!msg) throw notFound('Message', messageId);
    if (msg.status !== 'pending_approval') throw new DomainError('conflict', `Message is ${msg.status}`);
    await this.ctx.repos.outbox.decide(msg.id, 'rejected', boardActor, this.ctx.clock.now());
    return { messageId: msg.id, status: 'rejected' as const };
  }
}
