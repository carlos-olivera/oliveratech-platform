import { workspaceSetupDone } from '../domain/workspace-setup.js';
import type { LicenseActiveWhatsAppHook, LicenseActiveWhatsAppOutcome } from '../ports/reseller-provider.js';
import type { AppContext } from './context.js';
import type { MessagingService } from './messaging-service.js';
import { whatsappNumberOf } from './order-contact-service.js';
import type { WhatsAppOutbound } from './whatsapp-outbound.js';

const ACTOR = 'system:order-notices';

/**
 * WhatsApp licence-active notice: the utility template `LICENSE_ACTIVE_WA_TEMPLATE` (Meta name e.g.
 * `service_activated`; {{1}} name, {{2}} domain, {{3}} plan, {{4}} users) sent through the normal path —
 * MessagingService → send policy (`license_active` is `never` unless the order is `active`; `auto` only in a
 * customer-initiated thread or with transactional opt-in, otherwise a board draft) → outbox →
 * WhatsAppOutbound (which re-checks the approval). No direct Graph call.
 *
 * Recipient: the contact mobile the customer confirmed for the order (set_contact_details) when present, else the
 * lead's WhatsApp number (existing behaviour).
 *
 * No-op (`skipped`) while the channel is off, the order's Google Workspace setup is not finished
 * (workspaceSetupDone: admin pending/failed or DNS steps pending), there is no contact mobile nor WhatsApp
 * handle, or the template is unset / not APPROVED in category UTILITY at Meta (fail closed on any error).
 */
export class WhatsAppLicenseActiveHook implements LicenseActiveWhatsAppHook {
  constructor(
    private readonly ctx: AppContext,
    private readonly messaging: MessagingService,
    private readonly outbound: WhatsAppOutbound | null,
  ) {}

  async notifyLicenseActive(orderId: string): Promise<LicenseActiveWhatsAppOutcome> {
    const skipped = (reason: string): LicenseActiveWhatsAppOutcome => ({ status: 'skipped', reason });
    if (!this.outbound || !this.ctx.whatsapp) return skipped('whatsapp_channel_disabled');
    if (!this.ctx.whatsapp.settings.licenseActiveTemplate) return skipped('template_not_configured');
    const { repos } = this.ctx;
    const order = await repos.orders.get(orderId);
    if (!order || order.state !== 'active') return skipped('order_not_active');
    // Workspace account created but its DNS steps pending (or not created yet): not «ya está activo».
    if (!workspaceSetupDone(await repos.workspaceSetups.get(order.id)))
      return skipped('workspace_setup_pending');
    const lead = await repos.leads.get(order.leadId);
    if (!lead || lead.erasedAt) return skipped('no_whatsapp_contact');
    // The mobile the customer confirmed for this purchase's notices wins over the lead's WhatsApp number.
    const contactPhone = (await repos.orderContacts.get(order.id))?.phone ?? null;
    const leadNumber = whatsappNumberOf(lead);
    const toContact = contactPhone !== null && contactPhone !== leadNumber;
    if (!toContact && !leadNumber) return skipped('no_whatsapp_contact');
    const gate = await this.outbound.licenseActiveTemplateApproved();
    if (!gate.approved) return skipped(gate.reason);
    const thread = toContact
      ? undefined
      : (await repos.threads.listForLead(lead.id))
          .filter((t) => t.channel === 'whatsapp')
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    const r = await this.messaging.send({
      leadId: lead.id,
      threadId: thread?.id ?? null,
      kind: 'transactional',
      templateId: 'license_active',
      orderId: order.id,
      body: null,
      declaresNewCondition: false,
      agentId: ACTOR,
      purpose: 'license_active',
      ...(toContact ? { recipientPhone: contactPhone } : {}),
    });
    if (r.status === 'sent') return { status: 'sent', reason: null };
    if (r.band === 'draft_for_approval') return { status: 'draft', reason: r.reasons.join(',') };
    if (r.band === 'never') return { status: 'blocked', reason: r.reasons.join(',') };
    return { status: 'failed', reason: r.failure ?? 'delivery_failed' };
  }
}
