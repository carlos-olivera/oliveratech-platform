import {
  type Customer,
  type CustomerContact,
  daysLeft,
  type Invoice,
  maskEmail,
  maskPhone,
  type Subscription,
} from '../domain/accounts.js';
import { DomainError } from '../domain/errors.js';
import type { Repos } from '../ports/repositories.js';

/**
 * Read models of a customer's account shared by the portal, the customer-scoped MCP tools and the
 * customer-scoped handoff. Figures (amounts) never appear here: quotes and charges are presented by
 * their own services.
 */

export function presentSubscription(s: Subscription, now: Date) {
  return {
    subscription_id: s.id,
    domain: s.domain,
    product_type: s.productType,
    sku: s.productSku,
    seats: s.seats,
    term_months: s.termMonths,
    starts_at: s.startsAt.toISOString(),
    expires_at: s.expiresAt.toISOString(),
    days_left: daysLeft(s.expiresAt, now),
    auto_renew: false as const,
    status: s.status,
  };
}

export function presentInvoice(i: Invoice) {
  return {
    document_id: i.id,
    kind: i.kind,
    issued_on: i.issuedOn,
    siat_number: i.siatNumber,
    available: i.kind === 'receipt' || i.pdfRef !== null,
  };
}

/** Contacts for agents: kind, role, verified flag and a masked value (never the full address). */
export function presentContactMasked(c: CustomerContact) {
  return {
    contact_id: c.id,
    kind: c.kind,
    role: c.role,
    verified: c.verifiedAt !== null,
    value_masked: c.kind === 'email' ? maskEmail(c.value) : maskPhone(c.value),
  };
}

/** A usable customer: exists, not erased, not closed. */
export async function requireUsableCustomer(repos: Repos, customerId: string): Promise<Customer> {
  const c = await repos.customers.get(customerId);
  if (!c || c.erasedAt || c.status === 'closed') throw new DomainError('not_found', 'Customer not found');
  return c;
}

/** Minimal customer context for the web agent (customer-scoped handoff and get_customer_account). */
export async function customerAgentContext(repos: Repos, customer: Customer, now: Date) {
  const subs = await repos.subscriptions.listForCustomer(customer.id);
  const cases = await repos.cases.listOpenForLead(customer.leadId);
  return {
    customer_id: customer.id,
    legal_name: customer.legalName,
    primary_domain: customer.primaryDomain,
    status: customer.status,
    subscriptions: subs.filter((s) => s.status !== 'cancelled').map((s) => presentSubscription(s, now)),
    open_cases: cases.map((c) => ({ case_id: c.id, category: c.category, status: c.status })),
  };
}
