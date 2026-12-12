import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GraphWhatsAppClient } from '../../src/adapters/whatsapp/graph-client.js';
import { MetaWhatsAppWebhookVerifier, signWhatsAppPayload } from '../../src/adapters/whatsapp/webhook.js';
import { loadConfig } from '../../src/config/env.js';
import { AGENT_ROLES } from '../../src/domain/model.js';
import { UNSUPPORTED_INBOUND_REPLY } from '../../src/domain/whatsapp.js';
import { createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { ROLE_TOOLS } from '../../src/mcp/roles.js';
import { createLogger } from '../../src/observability/logger.js';
import {
  createHarness,
  deliverWa,
  type Harness,
  quoteAndCharge,
  signedWa,
  TEST_WA_APP_SECRET,
  TEST_WA_CUSTOMER,
  TEST_WA_VERIFY_TOKEN,
  waInbound,
  waStatus,
} from '../helpers/harness.js';

const WA_TOOLS = ['list_pending_conversations', 'read_conversation', 'mark_conversation_handled'];

async function waLead(h: Harness, from = TEST_WA_CUSTOMER) {
  const lead = await h.repos.leads.findByContact('whatsapp', `+${from}`);
  if (!lead) throw new Error('lead not created');
  const thread = (await h.repos.threads.listForLead(lead.id)).find((t) => t.channel === 'whatsapp');
  if (!thread) throw new Error('thread not created');
  return { lead, thread };
}

/** Sends a reply via MCP and returns the tool result. */
const reply = (h: Harness, leadId: string, threadId: string, body: string) =>
  h.call('attention', 'send_message', { lead_id: leadId, thread_id: threadId, kind: 'reply', body });

describe('WhatsApp webhook verification (adapter)', () => {
  const v = new MetaWhatsAppWebhookVerifier({
    appSecret: TEST_WA_APP_SECRET,
    verifyToken: TEST_WA_VERIFY_TOKEN,
  });
  const at = new Date('2026-03-10T12:00:00.000Z');

  it('accepts a valid X-Hub-Signature-256 over the raw body bytes', () => {
    const { rawBody, signature } = signedWa(waInbound({ at }));
    expect(v.verifySignature(rawBody, signature)).toEqual({ ok: true });
  });

  it('rejects missing, malformed, duplicated, wrong-secret and tampered signatures', () => {
    const { rawBody, signature } = signedWa(waInbound({ at }));
    expect(v.verifySignature(rawBody, undefined)).toEqual({ ok: false, reason: 'missing_signature' });
    expect(v.verifySignature(rawBody, 'sha1=abc')).toEqual({ ok: false, reason: 'malformed_signature' });
    expect(v.verifySignature(rawBody, [signature, signature]).ok).toBe(false);
    expect(v.verifySignature(rawBody, signWhatsAppPayload('another_fixture_secret_x', rawBody))).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    });
    const tampered = Buffer.from(rawBody.toString('utf8').replace('Hola', 'Hole'));
    expect(v.verifySignature(tampered, signature)).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('fails closed when no app secret / verify token is configured', () => {
    const none = new MetaWhatsAppWebhookVerifier({ appSecret: null, verifyToken: null });
    const { rawBody, signature } = signedWa(waInbound({ at }));
    expect(none.verifySignature(rawBody, signature).ok).toBe(false);
    expect(none.verifySubscription('subscribe', '')).toBe(false);
  });

  it('subscription handshake requires mode=subscribe and the exact token', () => {
    expect(v.verifySubscription('subscribe', TEST_WA_VERIFY_TOKEN)).toBe(true);
    expect(v.verifySubscription('subscribe', `${TEST_WA_VERIFY_TOKEN}x`)).toBe(false);
    expect(v.verifySubscription('unsubscribe', TEST_WA_VERIFY_TOKEN)).toBe(false);
    expect(v.verifySubscription('subscribe', null)).toBe(false);
  });

  it('parses Meta sample payloads into minimized batches (no profile name, caption or media id)', () => {
    const [text] = v.parse(waInbound({ at, text: 'Hola' }));
    expect(text?.messages[0]).toMatchObject({ waId: TEST_WA_CUSTOMER, type: 'text', text: 'Hola', at });
    const [img] = v.parse(waInbound({ at, type: 'image', text: 'comprobante de pago' }));
    expect(img?.messages[0]).toMatchObject({ type: 'image', text: null });
    expect(JSON.stringify(img)).not.toMatch(/comprobante|Cliente Ficticio|900000000000002/);
    const [st] = v.parse(waStatus({ wamid: 'wamid.TESTFIXTUREX1', status: 'failed', at, errorCode: 131047 }));
    expect(st?.statuses[0]).toMatchObject({ status: 'failed', errorCode: 131047 });
    expect(v.parse({ object: 'page', entry: [] })).toEqual([]);
  });
});

describe('WhatsApp HTTP route', () => {
  async function start(opts: { enabled: boolean }) {
    const h = await createHarness({ whatsapp: opts.enabled });
    const server = createHttpServer({
      services: h.services,
      executor: h.executor,
      authenticator: new AgentTokenAuthenticator(h.repos.agents),
      logger: h.logger,
      options: {
        mcpMaxBodyBytes: 64 * 1024,
        webhookMaxBodyBytes: 8 * 1024,
        webhookPath: '/webhooks/payments/kaia-pay',
        whatsapp: opts.enabled ? { path: '/webhooks/whatsapp', maxBodyBytes: 16 * 1024 } : null,
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/whatsapp`;
    return { h, base, close: () => new Promise<void>((r) => server.close(() => r())) };
  }
  const qs = (token: string, mode = 'subscribe') =>
    `?hub.mode=${mode}&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=1158201444`;

  it('GET verification: echoes hub.challenge as text/plain for the right token, 403 otherwise', async () => {
    const { base, close } = await start({ enabled: true });
    try {
      const ok = await fetch(base + qs(TEST_WA_VERIFY_TOKEN));
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toMatch(/^text\/plain/);
      expect(await ok.text()).toBe('1158201444');
      expect((await fetch(base + qs('wrong_token_value_fixture'))).status).toBe(403);
      expect((await fetch(base + qs(TEST_WA_VERIFY_TOKEN, 'unsubscribe'))).status).toBe(403);
    } finally {
      await close();
    }
  });

  it('POST: valid → 200 and processed asynchronously; missing/invalid signature → 401; duplicate → 200, not reprocessed', async () => {
    const { h, base, close } = await start({ enabled: true });
    try {
      const payload = waInbound({ at: h.clock.now(), text: 'Hola' });
      const { rawBody, signature } = signedWa(payload);
      const post = (headers: Record<string, string>, body: Buffer | string = rawBody) =>
        fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

      expect((await post({})).status).toBe(401);
      expect((await post({ 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` })).status).toBe(401);
      expect(await h.repos.whatsappEvents.listPending(10)).toHaveLength(0);

      const ok = await post({ 'x-hub-signature-256': signature });
      expect(ok.status).toBe(200);
      await h.services.whatsapp?.gateway.processPending();
      const { lead } = await waLead(h);
      expect(await h.repos.interactions.listForLead(lead.id)).toHaveLength(1);

      const dup = await post({ 'x-hub-signature-256': signature });
      expect(dup.status).toBe(200);
      await h.services.whatsapp?.gateway.processPending();
      expect(await h.repos.interactions.listForLead(lead.id)).toHaveLength(1);

      // A correctly signed non-JSON body is a 400 (signature checked before parsing).
      const junk = 'not json';
      expect(
        (await post({ 'x-hub-signature-256': signWhatsAppPayload(TEST_WA_APP_SECRET, junk) }, junk)).status,
      ).toBe(400);
      expect((await post({ 'x-hub-signature-256': signature }, 'x'.repeat(17 * 1024))).status).toBe(413);
    } finally {
      await close();
    }
  });

  it('disabled channel: the route does not exist (404) and nothing is processed', async () => {
    const { h, base, close } = await start({ enabled: false });
    try {
      expect((await fetch(base + qs(TEST_WA_VERIFY_TOKEN))).status).toBe(404);
      const { rawBody, signature } = signedWa(waInbound({ at: h.clock.now() }));
      const r = await fetch(base, {
        method: 'POST',
        headers: { 'x-hub-signature-256': signature },
        body: rawBody,
      });
      expect(r.status).toBe(404);
      expect(h.services.whatsapp).toBeNull();
    } finally {
      await close();
    }
  });
});

