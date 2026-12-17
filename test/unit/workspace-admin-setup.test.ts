import { describe, expect, it } from 'vitest';
import type { WorkspaceAdminSetupSettings } from '../../src/application/context.js';
import {
  DNS_ESCALATION_MS,
  DNS_REMINDER_FIRST_MS,
  DNS_REMINDER_SECOND_MS,
} from '../../src/application/workspace-setup-service.js';
import { customerOrderStateLabelEs } from '../../src/application/workspace-setup-views.js';
import {
  workspaceAccountCreatedEmailEs,
  workspaceAdminDataRequestEs,
  workspaceDnsReminderEmailEs,
} from '../../src/domain/customer-copy.js';
import {
  customerOrderStatus,
  customerStatusMessage,
  customerStatusNextStep,
} from '../../src/domain/order/customer-status.js';
import { buildWorkspaceAdminData, isGoogleMx } from '../../src/domain/workspace-setup.js';
import { dashboardPage } from '../../src/http/portal-views.js';
import { StaticDnsResolver } from '../../src/products/workspace/index.js';
import {
  cancelSubscriptionsOfLead,
  confirmContact,
  createHarness,
  type Harness,
  payQuote,
  TEST_CONTACT_EMAIL,
  verifyContactEmail,
  verifyLeadContact,
  settleDiscountStep,
} from '../helpers/harness.js';

/**
 * Google Workspace admin setup (OT_RC_ADMIN_SETUP_ENABLED, docs/workspace-admin-setup.md): data checked before
 * the QR, admin add right after the reseller provider order (fake client), retries with the details read
 * back first, failure handling, the account-created notice to the contact e-mail, customer-facing status, the
 * DNS watch and privacy erasure. Fixture data only (fictitious names, example domains).
 */

const DOMAIN = 'example-customer.test';
const ADMIN_EMAIL = `admin@${DOMAIN}`;
const CONTACT = 'ana.contacto@example.com';
const LEGAL = 'Empresa Cliente Ficticia S.R.L.';
const MINUTE = 60_000;
const NOTICE_TAG = 'workspace_account_created';

type Zones = Record<string, { mx?: string[]; txt?: string[]; ns?: string[] }>;

async function setupHarness(
  o: { balanceMinor?: number; flag?: boolean; waRequireContactEmail?: boolean } = {},
) {
  const zones: Zones = { [DOMAIN]: { ns: ['ns1.example.test'], mx: ['mx.mailhost.test'], txt: [] } };
  const adminSetup: WorkspaceAdminSetupSettings = {
    dns: new StaticDnsResolver(zones),
    maxAttempts: 5,
    backoffBaseMs: MINUTE,
    noticeMaxAttempts: 5,
  };
  const h = await createHarness({
    rc: { balanceMinor: o.balanceMinor ?? 100_00, ...(o.flag === false ? {} : { adminSetup }) },
    ...(o.waRequireContactEmail === undefined
      ? {}
      : { rules: { waRequireContactEmail: o.waRequireContactEmail } }),
  });
  return { h, zones };
}

const NAMES = { adminFirstName: 'Ana', adminLastName: 'Pérez' };

/**
 * Lead → quote → terms → billing → admin data (double confirmation) → contact step (set_contact_details; default
 * confirmContact, `null` = skip) → QR. Nothing paid yet.
 */
async function prepare(
  h: Harness,
  o: {
    lead?: { channel: 'email' | 'whatsapp'; handle: string };
    billing?: Record<string, unknown>;
    confirm?: Record<string, string> | null;
    contact?: Record<string, unknown> | null;
  } = {},
) {
  const lead = await h.call('sales', 'upsert_lead', {
    channel: o.lead?.channel ?? 'email',
    handle: o.lead?.handle ?? CONTACT,
    display_name: 'Cliente Prueba',
  });
  if (!lead.ok) throw new Error(JSON.stringify(lead.error));
  await verifyLeadContact(h, lead.data.lead_id, 'sales', { domain: DOMAIN });
  const q = await h.call('sales', 'create_quote', {
    lead_id: lead.data.lead_id,
    product_type: 'workspace',
    sku: 'ws-starter',
    quantity: 2,
    term_months: 12,
    facts: { domain: DOMAIN },
  });
  if (!q.ok) throw new Error(JSON.stringify(q.error));
  const orderId = q.data.order_id as string;
  const quoteId = q.data.quote.quote_id as string;
  await h.call('sales', 'accept_quote_terms', {
    order_id: orderId,
    quote_id: quoteId,
    accepted_policies: q.data.quote.policies_to_disclose,
  });
  // An invoice e-mail is verified by a one-time code in the conversation first.
  if (typeof o.billing?.invoice_email === 'string')
    await verifyContactEmail(h, lead.data.lead_id, o.billing.invoice_email);
  const b = await h.call('sales', 'set_billing_details', {
    order_id: orderId,
    ...(o.billing ?? { document_type: 'NIT', document_number: '1000000010', legal_name: LEGAL }),
  });
  if (!b.ok) throw new Error(JSON.stringify(b.error));
  if (q.data.fulfillment_mode === 'pending_balance')
    await h.call('sales', 'accept_activation_notice', {
      order_id: orderId,
      quote_id: quoteId,
      accepted: true,
    });
  if (o.confirm !== null) {
    const values = o.confirm ?? { domain: DOMAIN, adminEmail: ADMIN_EMAIL, ...NAMES };
    const c = await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values,
      read_back_values: values,
    });
    if (!c.ok) throw new Error(JSON.stringify(c.error));
  }
  if (o.contact !== null) await confirmContact(h, orderId, o.contact);
  await settleDiscountStep(h, quoteId);
  const charge = await h.call('sales', 'issue_charge', { quote_id: quoteId });
  return { leadId: lead.data.lead_id as string, orderId, quoteId, charge };
}

async function buyAndPay(h: Harness, o: Parameters<typeof prepare>[1] = {}) {
  const r = await prepare(h, o);
  if (!r.charge.ok) throw new Error(JSON.stringify(r.charge.error));
  await payQuote(h, r.quoteId);
  await h.services.rc?.flush();
  return r;
}

