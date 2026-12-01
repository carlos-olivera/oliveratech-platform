import { z } from 'zod';
import { NotImplementedProvisioner, type ProductTypePlugin } from '../domain/products/plugin.js';

/**
 * Stub product types. Each has a real definition, eligibility rules and confirmation fields, but
 * fulfilment uses `NotImplementedProvisioner`, so paid orders escalate to humans instead of being
 * fulfilled automatically. Replace the provisioner when an integration exists (see docs/products.md).
 */

// ---------------------------------------------------------------- virtual-card
const virtualCardFacts = z
  .object({
    holderIsAdult: z.boolean(),
    intendedUse: z.enum(['online_subscriptions', 'online_shopping', 'advertising_platforms', 'other']),
  })
  .strict();

export const virtualCardPlugin: ProductTypePlugin<z.infer<typeof virtualCardFacts>> = {
  type: 'virtual-card',
  title: 'Prepaid virtual card (stub)',
  skus: [
    {
      sku: 'vc-load-tier-a',
      title: 'Card with load tier A',
      pricingUnit: 'per_unit',
      minQuantity: 1,
      maxQuantity: 1,
    },
    {
      sku: 'vc-load-tier-b',
      title: 'Card with load tier B',
      pricingUnit: 'per_unit',
      minQuantity: 1,
      maxQuantity: 1,
    },
  ],
  factsSchema: virtualCardFacts,
  lifecycle: { supports: ['new'], cancellation: 'case_only', notes: 'Reloads are new orders.' },
  confirmationFields: [
    {
      name: 'cardHolderName',
      description: 'Card holder name exactly as it must appear',
      schema: z
        .string()
        .min(2)
        .max(60)
        .regex(/^[\p{L} .'-]+$/u),
      normalize: (v) => v.trim().replace(/\s+/g, ' ').toUpperCase(),
    },
  ],
  requiredPolicyKeys: ['virtual-card-terms'],
  kbDocIds: ['product.virtual-card.sheet'],
  async checkEligibility(facts) {
    if (!facts.holderIsAdult) return { eligible: false, reasons: ['holder_must_be_adult'] };
    if (facts.intendedUse === 'other')
      return { eligible: true, reasons: ['use_requires_review'], requiresHuman: true };
    return { eligible: true, reasons: [] };
  },
  provisioner: new NotImplementedProvisioner('virtual-card'),
};

// ---------------------------------------------------------------- mobile-topup
export const TOPUP_OPERATORS = ['operator-a', 'operator-b', 'operator-c'] as const;
const PHONE_RE = /^\+?[0-9]{8,15}$/;
const normalizePhone = (v: string) => v.replace(/[\s().-]/g, '');

const topupFacts = z
  .object({
    operator: z.enum(TOPUP_OPERATORS),
    phoneNumber: z.string().max(20).transform(normalizePhone).pipe(z.string().regex(PHONE_RE)),
  })
  .strict();

export const mobileTopupPlugin: ProductTypePlugin<z.infer<typeof topupFacts>> = {
  type: 'mobile-topup',
  title: 'Mobile airtime top-up (stub)',
  // Denominations are SKUs priced in the price table — the amount is never free-form input.
  skus: [
    {
      sku: 'topup-small',
      title: 'Small denomination',
      pricingUnit: 'per_unit',
      minQuantity: 1,
      maxQuantity: 5,
    },
    {
      sku: 'topup-medium',
      title: 'Medium denomination',
      pricingUnit: 'per_unit',
      minQuantity: 1,
      maxQuantity: 5,
    },
  ],
  factsSchema: topupFacts,
  lifecycle: { supports: ['new'], cancellation: 'case_only', notes: 'Top-ups are final once delivered.' },
  confirmationFields: [
    {
      name: 'phoneNumber',
      description: 'Phone number to top up',
      schema: z.string().max(20),
      mustMatchFact: 'phoneNumber',
      normalize: normalizePhone,
    },
    {
      name: 'operator',
      description: 'Mobile operator',
      schema: z.enum(TOPUP_OPERATORS),
      mustMatchFact: 'operator',
      normalize: (v) => v.trim().toLowerCase(),
    },
  ],
  requiredPolicyKeys: ['mobile-topup-terms'],
  kbDocIds: ['product.mobile-topup.sheet'],
  async checkEligibility() {
    return { eligible: true, reasons: [] };
  },
  provisioner: new NotImplementedProvisioner('mobile-topup'),
};

// ---------------------------------------------------------------- software-subscription
const softwareFacts = z
  .object({
    vendorProduct: z
      .string()
      .min(2)
      .max(60)
      .regex(/^[a-z0-9-]+$/),
  })
  .strict();

export const softwareSubscriptionPlugin: ProductTypePlugin<z.infer<typeof softwareFacts>> = {
  type: 'software-subscription',
  title: 'Generic software subscription (stub)',
  skus: [
    {
      sku: 'sw-monthly',
      title: 'Monthly licence',
      pricingUnit: 'per_unit_month',
      termsMonths: [1],
      minQuantity: 1,
      maxQuantity: 50,
    },
    {
      sku: 'sw-annual',
      title: 'Annual licence',
      pricingUnit: 'per_unit_month',
      termsMonths: [12],
      minQuantity: 1,
      maxQuantity: 50,
    },
  ],
  factsSchema: softwareFacts,
  lifecycle: {
    supports: ['new', 'renewal'],
    cancellation: 'case_only',
    notes: 'Vendor-specific rules live in KB product sheets.',
  },
  confirmationFields: [
    {
      name: 'accountEmail',
      description: 'Account e-mail at the vendor',
      schema: z.string().email().max(254),
      normalize: (v) => v.trim().toLowerCase(),
    },
  ],
  requiredPolicyKeys: [],
  kbDocIds: [],
  async checkEligibility(facts) {
    // Only vendor products that have a price-table entry can be quoted; that is enforced by pricing.
    return { eligible: facts.vendorProduct.length > 0, reasons: [] };
  },
  provisioner: new NotImplementedProvisioner('software-subscription'),
};