describe('channel_gateway: inbound processing', () => {
  it('creates the lead by wa_id, records a verified inbound, opens the 24 h window from the message timestamp and enqueues a work item', async () => {
    const h = await createHarness({ whatsapp: true });
    const sentAt = new Date(h.clock.now().getTime() - 3_600_000); // customer sent it 1 h ago
    const r = await deliverWa(h, waInbound({ at: sentAt, text: 'Hola, ¿precio de Workspace?' }));
    expect(r).toEqual({ status: 200, duplicate: false });

    const { lead, thread } = await waLead(h);
    expect(lead.contactHandle).toBe(`+${TEST_WA_CUSTOMER}`);
    expect(lead.displayName).toBeNull(); // the WhatsApp profile name is not stored
    expect(thread.initiatedBy).toBe('customer');
    expect(thread.lastInboundAt?.toISOString()).toBe(sentAt.toISOString());
    const [i] = await h.repos.interactions.listForLead(lead.id);
    expect(i).toMatchObject({ direction: 'inbound', verified: true, summary: 'Hola, ¿precio de Workspace?' });

    const items = await h.services.whatsapp!.gateway.listPending(10);
    expect(items).toEqual([
      expect.objectContaining({
        lead_id: lead.id,
        thread_id: thread.id,
        pending_count: 1,
        window_open: true,
        window_expires_at: new Date(sentAt.getTime() + 24 * 3_600_000).toISOString(),
      }),
    ]);

    // Second message: same lead/thread, work item refreshed (not duplicated).
    await deliverWa(h, waInbound({ at: h.clock.now(), text: 'Para 2 usuarios' }));
    const again = await h.services.whatsapp!.gateway.listPending(10);
    expect(again).toHaveLength(1);
    expect(again[0]?.pending_count).toBe(2);
    expect(await h.repos.leads.findByContact('whatsapp', `+${TEST_WA_CUSTOMER}`)).toMatchObject({
      id: lead.id,
    });
  });

  it('idempotency by wamid: the same message in a different delivery is not reprocessed', async () => {
    const h = await createHarness({ whatsapp: true });
    const wamid = 'wamid.TESTFIXTUREDUP0001';
    await deliverWa(h, waInbound({ at: h.clock.now(), wamid, text: 'Hola' }));
    // Different bytes (other text), same message id — e.g. a retry with re-serialized JSON.
    const r = await deliverWa(h, waInbound({ at: h.clock.now(), wamid, text: 'Hola!' }));
    expect(r).toEqual({ status: 200, duplicate: false });
    const { lead } = await waLead(h);
    expect(await h.repos.interactions.listForLead(lead.id)).toHaveLength(1);
    // Identical bytes are deduplicated already at ingest.
    const payload = waInbound({ at: h.clock.now(), text: 'otra' });
    await deliverWa(h, payload);
    expect(await deliverWa(h, payload)).toEqual({ status: 200, duplicate: true });
  });

  it('a verified event is persisted before processing and survives until a later drain (crash safety); data is cleared after', async () => {
    const h = await createHarness({ whatsapp: true });
    const gw = h.services.whatsapp!.gateway;
    await gw.ingest({ ...signedWa(waInbound({ at: h.clock.now() })), receivedAt: h.clock.now() });
    const [pending] = await h.repos.whatsappEvents.listPending(10);
    expect(pending?.status).toBe('pending');
    expect(JSON.stringify(pending?.data)).not.toMatch(/Cliente Ficticio/);
    expect(await gw.processPending()).toBe(1);
    expect(await h.repos.whatsappEvents.listPending(10)).toHaveLength(0);
    expect(h.memory).not.toBeNull();
  });

  it('ignores batches addressed to another phone number id', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now(), phoneNumberId: '100000000000777' }));
    expect(await h.repos.leads.findByContact('whatsapp', `+${TEST_WA_CUSTOMER}`)).toBeNull();
  });
});

