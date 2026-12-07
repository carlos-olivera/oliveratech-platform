import {
  InvoicingPermanentError,
  type InvoicingHealth,
  type InvoicingProvider,
  type IssueResult,
  type StatusResult,
  type VoidResult,
} from '../../ports/invoicing.js';

/**
 * No invoicing provider (INVOICING_PROVIDER=none or INVOICING_ENABLED=false): fail closed. The payment
 * worker keeps today's behaviour (an `invoice_due` task for a human) and never creates invoice jobs.
 */
export class NotConfiguredInvoicingProvider implements InvoicingProvider {
  readonly name = 'none';
  readonly configured = false;
  async issue(): Promise<IssueResult> {
    throw new InvoicingPermanentError('invoicing_not_configured');
  }
  async getStatus(): Promise<StatusResult> {
    throw new InvoicingPermanentError('invoicing_not_configured');
  }
  async void(): Promise<VoidResult> {
    throw new InvoicingPermanentError('invoicing_not_configured');
  }
  async health(): Promise<InvoicingHealth> {
    return { ok: false, detail: 'not_configured' };
  }
}
