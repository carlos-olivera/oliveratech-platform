import { normalizeEmail } from '../domain/accounts.js';
import { workspaceAdminDataRequestEs } from '../domain/customer-copy.js';
import { DomainError } from '../domain/errors.js';
import type { Order } from '../domain/model.js';
import {
  type AdminDataProblem,
  buildWorkspaceAdminData,
  emailOnDomain,
  type WorkspaceAdminData,
} from '../domain/workspace-setup.js';
import type { Repos } from '../ports/repositories.js';
import type { AppContext } from './context.js';

/**
 * Admin data of a NEW Workspace order for the reseller provider's admin-add call (OT_RC_ADMIN_SETUP_ENABLED):
 * collected before payment and checked by issue_charge, sent right after the reseller provider order.
 * PII — never logged; only problem codes leave this module.
 */

/** True when the order gets the automatic admin setup (flag on, gated product, new order). */
export function workspaceAdminSetupApplies(ctx: AppContext, order: Order): boolean {
  return !!ctx.rc?.adminSetup && order.productType === ctx.rc.productType && order.operation === 'new';
}

/**
 * The order's contact e-mail candidates, in order of preference: the contact e-mail confirmed in the
 * order's contact step (set_contact_details, `order_contacts`), the customer's account contacts (verified
 * first), the lead's e-mail handle, the invoice delivery e-mail. PII — never logged.
 */
async function contactEmailCandidates(repos: Repos, order: Order): Promise<string[]> {
  const out: string[] = [];
  const stored = await repos.orderContacts.get(order.id);
  if (stored?.email) out.push(stored.email);
  const customer = await repos.customers.getByLead(order.leadId);
  if (customer && !customer.erasedAt) {
    const emails = (await repos.contacts.listForCustomer(customer.id)).filter(
      (c) => c.kind === 'email' && !c.removedAt,
    );
    out.push(...emails.filter((c) => c.verifiedAt).map((c) => c.value));
    out.push(...emails.filter((c) => !c.verifiedAt).map((c) => c.value));
  }
  const lead = await repos.leads.get(order.leadId);
  if (lead && !lead.erasedAt && lead.contactChannel === 'email' && lead.contactHandle)
    out.push(lead.contactHandle);
  const billing = await repos.billingIdentities.get(order.id);
  if (billing?.invoiceEmail) out.push(billing.invoiceEmail);
  return [...new Set(out.map((e) => normalizeEmail(e)).filter((e): e is string => !!e))];
}

/**
 * The contact e-mail used as the admin's alternate address (and to send the setup e-mails): the first
 * candidate OUTSIDE the customer's domain; when every candidate is on the domain, the first one (so the
 * check reports `invalid:contactEmail_on_domain`); null when there is none.
 */
export async function workspaceContactEmail(
  repos: Repos,
  order: Order,
  domain: string,
): Promise<string | null> {
  const all = await contactEmailCandidates(repos, order);
  return all.find((e) => !emailOnDomain(e, domain)) ?? all[0] ?? null;
}

export const orderDomain = (order: Order): string | null =>
  typeof order.facts.domain === 'string' ? order.facts.domain : null;

/** Everything the admin-add call needs, or the problems (codes only). */
export async function resolveWorkspaceAdminData(
  repos: Repos,
  order: Order,
): Promise<{ ok: true; data: WorkspaceAdminData } | { ok: false; problems: AdminDataProblem[] }> {
  const domain = orderDomain(order) ?? '';
  const billing = await repos.billingIdentities.get(order.id);
  return buildWorkspaceAdminData({
    domain,
    confirmed: order.confirmation?.values ?? {},
    contactEmail: domain ? await workspaceContactEmail(repos, order, domain) : null,
    billingLegalName: billing?.invoiceRequested ? billing.legalName : null,
  });
}

/** Approved one-line question of the admin step (asked together with the admin e-mail). */
export const ADMIN_NAME_QUESTION_ES = '¿Cuál es el nombre y apellido del administrador?';

/**
 * Pre-charge check (issue_charge, before any payment gateway call) of a new Workspace order with the admin
 * setup on: refuses with `workspace_admin_data_missing` and machine-readable `missing` / `invalid` fields,
 * a `customer_message` (neutral Spanish, tú) like the other pre-QR refusals and a `next_step` for the agent. A no-op for every other order and with the flag off.
 */
export async function assertWorkspaceAdminReady(ctx: AppContext, order: Order): Promise<void> {
  if (!workspaceAdminSetupApplies(ctx, order)) return;
  const r = await resolveWorkspaceAdminData(ctx.repos, order);
  if (r.ok) return;
  const missing = r.problems.filter((p) => p.startsWith('missing:')).map((p) => p.slice('missing:'.length));
  const invalid = r.problems.includes('invalid:contactEmail_on_domain') ? ['contactEmail'] : [];
  const domain = orderDomain(order) ?? 'tu dominio';
  const steps: string[] = [
    'Say customer_message word for word (it asks for everything missing in one message).',
  ];
  if (missing.some((m) => m !== 'contactEmail'))
    steps.push(
      `For the admin data (the approved question is "${ADMIN_NAME_QUESTION_ES}"), read the data back and call ` +
        'confirm_provisioning_data with domain, adminEmail, adminFirstName and adminLastName.',
    );
  if (missing.includes('contactEmail') || invalid.length > 0)
    steps.push(
      `The contact e-mail must NOT end in @${domain} (e.g. a personal mailbox): Google sends the link to create ` +
        'the password there, because the new admin mailbox cannot receive mail yet. Read it back and record it ' +
        'with set_contact_details (customer_confirmed=true).',
    );
  steps.push('Then call issue_charge again with the same quote_id. Never ask for or mention a password.');
  throw new DomainError(
    'workspace_admin_data_missing',
    'Workspace admin data is incomplete; QR not issued (nothing was charged)',
    {
      missing,
      invalid,
      problems: r.problems,
      charged: false,
      customer_message: workspaceAdminDataRequestEs({ domain: orderDomain(order), missing, invalid }),
      next_step: steps.join(' '),
    },
  );
}