describe('outbound: 24 h window, templates, send policy', () => {
  it('inside the window free text is sent automatically; outside it is refused (never) and no API call is made', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);

    const ok = await reply(h, lead.id, thread.id, 'Hola, con gusto te ayudo.');
    expect(ok.data).toMatchObject({ band: 'auto', status: 'sent' });
    expect(h.wa!.sent).toEqual([
      { to: `+${TEST_WA_CUSTOMER}`, type: 'text', body: 'Hola, con gusto te ayudo.' },
    ]);

    h.clock.advanceHours(25);
    const late = await reply(h, lead.id, thread.id, '¿Sigues ahí?');
    expect(late.data).toMatchObject({ band: 'never', status: 'blocked' });
    expect(late.data.reasons).toContain('channel_free_text_outside_service_window');
    expect(h.wa!.sent).toHaveLength(1);
  });

  it('outside the window an approved utility template is allowed (name + language + params)', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, orderId } = await quoteAndCharge(h);
    const thread = (await h.repos.threads.listForLead(leadId))[0]!;
    h.clock.advanceHours(25); // the customer's last message is now older than 24 h
    const text = await reply(h, leadId, thread.id, 'Hola');
    expect(text.data.reasons).toContain('channel_free_text_outside_service_window');
    const r = await h.call('sales', 'send_message', {
      lead_id: leadId,
      thread_id: thread.id,
      kind: 'transactional',
      template_id: 'quote_reminder',
      order_id: orderId,
    });
    expect(r.data).toMatchObject({ band: 'auto', status: 'sent' });
    const sent = h.wa!.sent.at(-1);
    expect(sent).toMatchObject({
      type: 'template',
      template: { name: 'quote_reminder', language: 'es', category: 'utility' },
    });
    if (sent?.type !== 'template') throw new Error('expected a template');
    // {{2}} is the quote expiry in Bolivia time (quotes are valid 24 h from 2026-03-10T12:00Z), not ISO.
    expect(sent.template.bodyParams).toEqual([
      expect.stringMatching(/^quo_/),
      '11 mar 2026, 08:00 (hora de Bolivia)',
    ]);
    const usage = await h.services.whatsapp!.outbound.usage(h.clock.now().toISOString().slice(0, 7));
    expect(usage).toMatchObject({ serviceSent: 0, templateSent: 1 });
  });

  it('marketing is refused on WhatsApp (even with consent) and the adapter rejects marketing templates', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    await h.call('channel_gateway', 'record_consent', {
      lead_id: lead.id,
      purpose: 'marketing',
      granted: true,
      source: 'whatsapp opt-in keyword',
    });
    const r = await h.call('marketing', 'send_message', {
      lead_id: lead.id,
      thread_id: thread.id,
      kind: 'marketing',
      body: 'Novedades de este mes',
    });
    expect(r.data).toMatchObject({ band: 'never', status: 'blocked' });
    expect(r.data.reasons).toContain('channel_marketing_not_allowed');
    expect(h.wa!.sent).toHaveLength(0);

    let fetched = false;
    const graph = new GraphWhatsAppClient({
      accessToken: 'EAAG_test_fixture_access_token_not_real_000',
      phoneNumberId: '100000000000001',
      graphVersion: 'v27.0',
      timeoutMs: 1000,
      fetch: (async () => {
        fetched = true;
        return new Response('{}');
      }) as typeof fetch,
    });
    const t = await graph.sendTemplate(TEST_WA_CUSTOMER, {
      name: 'promo',
      language: 'es',
      category: 'MARKETING',
      bodyParams: [],
    });
    expect(t).toMatchObject({ ok: false, reason: 'template_not_allowed' });
    expect(fetched).toBe(false);
  });

  it('send policy: amounts in free text → draft for approval (no send); board approval then delivers over WhatsApp', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    const d = await reply(h, lead.id, thread.id, 'Te sale 150 Bs al mes');
    expect(d.data).toMatchObject({ band: 'draft_for_approval', status: 'pending_approval' });
    expect(h.wa!.sent).toHaveLength(0);
    const approved = await h.services.messaging.approveDraft(d.data.messageId, 'board:test');
    expect(approved).toEqual({ messageId: d.data.messageId, status: 'sent' });
    expect(h.wa!.sent).toHaveLength(1);
  });

  it('the web-handoff copy («vale 24 horas») is delivered, not held as an amount; send_message says delivered: true', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    const body =
      'Para cotizar y confirmar tus datos con seguridad, sigue aquí: https://oliveratech.test/?h=9Bs35kq_x1bs-Z ' +
      '(el enlace es personal, vale 24 horas y se usa una vez). Si prefieres, también te atiendo por aquí.';
    const r = await reply(h, lead.id, thread.id, body);
    expect(r.data).toMatchObject({ band: 'auto', status: 'sent', delivered: true });
    expect(r.data.next_step).toBeUndefined();
    expect(h.wa!.sent).toEqual([{ to: `+${TEST_WA_CUSTOMER}`, type: 'text', body }]);
  });

  it('send_message says explicitly when the customer did NOT receive the message (held, blocked, failed)', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    const held = await reply(h, lead.id, thread.id, 'Te sale 150 Bs al mes');
    // Backward compatible: messageId/band/reasons/status unchanged, delivered + next_step added.
    expect(held.ok).toBe(true);
    expect(held.data).toMatchObject({
      messageId: expect.stringMatching(/^msg_/),
      band: 'draft_for_approval',
      status: 'pending_approval',
      reasons: ['free_text_contains_amounts'],
      delivered: false,
    });
    expect(held.data.next_step).toMatch(/^NOT delivered: held .*a person will confirm shortly/);
    h.wa!.failures.push({ ok: false, errorCode: 131047, reason: 'rejected', retriable: false });
    const failed = await reply(h, lead.id, thread.id, 'Hola');
    expect(failed.data).toMatchObject({ status: 'failed', delivered: false });
    expect(failed.data.next_step).toMatch(/^NOT delivered: the channel refused it/);
    h.clock.advanceHours(25);
    const blocked = await reply(h, lead.id, thread.id, '¿Sigues ahí?');
    expect(blocked.data).toMatchObject({ band: 'never', status: 'blocked', delivered: false });
    expect(blocked.data.next_step).toMatch(/^NOT delivered and never will be/);
    expect(h.wa!.sent).toHaveLength(0);
  });

  it('a draft approved after the window closed is rejected (cannot be delivered as free text)', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    const d = await reply(h, lead.id, thread.id, 'Te sale 150 Bs al mes');
    h.clock.advanceHours(25);
    await expect(h.services.messaging.approveDraft(d.data.messageId, 'board:test')).rejects.toThrow(
      /channel_free_text_outside_service_window/,
    );
    expect(h.wa!.sent).toHaveLength(0);
  });

  it('Graph API failure marks the message failed (no retry, no counter)', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    h.wa!.failures.push({ ok: false, errorCode: 131047, reason: 'rejected', retriable: false });
    const r = await reply(h, lead.id, thread.id, 'Hola');
    expect(r.data).toMatchObject({ band: 'auto', status: 'failed', failure: 'rejected' });
    expect((await h.repos.outbox.get(r.data.messageId))?.status).toBe('failed');
    expect(await h.repos.whatsappMessages.getByOutbox(r.data.messageId)).toMatchObject({
      status: 'failed',
      errorCode: 131047,
    });
    expect(
      (await h.services.whatsapp!.outbound.usage(h.clock.now().toISOString().slice(0, 7))).serviceSent,
    ).toBe(0);
  });
});

