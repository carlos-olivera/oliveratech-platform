import type { Json, Role, TestCtx } from './context.js';

/**
 * Purchase steps as the agents perform them over MCP (approved order: eligibility → quote → conditions →
 * admin e-mail → invoice → contact → QR). Each helper is a precondition: it throws when a step fails, so
 * scenarios assert only what they are about.
 */
export interface Purchase {
  role: Role;
  cid: string;
  domain: string;
  adminEmail: string;
  contactEmail: string | null;
  leadId: string;
  orderId: string;
  quoteId: string;
  amountMinor: number;
  fulfillmentMode: string | null;
  quote: Json;
}

export interface PurchaseOptions {
  role?: Role;
  domain?: string;
  /** Contact e-mail recorded as the lead's handle (the only contact field main has). null = none. */
  contactEmail?: string | null;
  /** WhatsApp number (lead handle on the WhatsApp channel). */
  waNumber?: string;
  sku?: string;
  quantity?: number;
  termMonths?: number;
  adminLocal?: string;
  cid?: string;
  leadId?: string;
}

export async function startPurchase(t: TestCtx, o: PurchaseOptions = {}): Promise<Purchase> {
  const role = o.role ?? 'web';
  const cid = o.cid ?? t.conversationId();
  const domain = o.domain ?? t.domain();
  const contactEmail = o.contactEmail === undefined ? t.email('contacto') : o.contactEmail;
  let leadId = o.leadId;
  if (!leadId) {
    const lead = await t.must(
      role,
      'upsert_lead',
      o.waNumber
        ? { channel: 'whatsapp', handle: o.waNumber, display_name: 'Cliente E2E', locale: 'es' }
        : contactEmail
          ? { channel: 'email', handle: contactEmail, display_name: 'Cliente E2E', locale: 'es' }
          : { channel: 'web_chat', display_name: 'Cliente E2E', locale: 'es' },
      { cid },
    );
    leadId = lead.lead_id as string;
  }
  const elig = await t.must(
    role,
    'check_eligibility',
    { product_type: 'workspace', facts: { domain } },
    { cid },
  );
  if (elig.eligible !== true) throw new Error(`domain not eligible: ${JSON.stringify(elig.reasons)}`);
  const q = await t.must(
    role,
    'create_quote',
    {
      lead_id: leadId,
      product_type: 'workspace',
      sku: o.sku ?? 'ws-starter',
      quantity: o.quantity ?? 1,
      term_months: o.termMonths ?? 12,
      facts: { domain },
    },
    { cid },
  );
  return {
    role,
    cid,
    domain,
    adminEmail: `${o.adminLocal ?? 'admin'}@${domain}`,
    contactEmail,
    leadId,
    orderId: q.order_id,
    quoteId: q.quote.quote_id,
    amountMinor: q.quote.amount_minor,
    fulfillmentMode: q.fulfillment_mode ?? null,
    quote: q,
  };
}

export async function acceptTerms(t: TestCtx, p: Purchase) {
  return t.must(
    p.role,
    'accept_quote_terms',
    { order_id: p.orderId, quote_id: p.quoteId, accepted_policies: p.quote.quote.policies_to_disclose },
    { cid: p.cid },
  );
}

export async function confirmAdmin(t: TestCtx, p: Purchase) {
  const values = { domain: p.domain, adminEmail: p.adminEmail };
  return t.must(
    p.role,
    'confirm_provisioning_data',
    { order_id: p.orderId, values, read_back_values: values },
    { cid: p.cid },
  );
}

export async function setBilling(t: TestCtx, p: Purchase, kind: 'ci' | 'sin_factura' = 'ci') {
  const args =
    kind === 'sin_factura'
      ? { order_id: p.orderId, invoice_requested: false }
      : {
          order_id: p.orderId,
          document_type: 'CI',
          document_number: '4512378',
          legal_name: 'Cliente Prueba E2E',
          ...(p.contactEmail ? { invoice_email: p.contactEmail } : {}),
        };
  const r = await t.must(p.role, 'set_billing_details', args, { cid: p.cid });
  if (p.fulfillmentMode === 'pending_balance')
    await t.must(
      p.role,
      'accept_activation_notice',
      { order_id: p.orderId, quote_id: p.quoteId, accepted: true },
      { cid: p.cid },
    );
  return r;
}

/** Everything before the QR, in the approved order. */
export async function readyForCharge(
  t: TestCtx,
  o: PurchaseOptions = {},
  billing: 'ci' | 'sin_factura' = 'ci',
) {
  const p = await startPurchase(t, o);
  await acceptTerms(t, p);
  await confirmAdmin(t, p);
  await setBilling(t, p, billing);
  return p;
}

export async function issueCharge(t: TestCtx, p: Purchase) {
  return t.mcp(p.role, 'issue_charge', { quote_id: p.quoteId }, { cid: p.cid });
}

/** The provider confirms the payment (signed webhook from the simulator, verified by the platform). */
export async function pay(t: TestCtx, p: Purchase, extra: Record<string, unknown> = {}) {
  return t.control('POST', '/control/pay', { quoteId: p.quoteId, ...extra });
}

export async function orderStatus(t: TestCtx, p: Purchase) {
  return t.must(p.role, 'get_order_status', { order_id: p.orderId }, { cid: p.cid });
}

export async function orderRow(t: TestCtx, orderId: string) {
  return t.one<Json>('select * from orders where id = $1', [orderId]);
}

export async function waitState(t: TestCtx, orderId: string, states: string[], timeoutMs = 25_000) {
  return t.waitFor(
    `order ${orderId} in ${states.join('|')}`,
    async () => {
      const o = await orderRow(t, orderId);
      return o && states.includes(o.state) ? o : null;
    },
    timeoutMs,
  );
}

/** Full happy path to an active licence (used as a precondition by notice scenarios). */
export async function purchaseToActive(t: TestCtx, o: PurchaseOptions = {}) {
  const p = await readyForCharge(t, o);
  const c = await issueCharge(t, p);
  if (!c.ok) throw new Error(`issue_charge failed: ${c.error?.code}`);
  await pay(t, p);
  const final = await waitState(
    t,
    p.orderId,
    ['active', 'failed', 'awaiting_human', 'awaiting_balance'],
    30_000,
  );
  return { p, charge: c.data, final };
}

export const pick = (o: Json, path: string): Json =>
  path.split('.').reduce((acc: Json, k) => (acc === null || acc === undefined ? acc : acc[k]), o);