const setupRow = (h: Harness, orderId: string) => h.repos.workspaceSetups.get(orderId);
const mails = (h: Harness, tag: string) => h.email.sent.filter((m) => m.tag === tag);
const tasks = async (h: Harness, reason: string) =>
  (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === reason);
const status = async (h: Harness, orderId: string) =>
  (await h.call('sales', 'get_order_status', { order_id: orderId })).data;

/** find_my_order's view of the order (new chat: no personal data, so no admin address). */
const lookupView = async (h: Harness, orderId: string) =>
  h.services.orderLookup.customerView((await h.repos.orders.get(orderId))!, {
    recheckTool: 'find_my_order',
    withQrExpiry: false,
  });

const DNS_PENDING_MESSAGE =
  `Recibimos tu pago y ya creamos tu cuenta de Google Workspace para ${DOMAIN}. Para empezar a usarla faltan ` +
  `estos pasos de DNS: 1) entra a admin.google.com con ${ADMIN_EMAIL} y crea tu contraseña con el enlace que te ` +
  'llegó a tu correo de contacto; 2) agrega el registro TXT de verificación que te muestra la consola; 3) agrega ' +
  'el registro MX (smtp.google.com, prioridad 1) para recibir correo. Si quieres, te ayudamos con estos pasos.';

describe('customer copy (exact approved text)', () => {
  it('account-created notice', () => {
    const c = workspaceAccountCreatedEmailEs({
      firstName: 'Ana',
      domain: DOMAIN,
      adminEmail: ADMIN_EMAIL,
      contactEmail: CONTACT,
    });
    expect(c.subject).toBe('Tu cuenta de Google Workspace para example-customer.test ya está creada');
    expect(c.text).toBe(
      `Hola Ana:

Ya creamos tu cuenta de Google Workspace para example-customer.test. Tu usuario administrador es admin@example-customer.test.

Para empezar a usarla, sigue estos pasos:

1. Crea tu contraseña. Google te envió a este correo (ana.contacto@example.com) un mensaje con un enlace para crearla. Si no lo ves, revisa la carpeta de spam. También puedes entrar a admin.google.com con admin@example-customer.test y elegir «¿Olvidaste tu contraseña?».
2. Acepta el acuerdo de Google Workspace cuando la consola te lo pida.
3. Verifica tu dominio. En la consola, abre «Verificar dominio», copia el registro TXT que empieza con google-site-verification= y agrégalo en el DNS de tu dominio (host @).
4. Activa el correo. En el DNS de tu dominio agrega un registro MX: host @, prioridad 1, valor smtp.google.com. Borra los demás registros MX.

Los cambios de DNS pueden tardar hasta 72 horas. Nunca te pediremos tu contraseña de Google.

Si necesitas ayuda con el DNS, escríbenos y cuéntanos dónde administras tu dominio.

Olivera Tech`,
    );
    expect(
      workspaceAccountCreatedEmailEs({
        firstName: null,
        domain: DOMAIN,
        adminEmail: ADMIN_EMAIL,
        contactEmail: CONTACT,
      }).text.startsWith('Hola:\n\n'),
    ).toBe(true);
  });

  it('DNS reminders list only the missing record(s)', () => {
    const both = workspaceDnsReminderEmailEs({
      firstName: 'Ana',
      domain: DOMAIN,
      missingTxt: true,
      missingMx: true,
    });
    expect(both.subject).toBe('Falta configurar el DNS de example-customer.test para Google Workspace');
    expect(both.text).toBe(
      `Hola Ana:

Todavía no vemos estos registros en el DNS de example-customer.test:

- Registro TXT de verificación (host @): el valor que empieza con google-site-verification=, que aparece en la consola de Google, en «Verificar dominio».
- Registro MX (host @, prioridad 1, valor smtp.google.com). Borra los demás registros MX.

Si ya lo hiciste, los cambios de DNS pueden tardar hasta 72 horas en verse. Si necesitas ayuda con el DNS, escríbenos y cuéntanos dónde administras tu dominio.

Olivera Tech`,
    );
    const mxOnly = workspaceDnsReminderEmailEs({
      firstName: null,
      domain: DOMAIN,
      missingTxt: false,
      missingMx: true,
    });
    expect(mxOnly.text).toBe(
      `Hola:

Todavía no vemos este registro en el DNS de example-customer.test:

- Registro MX (host @, prioridad 1, valor smtp.google.com). Borra los demás registros MX.

Si ya lo hiciste, los cambios de DNS pueden tardar hasta 72 horas en verse. Si necesitas ayuda con el DNS, escríbenos y cuéntanos dónde administras tu dominio.

Olivera Tech`,
    );
    for (const t of [
      both.text,
      mxOnly.text,
      workspaceAccountCreatedEmailEs({
        firstName: 'Ana',
        domain: DOMAIN,
        adminEmail: ADMIN_EMAIL,
        contactEmail: CONTACT,
      }).text,
    ]) {
      expect(t).not.toMatch(/querés|tenés|podés|contraseña es|tu contraseña:/i);
    }
  });
});