describe('non-text inbound', () => {
  it.each(['audio', 'image', 'video', 'document', 'sticker', 'location', 'contacts'])(
    '%s: stores the type only and replies with the fixed text (auto, reply in thread)',
    async (type) => {
      const h = await createHarness({ whatsapp: true });
      await deliverWa(h, waInbound({ at: h.clock.now(), type }));
      const { lead } = await waLead(h);
      const [i] = await h.repos.interactions.listForLead(lead.id);
      expect(i?.summary).toBe(`[whatsapp:${type}]`);
      expect(h.wa!.sent).toEqual([
        { to: `+${TEST_WA_CUSTOMER}`, type: 'text', body: UNSUPPORTED_INBOUND_REPLY },
      ]);
    },
  );

  it('the fixed reply is throttled per thread; reactions get no reply and no work item', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now(), type: 'image' }));
    await deliverWa(h, waInbound({ at: h.clock.now(), type: 'image' }));
    expect(h.wa!.sent).toHaveLength(1);
    h.clock.advanceHours(1);
    await deliverWa(h, waInbound({ at: h.clock.now(), type: 'audio' }));
    expect(h.wa!.sent).toHaveLength(2);

    const h2 = await createHarness({ whatsapp: true });
    await deliverWa(h2, waInbound({ at: h2.clock.now(), type: 'reaction' }));
    expect(h2.wa!.sent).toHaveLength(0);
    expect(await h2.services.whatsapp!.gateway.listPending(10)).toHaveLength(0);
    const { thread } = await waLead(h2);
    expect(thread.lastInboundAt).toBeNull(); // a reaction does not open the service window
  });

  it('an image/screenshot (or a text claiming payment) NEVER confirms a payment', async () => {
    const h = await createHarness({ whatsapp: true });
    const { orderId, quoteId } = await quoteAndCharge(h); // lead handle +59100000000
    const from = '59100000000';
    await deliverWa(h, waInbound({ at: h.clock.now(), from, type: 'image', text: 'comprobante, ya pagué' }));
    await deliverWa(h, waInbound({ at: h.clock.now(), from, text: 'Ya pagué, te mandé el comprobante' }));
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
    expect((await h.repos.charges.getByQuote(quoteId))?.status).toBe('qr_issued');
    expect(h.memory!.ledger.rawEntries()).toHaveLength(0);
    expect(await h.repos.paymentEvents.listPending(10)).toHaveLength(0);
  });

  it('static guard: WhatsApp code paths never touch order state, charges, payment events or the ledger', () => {
    const root = fileURLToPath(new URL('../../src/', import.meta.url));
    const files = [
      join(root, 'application', 'channel-gateway-service.ts'),
      join(root, 'application', 'whatsapp-outbound.ts'),
      join(root, 'domain', 'whatsapp.ts'),
      ...readdirSync(join(root, 'adapters', 'whatsapp')).map((f) => join(root, 'adapters', 'whatsapp', f)),
    ];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect({
        f,
        hit:
          /orders\.transition|transitionOrder|charges\.update|paymentEvents|ledger\.append|isOrderPaid/.exec(
            src,
          )?.[0] ?? null,
      }).toEqual({ f, hit: null });
    }
  });
});

