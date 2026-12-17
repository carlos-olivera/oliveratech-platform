import { describe, expect, it } from 'vitest';
import { UnconfiguredEmailSender } from '../../src/adapters/email/index.js';
import type { OutboxMessage } from '../../src/domain/model.js';
import {
  confirmContact,
  createHarness,
  type Harness,
  payQuote,
  verifyLeadContact,
  settleDiscountStep,
} from '../helpers/harness.js';

/**
 * The web chat has no outbound push (the widget only shows replies inside a live conversation), and a log line is
 * never a delivery: an order notice for a web lead goes by e-mail to the order's confirmed contact e-mail and is
 * `sent` only when the EmailSender accepted it; otherwise `failed` with a reason. Anything else → failed
 * (channel_not_supported).
 */

const CONTACT = 'contacto.web@example.com';

async function webOrder(h: Harness, o: { contact: boolean }) {
  const lead = await h.call('web_attention', 'upsert_lead', { channel: 'web_chat' });
  const leadId = lead.data.lead_id as string;
  await verifyLeadContact(h, leadId, 'web_attention');
  const q = await h.call('web_attention', 'create_quote', {
    lead_id: leadId,
    product_type: 'workspace',
    sku: 'ws-starter',
    quantity: 1,
    term_months: 12,
    facts: { domain: 'example-customer.test' },
  });
  const orderId = q.data.order_id as string;
  const quoteId = q.data.quote.quote_id as string;
  await h.call('web_attention', 'accept_quote_terms', {
    order_id: orderId,
    quote_id: quoteId,
    accepted_policies: q.data.quote.policies_to_disclose,
  });
  await confirmContact(h, orderId, { contact_email: CONTACT }, 'web_attention');
  await settleDiscountStep(h, quoteId, 'web_attention');
  expect((await h.call('web_attention', 'issue_charge', { quote_id: quoteId })).ok).toBe(true);
  // A legacy order (created before the contact step) has no contact row.
  if (!o.contact) await h.repos.orderContacts.deleteForOrders([orderId]);
  return { leadId, orderId, quoteId };
}

const confirmationOutbox = async (h: Harness, leadId: string) =>
  (h.memory!.snapshot() as { outbox: OutboxMessage[] }).outbox.filter(
    (m) => m.leadId === leadId && m.templateId === 'payment_confirmed',
  );

describe('web chat/voice notices go by e-mail, never "sent" after a log line', () => {
  it('payment confirmation of a web order with a contact e-mail: e-mailed, outbox sent', async () => {
    const h = await createHarness();
    const { leadId, orderId, quoteId } = await webOrder(h, { contact: true });
    await payQuote(h, quoteId);
    const mails = h.email.sent.filter((m) => m.tag === 'order_payment_confirmed');
    expect(mails).toEqual([
      expect.objectContaining({
        to: CONTACT,
        from: 'notices',
        subject: 'Pago confirmado',
        text: expect.stringContaining(`Pago confirmado para tu pedido ${orderId}`),
      }),
    ]);
    const out = await confirmationOutbox(h, leadId);
    expect(out.map((m) => [m.channel, m.status])).toEqual([['web_chat', 'sent']]);
    expect(mails[0]!.idempotencyKey).toBe(`outbox-${out[0]!.id}`);
    // Never the address in logs.
    expect(h.logLines.join('\n')).not.toContain(CONTACT);
  });

  it('without a contact e-mail: failed (no_contact_email), nothing sent', async () => {
    const h = await createHarness();
    const { leadId, quoteId } = await webOrder(h, { contact: false });
    await payQuote(h, quoteId);
    expect(h.email.sent.filter((m) => m.tag === 'order_payment_confirmed')).toEqual([]);
    // No contact e-mail = no opt-in for it: a board draft; approved, it still has nowhere to go → failed.
    const [draft] = await confirmationOutbox(h, leadId);
    expect(draft?.status).toBe('pending_approval');
    expect(await h.services.messaging.approveDraft(draft!.id, 'board:test')).toMatchObject({
      status: 'failed',
      failure: 'no_contact_email',
    });
    expect((await confirmationOutbox(h, leadId)).map((m) => m.status)).toEqual(['failed']);
    expect(h.email.sent.filter((m) => m.tag === 'order_payment_confirmed')).toEqual([]);
    expect(
      h.logLines.some((l) => l.includes('outbound message not delivered') && l.includes('no_contact_email')),
    ).toBe(true);
  });

  it('e-mail provider failure → failed; e-mail not configured → failed (email_not_configured)', async () => {
    const h = await createHarness();
    const { leadId, quoteId } = await webOrder(h, { contact: true });
    h.email.fail = true;
    await payQuote(h, quoteId);
    expect((await confirmationOutbox(h, leadId)).map((m) => m.status)).toEqual(['failed']);
    expect(h.logLines.some((l) => l.includes('fake_failure'))).toBe(true);

    // The purchase verified its contact e-mail by a code; the e-mail sender is unconfigured afterwards.
    const h2 = await createHarness();
    const o2 = await webOrder(h2, { contact: true });
    h2.services.ctx.accounts!.email = new UnconfiguredEmailSender();
    await payQuote(h2, o2.quoteId);
    expect((await confirmationOutbox(h2, o2.leadId)).map((m) => m.status)).toEqual(['failed']);
    expect(h2.logLines.some((l) => l.includes('email_not_configured'))).toBe(true);
  });

  it('a transactional template sent by the agent (QR link), once approved, goes to the contact e-mail', async () => {
    const h = await createHarness();
    const { leadId, orderId } = await webOrder(h, { contact: true });
    const r = await h.call('web_attention', 'send_message', {
      lead_id: leadId,
      kind: 'transactional',
      template_id: 'charge_qr_link',
      order_id: orderId,
    });
    expect(r.ok).toBe(true);
    // No customer thread and no opt-in for this template: a draft for the board, nothing sent yet.
    expect(r.data).toMatchObject({ band: 'draft_for_approval', status: 'pending_approval' });
    expect(h.email.sent.filter((m) => m.tag === 'order_charge_qr_link')).toEqual([]);
    expect(await h.services.messaging.approveDraft(r.data.messageId, 'board:test')).toMatchObject({
      status: 'sent',
    });
    expect(h.email.sent.filter((m) => m.tag === 'order_charge_qr_link')).toEqual([
      expect.objectContaining({ to: CONTACT, subject: 'Tu QR de pago' }),
    ]);
  });

  it('anything else on a channel without an outbound adapter → failed (channel_not_supported), never sent', async () => {
    const h = await createHarness();
    const { leadId } = await webOrder(h, { contact: true });
    const r = await h.services.messaging.send({
      leadId,
      threadId: null,
      kind: 'reply',
      templateId: null,
      orderId: null,
      body: 'Hola, ¿te ayudo con algo más?',
      declaresNewCondition: false,
      agentId: 'system:test',
    });
    expect(r.status).not.toBe('sent');
    // Even approved by the board: no adapter can deliver it → failed, never sent.
    expect(await h.services.messaging.approveDraft(r.messageId, 'board:test')).toMatchObject({
      status: 'failed',
      failure: 'channel_not_supported',
    });
    expect((await h.repos.outbox.get(r.messageId))?.status).toBe('failed');
    expect(h.email.sent.filter((m) => m.tag === 'message')).toEqual([]);
  });
});
