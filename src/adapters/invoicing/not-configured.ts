import type { InvoicingHealth, InvoicingProvider, SubmitResult } from '../../ports/invoicing.js';

/**
 * No invoicing provider (INVOICING_PROVIDER=none or INVOICING_ENABLED=false): fail closed. The payment
 * worker keeps today's behaviour (an `invoice_due` task for a human) and never creates invoice jobs.
 */
export class NotConfiguredInvoicingProvider implements InvoicingProvider {
  readonly name = 'none';
  readonly configured = false;
  async submit(): Promise<SubmitResult> {
    return { status: 'rejected', reasonCode: 'invoicing_not_configured' };
  }
  async requestVoid(): Promise<SubmitResult> {
    return { status: 'rejected', reasonCode: 'invoicing_not_configured' };
  }
  async health(): Promise<InvoicingHealth> {
    return { ok: false, detail: 'not_configured' };
  }
}