describe('status webhooks', () => {
  it('stores the latest status (monotonic), pricing category and the error code on failure', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    const r = await reply(h, lead.id, thread.id, 'Hola');
    const rec = await h.repos.whatsappMessages.getByOutbox(r.data.messageId);
    const wamid = rec!.wamid!;
    const at = h.clock.now();
    await deliverWa(h, waStatus({ wamid, status: 'sent', at }));
    await deliverWa(h, waStatus({ wamid, status: 'read', at }));
    await deliverWa(h, waStatus({ wamid, status: 'delivered', at })); // out of order: ignored
    expect(await h.repos.whatsappMessages.getByWamid(wamid)).toMatchObject({
      status: 'read',
      pricingCategory: 'service',
      billable: false,
    });

    const r2 = await reply(h, lead.id, thread.id, 'Otro mensaje');
    const wamid2 = (await h.repos.whatsappMessages.getByOutbox(r2.data.messageId))!.wamid!;
    await deliverWa(h, waStatus({ wamid: wamid2, status: 'failed', at, errorCode: 131026 }));
    await deliverWa(h, waStatus({ wamid: wamid2, status: 'delivered', at })); // failed is terminal
    expect(await h.repos.whatsappMessages.getByWamid(wamid2)).toMatchObject({
      status: 'failed',
      errorCode: 131026,
    });
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.some((t) => t.kind === 'channel_alert' && t.reason === 'whatsapp_delivery_failed')).toBe(
      true,
    );

    // Unknown wamid: ignored without error.
    await deliverWa(h, waStatus({ wamid: 'wamid.TESTFIXTUREUNKNOWN', status: 'delivered', at }));
  });

  it('a message billed as marketing raises a board alert (we never send marketing)', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    const r = await reply(h, lead.id, thread.id, 'Hola');
    const wamid = (await h.repos.whatsappMessages.getByOutbox(r.data.messageId))!.wamid!;
    await deliverWa(h, waStatus({ wamid, status: 'delivered', at: h.clock.now(), category: 'marketing' }));
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.filter((t) => t.reason === 'whatsapp_message_billed_as_marketing')).toHaveLength(1);
  });
});

