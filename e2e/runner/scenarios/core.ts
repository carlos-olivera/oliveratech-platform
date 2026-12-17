import type { Json } from '../context.js';
import { API } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import { licenceMails } from './reseller.js';
import {
  ADMIN_FIRST_NAME,
  ADMIN_LAST_NAME,
  acceptTerms,
  confirmAdmin,
  declineDiscount,
  issueCharge,
  orderRow,
  pay,
  pick,
  rcOrders,
  readyForCharge,
  setBilling,
  setContact,
  startPurchase,
  waitSetup,
  waitState,
} from '../flows.js';

/** Approved customer copy of the invoice question (asked word for word before any record). */
export const BILLING_QUESTION =
  '¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón social. Si no nos das NIT y razón social, queda en blanco.';

/** Deny by default: a tool outside the role is not even registered ("not found") or is refused ("forbidden"). */
const denied = (r: { ok: boolean; error: Json }) =>
  !r.ok && (r.error?.code === 'forbidden' || /Tool \S+ not found/.test(String(r.error?.message ?? '')));

const ADMIN_NAMES = { adminFirstName: ADMIN_FIRST_NAME, adminLastName: ADMIN_LAST_NAME };

const isCustomerSafeRefusal = (r: { ok: boolean; error: Json }) =>
  !r.ok &&
  typeof pick(r.error, 'details.customer_message') === 'string' &&
  typeof pick(r.error, 'details.next_step') === 'string';

