import { z } from 'zod';
import type {
  EligibilityResult,
  ProductTypePlugin,
  ProvisioningOutcome,
  ProvisioningRequest,
  Provisioner,
} from '../../domain/products/plugin.js';
import type { DnsResolver } from '../../ports/misc.js';

/**
 * `workspace`: reseller seats of a hosted productivity suite (Google-Workspace-like). The wholesaler
 * is reached through the generic `WorkspaceWholesaler` port — there is no real reseller API here.
 */

const DOMAIN_RE = /^(?=.{4,253}$)(?!-)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const normalizeDomain = (d: string): string => d.trim().toLowerCase().replace(/\.$/, '');

export const workspaceFactsSchema = z
  .object({
    domain: z.string().min(4).max(253).transform(normalizeDomain).pipe(z.string().regex(DOMAIN_RE)),
  })
  .strict();
export type WorkspaceFacts = z.infer<typeof workspaceFactsSchema>;

export { RENEWAL_REQUIRES_MANUAL } from '../../domain/products/plugin.js';

export interface WorkspaceSubscriptionRequest {
  domain: string;
  adminEmail: string;
  sku: string;
  seats: number;
  termMonths: number | null;
  /**
   * The order's operation. Only `new` may reach a wholesaler's create call: a renewal is refused by the
   * adapter (`renewal_requires_manual`, no provider call) — defence in depth behind the application guard.
   */
  operation: 'new' | 'renewal';
  idempotencyKey: string;
  /** Our order id (wholesalers without idempotency keys are guarded by the order, see the reseller provider). */
  orderId?: string;
}

/** Generic wholesaler port. Funding / top-ups of the wholesaler balance are deliberately absent. */
export interface WorkspaceWholesaler {
  createSubscription(req: WorkspaceSubscriptionRequest): Promise<
    | {
        ok: true;
        subscriptionRef: string;
        /** What the wholesaler reported it debited (reseller provider account-currency minor units). */
        vendorDebitMinor?: number;
        /** Auto-renew state the wholesaler reported, if any (we always request it off). */
        vendorAutoRenew?: boolean;
      }
    | { ok: false; reason: string }
  >;
}

/** Default adapter until a real wholesaler integration exists: fails, so the order escalates. */
export class UnconfiguredWorkspaceWholesaler implements WorkspaceWholesaler {
  async createSubscription(): Promise<{ ok: false; reason: string }> {
    return { ok: false, reason: 'wholesaler_not_configured' };
  }
}

/** Test double: records calls and is idempotent by key. */
export class FakeWholesaler implements WorkspaceWholesaler {
  readonly calls: WorkspaceSubscriptionRequest[] = [];
  private readonly byKey = new Map<string, string>();
  constructor(private readonly behaviour: 'succeed' | 'fail' = 'succeed') {}
  async createSubscription(req: WorkspaceSubscriptionRequest) {
    this.calls.push(req);
    if (this.behaviour === 'fail') return { ok: false as const, reason: 'fake_wholesaler_failure' };
    const existing = this.byKey.get(req.idempotencyKey);
    const ref = existing ?? `fake-sub-${this.byKey.size + 1}`;
    this.byKey.set(req.idempotencyKey, ref);
    return { ok: true as const, subscriptionRef: ref };
  }
}

class WorkspaceProvisioner implements Provisioner {
  constructor(private readonly wholesaler: WorkspaceWholesaler) {}
  async provision(req: ProvisioningRequest): Promise<ProvisioningOutcome> {
    const { order, confirmed, idempotencyKey } = req;
    const res = await this.wholesaler.createSubscription({
      domain: confirmed.domain ?? '',
      adminEmail: confirmed.adminEmail ?? '',
      sku: order.sku,
      seats: order.quantity,
      termMonths: order.termMonths,
      operation: order.operation,
      idempotencyKey,
      orderId: order.id,
    });
    if (!res.ok) return { status: 'failed', reason: res.reason };
    return {
      status: 'succeeded',
      externalRef: res.subscriptionRef,
      ...(res.vendorDebitMinor !== undefined ? { vendorDebitMinor: res.vendorDebitMinor } : {}),
      ...(res.vendorAutoRenew !== undefined ? { vendorAutoRenew: res.vendorAutoRenew } : {}),
    };
  }
}