describe('admin data (company fallback, zip)', () => {
  const base = { domain: DOMAIN, contactEmail: CONTACT };
  const confirmed = {
    domain: DOMAIN,
    adminEmail: ADMIN_EMAIL,
    adminFirstName: 'Ana',
    adminLastName: 'Pérez',
  };
  it('razón social → admin full name; zip 0000', () => {
    expect(buildWorkspaceAdminData({ ...base, confirmed, billingLegalName: LEGAL })).toEqual({
      ok: true,
      data: {
        email: ADMIN_EMAIL,
        firstName: 'Ana',
        lastName: 'Pérez',
        alternateEmail: CONTACT,
        customerName: LEGAL,
        company: LEGAL,
        zip: '0000',
      },
    });
    const noLegal = buildWorkspaceAdminData({ ...base, confirmed, billingLegalName: null });
    expect(noLegal).toMatchObject({
      ok: true,
      data: { customerName: 'Ana Pérez', company: 'Ana Pérez', zip: '0000' },
    });
  });
  it('reports missing names and a contact e-mail missing or on the domain (subdomains too)', () => {
    expect(
      buildWorkspaceAdminData({ domain: DOMAIN, confirmed: {}, contactEmail: null, billingLegalName: null }),
    ).toEqual({
      ok: false,
      problems: [
        'missing:adminEmail',
        'missing:adminFirstName',
        'missing:adminLastName',
        'missing:contactEmail',
      ],
    });
    for (const c of [`ana@${DOMAIN}`, `ana@mail.${DOMAIN}`, `ANA@${DOMAIN.toUpperCase()}`])
      expect(
        buildWorkspaceAdminData({ ...base, confirmed, contactEmail: c, billingLegalName: null }),
      ).toEqual({
        ok: false,
        problems: ['invalid:contactEmail_on_domain'],
      });
  });
  it('Google MX hosts', () => {
    for (const ok of ['smtp.google.com', 'SMTP.GOOGLE.COM.', 'aspmx.l.google.com', 'alt1.aspmx.l.google.com'])
      expect(isGoogleMx(ok)).toBe(true);
    for (const bad of ['mx.mailhost.test', 'google.com', 'aspmx.l.google.com.evil.test'])
      expect(isGoogleMx(bad)).toBe(false);
  });
});

