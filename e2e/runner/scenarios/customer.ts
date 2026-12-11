import { randomBytes } from 'node:crypto';
import type { Json, TestCtx } from '../context.js';
import { API } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import { issueCharge, purchaseToActive, readyForCharge } from '../flows.js';
import { licenceMails } from './reseller.js';

const WEB_ORIGIN = 'https://www.sandbox.test';

/** tools/list for a role (the lookup scenarios discover the tool by its input schema, not by name). */
async function listTools(t: TestCtx): Promise<Array<{ name: string; inputSchema: Json }>> {
  const r = await t.http('POST', `${API}/mcp`, {
    headers: {
      authorization: `Bearer ${t.webToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  return r.json?.result?.tools ?? [];
}

/** A web_attention tool that takes a payment / order reference (contract decided by the owner: name free). */
async function referenceLookupTool(t: TestCtx) {
  const tools = await listTools(t);
  for (const tool of tools) {
    const props = Object.keys(tool.inputSchema?.properties ?? {});
    const key = props.find((k) => /reference|referencia/i.test(k));
    if (key) return { name: tool.name, key };
  }
  return null;
}

function lookupScenario(
  id: string,
  ref: string,
  title: string,
  which: 'kpy' | 'order12' | 'qr',
): ScenarioDef {
  return {
    id,
    ref,
    tier: 'T2',
    title,
    expected:
      'in a NEW conversation (new X-Correlation-Id) a web_attention tool resolves the order from that reference alone and returns its real state ' +
      '(paid/active) without escalating and without buyer data (no document number, legal name or e-mail)',
    knownBug: `${ref}: no web_attention tool looks an order up by its payment reference`,
    timeoutMs: 90_000,
    run: async (t) => {
      const { p, charge } = await purchaseToActive(t);
      const sim = (await t.control('GET', `/control/charge?quoteId=${p.quoteId}`)) as Json;
      const reference =
        which === 'kpy'
          ? charge?.charge?.provider_reference
          : which === 'order12'
            ? p.orderId.slice(-12)
            : sim.qrId;
      t.check(
        'reference known to the customer is available',
        typeof reference === 'string' && reference.length >= 12,
        reference?.length,
      );
      const tool = await referenceLookupTool(t);
      t.knownBug(
        'a web_attention tool accepts a payment reference',
        !!tool,
        `${ref}: no lookup tool (get_order_status needs order_id)`,
      );
      if (!tool) return;
      const cid = t.conversationId();
      const r = await t.mcp('web', tool.name, { [tool.key]: reference }, { cid });
      const text = JSON.stringify(r.data ?? r.error ?? {});
      t.knownBug(
        'order resolved with its real state',
        r.ok && /active|paid|provisioning/.test(text),
        `${ref}: reference not resolved`,
        r.error,
      );
      t.knownBug(
        'no buyer data in the answer',
        !text.includes('4512378') &&
          !text.includes('Cliente Prueba') &&
          !text.includes(p.contactEmail ?? '@@'),
        `${ref}: buyer data exposed`,
      );
      const esc = await t.db<Json>("select id from board_tasks where order_id = $1 and kind = 'escalation'", [
        p.orderId,
      ]);
      t.check('no escalation', esc.length === 0);
    },
  };
}

export const CUSTOMER: ScenarioDef[] = [
  {
    id: 'S-NOTE-01',
    ref: 'F1',
    tier: 'T2',
    title: 'A web notice counted as sent must have been delivered somewhere',
    expected:
      'every outbox message with status sent has a matching delivery at a sink (e-mail or WhatsApp); every licence notice recorded as sent has exactly one e-mail at the sink',
    knownBug: 'F1: non-WhatsApp messages go to a log-only gateway and are still marked sent',
    timeoutMs: 90_000,
    run: async (t) => {
      // Web chat lead without an e-mail handle: the payment confirmation is drafted for approval.
      const { p, final } = await purchaseToActive(t, { contactEmail: null });
      t.check('order active', final?.state === 'active', final?.state);
      const draft = await t.waitFor('payment_confirmed draft', async () =>
        t.one<Json>(
          "select id, status, channel from outbox where order_id = $1 and template_id = 'payment_confirmed'",
          [p.orderId],
        ),
      );
      t.check(
        'payment confirmation drafted (no opt-in, no thread)',
        draft?.status === 'pending_approval',
        draft,
      );
      if (!draft) return;
      const seq = (await t.control('GET', '/control/seq')) as { seq: number };
      const approved = await t.ops('board', ['approve-draft', draft.id]);
      t.check('board approve-draft succeeded', approved.code === 0, approved.stderr.slice(-300));
      const after = await t.one<Json>('select status from outbox where id = $1', [draft.id]);
      t.check('outbox row now sent', after?.status === 'sent', after);
      await new Promise((r) => setTimeout(r, 1000));
      const deliveries = (await t.ledger()).filter(
        (e) =>
          e.seq > seq.seq &&
          (e.route === 'POST /emails' || e.route === 'POST /:version/:phoneNumberId/messages'),
      );
      t.knownBug(
        'a sent web notice reached a sink',
        deliveries.length >= 1,
        'F1: counted as sent but only written to a log (no e-mail, no WhatsApp)',
        { channel: draft.channel },
      );
      const mails = await licenceMails(t, p);
      const notices = await t.db<Json>('select email_outcome from order_notices where order_id = $1', [
        p.orderId,
      ]);
      t.check(
        'licence notice: recorded sent ⇔ one e-mail at the sink',
        notices.filter((n) => n.email_outcome === 'sent').length === mails.length && mails.length === 1,
        { notices, mails: mails.length },
      );
    },
  },
  {
    id: 'S-NOTE-02',
    ref: 'F3',
    tier: 'T2',
    title:
      'Customer notices go to the contact e-mail, never to the new admin mailbox (which cannot receive mail yet)',
    expected: 'licence-active e-mail to the contact e-mail; zero e-mails to the admin address',
    knownBug: 'F3: notices go to the confirmed admin e-mail (a mailbox that does not exist yet)',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p } = await purchaseToActive(t);
      const mails = await licenceMails(t, p);
      t.check('licence notice sent', mails.length === 1, mails.length);
      t.knownBug(
        'licence notice to the contact e-mail',
        mails.length > 0 && mails.every((e) => e.keys.to === p.contactEmail),
        'F3: sent to the admin mailbox',
        mails.map((e) => (e.keys.to === p.adminEmail ? 'admin' : 'other')),
      );
      const toAdmin = await t.ledger((e) => e.route === 'POST /emails' && e.keys.to === p.adminEmail);
      t.knownBug(
        'zero e-mails to the admin mailbox',
        toAdmin.length === 0,
        'F3: the new admin mailbox receives notices before it exists',
        toAdmin.length,
      );
    },
  },
  {
    id: 'S-NOTE-03',
    ref: 'F3 (returning customer)',
    tier: 'T2',
    title:
      "Returning customer buys a second domain: its notice goes to the contact, never to the first domain's admin mailbox",
    expected:
      'the licence notice of the second order goes to the contact e-mail; nothing to the admin mailbox of the first domain',
    knownBug:
      'F3: the notice of the second domain is sent to the admin mailbox of the FIRST domain (first verified contact of the customer)',
    timeoutMs: 120_000,
    run: async (t) => {
      const contact = t.email('cliente-recurrente');
      const first = await purchaseToActive(t, { domain: t.domain('s-note-03-a'), contactEmail: contact });
      const second = await purchaseToActive(t, { domain: t.domain('s-note-03-b'), contactEmail: contact });
      t.check('same lead for both purchases (same contact e-mail)', first.p.leadId === second.p.leadId);
      const mails = await licenceMails(t, second.p);
      t.check('second licence notice sent', mails.length === 1, mails.length);
      t.knownBug(
        'second notice to the contact e-mail',
        mails.length > 0 && mails.every((e) => e.keys.to === contact),
        'F3: notice sent to another address',
        mails.map((e) =>
          e.keys.to === first.p.adminEmail
            ? 'admin of the FIRST domain'
            : e.keys.to === second.p.adminEmail
              ? 'admin of this domain'
              : 'other',
        ),
      );
      t.knownBug(
        "never to the first domain's admin mailbox",
        mails.every((e) => e.keys.to !== first.p.adminEmail),
        'F3: a notice about domain B goes to the admin mailbox of domain A',
      );
    },
  },
  lookupScenario(
    'S-LOOKUP-01',
    'B5',
    '«ya pagué» in a new chat with the full payment reference (KPY-…)',
    'kpy',
  ),
  lookupScenario(
    'S-LOOKUP-02',
    'F4',
    '«ya pagué» in a new chat with the 12-character order reference shown to the customer (Pedido …)',
    'order12',
  ),
  lookupScenario('S-LOOKUP-03', 'F4', '«ya pagué» in a new chat with the 12-character QR link id', 'qr'),
  {
    id: 'S-STATUS-01',
    ref: 'B6',
    tier: 'T2',
    title: 'The web widget sees the payment of its conversation (public status)',
    expected:
      'GET /public/web-agent/status?sid=<conversation> (allowed origin) exposes the payment state of the order made in that conversation; a foreign origin gets 403',
    knownBug:
      'B6: the public status carries availability/limits only; nothing binds the visitor session to the order',
    timeoutMs: 90_000,
    run: async (t) => {
      const cid = `conv_${randomBytes(12).toString('hex')}`;
      const { final } = await purchaseToActive(t, { cid });
      t.check('order active', final?.state === 'active');
      const r = await t.http('GET', `${API}/public/web-agent/status?sid=${cid}`, {
        headers: { origin: WEB_ORIGIN },
        clientIp: '198.51.100.61',
      });
      t.check(
        'status 200 with CORS for the allowed origin',
        r.status === 200 && r.headers.get('access-control-allow-origin') === WEB_ORIGIN,
        r.status,
      );
      t.knownBug(
        'payment state exposed for the conversation',
        /payment|paid|order/i.test(Object.keys(r.json ?? {}).join(',')),
        'B6: no payment feedback for the widget',
        Object.keys(r.json ?? {}),
      );
      const foreign = await t.http('GET', `${API}/public/web-agent/status?sid=${cid}`, {
        headers: { origin: 'https://evil.sandbox.test' },
        clientIp: '198.51.100.62',
      });
      t.check('foreign origin → 403', foreign.status === 403, foreign.status);
    },
  },
  {
    id: 'S-XFER-01',
    ref: 'F5',
    tier: 'T2',
    title:
      'Domain transfers are blocked (no quote, no charge): detected existing tenant, or stated by the customer',
    expected:
      'existing tenant detected by MX → create_quote refused with a transfer reason and a next_step offering support, no order row; ' +
      'a stated transfer is refused the same way; never a charge or a reseller call',
    knownBug:
      'F5: no transfer operation exists; detection is off in production (WORKSPACE_EXISTING_TENANT_MX_SUFFIXES unset) and on main a detected tenant is only held for a person after quoting',
    run: async (t) => {
      const domain = t.domain('xfer-s-xfer-01');
      const lead = await t.must('web', 'upsert_lead', {
        channel: 'email',
        handle: t.email('xfer'),
        locale: 'es',
      });
      const elig = await t.must('web', 'check_eligibility', { product_type: 'workspace', facts: { domain } });
      t.knownBug(
        'eligibility flags the existing tenant',
        JSON.stringify(elig.reasons ?? []).includes('transfer'),
        'F5: detection off in the production configuration',
        elig.reasons,
      );
      const q = await t.mcp('web', 'create_quote', {
        lead_id: lead.lead_id,
        product_type: 'workspace',
        sku: 'ws-starter',
        quantity: 1,
        term_months: 12,
        facts: { domain },
      });
      t.knownBug(
        'quote refused (no order) with a support next_step',
        !q.ok && /transfer/i.test(JSON.stringify(q.error)),
        'F5: a transfer domain is quoted as a new registration',
        q.ok ? q.data?.order_state : q.error?.code,
      );
      const orders = await t.db<Json>("select id from orders where facts->>'domain' = $1", [domain]);
      t.knownBug(
        'no order row for the transfer domain',
        orders.length === 0,
        'F5: order created',
        orders.length,
      );
      const stated = await t.mcp('web', 'create_quote', {
        lead_id: lead.lead_id,
        product_type: 'workspace',
        sku: 'ws-starter',
        quantity: 1,
        term_months: 12,
        facts: { domain: t.domain('stated-xfer'), transfer: true },
      });
      t.knownBug(
        'a stated transfer is refused with a transfer-specific reason',
        !stated.ok && /transfer/i.test(String(stated.error?.code)),
        'F5: no way to state a transfer (refused only as invalid input)',
        stated.error?.code,
      );
      t.check('stated transfer: no order created', !stated.ok);
      t.check(
        'no charge and no reseller order for these domains',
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
      const p = await readyForCharge(t);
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
