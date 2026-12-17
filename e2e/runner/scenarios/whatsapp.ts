import { randomBytes } from 'node:crypto';
import { inboundTextPayload } from '../../lib/contracts/graph.js';
import { metaSignature } from '../../lib/signing.js';
import type { Json, TestCtx } from '../context.js';
import { API } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import {
  acceptTerms,
  confirmAdmin,
  declineDiscount,
  issueCharge,
  pick,
  readyForCharge,
  setBilling,
  setContact,
  startPurchase,
} from '../flows.js';

const PHONE_NUMBER_ID = '100000000000001';
const WABA_ID = '100000000000002';
const waNumber = () => `5917${Math.floor(1_000_000 + Math.random() * 8_999_999)}`;

async function inbound(t: TestCtx, from: string, text: string, sign: 'good' | 'bad' = 'good') {
  const raw = JSON.stringify(
    inboundTextPayload({
      phoneNumberId: PHONE_NUMBER_ID,
      wabaId: WABA_ID,
      from,
      wamid: `wamid.E2EIN${randomBytes(12).toString('hex')}`,
      text,
      at: new Date(),
    }),
  );
  const secret = t.secret('WHATSAPP_APP_SECRET');
  return t.http('POST', `${API}/webhooks/whatsapp`, {
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': metaSignature(sign === 'good' ? secret : `${secret}-wrong`, raw),
    },
    body: raw,
  });
}

/** The attention work item of the conversation started by `from` (after a signed inbound). */
async function workItemOf(t: TestCtx, from: string) {
  return t.waitFor(
    'work item',
    async () => {
      const l = await t.must('attention', 'list_pending_conversations', { limit: 100 });
      const leadRow = await t.one<Json>(
        "select id from leads where contact_channel = 'whatsapp' and contact_handle in ($1, '+' || $1)",
        [from],
      );
      return (l.items as Json[]).find((i) => i.lead_id === leadRow?.id) ?? null;
    },
    15_000,
  );
}

/** The attention agent's prescribed WhatsApp copy for the web handoff link (agents repo). */
const handoffCopy = (url: string) =>
  `Para cotizar y confirmar tus datos con seguridad, sigue aquí: ${url} (el enlace es personal, vale 24 horas y ` +
  'se usa una vez). Si prefieres, también te atiendo por aquí.';

const customerSafe = (r: { ok: boolean; error: Json }) =>
  !r.ok &&
  typeof pick(r.error, 'details.customer_message') === 'string' &&
  typeof pick(r.error, 'details.next_step') === 'string';

