import type { Json, Role, TestCtx } from './context.js';

/**
 * Purchase steps as the agents perform them over MCP (approved order: eligibility → e-mail verified by a one-time
 * code → quote → conditions → admin e-mail + admin name → invoice → contact (set_contact_details) → QR). Each helper
 * is a precondition: it throws when a step fails, so scenarios assert only what they are about.
 */
export interface Purchase {
  role: Role;
  cid: string;
  domain: string;
  adminEmail: string;
  contactEmail: string | null;
  waNumber: string | null;
  leadId: string;
  orderId: string;
  quoteId: string;
  amountMinor: number;
  fulfillmentMode: string | null;
  quote: Json;
}

/** Admin name confirmed with the admin e-mail (required while OT_RC_ADMIN_SETUP_ENABLED=true). */
export const ADMIN_FIRST_NAME = 'Ana';
export const ADMIN_LAST_NAME = 'Pérez Prueba';

export interface PurchaseOptions {
  role?: Role;
  domain?: string;
  /**
   * Contact e-mail of the purchase: the lead's handle (web) and the e-mail recorded with set_contact_details.
   * null = none (web: issue_charge must refuse; WhatsApp: only the number is confirmed).
   */
  contactEmail?: string | null;
  /** Web lead without any e-mail handle (anonymous chat); the contact e-mail is still given in the contact step. */
  anonymousLead?: boolean;
  /** WhatsApp number (lead handle on the WhatsApp channel). */
  waNumber?: string;
  sku?: string;
  quantity?: number;
  termMonths?: number;
  adminLocal?: string;
  cid?: string;
  leadId?: string;
}

/**
 * Contact verification (owner rule, 14 Dec 2026): send_contact_code, the 6 digits read from the e-mail the platform
 * sent (simulator ledger), verify_contact_code in the same conversation. An address already verified there sends
 * nothing.
 */
export async function verifyEmail(t: TestCtx, role: Role, cid: string, leadId: string, email: string) {
  const sent = await t.must(role, 'send_contact_code', { lead_id: leadId, channel: 'email', email }, { cid });
  if (sent.status === 'already_verified') return;
  const mail = await t.waitFor(
    'contact verification e-mail',
    async () => {
      const l = await t.ledger(
        (e) =>
          e.route === 'POST /emails' &&
          e.keys.tag === 'contact_verification' &&
          // The platform sends to the normalized (lowercase) address.
          e.keys.to?.toLowerCase() === email.trim().toLowerCase(),
      );
      return l.length ? l : null;
    },
    8000,
  );
  const code = /código es (\d{6})\./.exec(JSON.stringify(mail?.at(-1)?.body ?? ''))?.[1];
  if (!code) throw new Error('no contact verification code e-mailed');
  await t.must(role, 'verify_contact_code', { lead_id: leadId, code }, { cid });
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
        : contactEmail && !o.anonymousLead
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
  // No quote before an e-mail is verified in this conversation (the contact e-mail, or another one the customer
  // proves when the scenario records no contact e-mail).
  await verifyEmail(t, role, cid, leadId, contactEmail ?? t.email('verificado'));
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
    waNumber: o.waNumber ?? null,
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
  const values = {
    domain: p.domain,
    adminEmail: p.adminEmail,
    adminFirstName: ADMIN_FIRST_NAME,
    adminLastName: ADMIN_LAST_NAME,
  };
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

/**
 * Contact step (set_contact_details, after the invoice choice): web = the contact e-mail; WhatsApp = the
 * WhatsApp number (use_whatsapp_number) plus the e-mail when there is one. Skipped when there is nothing to
 * record (web without e-mail: issue_charge must then refuse).
 */
export async function setContact(t: TestCtx, p: Purchase, email: string | null = p.contactEmail) {
  if (!email && !p.waNumber) return null;
  // Every e-mail is verified by a one-time code in the conversation before it is recorded.
  if (email) await verifyEmail(t, p.role, p.cid, p.leadId, email);
  return t.must(
    p.role,
    'set_contact_details',
    {
      order_id: p.orderId,
      ...(email ? { contact_email: email } : {}),
      ...(p.waNumber ? { use_whatsapp_number: true } : {}),
      customer_confirmed: true,
    },
    { cid: p.cid },
  );
}

/**
 * The discount-code question right before the QR (owner request, 17 Dec 2026): the customer answers «no»
 * (decline_discount_code). An agent's issue_charge refuses with discount_step_required until it is settled.
 */
export async function declineDiscount(t: TestCtx, p: Purchase) {
  return t.must(p.role, 'decline_discount_code', { quote_id: p.quoteId }, { cid: p.cid });
}

/** Everything before the QR, in the approved order (the discount question last). */
export async function readyForCharge(
  t: TestCtx,
  o: PurchaseOptions = {},
  billing: 'ci' | 'sin_factura' = 'ci',
) {
  const p = await startPurchase(t, o);
  await acceptTerms(t, p);
  await confirmAdmin(t, p);
  await setBilling(t, p, billing);
  await setContact(t, p);
  await declineDiscount(t, p);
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

/** Workspace admin setup row of an order (OT_RC_ADMIN_SETUP_ENABLED), null when there is none. */
export async function setupRow(t: TestCtx, orderId: string) {
  return t.one<Json>('select * from workspace_setups where order_id = $1', [orderId]);
}

/** Waits until the admin setup of the order leaves admin_pending without a scheduled retry (or settles). */
export async function waitSetup(t: TestCtx, orderId: string, statuses: string[], timeoutMs = 15_000) {
  return t.waitFor(
    `workspace setup ${orderId} in ${statuses.join('|')}`,
    async () => {
      const s = await setupRow(t, orderId);
      return s && statuses.includes(s.status) ? s : null;
    },
    timeoutMs,
  );
}

/** Reseller simulator view of the orders of a domain (status as the details API reports it). */
export async function rcOrders(t: TestCtx, domain: string): Promise<Json[]> {
  return ((await t.control('GET', `/control/rc/orders?domain=${domain}`)) as Json).orders ?? [];
}

export const pick = (o: Json, path: string): Json =>
  path.split('.').reduce((acc: Json, k) => (acc === null || acc === undefined ? acc : acc[k]), o);