describe('monthly free service-message counter', () => {
  it('warns (log + board task) when reaching 800 of 1,000, once per month; alerts again when exceeded', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    const month = h.clock.now().toISOString().slice(0, 7);
    for (let i = 0; i < 798; i++) await h.repos.whatsappUsage.increment(month, 'service');
    await reply(h, lead.id, thread.id, 'Mensaje 799');
    expect((await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'channel_alert')).toHaveLength(0);
    await reply(h, lead.id, thread.id, 'Mensaje 800');
    const alerts = (await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'channel_alert');
    expect(alerts).toEqual([
      expect.objectContaining({
        reason: 'whatsapp_free_service_warn_threshold',
        refs: { month, serviceSent: '800', threshold: '800', monthlyFree: '1000' },
      }),
    ]);
    expect(h.logLines.some((l) => /service message threshold reached/.test(l))).toBe(true);
    await reply(h, lead.id, thread.id, 'Mensaje 801');
    expect((await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'channel_alert')).toHaveLength(1);

    for (let i = 0; i < 198; i++) await h.repos.whatsappUsage.increment(month, 'service');
    await reply(h, lead.id, thread.id, 'Mensaje 1000');
    const all = (await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'channel_alert');
    expect(all.map((t) => t.reason)).toContain('whatsapp_free_service_monthly_exceeded');
    expect(await h.services.whatsapp!.outbound.usage(month)).toMatchObject({ serviceSent: 1000 });
  });

  it('thresholds are configurable', async () => {
    const h = await createHarness({ whatsapp: { freeServiceMonthly: 3, freeServiceWarnAt: 2 } });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    await reply(h, lead.id, thread.id, 'uno');
    await reply(h, lead.id, thread.id, 'dos');
    expect((await h.repos.boardTasks.listOpen()).map((t) => t.reason)).toContain(
      'whatsapp_free_service_warn_threshold',
    );
  });
});

