import { randomBytes } from 'node:crypto';
import { inboundTextPayload } from '../../lib/contracts/graph.js';
import { metaSignature } from '../../lib/signing.js';
import type { Json, TestCtx } from '../context.js';
import { API } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import { issueCharge, pick, readyForCharge } from '../flows.js';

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
      const item = await t.waitFor(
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
    id: 'S-WA-02',
    ref: 'D1 (flag OFF = production today)',
    tier: 'T2',
    title: 'WhatsApp purchase without a contact e-mail while the flag is off: QR allowed',
    expected:
      'with WHATSAPP_REQUIRE_CONTACT_EMAIL unset, issue_charge (sales role) issues the QR for a WhatsApp lead without e-mail',
    phases: ['default'],
    run: async (t) => {
      const p = await readyForCharge(t, { role: 'sales', waNumber: waNumber(), contactEmail: null });
      const r = await issueCharge(t, p);
      t.check('QR issued without a contact e-mail (flag off)', r.ok, r.error);
    },
  },
  {
    id: 'S-WA-03',
    ref: 'D1 (flag ON)',
    tier: 'T2',
    title: 'WhatsApp with the contact-e-mail flag ON: no QR before a contact e-mail is recorded',
    expected:
      'with WHATSAPP_REQUIRE_CONTACT_EMAIL=true, issue_charge refuses (definitive, customer-safe, next_step) for a WhatsApp lead without e-mail and makes no provider call; ' +
      'with the e-mail recorded the QR is issued',
    knownBug:
      'D1: the flag does not exist on main (issue_charge never asks for the contact e-mail on WhatsApp)',
    phases: ['flag-on'],
    run: async (t) => {
      const p = await readyForCharge(t, { role: 'sales', waNumber: waNumber(), contactEmail: null });
      const r = await issueCharge(t, p);
      t.knownBug(
        'refused without a contact e-mail (customer-safe, next_step)',
        customerSafe(r),
        'D1: QR issued without any contact e-mail',
        r.ok ? 'charge_issued' : r.error?.code,
      );
      const calls = await t.ledger((e) => e.route === 'POST /v1/charges' && e.keys.quoteId === p.quoteId);
      t.knownBug('no provider call', calls.length === 0, 'D1: the provider was called', calls.length);
      const q = await readyForCharge(t, { role: 'sales', waNumber: waNumber(), contactEmail: null });
      await t.must('sales', 'set_billing_details', {
        order_id: q.orderId,
        document_type: 'CI',
        document_number: '4512378',
        legal_name: 'Cliente Prueba E2E',
        invoice_email: t.email('wa-contacto'),
      });
      const ok = await issueCharge(t, q);
      t.check(
        'with an e-mail recorded (invoice e-mail, the only e-mail field on main) the QR is issued',
        ok.ok,
        ok.error,
      );
    },
  },
];
