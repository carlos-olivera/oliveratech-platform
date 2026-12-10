import type { LicenseActiveWhatsAppHook } from '../../ports/reseller-provider.js';

/**
 * TODO(whatsapp-license-active-template): WhatsApp "licence active" notice after a released activation.
 * Outside the 24 h service window it needs an approved Meta utility template (none exists yet), so this
 * no-op is the default; the customer is notified by e-mail meanwhile.
 */
export class NoopLicenseActiveWhatsAppHook implements LicenseActiveWhatsAppHook {
  async notifyLicenseActive(): Promise<void> {}
}
