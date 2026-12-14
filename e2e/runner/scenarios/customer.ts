import { randomBytes } from 'node:crypto';
import type { Json, TestCtx } from '../context.js';
import { API } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import { issueCharge, pick, type Purchase, purchaseToActive, readyForCharge, waitSetup } from '../flows.js';
import { accountMails } from './reseller.js';

const WEB_ORIGIN = 'https://www.sandbox.test';

/** Buyer data that a coarse status answer must never carry. */
function leaksBuyerData(text: string, p: Purchase) {
  return [
    '4512378',
    'Cliente Prueba',
    p.contactEmail ?? '@@',
    p.adminEmail,
    p.orderId,
    p.quoteId,
    String(p.amountMinor),
  ].some((x) => text.includes(x));
}

async function noEscalation(t: TestCtx, p: Purchase) {
  const esc = await t.db<Json>(
    "select id from board_tasks where order_id = $1 and kind = 'escalation' and reason like 'case%'",
    [p.orderId],
  );
  t.check('no escalation or case', esc.length === 0, esc.length);
}

/** customer_status of the order as get_order_status (same conversation) reports it. */
async function customerStatus(t: TestCtx, p: Purchase) {
  return (await t.must('web', 'get_order_status', { order_id: p.orderId }, { cid: p.cid })).customer_status;
}

