import type { InvoiceEnqueuer, LicenseActiveWhatsAppHook } from '../../ports/reseller-provider.js';

/**
 * Default invoice hook: does nothing. The `invoice_due` board task (written in the payment transaction)
 * stays the operative path until the invoicing integration provides a real `InvoiceEnqueuer`
 * (see docs/reseller-provider-balance.md, "Invoicing hook").
 */
export class NoopInvoiceEnqueuer implements InvoiceEnqueuer {
  async enqueueInvoice(): Promise<void> {}
}

/** Test double: records the order ids it was called with. */
export class RecordingInvoiceEnqueuer implements InvoiceEnqueuer {
  readonly orderIds: string[] = [];
  fail = false;
  async enqueueInvoice(orderId: string): Promise<void> {
    this.orderIds.push(orderId);
    if (this.fail) throw new Error('fake invoice enqueue failure');
  }
}

/**
 * TODO(whatsapp-license-active-template): WhatsApp "licence active" notice after a released activation.
 * Outside the 24 h service window it needs an approved Meta utility template (none exists yet), so this
 * no-op is the default; the customer is notified by e-mail meanwhile.
 */
export class NoopLicenseActiveWhatsAppHook implements LicenseActiveWhatsAppHook {
  async notifyLicenseActive(): Promise<void> {}
}
