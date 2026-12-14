import type { Logger } from '../../observability/logger.js';
import type { PhoneCodeSender, PhoneCodeSendResult } from '../../ports/contact-verification.js';
import type { WhatsAppClient, WhatsAppTemplateStatusReader } from '../../ports/whatsapp.js';

/**
 * Mobile verification codes by WhatsApp (contact verification of a mobile typed in the web chat). A number that
 * never wrote to us can only receive a template, and a one-time code needs an AUTHENTICATION template approved in
 * WhatsApp Manager (WHATSAPP_CONTACT_CODE_TEMPLATE). Every send first checks that the template is APPROVED with
 * category AUTHENTICATION (status reader, cached); anything else → not sent. Never logs the number or the code.
 */
export class WhatsAppPhoneCodeSender implements PhoneCodeSender {
  readonly configured = true;

  constructor(
    private readonly opts: {
      client: WhatsAppClient;
      templateName: string;
      language: string;
      templateStatus: WhatsAppTemplateStatusReader | null;
      logger?: Logger;
    },
  ) {}

  async send(to: string, code: string): Promise<PhoneCodeSendResult> {
    const { client, templateName, language, templateStatus, logger } = this.opts;
    if (!templateStatus) return { ok: false, reason: 'not_approved' };
    const look = await templateStatus.lookup(templateName, language);
    if (!look.ok) return { ok: false, reason: 'unavailable' };
    const t = look.template;
    if (!t || t.status.toUpperCase() !== 'APPROVED' || t.category.toUpperCase() !== 'AUTHENTICATION') {
      logger?.warn('whatsapp contact code template not approved', {
        status: t?.status ?? 'missing',
        category: t?.category ?? null,
      });
      return { ok: false, reason: 'not_approved' };
    }
    const r = await client.sendAuthenticationCode(to, { name: templateName, language, code });
    if (r.ok) return { ok: true };
    logger?.warn('whatsapp contact code not sent', { reason: r.reason, errorCode: r.errorCode });
    return { ok: false, reason: r.retriable ? 'unavailable' : 'rejected' };
  }
}