/**
 * Eligibility reasons of a domain whose MX points to Google (WORKSPACE_EXISTING_TENANT_MX_SUFFIXES): no automatic quote
 * or charge, a person reviews it with the customer. DNS cannot tell whether a licence is active or who sells it (an
 * old or abandoned account leaves the same records), so the reason names only what was seen. Replaced
 * `transfer_not_available` + `existing_tenant_detected_transfer_required` (14 Dec 2026).
 */
export const GOOGLE_MX_MANUAL_REVIEW_REASON = 'google_mx_manual_review';
export const GOOGLE_MX_DETECTED_REASON = 'google_mx_detected';

export interface WorkspacePluginOptions {
  dns: DnsResolver;
  wholesaler: WorkspaceWholesaler;
  /**
   * MX host suffixes of the suite's mail servers (e.g. google.com). A domain whose MX matches is not quoted
   * automatically: a person reviews it (DNS does not show whether a licence is active, nor with whom).
   */
  existingTenantMxSuffixes?: string[];
  /** WORKSPACE_MONTHLY_ENABLED: adds the 1-month term (default false = 12 months only). */
  monthlyEnabled?: boolean;
  /**
   * OT_RC_ADMIN_SETUP_ENABLED: the admin's first and last name are required confirmation fields (sent to the
   * reseller provider's admin-add call). Off: accepted when given, never required.
   */
  adminNamesRequired?: boolean;
}

/** A person's name as typed (letters, spaces, apostrophes, hyphens, dots), spaces collapsed. */
const PERSON_NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]{0,59}$/u;
const normalizePersonName = (v: string): string => v.trim().replace(/\s+/g, ' ');

/**
 * Workspace SKUs. ws-plus / ws-enterprise are listed for invoicing (provider product codes) and quotes;
 * without a price entry in the active table they stay non-quotable (`price_not_configured`).
 */
const WORKSPACE_SKUS = [
  { sku: 'ws-starter', title: 'Starter seat' },
  { sku: 'ws-standard', title: 'Standard seat' },
  { sku: 'ws-plus', title: 'Business Plus seat' },
  { sku: 'ws-enterprise', title: 'Enterprise Plus seat' },
] as const;

/**
 * Terms of every workspace SKU. 12 months is the default (first) term. The 1-month term exists only with
 * WORKSPACE_MONTHLY_ENABLED (stage 1: the first month is sold and activated; renewals are handled by a
 * person) and is priced only by explicit `termMonths: 1` price entries — never 1/12 of the annual price.
 */
export function workspaceTermsMonths(monthlyEnabled: boolean): readonly number[] {
  return monthlyEnabled ? [12, 1] : [12];
}

