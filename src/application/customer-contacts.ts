import { normalizeEmail } from '../domain/accounts.js';
import type { Order } from '../domain/model.js';
import type { Repos } from '../ports/repositories.js';

/**
 * The customer's e-mail on file for order notices (licence active, activation delay): account contacts
 * (verified first), the admin e-mail confirmed for provisioning, the lead's e-mail handle. PII — never logged.
 */
export async function customerNoticeEmail(repos: Repos, order: Order): Promise<string | null> {
  const customer = await repos.customers.getByLead(order.leadId);
  if (customer && !customer.erasedAt) {
    const emails = (await repos.contacts.listForCustomer(customer.id)).filter(
      (c) => c.kind === 'email' && !c.removedAt,
    );
    const best = emails.find((c) => c.verifiedAt) ?? emails[0];
    if (best) return best.value;
  }
  const confirmed = order.confirmation?.values.adminEmail;
  const fromConfirmation = typeof confirmed === 'string' ? normalizeEmail(confirmed) : null;
  if (fromConfirmation) return fromConfirmation;
  const lead = await repos.leads.get(order.leadId);
  if (lead && !lead.erasedAt && lead.contactChannel === 'email' && lead.contactHandle)
    return normalizeEmail(lead.contactHandle);
  return null;
}
