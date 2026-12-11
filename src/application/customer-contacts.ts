import { normalizeEmail } from '../domain/accounts.js';
import type { Order } from '../domain/model.js';
import { emailOnDomain } from '../domain/order-contact.js';
import type { Repos } from '../ports/repositories.js';

/**
 * The customer's e-mail for order notices (licence active, activation delay), in this order: the contact e-mail
 * the customer confirmed for this order (set_contact_details), a verified account e-mail, another account e-mail,
 * the lead's e-mail handle — and only as a last resort an address on the order's NEW domain (e.g. the admin
 * e-mail confirmed for provisioning), a mailbox that usually does not exist until the customer creates it after
 * the purchase. PII — never logged.
 */
export async function customerNoticeEmail(
  repos: Repos,
  order: Order,
  /** false: never an address on the order's new domain (e.g. a notice that can arrive before activation). */
  opts: { allowNewDomain: boolean } = { allowNewDomain: true },
): Promise<string | null> {
  const contact = await repos.orderContacts.get(order.id);
  if (contact?.email) return contact.email;
  const newDomain =
    order.operation === 'new' && typeof order.facts.domain === 'string' ? order.facts.domain : null;
  const onNewDomain = (e: string) => newDomain !== null && emailOnDomain(e, newDomain);
  let lastResort: string | null = null;
  const customer = await repos.customers.getByLead(order.leadId);
  if (customer && !customer.erasedAt) {
    const emails = (await repos.contacts.listForCustomer(customer.id)).filter(
      (c) => c.kind === 'email' && !c.removedAt,
    );
    const usable = emails.filter((c) => !onNewDomain(c.value));
    const best = usable.find((c) => c.verifiedAt) ?? usable[0];
    if (best) return best.value;
    lastResort = emails.find((c) => c.verifiedAt)?.value ?? emails[0]?.value ?? null;
  }
  const lead = await repos.leads.get(order.leadId);
  if (lead && !lead.erasedAt && lead.contactChannel === 'email' && lead.contactHandle) {
    const e = normalizeEmail(lead.contactHandle);
    if (e && !onNewDomain(e)) return e;
    lastResort ??= e;
  }
  // The admin mailbox on the NEW domain usually does not exist yet when the licence becomes active (the customer
  // creates it afterwards): a send there bounces, and bounces hurt the sender reputation of every notice. Hence
  // last resort only, when no other e-mail of the customer exists.
  const confirmed = order.confirmation?.values.adminEmail;
  const fromConfirmation = typeof confirmed === 'string' ? normalizeEmail(confirmed) : null;
  if (!opts.allowNewDomain) return null;
  return lastResort ?? fromConfirmation;
}