export const WHATSAPP: ScenarioDef[] = [
  {
    id: 'S-WA-01',
    ref: 'WhatsApp channel loop',
    tier: 'T2',
    title: 'Signed inbound message → attention queue → reply through the send policy → Graph',
    expected:
      'signed inbound 200 and queued; list/read_conversation show it; send_message (reply in the 24 h window) is delivered to Graph with the body; ' +
      'a bad X-Hub-Signature-256 → 401 and nothing queued; the GET handshake echoes the challenge only with the verify token',
    run: async (t) => {
      const from = waNumber();
      const r = await inbound(t, from, 'Hola, quiero Google Workspace para mi empresa');
      t.check('signed inbound → 200', r.status === 200, r.status);
      const item = await workItemOf(t, from);
      t.check('conversation queued for the attention agent', !!item, item);
      if (!item) return;
      const conv = await t.must('attention', 'read_conversation', { thread_id: item.thread_id });
      t.check('read_conversation shows the customer text', JSON.stringify(conv).includes('Google Workspace'));
      const sent = await t.must('attention', 'send_message', {
        lead_id: item.lead_id,
        thread_id: item.thread_id,
        kind: 'reply',
        body: 'Hola, con gusto te ayudo. ¿Para qué dominio?',
      });
      t.check('reply sent by policy (auto band)', sent.band === 'auto' && sent.status === 'sent', sent);
      const graph = await t.ledger(
        (e) => e.route === 'POST /:version/:phoneNumberId/messages' && e.keys.to === from,
      );
      t.check(
        'Graph got the reply for that number, contract ok',
        graph.length === 1 && graph[0]?.reqOk === true && graph[0]?.body?.text?.body?.includes('dominio'),
        graph.map((g) => g.issues),
      );
      const otherFrom = waNumber();
      const bad = await inbound(t, otherFrom, 'mensaje con firma incorrecta', 'bad');
      t.check('bad signature → 401', bad.status === 401, bad.status);
      const nothing = await t.one<Json>("select id from leads where contact_handle in ($1, '+' || $1)", [
        otherFrom,
      ]);
      t.check('nothing stored for the unsigned message', !nothing);
      const challenge = `ch${randomBytes(6).toString('hex')}`;
      const ok = await t.http(
        'GET',
        `${API}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(t.secret('WHATSAPP_VERIFY_TOKEN'))}&hub.challenge=${challenge}`,
      );
      t.check('handshake echoes the challenge', ok.status === 200 && ok.text === challenge, ok.status);
      const no = await t.http(
        'GET',
        `${API}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong-token-000000&hub.challenge=${challenge}`,
      );
      t.check('wrong verify token → 403', no.status === 403, no.status);
    },
  },
  {
    id: 'S-WA-04',
    ref: 'WA-HANDOFF (T3 finding: the handoff link was held as free_text_contains_amounts)',
    tier: 'T2',
    title: 'WhatsApp: the web handoff link with the prescribed copy («vale 24 horas») reaches the customer',
    expected:
      'create_handoff_link ok; send_message (reply, customer thread, 24 h window) with the exact handoff copy → band auto, ' +
      'status sent, delivered true (not pending_approval / free_text_contains_amounts, no board draft); Graph got exactly ' +
      'that body for the number; a reply with a real amount is still held (delivered false, next_step says NOT delivered)',
    run: async (t) => {
      const from = waNumber();
      const r = await inbound(t, from, 'Hola, quiero Google Workspace');
      t.check('signed inbound → 200', r.status === 200, r.status);
      const item = await workItemOf(t, from);
      t.check('conversation queued for the attention agent', !!item, item);
      if (!item) return;
      const link = await t.must('attention', 'create_handoff_link', {
        thread_id: item.thread_id,
        reason: 'quote',
      });
      t.check(
        'create_handoff_link returns a single-use web url',
        /^https:\/\/[^\s/]+\/\?h=[A-Za-z0-9_-]{43}$/.test(String(link.url)),
      );
      const body = handoffCopy(String(link.url));
      const sent = await t.must('attention', 'send_message', {
        lead_id: item.lead_id,
        thread_id: item.thread_id,
        kind: 'reply',
        body,
      });
      t.check(
        'handoff copy sent by policy (auto band, sent, delivered)',
        sent.band === 'auto' && sent.status === 'sent' && sent.delivered === true,
        { band: sent.band, status: sent.status, reasons: sent.reasons, delivered: sent.delivered },
      );
      const graph = await t.ledger(
        (e) => e.route === 'POST /:version/:phoneNumberId/messages' && e.keys.to === from,
      );
      t.check(
        'Graph got the handoff copy, unchanged, for that number (contract ok)',
        graph.length === 1 &&
          graph[0]?.status === 200 &&
          graph[0]?.reqOk === true &&
          graph[0]?.body?.text?.body === body,
        graph.map((g) => ({ status: g.status, issues: g.issues })),
      );
      const held = await t.must('attention', 'send_message', {
        lead_id: item.lead_id,
        thread_id: item.thread_id,
        kind: 'reply',
        body: 'El plan vale 139 al mes',
      });
      t.check(
        'a real amount is still held and the tool says it was NOT delivered',
        held.status === 'pending_approval' &&
          held.delivered === false &&
          (held.reasons as string[]).includes('free_text_contains_amounts') &&
          String(held.next_step).startsWith('NOT delivered'),
        { status: held.status, reasons: held.reasons, delivered: held.delivered },
      );
      const after = await t.ledger(
        (e) => e.route === 'POST /:version/:phoneNumberId/messages' && e.keys.to === from,
      );
      t.check('the held reply never reached Graph', after.length === 1, after.length);
    },
  },
  {
    id: 'S-WA-03',
    ref: 'D1 (OT_WA_REQUIRE_CONTACT_EMAIL unset = true, production)',
    tier: 'T2',
    title: 'WhatsApp: no QR before a contact e-mail is recorded (flag at its production value)',
    expected:
      'number confirmed (use_whatsapp_number) but no e-mail → datos_contacto_faltantes (missing contact_email, approved WhatsApp copy, ' +
      'next_step), no provider call; after set_contact_details with the e-mail the QR is issued',
    phases: ['default'],
    run: async (t) => {
      const p = await startPurchase(t, { role: 'sales', waNumber: waNumber(), contactEmail: null });
      await acceptTerms(t, p);
      await confirmAdmin(t, p);
      await setBilling(t, p);
      const r = await issueCharge(t, p);
      t.check(
        'refused: datos_contacto_faltantes (contact_phone and contact_email missing)',
        !r.ok &&
          r.error?.code === 'datos_contacto_faltantes' &&
          (pick(r.error, 'details.missing') ?? []).includes('contact_email'),
        r.ok ? 'charge_issued' : r.error,
      );
      t.check(
        'approved WhatsApp copy (e-mail required) + next_step',
        customerSafe(r) && String(pick(r.error, 'details.customer_message')).includes('pásame tu correo'),
      );
      const numberOnly = await t.mcp(
        'sales',
        'set_contact_details',
        { order_id: p.orderId, use_whatsapp_number: true, customer_confirmed: true },
        { cid: p.cid },
      );
      t.check(
        'the number alone is not accepted (missing:contact_email, customer-safe)',
        !numberOnly.ok &&
          JSON.stringify(numberOnly.error?.details ?? {}).includes('missing:contact_email') &&
          customerSafe(numberOnly),
        numberOnly.error?.code,
      );
      const calls = await t.ledger((e) => e.route === 'POST /v1/charges' && e.keys.quoteId === p.quoteId);
      t.check('no provider call', calls.length === 0, calls.length);
      await setContact(t, p, t.email('wa-contacto'));
      await declineDiscount(t, p);
      const ok = await issueCharge(t, p);
      t.check('with the number and the contact e-mail recorded the QR is issued', ok.ok, ok.error);
    },
  },
  {
    id: 'S-WA-02',
    ref: 'D1 (OT_WA_REQUIRE_CONTACT_EMAIL=false)',
    tier: 'T2',
    title:
      'WhatsApp with the flag off: the number satisfies the contact step; a new Workspace order still needs an e-mail for the admin',
    expected:
      'number confirmed only → no datos_contacto_faltantes; for a NEW Workspace order with the admin setup on, issue_charge refuses with ' +
      'workspace_admin_data_missing (missing contactEmail: Google sends the password link to an address outside the domain), no provider call; ' +
      'with the e-mail the QR is issued',
    phases: ['variant'],
    run: async (t) => {
      const p = await readyForCharge(t, { role: 'sales', waNumber: waNumber(), contactEmail: null });
      const r = await issueCharge(t, p);
      t.check(
        'contact step satisfied by the number (no datos_contacto_faltantes)',
        r.error?.code !== 'datos_contacto_faltantes',
        r.error?.code,
      );
      t.check(
        'admin setup still needs a contact e-mail (workspace_admin_data_missing, missing contactEmail)',
        !r.ok &&
          r.error?.code === 'workspace_admin_data_missing' &&
          JSON.stringify(pick(r.error, 'details.missing')) === '["contactEmail"]',
        r.ok ? 'charge_issued' : r.error,
      );
      t.check(
        'the refusal carries a customer_message asking for a contact e-mail outside the domain',
        !r.ok &&
          String(pick(r.error, 'details.customer_message')).startsWith(
            'Para crear tu cuenta de administrador necesito un correo de contacto que ya uses hoy y que no termine en ' +
              `@${p.domain}`,
          ),
        r.ok ? null : pick(r.error, 'details.customer_message'),
      );
      const calls = await t.ledger((e) => e.route === 'POST /v1/charges' && e.keys.quoteId === p.quoteId);
      t.check('no provider call', calls.length === 0, calls.length);
      await setContact(t, p, t.email('wa-contacto'));
      const ok = await issueCharge(t, p);
      t.check('with the contact e-mail recorded the QR is issued', ok.ok, ok.error);
    },
  },
];