describe('privacy: erasure covers WhatsApp data', () => {
  it('erasing the subject removes the wa_id/phone, channel records, work items and pending raw events', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now(), type: 'audio' }));
    const { lead } = await waLead(h);
    // A verified event not processed yet (e.g. received just before the erasure).
    await h.services.whatsapp!.gateway.ingest({
      ...signedWa(waInbound({ at: h.clock.now(), text: 'pendiente' })),
      receivedAt: h.clock.now(),
    });
    const exported = await h.services.privacy.exportSubject(lead.id);
    expect(exported.whatsappMessages.length).toBeGreaterThan(0);

    const r = await h.services.privacy.eraseSubject(lead.id);
    expect(r).toMatchObject({ deleted: true });
    expect(await h.repos.leads.get(lead.id)).toBeNull();
    expect(await h.repos.whatsappMessages.listForLead(lead.id)).toEqual([]);
    expect(await h.repos.workItems.listForLead(lead.id)).toEqual([]);
    expect(await h.repos.whatsappEvents.listPending(10)).toEqual([]);
    expect(await h.repos.leads.findByContact('whatsapp', `+${TEST_WA_CUSTOMER}`)).toBeNull();
    expect(await h.repos.interactions.listForLead(lead.id)).toEqual([]);
    expect(await h.repos.threads.listForLead(lead.id)).toEqual([]);
  });

  it('with orders: the lead row is kept pseudonymous (handle removed) and WhatsApp records are deleted', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId } = await quoteAndCharge(h);
    await deliverWa(h, waInbound({ at: h.clock.now(), from: '59100000000', text: 'hola' }));
    await h.services.privacy.eraseSubject(leadId);
    expect((await h.repos.leads.get(leadId))?.contactHandle).toBeNull();
    expect(await h.repos.whatsappMessages.listForLead(leadId)).toEqual([]);
  });
});

describe('MCP: conversation tools (deny by default)', () => {
  it('only attention holds the conversation tools', () => {
    for (const role of AGENT_ROLES)
      for (const t of WA_TOOLS) expect(ROLE_TOOLS[role].includes(t)).toBe(role === 'attention');
  });

  it('attention lists, reads and marks handled; other roles are denied', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now(), text: 'Hola, necesito ayuda' }));
    const list = await h.call('attention', 'list_pending_conversations', {});
    expect(list.ok).toBe(true);
    const item = list.data.items[0];
    expect(item).toMatchObject({ channel: 'whatsapp', window_open: true });
    expect(JSON.stringify(list.data)).not.toContain(TEST_WA_CUSTOMER);

    await reply(h, item.lead_id, item.thread_id, 'Hola, ¿en qué te ayudo?');
    const conv = await h.call('attention', 'read_conversation', { thread_id: item.thread_id });
    expect(conv.data.window).toMatchObject({ open: true, free_text_allowed: true });
    expect(conv.data.messages.map((m: { direction: string; text: string }) => [m.direction, m.text])).toEqual(
      [
        ['inbound', 'Hola, necesito ayuda'],
        ['outbound', 'Hola, ¿en qué te ayudo?'],
      ],
    );
    expect(conv.data.messages[1].delivery_status).toBe('accepted');
    expect(JSON.stringify(conv.data)).not.toContain(TEST_WA_CUSTOMER);

    const done = await h.call('attention', 'mark_conversation_handled', { work_item_id: item.work_item_id });
    expect(done.data).toEqual({ work_item_id: item.work_item_id, status: 'handled' });
    expect((await h.call('attention', 'list_pending_conversations', {})).data.items).toEqual([]);
    const twice = await h.call('attention', 'mark_conversation_handled', { work_item_id: item.work_item_id });
    expect(twice.error.code).toBe('conflict');

    for (const role of AGENT_ROLES.filter((r) => r !== 'attention')) {
      for (const tool of WA_TOOLS) {
        const r = await h.call(
          role,
          tool,
          tool === 'list_pending_conversations' ? {} : { thread_id: item.thread_id },
        );
        expect(r.error?.code).toBe('forbidden');
      }
    }
  });

  it('with the channel disabled the listing says so and nothing else is exposed', async () => {
    const h = await createHarness();
    expect((await h.call('attention', 'list_pending_conversations', {})).data).toEqual({
      channel_enabled: false,
      items: [],
    });
  });
});