describe('pre-charge validation (issue_charge, admin setup on)', () => {
  it('no admin names: refused with missing fields and one short question; nothing is charged', async () => {
    const { h } = await setupHarness();
    const r = await prepare(h, { confirm: null });
    expect(r.charge.ok).toBe(false);
    expect(r.charge.error.code).toBe('workspace_admin_data_missing');
    expect(r.charge.error.details).toMatchObject({
      missing: ['adminEmail', 'adminFirstName', 'adminLastName'],
      invalid: [],
      charged: false,
    });
    expect(r.charge.error.details.next_step).toContain('¿Cuál es el nombre y apellido del administrador?');
    expect(r.charge.error.details.next_step).toContain('Say customer_message word for word');
    expect(r.charge.error.details.customer_message).toBe(
      'Para crear tu cuenta de administrador necesito tu nombre y apellido y el correo que quieres usar como ' +
        `administrador (termina en @${DOMAIN}). Con eso genero tu QR.`,
    );
    expect(await h.repos.charges.getByQuote(r.quoteId)).toBeNull();

    // The confirmation itself now requires the names (double confirmation with read-back).
    const values = { domain: DOMAIN, adminEmail: ADMIN_EMAIL };
    const c = await h.call('sales', 'confirm_provisioning_data', {
      order_id: r.orderId,
      values,
      read_back_values: values,
    });
    expect(c.error.details.problems).toEqual(['missing:adminFirstName', 'missing:adminLastName']);
    const full = { ...values, ...NAMES };
    const mismatch = await h.call('sales', 'confirm_provisioning_data', {
      order_id: r.orderId,
      values: full,
      read_back_values: { ...full, adminLastName: 'Peres' },
    });
    expect(mismatch.error.details.problems).toEqual(['readback_mismatch:adminLastName']);
    expect(
      (
        await h.call('sales', 'confirm_provisioning_data', {
          order_id: r.orderId,
          values: full,
          read_back_values: full,
        })
      ).ok,
    ).toBe(true);
    expect((await h.call('sales', 'issue_charge', { quote_id: r.quoteId })).ok).toBe(true);
  });

  it('no contact e-mail (WhatsApp lead, OT_WA_REQUIRE_CONTACT_EMAIL=false, number only): missing contactEmail', async () => {
    const { h } = await setupHarness({ waRequireContactEmail: false });
    const r = await prepare(h, {
      lead: { channel: 'whatsapp', handle: '+59170000001' },
      billing: { invoice_requested: false },
      contact: { use_whatsapp_number: true },
    });
    expect(r.charge.error.code).toBe('workspace_admin_data_missing');
    expect(r.charge.error.details).toMatchObject({ missing: ['contactEmail'], invalid: [] });
    expect(r.charge.error.details.customer_message).toBe(
      `Para crear tu cuenta de administrador necesito un correo de contacto que ya uses hoy y que no termine en @${DOMAIN}. ` +
        `Ahí te llega el enlace para crear tu contraseña, porque los correos @${DOMAIN} todavía no reciben mensajes. ` +
        'Con eso genero tu QR.',
    );
    expect(r.charge.error.details.next_step).toContain(`@${DOMAIN}`);
    expect(r.charge.error.details.next_step).toContain('set_contact_details');
    expect(await h.repos.charges.getByQuote(r.quoteId)).toBeNull();
  });

  it('contact step missing: the contact check of the order answers first (datos_contacto_faltantes)', async () => {
    const { h } = await setupHarness();
    const r = await prepare(h, { contact: null });
    expect(r.charge.error.code).toBe('datos_contacto_faltantes');
    expect(await h.repos.charges.getByQuote(r.quoteId)).toBeNull();
  });

  it('stored order contact on the customer domain and no other candidate: invalid contactEmail', async () => {
    const { h } = await setupHarness();
    // set_contact_details refuses an address on the domain; a stored one (older row, subdomain rule drift) is
    // still checked here.
    const r = await prepare(h, {
      lead: { channel: 'email', handle: `ana@${DOMAIN}` },
      billing: { invoice_requested: false },
      contact: null,
    });
    const now = new Date();
    await h.repos.orderContacts.upsert({
      orderId: r.orderId,
      email: `ana@mail.${DOMAIN}`,
      phone: null,
      phoneSource: null,
      confirmedAt: now,
      emailVerifiedAt: now,
      phoneVerifiedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    const c = await h.call('sales', 'issue_charge', { quote_id: r.quoteId });
    expect(c.error.code).toBe('workspace_admin_data_missing');
    expect(c.error.details).toMatchObject({ missing: [], invalid: ['contactEmail'] });
    expect(c.error.details.customer_message).toBe(
      `Para crear tu cuenta de administrador necesito otro correo de contacto que no termine en @${DOMAIN}. ` +
        `Ahí te llega el enlace para crear tu contraseña, porque los correos @${DOMAIN} todavía no reciben mensajes. ` +
        'Con eso genero tu QR.',
    );
  });

  it('the stored order contact e-mail is preferred over the account, lead and invoice e-mails', async () => {
    const { h } = await setupHarness();
    const stored = 'ana.personal@example.org';
    const r = await buyAndPay(h, {
      billing: {
        document_type: 'NIT',
        document_number: '1000000010',
        legal_name: LEGAL,
        invoice_email: CONTACT,
      },
      contact: { contact_email: stored },
    });
    expect(h.rcClient?.adminCalls[0]?.alternateEmail).toBe(stored);
    expect(mails(h, NOTICE_TAG)[0]?.to).toBe(stored);
    expect((await setupRow(h, r.orderId))?.status).toBe('awaiting_domain_verification');
  });

  it('WhatsApp purchase: the contact e-mail of the contact step is the admin alternate e-mail', async () => {
    const { h } = await setupHarness();
    await buyAndPay(h, { lead: { channel: 'whatsapp', handle: '+59170000001' } });
    expect(h.rcClient?.adminCalls[0]?.alternateEmail).toBe(TEST_CONTACT_EMAIL);
    expect(mails(h, NOTICE_TAG)[0]?.to).toBe(TEST_CONTACT_EMAIL);
  });

  it('an e-mail outside the domain wins over a stored contact on the domain (invoice e-mail)', async () => {
    const { h } = await setupHarness();
    const r = await prepare(h, {
      lead: { channel: 'email', handle: `ana@${DOMAIN}` },
      billing: {
        document_type: 'NIT',
        document_number: '1000000010',
        legal_name: LEGAL,
        invoice_email: CONTACT,
      },
      contact: null,
    });
    const now = new Date();
    await h.repos.orderContacts.upsert({
      orderId: r.orderId,
      email: `ana@${DOMAIN}`,
      phone: null,
      phoneSource: null,
      confirmedAt: now,
      emailVerifiedAt: now,
      phoneVerifiedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    expect((await h.call('sales', 'issue_charge', { quote_id: r.quoteId })).ok).toBe(true);
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();
    expect(h.rcClient?.adminCalls[0]?.alternateEmail).toBe(CONTACT);
    expect(mails(h, NOTICE_TAG)[0]?.to).toBe(CONTACT);
    expect((await setupRow(h, r.orderId))?.status).toBe('awaiting_domain_verification');
  });
});

describe('admin setup after the reseller provider order', () => {
  it('success: admin add once with the confirmed data, details recorded, notice to the CONTACT e-mail', async () => {
    const { h } = await setupHarness();
    const r = await buyAndPay(h);
    expect((await h.repos.orders.get(r.orderId))?.state).toBe('active');
    expect(h.rcClient?.adminCalls).toEqual([
      {
        orderId: r.orderId,
        rcOrderId: 'rc-fake-1',
        email: ADMIN_EMAIL,
        firstName: 'Ana',
        lastName: 'Pérez',
        alternateEmail: CONTACT,
        customerName: LEGAL,
        company: LEGAL,
        zip: '0000',
      },
    ]);
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'awaiting_domain_verification',
      attempts: 1,
      noticeAttempts: 1,
      rcOrderId: 'rc-fake-1',
      providerCurrentStatus: 'Active',
      providerOrderStatus: 'FETCHING_TOKEN',
      lastErrorCode: null,
      lockToken: null,
    });
    const row = await setupRow(h, r.orderId);
    expect(row?.adminCreatedAt).toBeInstanceOf(Date);
    expect(row?.noticeSentAt).toBeInstanceOf(Date);
    const sent = mails(h, NOTICE_TAG);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: CONTACT,
      from: 'notices',
      idempotencyKey: `workspace-account-created-${r.orderId}`,
      ...workspaceAccountCreatedEmailEs({
        firstName: 'Ana',
        domain: DOMAIN,
        adminEmail: ADMIN_EMAIL,
        contactEmail: CONTACT,
      }),
    });
    // The licence-active notice is replaced for new Workspace orders.
    expect(mails(h, 'rc_license_active')).toHaveLength(0);
    expect(await h.repos.orderNotices.get(r.orderId, 'license_active')).toBeNull();
    expect(h.waHook?.orderIds).toEqual([]);
    const st = await status(h, r.orderId);
    // Account created, DNS steps pending: never «ya está activo».
    expect(st.active).toBe(false);
    expect(st.customer_status).toBe('dns_pending');
    expect(st.customer_message).toBe(DNS_PENDING_MESSAGE);
    expect(st.workspace_setup).toMatchObject({
      status: 'awaiting_domain_verification',
      customer_status_es: 'cuenta creada; falta verificar el dominio y activar el correo',
    });
    expect(st.workspace_setup.next_steps_es).toHaveLength(4);
    // No personal data in the logs of the setup.
    const log = h.logLines.join('\n');
    for (const pii of ['Pérez', CONTACT]) expect(log).not.toContain(pii);
  });

  it('company falls back to the admin full name when the order goes sin factura', async () => {
    const { h } = await setupHarness();
    await buyAndPay(h, { billing: { invoice_requested: false } });
    expect(h.rcClient?.adminCalls[0]).toMatchObject({
      customerName: 'Ana Pérez',
      company: 'Ana Pérez',
      zip: '0000',
    });
  });

  it('idempotent: replays, sweeps and concurrent triggers never call admin add again', async () => {
    const { h } = await setupHarness();
    const setup = h.services.workspaceSetup!;
    // Crash right after the activation commit: the post-commit step never ran.
    const original = setup.afterActive.bind(setup);
    setup.afterActive = async () => undefined;
    const r = await buyAndPay(h);
    expect(await setupRow(h, r.orderId)).toMatchObject({ status: 'admin_pending', attempts: 0 });
    // The customer-facing status (get_order_status / find_my_order) is not «active» before the admin exists.
    const pending = await status(h, r.orderId);
    expect(pending).toMatchObject({ active: false, customer_status: 'activating' });
    expect(pending.customer_message).not.toContain('ya está activo');
    setup.afterActive = original;
    // A worker holds the lease (call in flight): nobody else may call.
    const held = await h.repos.workspaceSetups.claim(
      r.orderId,
      h.clock.now(),
      new Date(h.clock.now().getTime() + MINUTE),
      'lck_other',
    );
    expect(held?.attempts).toBe(1);
    expect(await setup.sweep()).toEqual({ processed: 0 });
    await setup.afterActive(r.orderId);
    expect(h.rcClient?.adminCalls).toHaveLength(0);
    // The holder died: lease expired → one claim wins; the details are read first (attempt 2).
    h.clock.advanceMs(2 * MINUTE);
    await Promise.all([
      setup.sweep(),
      setup.sweep(),
      setup.afterActive(r.orderId),
      setup.afterActive(r.orderId),
    ]);
    expect(h.rcClient?.detailsCalls.length).toBeGreaterThanOrEqual(1);
    expect(h.rcClient?.adminCalls).toHaveLength(1);
    // Replays after success.
    await h.services.fulfillment.advance(r.orderId);
    await payQuote(h, r.quoteId);
    await setup.afterActive(r.orderId);
    h.clock.advanceMs(3_600_000);
    await setup.sweep();
    expect(h.rcClient?.adminCalls).toHaveLength(1);
    expect(mails(h, NOTICE_TAG)).toHaveLength(1);
    expect((await h.repos.workspaceSetups.listForOrders([r.orderId])).length).toBe(1);
  });

  it('transient failures: exponential back-off, details read back BEFORE every retry, then success', async () => {
    const { h } = await setupHarness();
    h.rcClient!.adminOutcomes = ['transient', 'transient'];
    const t0 = h.clock.now().getTime();
    const r = await buyAndPay(h);
    let row = await setupRow(h, r.orderId);
    expect(row).toMatchObject({
      status: 'admin_pending',
      attempts: 1,
      lastErrorCode: 'http_503',
      lockToken: null,
    });
    expect(row?.nextAttemptAt?.getTime()).toBe(t0 + MINUTE);
    expect(h.rcClient?.detailsCalls).toHaveLength(0);
    const setup = h.services.workspaceSetup!;
    expect(await setup.sweep()).toEqual({ processed: 0 }); // not due yet
    h.clock.advanceMs(MINUTE);
    await setup.sweep();
    expect(h.rcClient?.detailsCalls).toHaveLength(1);
    expect(h.rcClient?.adminCalls).toHaveLength(2);
    row = await setupRow(h, r.orderId);
    expect(row).toMatchObject({ status: 'admin_pending', attempts: 2 });
    expect(row?.nextAttemptAt?.getTime()).toBe(t0 + MINUTE + 2 * MINUTE);
    h.clock.advanceMs(2 * MINUTE - 1);
    expect(await setup.sweep()).toEqual({ processed: 0 });
    h.clock.advanceMs(1);
    await setup.sweep();
    expect(h.rcClient?.adminCalls).toHaveLength(3);
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'awaiting_domain_verification',
      attempts: 3,
    });
    expect(mails(h, NOTICE_TAG)).toHaveLength(1);
  });

  it('"timeout but created": the details read shows the admin exists, so admin add is not called again', async () => {
    const { h } = await setupHarness();
    h.rcClient!.adminOutcomes = ['created_despite_timeout'];
    const r = await buyAndPay(h);
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'admin_pending',
      lastErrorCode: 'rc_unavailable',
    });
    expect(mails(h, NOTICE_TAG)).toHaveLength(0);
    h.clock.advanceMs(MINUTE);
    await h.services.workspaceSetup!.sweep();
    expect(h.rcClient?.adminCalls).toHaveLength(1);
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'awaiting_domain_verification',
      providerCurrentStatus: 'Active',
      providerOrderStatus: 'FETCHING_TOKEN',
    });
    expect(mails(h, NOTICE_TAG)).toHaveLength(1);
  });

  it('details unreadable before a retry: no blind admin add, retried later', async () => {
    const { h } = await setupHarness();
    h.rcClient!.adminOutcomes = ['transient'];
    const r = await buyAndPay(h);
    h.rcClient!.detailsUnavailable = true;
    h.clock.advanceMs(MINUTE);
    await h.services.workspaceSetup!.sweep();
    expect(h.rcClient?.adminCalls).toHaveLength(1);
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'admin_pending',
      attempts: 2,
      lastErrorCode: 'details_network',
    });
  });

  it('permanent error: failed + one board task, no active notice, customer sees «en configuración»', async () => {
    const { h } = await setupHarness();
    h.rcClient!.adminOutcomes = ['error'];
    const r = await buyAndPay(h);
    expect((await h.repos.orders.get(r.orderId))?.state).toBe('active'); // internal meaning unchanged
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'failed',
      lastErrorCode: 'rc_admin_rejected',
      lockToken: null,
    });
    const t = await tasks(h, 'workspace_admin_setup_failed');
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ kind: 'provisioning_failure', orderId: r.orderId });
    expect(t[0]?.refs).toMatchObject({ errorCode: 'rc_admin_rejected', rcOrderId: 'rc-fake-1' });
    expect(JSON.stringify(t[0])).not.toMatch(/Pérez|ana\.contacto/);
    expect(mails(h, NOTICE_TAG)).toHaveLength(0);
    expect(mails(h, 'rc_license_active')).toHaveLength(0);
    const st = await status(h, r.orderId);
    expect(st.active).toBe(false);
    expect(st.customer_status).toBe('in_review');
    expect(st.workspace_setup).toMatchObject({ status: 'failed', customer_status_es: 'en configuración' });
    // Never retried by the sweeps.
    h.clock.advanceMs(24 * 3_600_000);
    await h.services.workspaceSetup!.sweep();
    expect(h.rcClient?.adminCalls).toHaveLength(1);
    expect(await tasks(h, 'workspace_admin_setup_failed')).toHaveLength(1);

    // Mi cuenta: the subscription shows «en configuración», never «vigente».
    const customer = await h.repos.customers.getByLead(r.leadId);
    const ov = await h.services.accounts.overview(customer!.id);
    expect(ov.setupLabels).toEqual({ [r.orderId]: 'en configuración' });
    const html = dashboardPage({
      csrf: 'csrf-fixture',
      now: h.clock.now(),
      customer: ov.customer,
      accounts: [],
      subscriptions: ov.subscriptions.map((s) => ({ s, plan: 'Starter seat', terms: [12] })),
      invoices: [],
      setupLabels: ov.setupLabels,
      contacts: [],
      cases: [],
      conversations: [],
    });
    expect(html).toContain('<dt>Estado</dt><dd>en configuración</dd>');
    expect(html).not.toContain('<dd>vigente</dd>');
    expect(customerOrderStateLabelEs('active', { status: 'failed' })).toBe('en configuración');
    // The licence-active template is refused while the account is being set up.
    const send = await h.services.messaging
      .send({
        leadId: r.leadId,
        threadId: null,
        orderId: r.orderId,
        kind: 'transactional',
        templateId: 'license_active',
        body: null,
        agentId: 'system:order-notices',
        declaresNewCondition: false,
      })
      .catch((e: unknown) => e);
    expect(String((send as Error).message ?? '')).toMatch(/en configuración|being set up/);
  });

  it('retries exhausted (5 attempts): failed + board task', async () => {
    const { h } = await setupHarness();
    h.rcClient!.adminOutcomes = ['transient', 'transient', 'transient', 'transient', 'transient'];
    const r = await buyAndPay(h);
    for (let i = 0; i < 6; i++) {
      h.clock.advanceMs(3_600_000);
      await h.services.workspaceSetup!.sweep();
    }
    expect(h.rcClient?.adminCalls).toHaveLength(5);
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'failed',
      attempts: 5,
      lastErrorCode: 'http_503',
    });
    const t = await tasks(h, 'workspace_admin_setup_failed');
    expect(t).toHaveLength(1);
    expect(t[0]?.refs).toMatchObject({ retriesExhausted: 'true', attempts: '5' });
    expect(mails(h, NOTICE_TAG)).toHaveLength(0);
  });

  it('order released from the balance hold later: same setup path, once', async () => {
    const { h } = await setupHarness({ balanceMinor: 0 });
    const r = await buyAndPay(h);
    expect((await h.repos.orders.get(r.orderId))?.state).toBe('awaiting_balance');
    expect(await setupRow(h, r.orderId)).toBeNull();
    h.rcClient?.setBalance(30_00);
    const run = await h.services.rcRelease!.releasePending();
    expect(run.activated.map((x) => x.ref)).toEqual([r.orderId]);
    expect(h.rcClient?.adminCalls).toHaveLength(1);
    expect(await setupRow(h, r.orderId)).toMatchObject({ status: 'awaiting_domain_verification' });
    expect(mails(h, NOTICE_TAG)).toHaveLength(1);
    expect(mails(h, 'rc_license_active')).toHaveLength(0);
    await h.services.rcRelease!.releasePending();
    await h.services.workspaceSetup!.sweep();
    expect(h.rcClient?.adminCalls).toHaveLength(1);
  });

  it('notice e-mail down: admin created once, notice retried by the sweep and counted only when accepted', async () => {
    const { h } = await setupHarness();
    // The notice e-mail is down after the purchase (the contact e-mail was verified by a code before the QR).
    const r = await prepare(h);
    h.email.fail = true;
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'admin_created',
      noticeSentAt: null,
      lastErrorCode: 'notice_fake_failure',
    });
    h.email.fail = false;
    h.clock.advanceMs(MINUTE);
    await h.services.workspaceSetup!.sweep();
    expect(h.rcClient?.adminCalls).toHaveLength(1);
    expect(mails(h, NOTICE_TAG)).toHaveLength(1);
    expect(await setupRow(h, r.orderId)).toMatchObject({
      status: 'awaiting_domain_verification',
      noticeAttempts: 2,
    });
  });
});

