/**
 * Google Workspace admin setup after the reseller provider order (docs/workspace-admin-setup.md). One
 * `workspace_setups` row per order: its own status, separate from the order state (`active` keeps meaning
 * "paid and placed at the reseller provider"). The row holds ids, reason codes, provider status codes and
 * timestamps only — never names, e-mail addresses or passwords.
 *
 *   admin_pending → admin_created → awaiting_domain_verification → active
 *        └──────────→ failed (human board task)
 */
export const WORKSPACE_SETUP_STATUSES = [
  'admin_pending',
  'admin_created',
  'awaiting_domain_verification',
  'active',
  'failed',
] as const;
export type WorkspaceSetupStatus = (typeof WORKSPACE_SETUP_STATUSES)[number];

export interface WorkspaceSetup {
  orderId: string;
  /** Reseller provider order (entity) id returned by the add-order call. */
  rcOrderId: string;
  status: WorkspaceSetupStatus;
  /** Admin-add attempts claimed so far (incremented atomically at claim time). */
  attempts: number;
  /** Account-created notice e-mail attempts. */
  noticeAttempts: number;
  /** When the row is due again (retry back-off); null = nothing scheduled. */
  nextAttemptAt: Date | null;
  /** Lease of the worker processing the row (an expired lease is claimable again). */
  lockedUntil: Date | null;
  lockToken: string | null;
  /** Reason code of the last failure (no PII, never a provider message). */
  lastErrorCode: string | null;
  /** Read back from the reseller provider order details (`currentstatus`, `orderstatus`). */
  providerCurrentStatus: string | null;
  providerOrderStatus: string | null;
  adminCreatedAt: Date | null;
  noticeSentAt: Date | null;
  reminder24hSentAt: Date | null;
  reminder72hSentAt: Date | null;
  escalatedAt: Date | null;
  dnsTxtFoundAt: Date | null;
  dnsMxFoundAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Zip sent with the admin when none is known (accepted by the reseller provider for Bolivian customers). */
export const WORKSPACE_ADMIN_DEFAULT_ZIP = '0000';

/** Reasons the admin data is not ready (machine-readable; the agent turns them into one short question). */
export type AdminDataProblem =
  | 'missing:adminFirstName'
  | 'missing:adminLastName'
  | 'missing:adminEmail'
  | 'missing:contactEmail'
  | 'invalid:contactEmail_on_domain';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** True when `email` is an address on `domain` or one of its subdomains (case-insensitive). */
export function emailOnDomain(email: string, domain: string): boolean {
  const host = email.trim().toLowerCase().split('@')[1] ?? '';
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  return host === d || host.endsWith(`.${d}`);
}

/** Admin data sent to the reseller provider's admin-add call (PII: never logged or stored on the row). */
export interface WorkspaceAdminData {
  email: string;
  firstName: string;
  lastName: string;
  alternateEmail: string;
  customerName: string;
  company: string;
  zip: string;
}

/**
 * Builds the admin-add data from what was confirmed before payment, or lists what is missing:
 *  - names: the confirmed `adminFirstName` / `adminLastName`;
 *  - alternate e-mail: the order's contact e-mail, which must be outside the customer's domain;
 *  - company: razón social (billing legal name) → admin full name → domain;
 *  - customer name: razón social → admin full name;
 *  - zip: `0000`.
 */
export function buildWorkspaceAdminData(i: {
  domain: string;
  confirmed: Readonly<Record<string, string>>;
  contactEmail: string | null;
  billingLegalName: string | null;
}): { ok: true; data: WorkspaceAdminData } | { ok: false; problems: AdminDataProblem[] } {
  const problems: AdminDataProblem[] = [];
  const first = (i.confirmed.adminFirstName ?? '').trim();
  const last = (i.confirmed.adminLastName ?? '').trim();
  const email = (i.confirmed.adminEmail ?? '').trim().toLowerCase();
  if (!email) problems.push('missing:adminEmail');
  if (!first) problems.push('missing:adminFirstName');
  if (!last) problems.push('missing:adminLastName');
  const contact = i.contactEmail?.trim().toLowerCase() ?? '';
  if (!contact || !EMAIL_RE.test(contact)) problems.push('missing:contactEmail');
  else if (emailOnDomain(contact, i.domain)) problems.push('invalid:contactEmail_on_domain');
  if (problems.length > 0) return { ok: false, problems };
  const fullName = `${first} ${last}`.trim();
  const legal = i.billingLegalName?.trim() || null;
  return {
    ok: true,
    data: {
      email,
      firstName: first,
      lastName: last,
      alternateEmail: contact,
      customerName: (legal ?? fullName).slice(0, 255),
      company: (legal ?? (fullName || i.domain)).slice(0, 255),
      zip: WORKSPACE_ADMIN_DEFAULT_ZIP,
    },
  };
}

/** Back-off of the admin-add retries: base × 2^(attempt−1), at most one hour. */
export function workspaceSetupBackoffMs(attempt: number, baseMs: number): number {
  return Math.min(3_600_000, baseMs * 2 ** Math.max(0, attempt - 1));
}

/** Google MX (current single record or the legacy set). */
export function isGoogleMx(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  return h === 'smtp.google.com' || h === 'aspmx.l.google.com' || h.endsWith('.aspmx.l.google.com');
}

export function hasGoogleVerificationTxt(records: readonly string[]): boolean {
  return records.some((r) => r.includes('google-site-verification='));
}

/** Setup statuses before the admin account exists (or after it could not be created): «en configuración». */
export const SETUP_NOT_READY: readonly WorkspaceSetupStatus[] = ['admin_pending', 'failed'];

/**
 * True when the customer may be told the Google Workspace is active: no setup row (flag off, other products,
 * older orders) or the setup is `active` (verification TXT and Google MX seen in the public DNS). Admin created
 * with the DNS steps pending is NOT active for the customer.
 */
export function workspaceSetupDone(s: Pick<WorkspaceSetup, 'status'> | null): boolean {
  return !s || s.status === 'active';
}
