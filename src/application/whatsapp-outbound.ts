import type { Lead, OutboxMessage, Thread, WhatsAppMessageRecord } from '../domain/model.js';
import type { TransactionalTemplate } from '../domain/send-policy.js';
import { isServiceWindowOpen, usageMonth, type WhatsAppTemplateCategory } from '../domain/whatsapp.js';
import type {
  WhatsAppClient,
  WhatsAppTemplateStatusReader,
  WhatsAppWebhookVerifier,
} from '../ports/whatsapp.js';
import { accountsOf, type AppContext, createBoardTask } from './context.js';

export interface WhatsAppSettings {
  phoneNumberId: string;
  templateLanguage: string;
  /** Free service (free-form) messages per calendar month (UTC) and the warning threshold. */
  freeServiceMonthly: number;
  freeServiceWarnAt: number;
  /**
   * WhatsApp name of the licence-active utility template (`LICENSE_ACTIVE_WA_TEMPLATE`); null/absent = the
   * notice is never sent over WhatsApp.
   */
  licenseActiveTemplate?: string | null;
}

/** Everything the WhatsApp channel needs; null in AppContext when the channel is disabled. */
export interface WhatsAppChannel {
  client: WhatsAppClient;
  verifier: WhatsAppWebhookVerifier;
  settings: WhatsAppSettings;
  /** Template status in WhatsApp Manager (approval gate of code-sent templates); absent = never approved. */
  templateStatus?: WhatsAppTemplateStatusReader | null;
}

/**
 * Transactional templates → WhatsApp templates. Register each one in WhatsApp Manager with this name,
 * category UTILITY and the body parameters documented in docs/whatsapp.md. There are no marketing
 * templates; the adapter refuses any non-utility category.
 */
export const WHATSAPP_TEMPLATES: Readonly<
  Record<TransactionalTemplate, { name: string; category: WhatsAppTemplateCategory }>
> = {
  quote_summary: { name: 'quote_summary', category: 'utility' },
  charge_qr_link: { name: 'charge_qr_link', category: 'utility' },
  quote_reminder: { name: 'quote_reminder', category: 'utility' },
  payment_confirmed: { name: 'payment_confirmed', category: 'utility' },
  purchase_details: { name: 'purchase_details', category: 'utility' },
};

export type WhatsAppDeliveryResult =
  | { ok: true; recordId: string }
  | { ok: false; recordId: string | null; reason: string; errorCode: number | null };

export const WHATSAPP_PURPOSE_UNSUPPORTED_NOTICE = 'unsupported_type_notice';

/**
 * Delivery over the WhatsApp Cloud API, called by MessagingService AFTER the send policy approved a
 * message. Enforces the channel rules again at delivery time (a draft approved hours later may find
 * the window closed), records the delivery and counts service messages.
 */
export class WhatsAppOutbound {
  constructor(
    private readonly ctx: AppContext,
    private readonly wa: WhatsAppChannel,
  ) {}

  /** Channel constraints for the send policy. */
  channelRules(thread: Thread | null): { freeTextWindowOpen: boolean; marketingAllowed: boolean } {
    return {
      freeTextWindowOpen:
        thread?.channel === 'whatsapp' && isServiceWindowOpen(thread.lastInboundAt, this.ctx.clock.now()),
      marketingAllowed: false,
    };
  }

  /** Templates of deterministic jobs; their WhatsApp name is configuration (unset = not configured). */
  private systemTemplate(templateId: string): { name: string; category: WhatsAppTemplateCategory } | null {
    const name =
      templateId === 'renewal_reminder'
        ? accountsOf(this.ctx).reminders.whatsappTemplate
        : templateId === 'license_active'
          ? (this.wa.settings.licenseActiveTemplate ?? null)
          : null;
    return name ? { name, category: 'utility' } : null;
  }

  /**
   * Approval gate of the licence-active template: configured AND reported by WhatsApp Manager as APPROVED in
   * category UTILITY for the configured language. Fail closed: unset, unknown, unreadable (any error) or
   * another category → not approved (reason code logged, nothing else).
   */
  async licenseActiveTemplateApproved(): Promise<{ approved: true } | { approved: false; reason: string }> {
    const name = this.wa.settings.licenseActiveTemplate;
    if (!name) return { approved: false, reason: 'template_not_configured' };
    const reader = this.wa.templateStatus;
    let reason: string;
    if (!reader) reason = 'template_status_unavailable';
    else {
      const r = await reader.lookup(name, this.wa.settings.templateLanguage).catch(() => null);
      if (!r || !r.ok) reason = 'template_status_unavailable';
      else if (!r.template) reason = 'template_not_found';
      else if (r.template.status.toUpperCase() !== 'APPROVED') reason = 'template_not_approved';
      else if (r.template.category.toUpperCase() !== 'UTILITY') reason = 'template_category_not_utility';
      else return { approved: true };
    }
    this.ctx.logger.warn('licence-active whatsapp template not usable', { errorCode: reason });
    return { approved: false, reason };
  }