describe('flag off: previous behaviour', () => {
  it('no admin data required, licence-active notice as before, no setup row, no admin call', async () => {
    const { h } = await setupHarness({ flag: false });
    expect(h.services.workspaceSetup).toBeNull();
    const r = await buyAndPay(h, { confirm: { domain: DOMAIN, adminEmail: ADMIN_EMAIL } });
    expect((await h.repos.orders.get(r.orderId))?.state).toBe('active');
    expect(mails(h, 'rc_license_active')).toHaveLength(1);
    expect(mails(h, NOTICE_TAG)).toHaveLength(0);
    expect(await setupRow(h, r.orderId)).toBeNull();
    expect(h.rcClient?.adminCalls).toHaveLength(0);
    const st = await status(h, r.orderId);
    expect(st.active).toBe(true);
    expect(st.workspace_setup).toBeUndefined();
    // Names are accepted (optional) when an updated agent sends them.
    const r2 = await buyAndPay(h);
    expect((await h.repos.orders.get(r2.orderId))?.confirmation?.values).toMatchObject(NAMES);
  });
});

describe('customer status while the DNS steps are pending', () => {
  it('get_order_status names the admin; find_my_order (new chat) does not; the licence-active template is refused', async () => {
    const { h } = await setupHarness();
    const r = await buyAndPay(h);
    expect((await setupRow(h, r.orderId))?.status).toBe('awaiting_domain_verification');
    const st = await status(h, r.orderId);
    expect(st.customer_message).toBe(DNS_PENDING_MESSAGE);
    expect(st.next_step).toContain('Never say the account or licence is active yet');
    expect(st.workspace_setup.note).toContain('never say it is active');
    const found = await lookupView(h, r.orderId);
    expect(found.status).toBe('dns_pending');
    expect(found.customer_message).toBe(DNS_PENDING_MESSAGE.replace(ADMIN_EMAIL, 'tu usuario administrador'));
    expect(found.customer_message).not.toContain(ADMIN_EMAIL);
    for (const m of [st.customer_message, found.customer_message]) expect(m).not.toMatch(/ya está activ/);
    // The account was just created but the notice e-mail is not out yet: same message (admin_created).
    await h.repos.workspaceSetups.transition(
      r.orderId,
      'awaiting_domain_verification',
      'admin_created',
      h.clock.now(),
    );
    expect((await status(h, r.orderId)).customer_status).toBe('dns_pending');
    const send = await h.services.messaging
      .send({
        leadId: r.leadId,
        threadId: null,
        orderId: r.orderId,
        kind: 'transactional',
        templateId: 'license_active',
        body: null,
        agentId: 'system:order-notices',
        declaresNewCondition: false,
      })
      .catch((e: unknown) => e);
    expect(String((send as Error).message ?? '')).toMatch(/DNS steps are pending/);
  });

  it('status mapping: one customer status per setup status of an active order', () => {
    const of = (workspaceSetup: Parameters<typeof customerOrderStatus>[0]['workspaceSetup']) =>
      customerOrderStatus({ state: 'active', paid: true, paymentWindowClosed: false, workspaceSetup });
    expect(of('admin_pending')).toBe('activating');
    expect(of('failed')).toBe('in_review');
    expect(of('admin_created')).toBe('dns_pending');
    expect(of('awaiting_domain_verification')).toBe('dns_pending');
    expect(of('active')).toBe('active');
    expect(of(null)).toBe('active');
    expect(of(undefined)).toBe('active');
  });

  it('copy per status: dns_pending lists only what the code has not seen; active never before', () => {
    const msg = (dnsPending: Parameters<typeof customerStatusMessage>[1]['dnsPending']) =>
      customerStatusMessage('dns_pending', { domain: DOMAIN, confirmationEmailed: true, dnsPending });
    expect(msg({ adminEmail: ADMIN_EMAIL, txtFound: false, mxFound: false })).toBe(DNS_PENDING_MESSAGE);
    expect(msg(null)).toBe(DNS_PENDING_MESSAGE.replace(ADMIN_EMAIL, 'tu usuario administrador'));
    expect(msg({ adminEmail: null, txtFound: false, mxFound: true })).toBe(
      `Recibimos tu pago y ya creamos tu cuenta de Google Workspace para ${DOMAIN}. Para empezar a usarla faltan ` +
        'estos pasos de DNS: 1) entra a admin.google.com con tu usuario administrador y crea tu contraseña con el ' +
        'enlace que te llegó a tu correo de contacto; 2) agrega el registro TXT de verificación que te muestra la ' +
        'consola. Si quieres, te ayudamos con estos pasos.',
    );
    expect(msg({ adminEmail: ADMIN_EMAIL, txtFound: true, mxFound: true })).toBe(
      `Recibimos tu pago y ya creamos tu cuenta de Google Workspace para ${DOMAIN}. Para empezar a usarla falta ` +
        `este paso: 1) entra a admin.google.com con ${ADMIN_EMAIL} y crea tu contraseña con el enlace que te llegó ` +
        'a tu correo de contacto. Si quieres, te ayudamos con este paso.',
    );
    for (const s of ['paid', 'activating', 'in_review', 'pending_payment', 'expired', 'dns_pending'] as const)
      expect(customerStatusMessage(s, { domain: DOMAIN, confirmationEmailed: true })).not.toMatch(
        /ya está activ/,
      );
    expect(customerStatusMessage('active', { domain: DOMAIN, confirmationEmailed: true })).toBe(
      `¡Listo! Recibimos tu pago y tu Google Workspace para ${DOMAIN} ya está activo. Te enviamos la ` +
        'confirmación a tu correo de contacto.',
    );
    expect(customerStatusNextStep('dns_pending', 'find_my_order')).toMatch(
      /^Say customer_message to the customer word for word\. Never say the account or licence is active yet/,
    );
  });

  it('admin-data refusal message per missing/invalid field (neutral Spanish, tú)', () => {
    const m = (missing: string[], invalid: string[] = [], domain: string | null = DOMAIN) =>
      workspaceAdminDataRequestEs({ domain, missing, invalid });
    expect(m(['adminFirstName'])).toBe(
      'Para crear tu cuenta de administrador necesito tu nombre. Con eso genero tu QR.',
    );
    expect(m(['adminLastName'])).toBe(
      'Para crear tu cuenta de administrador necesito tu apellido. Con eso genero tu QR.',
    );
    expect(m(['adminEmail', 'adminFirstName', 'adminLastName', 'contactEmail'])).toBe(
      'Para crear tu cuenta de administrador necesito tu nombre y apellido, el correo que quieres usar como ' +
        `administrador (termina en @${DOMAIN}) y un correo de contacto que ya uses hoy y que no termine en @${DOMAIN}. ` +
        `Ahí te llega el enlace para crear tu contraseña, porque los correos @${DOMAIN} todavía no reciben mensajes. ` +
        'Con eso genero tu QR.',
    );
    expect(m(['adminLastName'], ['contactEmail'])).toBe(
      `Para crear tu cuenta de administrador necesito tu apellido y otro correo de contacto que no termine en @${DOMAIN}. ` +
        `Ahí te llega el enlace para crear tu contraseña, porque los correos @${DOMAIN} todavía no reciben mensajes. ` +
        'Con eso genero tu QR.',
    );
    expect(m(['adminEmail'], [], null)).toBe(
      'Para crear tu cuenta de administrador necesito el correo que quieres usar como administrador (termina en tu ' +
        'dominio). Con eso genero tu QR.',
    );
    for (const x of [m(['adminFirstName']), m([], ['contactEmail'])])
      expect(x).not.toMatch(/usted|formato|identificador|contraseña es/i);
  });
});

