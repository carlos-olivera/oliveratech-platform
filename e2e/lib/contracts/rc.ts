import { z } from 'zod';

/**
 * Reseller provider HTTP API contract (simulator + T1), derived from the platform adapter
 * (src/adapters/reseller-provider/http-client.ts: balance, add order, admin add, order details) and the
 * provider's public HTTP API documentation. T1 drives the real adapter against these shapes.
 */
const digits = z.string().regex(/^\d{1,20}$/);

export const balanceQuery = z.strictObject({
  'auth-userid': digits,
  'api-key': z.string().min(16),
  'reseller-id': digits,
});
export const balanceResponse = z.strictObject({
  sellingcurrencysymbol: z.string().regex(/^[A-Z]{3}$/),
  sellingcurrencybalance: z.number(),
  sellingcurrencylockedbalance: z.number(),
});

export const addOrderForm = z.strictObject({
  'auth-userid': digits,
  'api-key': z.string().min(16),
  'domain-name': z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,63}$/),
  months: z.string().regex(/^(1|12)$/),
  'no-of-accounts': z.string().regex(/^\d{1,4}$/),
  'customer-id': digits,
  'plan-id': z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  'invoice-option': z.literal('NoInvoice'),
  'auto-renew': z.literal('false'),
});
export const addOrderResponse = z
  .object({
    entityid: z.number().int(),
    actionstatus: z.string(),
    actiontypedesc: z.string(),
    description: z.string(),
    sellingamount: z.string(),
    autorenew: z.boolean().optional(),
  })
  .strict();
export const rcErrorResponse = z.strictObject({ status: z.literal('ERROR'), message: z.string() });

/** Form of POST /api/gapps/{region}/admin/add.json (HttpResellerProviderClient.addWorkspaceAdmin). */
export const adminAddForm = z.strictObject({
  'auth-userid': digits,
  'api-key': z.string().min(16),
  'order-id': digits,
  'email-address': z.string().email(),
  'first-name': z.string().min(1),
  'last-name': z.string().min(1),
  'alternate-email-address': z.string().email(),
  name: z.string().min(1),
  company: z.string().min(1).max(255),
  zip: z.string().regex(/^[A-Za-z0-9 -]{1,10}$/),
});
export const adminAddResponse = z.union([z.strictObject({ status: z.literal('success') }), rcErrorResponse]);

/** GET /api/gapps/{region}/details.json?order-id=… (HttpResellerProviderClient.getWorkspaceOrderDetails). */
export const detailsQuery = z.strictObject({
  'auth-userid': digits,
  'api-key': z.string().min(16),
  'order-id': digits,
});
export const detailsResponse = z
  .object({
    entityid: z.number().int(),
    domainname: z.string(),
    currentstatus: z.enum(['Active', 'InActive', 'Suspended', 'Deleted']),
    orderstatus: z.array(z.string()),
    noofaccounts: z.number().int(),
    autorenew: z.boolean(),
  })
  .strict();

export const FIXTURE_BALANCE = {
  sellingcurrencysymbol: 'BOB',
  sellingcurrencybalance: 50000.0,
  sellingcurrencylockedbalance: 0.0,
} as const;
export const FIXTURE_ADD_ORDER = {
  entityid: 70000001,
  actionstatus: 'Success',
  actiontypedesc: 'Addition of Google Apps Order for ejemplo-e2e.test',
  description: 'ejemplo-e2e.test',
  sellingamount: '-480.00',
} as const;
export const FIXTURE_ADD_REJECTED = { status: 'ERROR', message: 'Domain already has an order' } as const;
export const FIXTURE_DETAILS_WAITING = {
  entityid: 70000001,
  domainname: 'ejemplo-e2e.test',
  currentstatus: 'InActive',
  orderstatus: ['WAITING_FOR_ADMIN_DETAILS'],
  noofaccounts: 1,
  autorenew: false,
} as const;
export const FIXTURE_DETAILS_ACTIVE = {
  ...FIXTURE_DETAILS_WAITING,
  currentstatus: 'Active',
  orderstatus: [],
} as const;
export const FIXTURE_ADMIN_REJECTED = { status: 'ERROR', message: 'Admin details rejected' } as const;
export const FIXTURE_ADMIN_TEMPORARY = {
  status: 'ERROR',
  message: 'Temporarily unable to process, try again later',
} as const;