  async deliver(input: {
    msg: OutboxMessage;
    lead: Lead;
    thread: Thread | null;
    templateParams: string[] | null;
    purpose: string | null;
  }): Promise<WhatsAppDeliveryResult> {
    const { msg, lead, thread } = input;
    const { repos, clock, ids, logger } = this.ctx;
    if (!lead.contactHandle)
      return { ok: false, recordId: null, reason: 'no_contact_handle', errorCode: null };
    const tpl = msg.templateId
      ? (WHATSAPP_TEMPLATES[msg.templateId as TransactionalTemplate] ?? this.systemTemplate(msg.templateId))
      : null;
    if (msg.templateId && (!tpl || !input.templateParams))
      return { ok: false, recordId: null, reason: 'template_not_configured', errorCode: null };
    if (msg.templateId === 'license_active') {
      // Re-checked at delivery (a board-approved draft may come later): never send an unapproved template.
      const gate = await this.licenseActiveTemplateApproved();
      if (!gate.approved) return { ok: false, recordId: null, reason: gate.reason, errorCode: null };
    }
    if (!tpl && !this.channelRules(thread).freeTextWindowOpen) {
      // No API call: Meta would reject it (131047) and it must not be sent anyway.
      return { ok: false, recordId: null, reason: 'service_window_closed', errorCode: null };
    }
    const at = clock.now();
    const r = tpl
      ? await this.wa.client.sendTemplate(lead.contactHandle, {
          name: tpl.name,
          language: this.wa.settings.templateLanguage,
          category: tpl.category,
          bodyParams: input.templateParams ?? [],
        })
      : await this.wa.client.sendText(lead.contactHandle, msg.body);
    const rec: WhatsAppMessageRecord = {
      id: ids.next('wam'),
      wamid: r.ok ? r.wamid : null,
      direction: 'outbound',
      leadId: lead.id,
      threadId: thread?.id ?? msg.threadId,
      outboxId: msg.id,
      msgType: tpl ? 'template' : 'text',
      templateName: tpl?.name ?? null,
      purpose: input.purpose,
      status: r.ok ? 'accepted' : 'failed',
      statusAt: at,
      errorCode: r.ok ? null : r.errorCode,
      errorTitle: null,
      pricingCategory: null,
      billable: null,
      at,
      createdAt: at,
    };
    await repos.whatsappMessages.insert(rec);
    if (!r.ok) {
      logger.warn('whatsapp delivery failed', {
        messageId: msg.id,
        reason: r.reason,
        errorCode: r.errorCode,
      });
      return { ok: false, recordId: rec.id, reason: r.reason, errorCode: r.errorCode };
    }
    await this.count(tpl ? 'template' : 'service', at);
    return { ok: true, recordId: rec.id };
  }

  private async count(kind: 'service' | 'template', at: Date) {
    const { repos, logger } = this.ctx;
    const month = usageMonth(at);
    const u = await repos.whatsappUsage.increment(month, kind);
    if (kind !== 'service') return;
    const { freeServiceMonthly, freeServiceWarnAt } = this.wa.settings;
    const alert = async (flag: 'warned' | 'exceeded', threshold: number) => {
      if (u.serviceSent < threshold || !(await repos.whatsappUsage.flag(month, flag, at))) return;
      const reason =
        flag === 'warned' ? 'whatsapp_free_service_warn_threshold' : 'whatsapp_free_service_monthly_exceeded';
      logger.warn('whatsapp service message threshold reached', {
        month,
        count: u.serviceSent,
        threshold,
        monthlyFree: freeServiceMonthly,
      });
      await createBoardTask(repos, this.ctx, {
        kind: 'channel_alert',
        reason,
        refs: {
          month,
          serviceSent: String(u.serviceSent),
          threshold: String(threshold),
          monthlyFree: String(freeServiceMonthly),
        },
        createdBy: 'system:whatsapp',
      });
    };
    await alert('warned', freeServiceWarnAt);
    await alert('exceeded', freeServiceMonthly);
  }

  async usage(month: string) {
    const u = await this.ctx.repos.whatsappUsage.get(month);
    return {
      month,
      serviceSent: u?.serviceSent ?? 0,
      templateSent: u?.templateSent ?? 0,
      freeServiceMonthly: this.wa.settings.freeServiceMonthly,
      warnAt: this.wa.settings.freeServiceWarnAt,
      warnedAt: u?.warnedAt?.toISOString() ?? null,
      exceededAt: u?.exceededAt?.toISOString() ?? null,
    };
  }
}