describe('DNS watch (pnpm rc:workspace-setup)', () => {
  it('reminders after 24 h and 72 h (once each, only missing records), escalation once at 7 days, then active', async () => {
    const { h, zones } = await setupHarness();
    const r = await buyAndPay(h);
    const setup = h.services.workspaceSetup!;
    const t0 = (await setupRow(h, r.orderId))!.noticeSentAt!.getTime();
    const at = (ms: number) => h.clock.set(new Date(t0 + ms));
    const reminders = () => mails(h, 'workspace_dns_reminder');

    at(DNS_REMINDER_FIRST_MS - 1);
    expect(await setup.checkDomains()).toMatchObject({ checked: 1, reminded: [] });
    at(DNS_REMINDER_FIRST_MS);
    expect((await setup.checkDomains()).reminded).toEqual([r.orderId]);
    await setup.checkDomains();
    expect(reminders()).toHaveLength(1);
    expect(reminders()[0]).toMatchObject({
      to: CONTACT,
      idempotencyKey: `workspace-dns-24h-${r.orderId}`,
      ...workspaceDnsReminderEmailEs({ firstName: 'Ana', domain: DOMAIN, missingTxt: true, missingMx: true }),
    });

    zones[DOMAIN]!.txt = ['v=spf1 -all', 'google-site-verification=fixture-token-0001'];
    at(DNS_REMINDER_SECOND_MS);
    await setup.checkDomains();
    await setup.checkDomains();
    expect(reminders()).toHaveLength(2);
    expect(reminders()[1]).toMatchObject(
      workspaceDnsReminderEmailEs({ firstName: 'Ana', domain: DOMAIN, missingTxt: false, missingMx: true }),
    );
    expect((await setupRow(h, r.orderId))?.dnsTxtFoundAt).toBeInstanceOf(Date);
    // TXT seen: the customer message lists only what is still missing (password step and MX).
    const partial = await status(h, r.orderId);
    expect(partial).toMatchObject({ active: false, customer_status: 'dns_pending' });
    expect(partial.customer_message).toBe(
      `Recibimos tu pago y ya creamos tu cuenta de Google Workspace para ${DOMAIN}. Para empezar a usarla faltan ` +
        `estos pasos de DNS: 1) entra a admin.google.com con ${ADMIN_EMAIL} y crea tu contraseña con el enlace que ` +
        'te llegó a tu correo de contacto; 2) agrega el registro MX (smtp.google.com, prioridad 1) para recibir ' +
        'correo. Si quieres, te ayudamos con estos pasos.',
    );

    at(DNS_ESCALATION_MS);
    expect((await setup.checkDomains()).escalated).toEqual([r.orderId]);
    await setup.checkDomains();
    const esc = await tasks(h, 'workspace_domain_not_verified');
    expect(esc).toHaveLength(1);
    expect(esc[0]).toMatchObject({ kind: 'account_review', refs: { missing: 'mx' } });
    expect(reminders()).toHaveLength(2);

    // Old MX still present: not ready. Google MX only: active.
    zones[DOMAIN]!.mx = ['smtp.google.com', 'mx.mailhost.test'];
    await setup.checkDomains();
    expect((await setupRow(h, r.orderId))?.status).toBe('awaiting_domain_verification');
    zones[DOMAIN]!.mx = ['smtp.google.com'];
    expect((await setup.checkDomains()).activated).toEqual([r.orderId]);
    const row = await setupRow(h, r.orderId);
    expect(row?.status).toBe('active');
    expect(row?.dnsMxFoundAt).toBeInstanceOf(Date);
    const done = await status(h, r.orderId);
    expect(done.workspace_setup.status).toBe('active');
    // Only now «ya está activo» (no confirmation e-mail claim: the setup sends no licence-active e-mail).
    expect(done).toMatchObject({ active: true, customer_status: 'active' });
    expect(done.customer_message).toBe(
      `¡Listo! Recibimos tu pago y tu Google Workspace para ${DOMAIN} ya está activo.`,
    );
    expect((await lookupView(h, r.orderId)).status).toBe('active');
    expect(await setup.checkDomains()).toMatchObject({ checked: 0 });
  });

  it('both records published early: active, no reminders; a failed reminder e-mail is not counted', async () => {
    const { h, zones } = await setupHarness();
    const a = await buyAndPay(h);
    const setup = h.services.workspaceSetup!;
    h.email.fail = true;
    h.clock.advanceMs(DNS_REMINDER_FIRST_MS);
    await setup.checkDomains();
    expect((await setupRow(h, a.orderId))?.reminder24hSentAt).toBeNull();
    h.email.fail = false;
    await setup.checkDomains();
    expect((await setupRow(h, a.orderId))?.reminder24hSentAt).toBeInstanceOf(Date);
    zones[DOMAIN] = {
      ns: ['ns1.example.test'],
      mx: ['aspmx.l.google.com', 'alt1.aspmx.l.google.com'],
      txt: ['google-site-verification=x'],
    };
    expect((await setup.checkDomains()).activated).toEqual([a.orderId]);
    expect(mails(h, 'workspace_dns_reminder')).toHaveLength(1);
  });
});