describe('configuration (fail closed)', () => {
  const full = {
    WHATSAPP_ENABLED: 'true',
    WHATSAPP_VERIFY_TOKEN: 'REPLACE_ME_verify_token_fixture',
    WHATSAPP_APP_SECRET: 'REPLACE_ME_app_secret_fixture',
    WHATSAPP_ACCESS_TOKEN: 'REPLACE_ME_access_token_fixture_0123456789',
    WHATSAPP_PHONE_NUMBER_ID: '100000000000001',
    WHATSAPP_WABA_ID: '100000000000002',
  };

  it('disabled by default with safe defaults', () => {
    const c = loadConfig({});
    expect(c.WHATSAPP_ENABLED).toBe(false);
    expect(c.WHATSAPP_WEBHOOK_PATH).toBe('/webhooks/whatsapp');
    expect(c.WHATSAPP_GRAPH_VERSION).toBe('v27.0');
    expect(c.WHATSAPP_FREE_SERVICE_MONTHLY).toBe(1000);
    expect(c.WHATSAPP_FREE_SERVICE_WARN_AT).toBe(800);
  });

  it('enabled without every secret → boot fails, naming each variable without echoing values', () => {
    let msg = '';
    try {
      loadConfig({ WHATSAPP_ENABLED: 'true', WHATSAPP_APP_SECRET: 'SECRETVALUE_fixture_123' });
    } catch (e) {
      msg = (e as Error).message;
    }
    for (const k of [
      'WHATSAPP_VERIFY_TOKEN',
      'WHATSAPP_ACCESS_TOKEN',
      'WHATSAPP_PHONE_NUMBER_ID',
      'WHATSAPP_WABA_ID',
    ])
      expect(msg).toContain(k);
    expect(msg).not.toContain('SECRETVALUE');
    expect(loadConfig(full).WHATSAPP_ENABLED).toBe(true);
  });

  it('rejects a warn threshold above the monthly allowance, bad versions and clashing paths', () => {
    expect(() => loadConfig({ ...full, WHATSAPP_FREE_SERVICE_WARN_AT: '2000' })).toThrow(/WARN_AT/);
    expect(() => loadConfig({ ...full, WHATSAPP_GRAPH_VERSION: '27' })).toThrow(/GRAPH_VERSION/);
    expect(() => loadConfig({ ...full, WHATSAPP_WEBHOOK_PATH: '/mcp' })).toThrow(/WHATSAPP_WEBHOOK_PATH/);
  });
});

describe('Graph API adapter', () => {
  function client(respond: (url: string, init: RequestInit) => Promise<Response>) {
    const lines: string[] = [];
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const c = new GraphWhatsAppClient({
      accessToken: 'EAAG_test_fixture_access_token_not_real_000',
      phoneNumberId: '100000000000001',
      graphVersion: 'v27.0',
      timeoutMs: 50,
      logger: createLogger({ level: 'debug', sink: (l) => lines.push(l) }),
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return respond(url, init);
      }) as unknown as typeof fetch,
    });
    return { c, calls, lines };
  }

  it('POSTs text and template messages to /{version}/{phone-number-id}/messages with the bearer token', async () => {
    const { c, calls } = client(async () =>
      Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.TESTFIXTUREOK' }] }),
    );
    expect(await c.sendText('+1 555 000 1111', 'Hola')).toEqual({ ok: true, wamid: 'wamid.TESTFIXTUREOK' });
    expect(calls[0]?.url).toBe('https://graph.facebook.com/v27.0/100000000000001/messages');
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(
      'Bearer EAAG_test_fixture_access_token_not_real_000',
    );
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      messaging_product: 'whatsapp',
      to: TEST_WA_CUSTOMER,
      type: 'text',
      text: { body: 'Hola' },
    });
    await c.sendTemplate(TEST_WA_CUSTOMER, {
      name: 'payment_confirmed',
      language: 'es',
      category: 'utility',
      bodyParams: ['ord_1'],
    });
    expect(JSON.parse(String(calls[1]?.init.body)).template).toEqual({
      name: 'payment_confirmed',
      language: { code: 'es' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'ord_1' }] }],
    });
  });

  it('maps Graph errors and timeouts; logs only codes (never token, recipient or body)', async () => {
    const rejected = client(async () =>
      Response.json(
        { error: { message: `Recipient ${TEST_WA_CUSTOMER} outside window`, code: 131047 } },
        { status: 400 },
      ),
    );
    expect(await rejected.c.sendText(TEST_WA_CUSTOMER, 'Hola secreto')).toEqual({
      ok: false,
      errorCode: 131047,
      reason: 'rejected',
      retriable: false,
    });
    const slow = client(
      (_u, init) =>
        new Promise((_r, rej) =>
          init.signal?.addEventListener('abort', () => rej(init.signal?.reason as Error)),
        ),
    );
    expect(await slow.c.sendText(TEST_WA_CUSTOMER, 'Hola')).toMatchObject({ ok: false, reason: 'timeout' });
    expect(await slow.c.sendText('not-a-phone', 'Hola')).toMatchObject({
      ok: false,
      reason: 'invalid_recipient',
    });
    const logs = [...rejected.lines, ...slow.lines].join('\n');
    expect(logs).toMatch(/131047/);
    expect(logs).not.toMatch(/EAAG_test|15550001111|Hola secreto/);
  });
});