export const CUSTOMER: ScenarioDef[] = [
  {
    id: 'S-NOTE-01',
    ref: 'F1',
    tier: 'T2',
    title: 'A web notice counted as sent must have been delivered (by e-mail to the contact e-mail)',
    expected:
      'anonymous web-chat lead with a contact e-mail: the payment confirmation is delivered by e-mail to the contact e-mail ' +
      '(tag order_payment_confirmed); every outbox row of the order recorded as sent has a matching e-mail at the sink',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p, final } = await purchaseToActive(t, { anonymousLead: true });
      t.check('order active', final?.state === 'active', final?.state);
      const msg = await t.waitFor('payment_confirmed message settled', async () => {
        const m = await t.one<Json>(
          "select id, status, channel from outbox where order_id = $1 and template_id = 'payment_confirmed'",
          [p.orderId],
        );
        return m && m.status !== 'queued' ? m : null;
      });
      t.check('payment confirmation written to the outbox', !!msg, msg);
      if (msg?.status === 'pending_approval') {
        const approved = await t.ops('board', ['approve-draft', msg.id]);
        t.check('board approve-draft succeeded', approved.code === 0, approved.stderr.slice(-300));
      }
      const rows = await t.db<Json>(
        "select id, template_id, status, channel from outbox where order_id = $1 and channel <> 'whatsapp'",
        [p.orderId],
      );
      const sent = rows.filter((r) => r.status === 'sent');
      t.check(
        'payment confirmation recorded as sent',
        sent.some((r) => r.template_id === 'payment_confirmed'),
        rows,
      );
      const mails = await t.waitFor(
        'order notice e-mails',
        async () => {
          const l = await t.ledger(
            (e) =>
              e.route === 'POST /emails' && /^order_/.test(e.keys.tag ?? '') && e.keys.to === p.contactEmail,
          );
          return l.length >= sent.length ? l : null;
        },
        8000,
      );
      t.check(
        'F1: every outbox row recorded as sent has an e-mail to the contact e-mail',
        !!mails && mails.length === sent.length && sent.length > 0,
        { sent: sent.map((r) => r.template_id), mails: mails?.map((e) => e.keys.tag) },
      );
    },
  },
  {
    id: 'S-NOTE-02',
    ref: 'F3',
    tier: 'T2',
    title:
      'Customer notices go to the contact e-mail, never to the new admin mailbox (which cannot receive mail yet)',
    expected:
      'account-created e-mail (admin setup) and every other customer e-mail to the contact e-mail; zero e-mails to the admin address',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p } = await purchaseToActive(t);
      await waitSetup(t, p.orderId, ['awaiting_domain_verification', 'failed']);
      const mails = await accountMails(t, p);
      t.check(
        'account-created notice to the contact e-mail',
        mails.length === 1 && mails[0]?.keys.to === p.contactEmail,
        mails.map((e) => (e.keys.to === p.adminEmail ? 'admin' : 'other')),
      );
      const toAdmin = await t.ledger((e) => e.route === 'POST /emails' && e.keys.to === p.adminEmail);
      t.check('zero e-mails to the admin mailbox', toAdmin.length === 0, toAdmin.length);
    },
  },
  {
    id: 'S-NOTE-03',
    ref: 'F3 (returning customer)',
    tier: 'T2',
    title:
      "Returning customer buys a second domain: its notice goes to the contact, never to the first domain's admin mailbox",
    expected:
      'the account-created notice of the second order goes to the contact e-mail; nothing to the admin mailbox of either domain',
    timeoutMs: 120_000,
    run: async (t) => {
      const contact = t.email('cliente-recurrente');
      const first = await purchaseToActive(t, { domain: t.domain('s-note-03-a'), contactEmail: contact });
      const second = await purchaseToActive(t, { domain: t.domain('s-note-03-b'), contactEmail: contact });
      t.check('same lead for both purchases (same contact e-mail)', first.p.leadId === second.p.leadId);
      await waitSetup(t, second.p.orderId, ['awaiting_domain_verification', 'failed']);
      const mails = await accountMails(t, second.p);
      t.check(
        'second notice to the contact e-mail',
        mails.length === 1 && mails[0]?.keys.to === contact,
        mails.map((e) =>
          e.keys.to === first.p.adminEmail
            ? 'admin of the FIRST domain'
            : e.keys.to === second.p.adminEmail
              ? 'admin of this domain'
              : 'other',
        ),
      );
      const toAdmins = await t.ledger(
        (e) =>
          e.route === 'POST /emails' &&
          (e.keys.to === first.p.adminEmail || e.keys.to === second.p.adminEmail),
      );
      t.check('nothing to either admin mailbox', toAdmins.length === 0, toAdmins.length);
    },
  },
  {
    id: 'S-LOOKUP-01',
    ref: 'B5',
    tier: 'T2',
    title: '«ya pagué» in a new chat: domain, then the contact e-mail (find_my_order)',
    expected:
      'new conversation: find_my_order(domain) → need_contact_email; (domain, wrong e-mail) → not_found; (domain, contact e-mail) → found with ' +
      'the same customer_status as get_order_status; no buyer data, ids or amounts; no escalation',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p } = await purchaseToActive(t);
      const cid = t.conversationId();
      const a = await t.mcp('web', 'find_my_order', { domain: p.domain }, { cid });
      t.check(
        'domain alone → need_contact_email',
        a.ok && a.data?.status === 'need_contact_email',
        a.data ?? a.error,
      );
      const wrong = await t.mcp(
        'web',
        'find_my_order',
        { domain: p.domain, contact_email: t.email('otro') },
        { cid },
      );
      t.check(
        'wrong contact e-mail → not_found (no oracle)',
        wrong.ok && wrong.data?.status === 'not_found',
        wrong.data?.status,
      );
      const b = await t.mcp(
        'web',
        'find_my_order',
        { domain: p.domain, contact_email: p.contactEmail },
        { cid },
      );
      const expected = await customerStatus(t, p);
      t.check(
        'found with the real customer status',
        b.ok && b.data?.found === true && b.data?.status === expected,
        { got: b.data?.status, expected },
      );
      t.check(
        'customer_message + next_step present',
        typeof b.data?.customer_message === 'string' && typeof b.data?.next_step === 'string',
      );
      t.check(
        'no buyer data, ids or amounts in any answer',
        !leaksBuyerData(JSON.stringify([a.data, wrong.data, b.data]), p),
      );
      await noEscalation(t, p);
    },
  },
  {
    id: 'S-LOOKUP-02',
    ref: 'F4',
    tier: 'T2',
    title: '«ya pagué» in a new chat with only the 12-character order reference (Pedido …)',
    expected:
      'find_my_order(order_ref) alone → need_domain (asks for the domain, no error, no escalation); (order_ref, wrong domain) → not_found; ' +
      '(order_ref, domain) → found with the real customer status; the payment reference KPY-… is not an accepted key (the agent asks for the domain)',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p, charge } = await purchaseToActive(t);
      const ref = p.orderId.slice(-12);
      const cid = t.conversationId();
      const a = await t.mcp('web', 'find_my_order', { order_ref: ref }, { cid });
      t.check(
        'reference alone → need_domain (a question, not an error)',
        a.ok && a.data?.status === 'need_domain',
        a.data ?? a.error,
      );
      const wrong = await t.mcp(
        'web',
        'find_my_order',
        { order_ref: ref, domain: t.domain('otro') },
        { cid },
      );
      t.check(
        'reference + another domain → not_found',
        wrong.ok && wrong.data?.status === 'not_found',
        wrong.data?.status,
      );
      const b = await t.mcp(
        'web',
        'find_my_order',
        { order_ref: ref.toUpperCase(), domain: p.domain },
        { cid },
      );
      const expected = await customerStatus(t, p);
      t.check(
        'reference + domain → found with the real status',
        b.ok && b.data?.found === true && b.data?.status === expected,
        { got: b.data?.status, expected },
      );
      t.check(
        'no buyer data, ids or amounts',
        !leaksBuyerData(JSON.stringify([a.data, wrong.data, b.data]), p),
      );
      const kpy = charge?.charge?.provider_reference as string | undefined;
      const k = await t.mcp(
        'web',
        'find_my_order',
        { order_ref: kpy ?? 'KPY-0000000000000000' },
        { cid: t.conversationId() },
      );
      t.check(
        'payment reference KPY-… refused as input with a fix-it next_step (no customer-facing validation text)',
        !k.ok && k.error?.code === 'invalid_input' && typeof pick(k.error, 'details.next_step') === 'string',
        k.error?.code,
      );
      await noEscalation(t, p);
    },
  },
  {
    id: 'S-LOOKUP-03',
    ref: 'F4',
    tier: 'T2',
    title: '«ya pagué» in a new chat from the same browser visit: the QR link alone',
    expected:
      'find_my_order(qr_link = the QR page link, or its .png image form) → found with the real status; an unknown link → not_found',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p, charge } = await purchaseToActive(t);
      const page = charge?.charge?.qr_page_url as string;
      const expected = await customerStatus(t, p);
      const a = await t.mcp('web', 'find_my_order', { qr_link: page }, { cid: t.conversationId() });
      t.check(
        'QR page link → found',
        a.ok && a.data?.found === true && a.data?.status === expected,
        a.data?.status,
      );
      const b = await t.mcp('web', 'find_my_order', { qr_link: `${page}.png` }, { cid: t.conversationId() });
      t.check('QR image link (.png) → found', b.ok && b.data?.found === true, b.data?.status);
      const c = await t.mcp(
        'web',
        'find_my_order',
        { qr_link: `${page.slice(0, -4)}zzzz` },
        { cid: t.conversationId() },
      );
      t.check('unknown link → not_found', c.ok && c.data?.status === 'not_found', c.data?.status);
      t.check('no buyer data', !leaksBuyerData(JSON.stringify([a.data, b.data, c.data]), p));
      await noEscalation(t, p);
    },
  },
  {
    id: 'S-LOOKUP-04',
    ref: 'B5 (only the contact e-mail)',
    tier: 'T2',
    title:
      '«ya pagué» remembering only the contact e-mail: one-time code by e-mail, bound to the conversation',
    expected:
      'send_order_lookup_code answers the same for a known and an unknown e-mail (no oracle) and e-mails a 6-digit code only to the known ' +
      'contact e-mail; the code works only in the conversation that requested it (another conversation → code_invalid) and is single-use',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p } = await purchaseToActive(t);
      const cid = t.conversationId();
      const unknown = await t.mcp(
        'web',
        'send_order_lookup_code',
        { contact_email: t.email('desconocido') },
        { cid: t.conversationId() },
      );
      const known = await t.mcp('web', 'send_order_lookup_code', { contact_email: p.contactEmail }, { cid });
      t.check(
        'same answer for a known and an unknown e-mail',
        known.ok &&
          unknown.ok &&
          known.data?.customer_message === unknown.data?.customer_message &&
          known.data?.status === unknown.data?.status,
        [known.data?.status, unknown.data?.status],
      );
      const mail = await t.waitFor(
        'lookup code e-mail',
        async () => {
          const l = await t.ledger((e) => e.route === 'POST /emails' && e.keys.tag === 'order_lookup_code');
          return l.length ? l : null;
        },
        8000,
      );
      t.check(
        'exactly one code e-mail, to the contact e-mail',
        mail?.length === 1 && mail[0]?.keys.to === p.contactEmail,
        mail?.map((e) => e.keys.to === p.contactEmail),
      );
      const code = /\b(\d{6})\b/.exec(JSON.stringify(mail?.[0]?.body ?? ''))?.[1];
      t.check('6-digit code in the e-mail', !!code);
      if (!code) return;
      const other = await t.mcp('web', 'find_my_order', { lookup_code: code }, { cid: t.conversationId() });
      t.check(
        'code from another conversation → code_invalid',
        other.ok && other.data?.status === 'code_invalid',
        other.data?.status,
      );
      const ok = await t.mcp('web', 'find_my_order', { lookup_code: code }, { cid });
      t.check(
        'code in the same conversation → found',
        ok.ok && ok.data?.found === true && ok.data?.status === (await customerStatus(t, p)),
        ok.data?.status,
      );
      const again = await t.mcp('web', 'find_my_order', { lookup_code: code }, { cid });
      t.check('single use', again.ok && again.data?.status === 'code_invalid', again.data?.status);
      t.check('no buyer data', !leaksBuyerData(JSON.stringify([known.data, ok.data]), p));
      await noEscalation(t, p);
    },
  },
  {
    id: 'S-STATUS-01',
    ref: 'B6',
    tier: 'T2',
    title: 'The web widget sees the payment of its conversation (public payment status)',
    expected:
      'GET /public/web-agent/payment-status?cid=<conversation> (allowed origin) gives {status, domain} of the order made in that conversation; ' +
      'another conversation gets status none and no domain; a foreign origin gets 403',
    timeoutMs: 90_000,
    run: async (t) => {
      const cid = `conv_${randomBytes(12).toString('hex')}`;
      const { p, final } = await purchaseToActive(t, { cid });
      t.check('order active', final?.state === 'active');
      const route = `${API}/public/web-agent/payment-status`;
      const r = await t.http('GET', `${route}?cid=${cid}`, {
        headers: { origin: WEB_ORIGIN },
        clientIp: '198.51.100.61',
      });
      t.check(
        'status 200 with CORS for the allowed origin',
        r.status === 200 && r.headers.get('access-control-allow-origin') === WEB_ORIGIN,
        r.status,
      );
      t.check(
        'payment state (paid/active) and domain exposed for the conversation',
        ['paid', 'active'].includes(r.json?.status) && r.json?.domain === p.domain,
        r.json,
      );
      t.check(
        'only status and domain (no ids, amounts or contact data)',
        Object.keys(r.json ?? {})
          .sort()
          .join(',') === 'domain,status',
        Object.keys(r.json ?? {}),
      );
      const otherCid = `conv_${randomBytes(12).toString('hex')}`;
      const other = await t.http('GET', `${route}?cid=${otherCid}`, {
        headers: { origin: WEB_ORIGIN },
        clientIp: '198.51.100.63',
      });
      t.check(
        'another conversation: none, no domain',
        other.status === 200 && other.json?.status === 'none' && other.json?.domain === null,
        other.json,
      );
      const foreign = await t.http('GET', `${route}?cid=${cid}`, {
        headers: { origin: 'https://evil.sandbox.test' },
        clientIp: '198.51.100.62',
      });
      t.check('foreign origin → 403', foreign.status === 403, foreign.status);
    },
  },
  {
    id: 'S-XFER-01',
    ref: 'F5 (closed in production 11 Dec 2026)',
    tier: 'T2',
    title:
      'Domain with Google MX, production configuration: no automatic sale, a manual review offered before any quote',
    expected:
      'check_eligibility: eligible=false, google_mx_manual_review, customer_message (Google records seen, maybe an old ' +
      'account, a person reviews it; no claim of an active licence or another provider) + next_step; create_quote → ' +
      'google_mx_manual_review with the same copy; no order, no charge, no reseller call, no task opened by the platform',
    run: async (t) => {
      // xfer-: the DNS simulator answers the suite MX (aspmx.l.google.com), matched by the production suffixes.
      const domain = t.domain('xfer-s-xfer-01');
      const lead = await t.must('web', 'upsert_lead', {
        channel: 'email',
        handle: t.email('xfer'),
        locale: 'es',
      });
      const elig = await t.must('web', 'check_eligibility', { product_type: 'workspace', facts: { domain } });
      t.check(
        'not eligible: google_mx_manual_review with customer_message and next_step',
        elig.eligible === false &&
          (elig.reasons ?? []).includes('google_mx_manual_review') &&
          typeof elig.details?.customer_message === 'string' &&
          typeof elig.details?.next_step === 'string',
        elig,
      );
      const msg = String(elig.details?.customer_message ?? '');
      t.check(
        'neutral copy that offers a manual review (no active licence or other provider claimed)',
        /registros de Google/.test(msg) &&
          /una persona del equipo/i.test(msg) &&
          !/proveedor|transferencia/.test(msg),
        msg,
      );
      const q = await t.mcp('web', 'create_quote', {
        lead_id: lead.lead_id,
        product_type: 'workspace',
        sku: 'ws-starter',
        quantity: 1,
        term_months: 12,
        facts: { domain },
      });
      t.check(
        'create_quote refused: google_mx_manual_review, same customer_message, next_step forbids quote and charge',
        !q.ok &&
          q.error?.code === 'google_mx_manual_review' &&
          pick(q.error, 'details.customer_message') === msg &&
          /Do NOT create a quote/.test(String(pick(q.error, 'details.next_step'))),
        q.ok ? 'quoted' : q.error?.code,
      );
      const orders = await t.db<Json>("select id from orders where facts->>'domain' = $1", [domain]);
      t.check('no order row for the domain', orders.length === 0, orders.length);
      const tasks = await t.db<Json>('select id from board_tasks where lead_id = $1', [lead.lead_id]);
      t.check(
        'no task opened on its own (a person only if the customer accepts)',
        tasks.length === 0,
        tasks.length,
      );
      t.check(
        'no charge and no reseller call',
        (
          await t.ledger(
            (e) =>
              e.route === 'POST /v1/charges' ||
              (e.route === 'POST /api/gapps/:region/add.json' && e.keys.domain === domain),
          )
        ).length === 0,
      );
    },
  },
  {
    id: 'S-XFER-02',
    ref: 'F5 (own customer, detection on)',
    tier: 'T2',
    title:
      'Our own customer whose domain now has the suite MX is not refused for manual review: renewal quoted, new quote held for a person',
    expected:
      'after the purchase the domain answers the suite MX; check_eligibility (no customer context) says google_mx_manual_review, but ' +
      "request_renewal_quote of the customer's active subscription is quoted (renewal_of_own_subscription) and a new quote of the " +
      'same customer for that domain is held for a person (existing tenant), never google_mx_manual_review',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p, final } = await purchaseToActive(t);
      t.check('order active', final?.state === 'active', final?.state);
      const customer = await t.one<Json>('select id from customers where lead_id = $1', [p.leadId]);
      const sub = await t.waitFor(
        'active subscription of the domain',
        async () =>
          (await t.one<Json>("select id, seats from subscriptions where domain = $1 and status = 'active'", [
            p.domain,
          ])) ?? null,
        15_000,
      );
      t.check('customer and active subscription', !!customer && !!sub);
      if (!customer || !sub) return;
      // The customer finished the DNS steps: the domain's MX now points to the suite (as in production).
      await t.control('POST', '/control/dns/suite-mx', { domain: p.domain });
      const elig = await t.must('web', 'check_eligibility', {
        product_type: 'workspace',
        facts: { domain: p.domain },
      });
      t.check(
        'without customer context the domain gets the manual review (google_mx_manual_review)',
        elig.eligible === false && (elig.reasons ?? []).includes('google_mx_manual_review'),
        elig.reasons,
      );
      // Stands in for the «Mi cuenta» hand-off that binds a web conversation to the customer.
      const cid = t.conversationId();
      await t.mutate(
        'insert into web_conversation_links (correlation_id, lead_id, customer_id, first_seen_at) values ($1, $2, $3, now())',
        [cid, p.leadId, customer.id],
        'bind a web conversation to the customer (stands in for the «Mi cuenta» hand-off)',
      );
      const renewal = await t.mcp('web', 'request_renewal_quote', { subscription_id: sub.id }, { cid });
      t.check(
        'renewal of the own subscription quoted (renewal_of_own_subscription), not refused for manual review',
        renewal.ok && (renewal.data?.eligibility_notes ?? []).includes('renewal_of_own_subscription'),
        renewal.ok ? renewal.data?.eligibility_notes : renewal.error?.code,
      );
      const more = await t.mcp(
        'web',
        'create_quote',
        {
          lead_id: p.leadId,
          product_type: 'workspace',
          sku: 'ws-starter',
          quantity: 1,
          term_months: 12,
          facts: { domain: p.domain },
        },
        { cid: p.cid },
      );
      t.check(
        'new quote of the same customer for its domain: held for a person, not google_mx_manual_review',
        more.ok &&
          (more.data?.eligibility_notes ?? []).includes('existing_tenant_detected_transfer_required') &&
          more.data?.order_state !== 'quoted',
        more.ok ? [more.data?.order_state, more.data?.eligibility_notes] : more.error?.code,
      );
    },
  },
  {
    id: 'S-UTM-01',
    ref: 'F7',
    tier: 'T2',
    title: 'Campaign attribution reaches the payment events; web and server use the same event names',
    expected:
      'the server-side charge event of a visitor who arrived with utm_* carries those utm_* values, and its name matches the web event (charge_qr_issued)',
    knownBug:
      'F7: UTM parameters are not carried to the server events and the names differ (charge_issued vs charge_qr_issued)',
    timeoutMs: 60_000,
    run: async (t) => {
      const anon = `anon-${randomBytes(8).toString('hex')}`;
      const relay = await t.http('POST', `${API}/public/analytics/event`, {
        headers: { origin: WEB_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          event: 'charge_qr_issued',
          distinct_id: anon,
          properties: { path: '/planes', utm_source: 'e2e', utm_campaign: 's-utm-01' },
        }),
        clientIp: '198.51.100.71',
      });
      t.check('landing relay accepted the web event (204)', relay.status === 204, relay.status);
      // Monthly term: an amount no other scenario charges (they are all annual), so a late analytics batch of
      // another scenario cannot match.
      const p = await readyForCharge(t, { termMonths: 1 });
      const c = await issueCharge(t, p);
      t.check('QR issued', c.ok);
      const batch = await t.waitFor(
        'server charge event',
        async () => {
          const l = await t.ledger((e) => e.route === 'POST /batch/' && /charge/.test(e.keys.events ?? ''));
          const events = l
            .flatMap((e) => (e.body?.batch ?? []) as Json[])
            .filter((ev: Json) => /charge/.test(ev.event) && ev.properties?.amount_minor === p.amountMinor);
          return events.length ? events : null;
        },
        20_000,
      );
      t.check('server charge event exported to analytics', !!batch);
      const ev = batch?.[0];
      const web = await t.ledger((e) => e.route === 'POST /i/v0/e/' && e.keys.events === 'charge_qr_issued');
      t.check(
        'web event forwarded with its utm_*',
        web.some((e) => e.body?.properties?.utm_source === 'e2e'),
      );
      t.knownBug(
        'server charge event carries utm_source',
        ev?.properties?.utm_source === 'e2e',
        'F7: no attribution on server events',
        Object.keys(ev?.properties ?? {}),
      );
      t.knownBug(
        'one event name for the QR on web and server',
        ev?.event === 'charge_qr_issued',
        'F7: server charge_issued vs web charge_qr_issued',
        ev?.event,
      );
    },
  },
  {
    id: 'S-ADMIN-01',
    ref: 'admin endpoints',
    tier: 'T2',
    title: 'Finance release and limits endpoints: separate tokens, refusal without them',
    expected:
      'no token or a wrong token → 401 on both; the limits token reads limits; the release token does not open the limits endpoint',
    run: async (t) => {
      const ip = (n: number) => `198.51.100.${80 + n}`;
      const noTok = await t.http('POST', `${API}/admin/rc/release-pending`, { body: '{}', clientIp: ip(1) });
      t.check('release without token → 401', noTok.status === 401, noTok.status);
      const limits = await t.http('GET', `${API}/admin/rc/limits`, {
        headers: { authorization: `Bearer ${t.secret('OT_RC_LIMITS_ADMIN_TOKEN')}` },
        clientIp: ip(2),
      });
      t.check('limits token reads the limits', limits.status === 200, limits.status);
      const cross = await t.http('GET', `${API}/admin/rc/limits`, {
        headers: { authorization: `Bearer ${t.secret('OT_FINANCE_RELEASE_TOKEN')}` },
        clientIp: ip(3),
      });
      t.check('release token does not open the limits endpoint', cross.status === 401, cross.status);
      const dry = await t.http('POST', `${API}/admin/rc/release-pending`, {
        headers: {
          authorization: `Bearer ${t.secret('OT_FINANCE_RELEASE_TOKEN')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ dry_run: true }),
        clientIp: ip(4),
      });
      t.check('release dry run with the finance token → 200', dry.status === 200, dry.json);
    },
  },
  {
    id: 'S-EL-01',
    ref: 'web agent post-call webhook',
    tier: 'T2',
    title: 'ElevenLabs post-call webhook: signed → recorded; bad HMAC → 401; other agent → ignored',
    expected:
      '200 + web_conversations row for the allow-listed agent; 401 with a wrong signature; 200 ignored (no row) for another agent id',
    run: async (t) => {
      const { elevenLabsSignatureHeader } = await import('../../lib/signing.js');
      const secret = t.secret('ELEVENLABS_WEBHOOK_SECRET');
      const post = (agentId: string, conversationId: string, sign: 'good' | 'bad') => {
        const raw = JSON.stringify({
          type: 'post_call_transcription',
          event_timestamp: Math.floor(Date.now() / 1000),
          data: {
            agent_id: agentId,
            conversation_id: conversationId,
            metadata: { start_time_unix_secs: Math.floor(Date.now() / 1000) - 120, call_duration_secs: 95 },
            analysis: {
              transcript_summary: 'Consulta de precios (resumen de prueba).',
              call_successful: 'success',
            },
            conversation_initiation_client_data: {
              dynamic_variables: { ot_mode: 'chat', ot_sid: `sid_${randomBytes(10).toString('hex')}` },
            },
          },
        });
        const header = elevenLabsSignatureHeader(
          sign === 'good' ? secret : `${secret}-wrong`,
          Math.floor(Date.now() / 1000),
          raw,
        );
        return t.http('POST', `${API}/webhooks/elevenlabs/post-call`, {
          headers: { 'content-type': 'application/json', 'elevenlabs-signature': header },
          body: raw,
        });
      };
      const cid = t.conversationId();
      const ok = await post('agent_e2e_sandbox_0001', cid, 'good');
      t.check('signed → 200', ok.status === 200, ok.status);
      const row = await t.one<Json>(
        'select channel, duration_secs from web_conversations where conversation_id = $1',
        [cid],
      );
      t.check(
        'usage row recorded (chat, 95 s)',
        row?.channel === 'web_chat' && row?.duration_secs === 95,
        row,
      );
      const bad = await post('agent_e2e_sandbox_0001', t.conversationId(), 'bad');
      t.check('bad HMAC → 401', bad.status === 401, bad.status);
      const other = t.conversationId();
      const ign = await post('agent_someone_else', other, 'good');
      t.check(
        'other agent → 200 ignored, no row',
        ign.status === 200 &&
          !(await t.one('select 1 from web_conversations where conversation_id = $1', [other])),
      );
    },
  },
  {
    id: 'S-INV-02',
    ref: 'invoicing round trip',
    tier: 'T2',
    title:
      'SIAT invoice by e-mail: request to the provider, signed inbound reply with the PDF, delivery to the customer',
    expected:
      'request e-mail to the provider address with our Message-ID; a Svix-signed email.received for a reply (In-Reply-To = that id, one PDF, DKIM/DMARC pass) ' +
      'validates the job (emailed_at set) and the PDF is e-mailed to the invoice e-mail; the attachment download carries no API key; a bad signature → 401',
    timeoutMs: 90_000,
    run: async (t) => {
      const { svixSignature } = await import('../../lib/signing.js');
      const { p } = await purchaseToActive(t);
      const job = await t.waitFor(
        'invoice job sent',
        async () => {
          const j = await t.one<Json>(
            'select id, status, request_message_id, provider_reference from invoice_jobs where order_id = $1',
            [p.orderId],
          );
          return j && j.request_message_id && j.status !== 'queued' ? j : null;
        },
        30_000,
      );
      t.check('invoice job sent to the provider', !!job, job?.status);
      if (!job) return;
      const req = (
        await t.ledger(
          (e) => e.route === 'POST /emails' && e.keys.to === 'facturas@proveedor-facturas.sandbox.test',
        )
      ).find((e) => JSON.stringify(e.body?.headers ?? {}).includes(job.request_message_id));
      t.check('request e-mail carries the job Message-ID', !!req);
      const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1').toString(
        'base64',
      );
      const inbound = (await t.control('POST', '/control/resend/inbound', {
        from: 'facturas@proveedor-facturas.sandbox.test',
        to: 'facturacion@mail.sandbox.test',
        subject: `RE: ${req?.keys.subject ?? 'Factura'}`,
        text: `Adjuntamos la factura N° 1201 de la solicitud ${job.provider_reference}.`,
        inReplyTo: job.request_message_id,
        attachments: [{ filename: 'factura-1201.pdf', contentType: 'application/pdf', contentBase64: pdf }],
      })) as { id: string };
      const secret = t.secret('RESEND_WEBHOOK_SECRET');
      const raw = JSON.stringify({
        type: 'email.received',
        created_at: new Date().toISOString(),
        data: { email_id: inbound.id },
      });
      const svixId = `msg_${randomBytes(10).toString('hex')}`;
      const ts = Math.floor(Date.now() / 1000);
      const badSig = await t.http('POST', `${API}/webhooks/email/resend`, {
        headers: {
          'content-type': 'application/json',
          'svix-id': svixId,
          'svix-timestamp': String(ts),
          'svix-signature': svixSignature(
            `whsec_${Buffer.from('e2esandbox:wrong-key-000000000000').toString('base64')}`,
            svixId,
            ts,
            raw,
          ),
        },
        body: raw,
      });
      t.check('bad Svix signature → 401', badSig.status === 401, badSig.status);
      const ok = await t.http('POST', `${API}/webhooks/email/resend`, {
        headers: {
          'content-type': 'application/json',
          'svix-id': svixId,
          'svix-timestamp': String(ts),
          'svix-signature': svixSignature(secret, svixId, ts, raw),
        },
        body: raw,
      });
      t.check('signed email.received → 200', ok.status === 200, ok.status);
      const done = await t.waitFor(
        'job validated',
        async () => {
          const j = await t.one<Json>(
            'select status, emailed_at, needs_review_reason from invoice_jobs where id = $1',
            [job.id],
          );
          return j && j.emailed_at ? j : null;
        },
        30_000,
      );
      t.check(
        'job validated and e-mailed',
        done?.status === 'validated' && !!done?.emailed_at,
        await t.one('select status, needs_review_reason from invoice_jobs where id = $1', [job.id]),
      );
      const delivery = await t.ledger((e) => e.route === 'POST /emails' && e.keys.tag === 'invoice');
      t.check(
        'invoice PDF e-mailed to the invoice e-mail',
        delivery.some(
          (e) => e.keys.to === p.contactEmail?.toLowerCase() && (e.body?.attachments ?? []).length === 1,
        ),
        delivery.map((e) => e.keys.to === p.contactEmail),
      );
      const download = await t.ledger((e) => e.route === 'GET /att/:emailId/:attachmentId');
      t.check(
        'attachment downloaded without our API key',
        download.length >= 1 && download.every((e) => e.note?.authorizationPresent === false),
      );
    },
  },
];