describe('privacy erasure', () => {
  it('erases the admin names with the order; the setup row holds no personal data and stops being watched', async () => {
    const { h } = await setupHarness();
    const r = await buyAndPay(h);
    const row = await setupRow(h, r.orderId);
    const rowJson = JSON.stringify(row);
    for (const pii of ['Ana', 'Pérez', CONTACT, ADMIN_EMAIL, LEGAL]) expect(rowJson).not.toContain(pii);
    const exported = await h.services.privacy.exportSubject(r.leadId);
    expect(exported.workspaceSetups).toHaveLength(1);
    await cancelSubscriptionsOfLead(h, r.leadId);
    const done = await h.services.privacy.eraseSubject(r.leadId);
    expect(done).toMatchObject({ ordersRedacted: 1 });
    const order = await h.repos.orders.get(r.orderId);
    expect(order?.confirmation?.values).toMatchObject({
      adminFirstName: '[erased]',
      adminLastName: '[erased]',
    });
    expect(JSON.stringify(order)).not.toMatch(/Pérez/);
    h.clock.advanceMs(DNS_REMINDER_FIRST_MS);
    await h.services.workspaceSetup!.checkDomains();
    expect(mails(h, 'workspace_dns_reminder')).toHaveLength(0);
    expect(await setupRow(h, r.orderId)).toMatchObject({ status: 'failed', lastErrorCode: 'order_redacted' });
  });
});