export function createWorkspacePlugin(opts: WorkspacePluginOptions): ProductTypePlugin<WorkspaceFacts> {
  const terms = workspaceTermsMonths(opts.monthlyEnabled ?? false);
  // Normalized: lowercase, no leading/trailing dots (".suite.test" / "suite.test." → "suite.test").
  const existingSuffixes = (opts.existingTenantMxSuffixes ?? [])
    .map((s) =>
      s
        .trim()
        .toLowerCase()
        .replace(/^\.+|\.+$/g, ''),
    )
    .filter(Boolean);
  return {
    type: 'workspace',
    title: 'Productivity suite seats (reseller)',
    skus: WORKSPACE_SKUS.map((x) => ({
      ...x,
      pricingUnit: 'per_unit_month' as const,
      termsMonths: [...terms],
      minQuantity: 1,
      maxQuantity: 300,
    })),
    factsSchema: workspaceFactsSchema,
    lifecycle: {
      supports: ['new', 'renewal'],
      cancellation: 'case_only',
      // The wholesaler's add-order call must never renew, and no renew call is integrated yet.
      manualRenewal: true,
      notes:
        'Renewals reuse the same domain and are completed by a person (renewed at the wholesaler, then applied ' +
        'to the subscription); seat reductions and cancellations are handled by humans via a case.',
    },
    confirmationFields: [
      {
        name: 'domain',
        description: 'Exact domain the subscription will be created for',
        schema: z.string().min(4).max(253),
        mustMatchFact: 'domain',
        normalize: normalizeDomain,
      },
      {
        name: 'adminEmail',
        description: 'Initial administrator e-mail (must belong to the domain)',
        schema: z.string().email().max(254),
        normalize: (v) => v.trim().toLowerCase(),
      },
      {
        name: 'adminFirstName',
        description: 'First name of the initial administrator',
        schema: z.string().regex(PERSON_NAME_RE),
        normalize: normalizePersonName,
        optional: !opts.adminNamesRequired,
      },
      {
        name: 'adminLastName',
        description: 'Last name of the initial administrator',
        schema: z.string().regex(PERSON_NAME_RE),
        normalize: normalizePersonName,
        optional: !opts.adminNamesRequired,
      },
    ],
    requiredPolicyKeys: ['workspace-terms'],
    kbDocIds: ['product.workspace.sheet', 'policy.workspace.terms'],
    async checkEligibility(facts: WorkspaceFacts): Promise<EligibilityResult> {
      const domain = facts.domain;
      const reasons: string[] = [];
      const [ns, mx, txt] = await Promise.all([
        opts.dns.resolveNs(domain).catch(() => [] as string[]),
        opts.dns.resolveMx(domain).catch(() => [] as string[]),
        opts.dns.resolveTxt(domain).catch(() => [] as string[]),
      ]);
      if (ns.length === 0 && mx.length === 0 && txt.length === 0) {
        return { eligible: false, reasons: ['domain_not_resolvable'] };
      }
      const mxLower = mx.map((m) => m.toLowerCase().replace(/\.$/, ''));
      // DNS label boundary: "mx.suite.test" matches suffix "suite.test", "mx.notsuite.test" does not.
      const matchesSuffix = (m: string, s: string) => m === s || m.endsWith(`.${s}`);
      if (existingSuffixes.some((s) => mxLower.some((m) => matchesSuffix(m, s)))) {
        // Google mail records in the DNS: maybe an active account (ours or someone else's), maybe an old one. Not
        // eligible for an automatic sale — no quote, no charge; a person reviews it with the customer (owner
        // decision, 14 Dec 2026). A renewal / added seats of our OWN customer's domain is decided by QuoteService.
        return { eligible: false, reasons: [GOOGLE_MX_MANUAL_REVIEW_REASON, GOOGLE_MX_DETECTED_REASON] };
      }
      if (mx.length === 0) reasons.push('no_mx_records_mail_setup_needed');
      return { eligible: true, reasons };
    },
    validateConfirmation(confirmed) {
      const domain = confirmed.domain ?? '';
      return confirmed.adminEmail?.endsWith(`@${domain}`) ? [] : ['admin_email_must_belong_to_domain'];
    },
    provisioner: new WorkspaceProvisioner(opts.wholesaler),
  };
}

/** Real DNS-backed resolver (node:dns). Not used in unit tests. */
export async function createNodeDnsResolver(): Promise<DnsResolver> {
  const dns = await import('node:dns/promises');
  return {
    resolveMx: async (d) => (await dns.resolveMx(d)).map((r) => r.exchange),
    resolveTxt: async (d) => (await dns.resolveTxt(d)).map((parts) => parts.join('')),
    resolveNs: async (d) => dns.resolveNs(d),
  };
}

/**
 * Offline development resolver (DNS_RESOLVER=offline): domains under the reserved `.test` and
 * `.example` TLDs (RFC 2606) "exist" with a placeholder NS record; everything else is unresolvable.
 * Never use it in production — eligibility would be meaningless.
 */
export class OfflineDevDnsResolver implements DnsResolver {
  private exists(d: string) {
    return /\.(test|example)$/i.test(d);
  }
  async resolveMx() {
    return [] as string[];
  }
  async resolveTxt() {
    return [] as string[];
  }
  async resolveNs(d: string) {
    return this.exists(d) ? ['ns.offline-dev.test'] : [];
  }
}

/** Deterministic resolver for tests and offline dev. */
export class StaticDnsResolver implements DnsResolver {
  constructor(private readonly zones: Record<string, { mx?: string[]; txt?: string[]; ns?: string[] }>) {}
  /** Replaces a zone (tests: e.g. a domain whose MX moved to the suite after activation). */
  set(domain: string, zone: { mx?: string[]; txt?: string[]; ns?: string[] }): void {
    this.zones[domain] = zone;
  }
  async resolveMx(d: string) {
    return this.zones[d]?.mx ?? [];
  }
  async resolveTxt(d: string) {
    return this.zones[d]?.txt ?? [];
  }
  async resolveNs(d: string) {
    return this.zones[d]?.ns ?? [];
  }
}