export const CORE: ScenarioDef[] = [
  {
    id: 'S-SEC-01',
    ref: 'security',
    tier: 'T2',
    title: 'MCP role isolation and authentication',
    expected:
      'web token cannot list WhatsApp conversations; attention token cannot issue charges; no/unknown token → 401',
    run: async (t) => {
      const a = await t.mcp('web', 'list_pending_conversations', {});
      t.check('web_attention: list_pending_conversations denied', denied(a), a.error);
      const b = await t.mcp('attention', 'issue_charge', {
        quote_id: 'quo_00000000-0000-4000-8000-000000000000',
      });
      t.check('attention: issue_charge denied', denied(b), b.error);
      const none = await t.http('POST', `${API}/mcp`, {
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      t.check('no token → 401', none.status === 401, none.status);
      const bogus = await t.http('POST', `${API}/mcp`, {
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer e2esandbox-not-a-registered-token-000000',
        },
        body: '{}',
      });
      t.check('unknown token → 401', bogus.status === 401, bogus.status);
      const health = await t.http('GET', `${API}/healthz`);
      t.check('healthz through the edge', health.status === 200 && health.json?.ok === true);
    },
  },
  {
    id: 'S-PAY-08',
    ref: 'payments: limits unreadable',
    tier: 'T2',
    title: 'Unreadable provider limits refuse the QR (first charge of the phase: cold limits cache)',
    expected:
      'no POST /v1/charges; customer-retryable provider_error with customer_message and next_step; order stays quoted',
    phases: ['default', 'variant'],
    run: async (t) => {
      const p = await readyForCharge(t);
      await t.fault('pay', 'GET /v1/limits', 'unreadable');
      const r = await issueCharge(t, p);
      t.check('refused with provider_error', !r.ok && r.error?.code === 'provider_error', r.error?.code);
      t.check(
        'retryable, attempts_left 3',
        pick(r.error, 'details.retryable') === true && pick(r.error, 'details.attempts_left') === 3,
        r.error?.details,
      );
      t.check('customer-safe copy (customer_message + next_step)', isCustomerSafeRefusal(r));
      const calls = await t.ledger((e) => e.route === 'POST /v1/charges' && e.keys.quoteId === p.quoteId);
      t.check('no charge created at the provider', calls.length === 0, calls.length);
      const limits = await t.ledger((e) => e.route === 'GET /v1/limits');
      t.check('limits were read (cache cold)', limits.length >= 1, limits.length);
      t.check('order still quoted', (await orderRow(t, p.orderId))?.state === 'quoted');
      const again = await issueCharge(t, p);
      t.check('retry after the limits recover issues the QR', again.ok, again.error);
    },
  },
  {
    id: 'S-WEB-01',
    ref: 'flow: web purchase (B7/D2, F2, F3)',
    tier: 'T2',
    title:
      'Web purchase end to end: eligibility → quote → terms → admin → invoice → contact → QR → paid → reseller order → admin add → account notice',
    expected:
      'every step succeeds through the real surfaces; provider/reseller requests match their contracts; reseller calls go through the proxy; ' +
      'right after the reseller order the platform adds the admin (D2: admin/add.json with the confirmed admin, alternate e-mail = contact e-mail), ' +
      'the reseller order becomes Active, the account-created notice goes to the contact e-mail (F3) and nothing says "active" before (F2)',
    timeoutMs: 90_000,
    run: async (t) => {
      const p = await startPurchase(t);
      const dns = (await t.control('GET', '/control/dns-log')) as {
        entries: Array<{ name: string; type: string }>;
      };
      const asked = new Set(dns.entries.filter((e) => e.name === p.domain).map((e) => e.type));
      t.check(
        'eligibility resolved NS, MX and TXT at the DNS simulator',
        ['NS', 'MX', 'TXT'].every((x) => asked.has(x)),
        [...asked],
      );
      t.check(
        'quote amount > 0 in BOB',
        p.amountMinor > 0 && p.quote.quote.currency === 'BOB',
        p.quote.quote,
      );
      t.check(
        'policies to disclose include workspace terms',
        JSON.stringify(p.quote.quote.policies_to_disclose).includes('policy.workspace.terms'),
      );
      t.check('reseller gate reserved the balance', p.fulfillmentMode === 'reserved', p.fulfillmentMode);
      await acceptTerms(t, p);
      const conf = await confirmAdmin(t, p);
      t.check(
        'confirm_provisioning_data next_step carries the approved invoice question',
        String(conf.next_step).includes(BILLING_QUESTION),
      );
      await setBilling(t, p);
      const contact = await setContact(t, p);
      t.check(
        'contact e-mail recorded (masked view only)',
        !!contact && !JSON.stringify(contact).includes(p.contactEmail as string),
        contact,
      );
      await declineDiscount(t, p);
      const c = await issueCharge(t, p);
      t.check(
        'issue_charge → charge_issued',
        c.ok && c.data?.status === 'charge_issued',
        c.error ?? c.data?.status,
      );
      const created = await t.ledger((e) => e.route === 'POST /v1/charges' && e.keys.quoteId === p.quoteId);
      t.check(
        'one POST /v1/charges, request matches the contract',
        created.length === 1 && created[0]?.reqOk === true,
        created.map((e) => e.issues),
      );
      t.check(
        'amount sent = quoted amount',
        Math.round(Number(created[0]?.body?.amount) * 100) === p.amountMinor,
      );
      t.check(
        'description is "Pedido <last 12 of the order id>"',
        created[0]?.body?.description === `Pedido ${p.orderId.slice(-12)}`,
      );
      const simCharge = (await t.control('GET', `/control/charge?quoteId=${p.quoteId}`)) as Json;
      t.check(
        'QR links passed through exactly',
        c.data?.charge?.qr_image_url === simCharge.charge?.qr_image_url &&
          c.data?.charge?.qr_page_url === simCharge.charge?.qr_page_url,
      );
      const paid = (await pay(t, p)) as Json;
      t.check('signed webhook accepted (200)', paid.results?.[0]?.status === 200, paid.results);
      const final = await waitState(
        t,
        p.orderId,
        ['active', 'failed', 'awaiting_human', 'awaiting_balance'],
        30_000,
      );
      t.check('order reaches the post-payment provisioning outcome', !!final, final?.state);
      const ledger = await t.one<Json>(
        "select count(*)::int as n from ledger_entries where order_id = $1 and kind = 'payment_received'",
        [p.orderId],
      );
      t.check('one payment_received ledger entry', ledger?.n === 1, ledger);
      const connects = (await t.control('GET', '/control/proxy')) as Json;
      t.check(
        'reseller calls went through the CONNECT proxy with valid auth',
        connects.connects.some((c2: Json) => c2.authOk && c2.status === 200),
      );
      const add = await t.ledger(
        (e) => e.route === 'POST /api/gapps/:region/add.json' && e.keys.domain === p.domain,
      );
      t.check(
        'one add.json via the tunnel, contract ok (auto-renew=false)',
        add.length === 1 && add[0]?.viaTunnel === true && add[0]?.reqOk === true,
        add.map((e) => e.issues),
      );
      const invoiceReq = await t.waitFor(
        'invoice request e-mail',
        async () => {
          const l = await t.ledger(
            (e) => e.route === 'POST /emails' && e.keys.to === 'facturas@proveedor-facturas.sandbox.test',
          );
          return l.length ? l : null;
        },
        20_000,
      );
      t.check('invoice request e-mailed to the invoicing provider', !!invoiceReq);
      // D2: automatic admin setup right after the reseller order (OT_RC_ADMIN_SETUP_ENABLED).
      const setup = await waitSetup(t, p.orderId, ['awaiting_domain_verification', 'failed', 'active']);
      t.check(
        'workspace setup reached awaiting_domain_verification',
        setup?.status === 'awaiting_domain_verification',
        setup?.status,
      );
      const admin = await t.ledger(
        (e) => e.route === 'POST /api/gapps/:region/admin/add.json' && e.keys.domain === p.domain,
      );
      t.check(
        'D2: one admin/add.json via the tunnel, contract ok, confirmed admin + names, alternate e-mail = contact e-mail',
        admin.length === 1 &&
          admin[0]?.viaTunnel === true &&
          admin[0]?.reqOk === true &&
          admin[0]?.body?.['email-address'] === p.adminEmail &&
          admin[0]?.body?.['first-name'] === ADMIN_FIRST_NAME &&
          admin[0]?.body?.['last-name'] === ADMIN_LAST_NAME &&
          admin[0]?.body?.['alternate-email-address'] === p.contactEmail?.toLowerCase(),
        admin.map((e) => e.issues),
      );
      t.check(
        'admin/add.json came after add.json for the same reseller order',
        !!admin[0] &&
          !!add[0] &&
          admin[0].seq > add[0].seq &&
          admin[0].keys.rcOrderId === add[0].keys.rcOrderId,
      );
      const rc = (await rcOrders(t, p.domain))[0];
      t.check('reseller order Active after the admin add', rc?.currentstatus === 'Active', rc?.orderstatus);
      t.check(
        'provider status read back into the setup row',
        setup?.provider_currentstatus === 'Active',
        setup?.provider_currentstatus,
      );
      const st = await t.must('web', 'get_order_status', { order_id: p.orderId });
      t.check(
        'get_order_status carries the setup status and its next steps',
        st.workspace_setup?.status === 'awaiting_domain_verification' &&
          (st.workspace_setup?.next_steps_es ?? []).length > 0,
        st.workspace_setup,
      );
      t.check(
        'customer told «cuenta creada, faltan pasos de DNS» (dns_pending, active=false), never «ya está activo»',
        st.active === false &&
          st.customer_status === 'dns_pending' &&
          String(st.customer_message).includes('faltan estos pasos de DNS') &&
          !/ya está activ/.test(String(st.customer_message)),
        { active: st.active, customer_status: st.customer_status, msg: st.customer_message },
      );
      const notice = await t.ledger(
        (e) => e.route === 'POST /emails' && e.keys.tag === 'workspace_account_created',
      );
      t.check(
        'F3: account-created notice to the contact e-mail, once',
        notice.length === 1 && notice[0]?.keys.to === p.contactEmail?.toLowerCase(),
        notice.map((e) =>
          e.keys.to === p.adminEmail ? 'admin' : e.keys.to === p.contactEmail ? 'contact' : 'other',
        ),
      );
      t.check(
        'F3: nothing to the new admin mailbox',
        (await t.ledger((e) => e.route === 'POST /emails' && e.keys.to === p.adminEmail)).length === 0,
      );
      t.check(
        'F2: no licence-active e-mail for a new order with the admin setup',
        (await licenceMails(t, p)).length === 0,
      );
    },
  },
  {
    id: 'S-INV-01',
    ref: 'B3',
    tier: 'T2',
    title: 'Invoice choice is asked before the QR; never "sin factura" without asking',
    expected:
      'confirm_provisioning_data returns the approved question in next_step; issue_charge refuses (datos_facturacion_faltantes) with no provider call ' +
      'until a choice is recorded; an explicit blank answer records sin factura and the QR is issued',
    run: async (t) => {
      const p = await startPurchase(t);
      await acceptTerms(t, p);
      const conf = await confirmAdmin(t, p);
      t.check(
        'next_step contains the approved question word for word',
        String(conf.next_step).includes(BILLING_QUESTION),
      );
      const r = await issueCharge(t, p);
      t.check(
        'issue_charge refused without the invoice choice',
        !r.ok && r.error?.code === 'datos_facturacion_faltantes',
        r.error?.code,
      );
      const calls = await t.ledger((e) => e.route === 'POST /v1/charges' && e.keys.quoteId === p.quoteId);
      t.check('no provider call before the choice', calls.length === 0);
      const view = await t.must('web', 'get_billing_details', { order_id: p.orderId }, { cid: p.cid });
      t.check('nothing recorded by default (billing=null)', view.billing === null, view.billing);
      await setBilling(t, p, 'sin_factura');
      await setContact(t, p);
      await declineDiscount(t, p);
      const ok = await issueCharge(t, p);
      t.check('QR issued after the explicit blank answer', ok.ok, ok.error);
      const b = await t.one<Json>('select invoice_requested from billing_identities where order_id = $1', [
        p.orderId,
      ]);
      t.check('recorded as sin factura', b?.invoice_requested === false, b);
    },
  },
  {
    id: 'S-AT-01',
    ref: 'B4',
    tier: 'T2',
    title: 'E-mail addresses keep their «@» (and +, case, spaces) through MCP and the database',
    expected:
      'adminEmail is normalised (trim, lowercase) with its @; a value without @ is refused (invalid:adminEmail), never stored; lead and invoice e-mails keep @ and +',
    run: async (t) => {
      const contact = `Ana.Perez+e2e.${t.run.runSuffix}@Example.com`;
      const p = await startPurchase(t, { contactEmail: contact });
      await acceptTerms(t, p);
      const stripped = p.adminEmail.replace('@', '');
      const bad = await t.mcp('web', 'confirm_provisioning_data', {
        order_id: p.orderId,
        values: { ...ADMIN_NAMES, domain: p.domain, adminEmail: stripped },
        read_back_values: { ...ADMIN_NAMES, domain: p.domain, adminEmail: stripped },
      });
      t.check(
        'an address without @ is refused',
        !bad.ok && JSON.stringify(bad.error?.details ?? {}).includes('adminEmail'),
        bad.error?.details,
      );
      t.check(
        'nothing stored for the refused address',
        (await orderRow(t, p.orderId))?.confirmation === null,
      );
      const spaced = `  Admin.Ops+E2E@${p.domain.toUpperCase()}  `;
      const good = await t.mcp('web', 'confirm_provisioning_data', {
        order_id: p.orderId,
        values: { ...ADMIN_NAMES, domain: p.domain, adminEmail: spaced },
        read_back_values: { ...ADMIN_NAMES, domain: p.domain, adminEmail: spaced.trim() },
      });
      t.check('confirmation accepted', good.ok, good.error);
      const o = await orderRow(t, p.orderId);
      t.check(
        'stored lowercase with @ and +',
        o?.confirmation?.values?.adminEmail === `admin.ops+e2e@${p.domain}`,
        o?.confirmation?.values,
      );
      const lead = await t.one<Json>('select contact_handle from leads where id = $1', [p.leadId]);
      t.check('lead e-mail keeps @ and +', lead?.contact_handle === contact, lead);
      // Same conversation as the purchase: the invoice e-mail must be one verified there (contact verification).
      await t.must(
        'web',
        'set_billing_details',
        {
          order_id: p.orderId,
          document_type: 'CI',
          document_number: '4512378',
          legal_name: 'Cliente Prueba E2E',
          invoice_email: contact,
        },
        { cid: p.cid },
      );
      const b = await t.one<Json>('select invoice_email from billing_identities where order_id = $1', [
        p.orderId,
      ]);
      t.check(
        'invoice e-mail keeps @ and +',
        typeof b?.invoice_email === 'string' && b.invoice_email.toLowerCase() === contact.toLowerCase(),
        b,
      );
    },
  },
  {
    id: 'S-WEB-02',
    ref: 'decision 6 (web contact e-mail)',
    tier: 'T2',
    title: 'Web: issue_charge refuses without a contact e-mail; an address on the new domain is refused',
    expected:
      'datos_contacto_faltantes (missing contact_email, approved customer_message, next_step with set_contact_details), no provider call; ' +
      'set_contact_details refuses an address on the domain being bought (contact_email_on_new_domain); with the e-mail recorded the QR is issued',
    run: async (t) => {
      const p = await readyForCharge(t, { contactEmail: null });
      const r = await issueCharge(t, p);
      t.check(
        'refused with datos_contacto_faltantes (missing contact_email)',
        !r.ok &&
          r.error?.code === 'datos_contacto_faltantes' &&
          JSON.stringify(pick(r.error, 'details.missing')) === '["contact_email"]',
        r.ok ? 'charge_issued' : r.error,
      );
      t.check(
        'approved customer_message and a next_step that names set_contact_details',
        isCustomerSafeRefusal(r) &&
          String(pick(r.error, 'details.customer_message')).startsWith(
            'Antes de generar el QR necesito un correo de contacto',
          ) &&
          String(pick(r.error, 'details.next_step')).includes('set_contact_details'),
      );
      const calls = await t.ledger((e) => e.route === 'POST /v1/charges' && e.keys.quoteId === p.quoteId);
      t.check('no provider call without a contact e-mail', calls.length === 0, calls.length);
      const onDomain = await t.mcp('web', 'set_contact_details', {
        order_id: p.orderId,
        contact_email: `contacto@${p.domain}`,
        customer_confirmed: true,
      });
      t.check(
        'an address on the new domain is refused (contact_email_on_new_domain)',
        !onDomain.ok && JSON.stringify(onDomain.error?.details ?? {}).includes('contact_email_on_new_domain'),
        onDomain.error,
      );
      await setContact(t, p, t.email('contacto2'));
      await declineDiscount(t, p);
      const ok = await issueCharge(t, p);
      t.check('with a contact e-mail the QR is issued', ok.ok, ok.error);
    },
  },
  {
    id: 'S-F8-01',
    ref: 'F8, decision 6 (admin before the QR)',
    tier: 'T2',
    title: 'issue_charge refuses without confirmed admin data (web and WhatsApp sales)',
    expected:
      'with OT_RC_ADMIN_SETUP_ENABLED=true: workspace_admin_data_missing (charged=false, missing adminEmail/names) with a customer_message ' +
      '(«Para crear tu cuenta de administrador necesito tu nombre y apellido …») and a next_step pointing to ' +
      'confirm_provisioning_data; no provider call; after the confirmation the QR is issued',
    run: async (t) => {
      for (const role of ['web', 'sales'] as const) {
        const p = await startPurchase(
          t,
          role === 'sales'
            ? { role, waNumber: `5917${Math.floor(1_000_000 + Math.random() * 8_999_999)}` }
            : { role },
        );
        await acceptTerms(t, p);
        await setBilling(t, p);
        await setContact(t, p);
        const r = await issueCharge(t, p);
        t.check(
          `${role}: refused before the admin data is confirmed (workspace_admin_data_missing, nothing charged)`,
          !r.ok &&
            r.error?.code === 'workspace_admin_data_missing' &&
            pick(r.error, 'details.charged') === false &&
            String(pick(r.error, 'details.next_step')).includes('confirm_provisioning_data'),
          r.ok ? 'charge_issued' : r.error?.code,
        );
        t.check(
          `${role}: the refusal carries a customer_message asking for the admin data (tú)`,
          !r.ok &&
            String(pick(r.error, 'details.customer_message')).startsWith(
              'Para crear tu cuenta de administrador necesito tu nombre y apellido',
            ),
          r.ok ? null : pick(r.error, 'details.customer_message'),
        );
        const calls = await t.ledger((e) => e.route === 'POST /v1/charges' && e.keys.quoteId === p.quoteId);
        t.check(`${role}: no provider call`, calls.length === 0, calls.length);
        await confirmAdmin(t, p);
        await declineDiscount(t, p);
        const ok = await issueCharge(t, p);
        t.check(`${role}: QR issued once the admin data is confirmed`, ok.ok, ok.error);
      }
    },
  },
  {
    id: 'S-TERMS-01',
    ref: 'terms_not_accepted (main 8a14748)',
    tier: 'T2',
    title:
      'Accepting outdated policies returns the exact expected policies, and the retry with them succeeds',
    expected:
      'accept_quote_terms with a wrong version → terms_not_accepted with details.expected_policies (doc_id, version, content_hash) equal to the ' +
      'policies disclosed with the quote and a next_step; retrying with expected_policies succeeds; no escalation',
    run: async (t) => {
      const p = await startPurchase(t);
      const disclosed = p.quote.quote.policies_to_disclose as Json[];
      const wrong = disclosed.map((x: Json) => ({ ...x, version: Number(x.version) + 1 }));
      const r = await t.mcp(
        'web',
        'accept_quote_terms',
        { order_id: p.orderId, quote_id: p.quoteId, accepted_policies: wrong },
        { cid: p.cid },
      );
      const expectedPolicies = pick(r.error, 'details.expected_policies') as Json[] | undefined;
      t.check(
        'refused with terms_not_accepted',
        !r.ok && r.error?.code === 'terms_not_accepted',
        r.error?.code,
      );
      t.check(
        'expected_policies = disclosed policies (doc_id, version, content_hash)',
        Array.isArray(expectedPolicies) &&
          expectedPolicies.length === disclosed.length &&
          disclosed.every((d: Json) =>
            expectedPolicies.some(
              (e: Json) =>
                e.doc_id === d.doc_id && e.version === d.version && e.content_hash === d.content_hash,
            ),
          ),
        { expectedPolicies, disclosed },
      );
      t.check(
        'next_step tells the agent to retry with expected_policies',
        String(pick(r.error, 'details.next_step')).includes('expected_policies'),
      );
      const retry = await t.mcp(
        'web',
        'accept_quote_terms',
        { order_id: p.orderId, quote_id: p.quoteId, accepted_policies: expectedPolicies ?? [] },
        { cid: p.cid },
      );
      t.check('retry with expected_policies accepted', retry.ok, retry.error);
      const esc = await t.db<Json>('select id from board_tasks where order_id = $1', [p.orderId]);
      t.check('no task or escalation', esc.length === 0, esc);
    },
  },
];
