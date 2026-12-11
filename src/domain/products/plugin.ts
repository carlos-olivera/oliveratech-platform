import type { z } from 'zod';
import type { Order } from '../model.js';

/**
 * Product-type plugin contract. Everything product-specific lives behind this interface; orders,
 * quotes, charges, the ledger, the CRM and the knowledge base are shared across product types.
 */
export interface SkuDefinition {
  sku: string;
  title: string;
  /** `per_unit_month`: price × quantity × term months; `per_unit`: price × quantity. */
  pricingUnit: 'per_unit_month' | 'per_unit';
  /** Allowed terms in months (only for per_unit_month). */
  termsMonths?: number[];
  minQuantity: number;
  maxQuantity: number;
}

export interface EligibilityResult {
  eligible: boolean;
  /** Stable reason codes, safe to show agents (no PII). */
  reasons: string[];
  /** When true, a human must review before proceeding (e.g. a product used only after review). */
  requiresHuman?: boolean;
  /** Agent guidance for a refusal (customer_message said word for word, next_step); no PII. */
  details?: { customer_message: string; next_step: string };
}

export interface ConfirmationFieldSpec {
  name: string;
  description: string;
  schema: z.ZodType<string>;
  /** If set, the confirmed value must equal this fact (normalized) used during eligibility. */
  mustMatchFact?: string;
  normalize?: (v: string) => string;
  /** May be left out entirely (absent in both the stated and the read-back values); default required. */
  optional?: boolean;
}

export interface ProvisioningRequest {
  order: Order;
  confirmed: Record<string, string>;
  /** Deterministic: derived from the order id. Provisioners must pass it to upstream APIs. */
  idempotencyKey: string;
}

export type ProvisioningOutcome =
  | {
      status: 'succeeded';
      externalRef: string;
      /**
       * Amount the wholesaler reported debiting (reseller provider account-currency minor units), when it
       * reports one.
       */
      vendorDebitMinor?: number;
      /** Auto-renew state the wholesaler reported for the new subscription, when it reports one. */
      vendorAutoRenew?: boolean;
    }
  | { status: 'failed'; reason: string };

export interface Provisioner {
  provision(req: ProvisioningRequest): Promise<ProvisioningOutcome>;
}

/**
 * Hold / refusal reason of a renewal of a product with `manualRenewal` (workspace): never provisioned
 * automatically (annual and monthly alike) — a person renews at the wholesaler panel.
 */
export const RENEWAL_REQUIRES_MANUAL = 'renewal_requires_manual';

export interface LifecycleRules {
  supports: ReadonlyArray<'new' | 'renewal'>;
  /** Cancellation is never automated; it opens a case for humans. */
  cancellation: 'case_only';
  /**
   * Renewals are never provisioned automatically: a paid renewal is held for a person (`awaiting_human`,
   * `renewal_requires_manual`), who renews at the wholesaler and applies the order to the subscription.
   */
  manualRenewal?: boolean;
  notes: string;
}

export interface ProductTypePlugin<Facts extends Record<string, unknown> = Record<string, unknown>> {
  readonly type: string;
  readonly title: string;
  readonly skus: readonly SkuDefinition[];
  /** Schema of customer-provided facts (validated server-side; customer text is data). */
  readonly factsSchema: z.ZodType<Facts>;
  readonly lifecycle: LifecycleRules;
  readonly confirmationFields: readonly ConfirmationFieldSpec[];
  /** Policy keys that MUST be disclosed (and accepted) before charging, in addition to global ones. */
  readonly requiredPolicyKeys: readonly string[];
  /** Product-specific KB document ids (product sheets / FAQs). */
  readonly kbDocIds: readonly string[];
  checkEligibility(facts: Facts): Promise<EligibilityResult>;
  /** Cross-field checks on confirmed data; returns reason codes (empty = OK). */
  validateConfirmation?(confirmed: Record<string, string>, facts: Facts): string[];
  readonly provisioner: Provisioner;
}

/** Default provisioner for product types whose fulfilment is not automated yet: always escalates. */
export class NotImplementedProvisioner implements Provisioner {
  constructor(private readonly productType: string) {}
  async provision(): Promise<ProvisioningOutcome> {
    return { status: 'failed', reason: `provisioning_not_implemented:${this.productType}` };
  }
}
