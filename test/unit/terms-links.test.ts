import { describe, expect, it } from 'vitest';
import { TERMS_LINKS_MESSAGE_ES } from '../../src/domain/customer-copy.js';
import type { Thread } from '../../src/domain/model.js';
import { decideSend, type SendPolicyInput } from '../../src/domain/send-policy.js';
import {
  createHarness,
  deliverWa,
  type Harness,
  TEST_WA_CUSTOMER,
  verifyLeadContact,
  waInbound,
} from '../helpers/harness.js';

/** Owner request (17 Dec 2026): the terms step sends two fixed links and asks for acceptance, no policy summary. */

const WITH_LEAD_IN = `Te envié el resumen de tu cotización.\n\n${TERMS_LINKS_MESSAGE_ES}`;

describe('terms links message', () => {
  it('is the exact owner text (tú, two links, one question)', () => {
    expect(TERMS_LINKS_MESSAGE_ES).toBe(
      'Antes de pagar, lee nuestras condiciones del servicio: https://oliveratech.com/terminos/\n' +
        'También aplican las condiciones de Google Workspace: https://workspace.google.com/terms/premier_terms/?hl=es\n' +
        '\n' +
        '¿Aceptas nuestras condiciones del servicio para continuar?',
    );
  });

  it('send policy: auto as a reply in a customer thread (WhatsApp window open), alone or after the summary notice', () => {
    const now = new Date('2026-12-17T12:00:00Z');
    const thread: Thread = {
      id: 'thr_1',
      leadId: 'lead_1',
      channel: 'whatsapp',
      initiatedBy: 'customer',
      lastInboundAt: new Date('2026-12-17T11:59:00Z'),
      createdAt: now,
    };
    const base: Omit<SendPolicyInput, 'body'> = {
      kind: 'reply',
      templateId: null,
      thread,
      orderState: 'quoted',
      orderPaid: false,
      hasMarketingConsent: false,
      hasTransactionalOptIn: false,
      openMoneyOrLegalCase: false,
      declaresNewCondition: false,
      now,
      replyWindowHours: 24,
      channelRules: { freeTextWindowOpen: true, marketingAllowed: false },
    };
    for (const body of [TERMS_LINKS_MESSAGE_ES, WITH_LEAD_IN])
      expect(decideSend({ ...base, body })).toEqual({ band: 'auto', reasons: ['reply_in_customer_thread'] });
    // The checks around it still apply.
    expect(decideSend({ ...base, body: `${TERMS_LINKS_MESSAGE_ES} Total Bs 150.` }).reasons).toContain(
      'free_text_contains_amounts',
    );
    expect(decideSend({ ...base, body: `${TERMS_LINKS_MESSAGE_ES} No hay reembolsos.` }).reasons).toContain(
      'money_or_legal_matter',
    );
  });
});

async function waLead(h: Harness) {
  const lead = await h.repos.leads.findByContact('whatsapp', `+${TEST_WA_CUSTOMER}`);
  const thread = lead && (await h.repos.threads.listForLead(lead.id)).find((t) => t.channel === 'whatsapp');
  if (!lead || !thread) throw new Error('lead/thread not created');
  return { lead, thread };
}

describe('terms links message over WhatsApp (send_message kind=reply)', () => {
  it('is sent automatically, word for word, by sales and by attention', async () => {
    const h = await createHarness({ whatsapp: true });
    await deliverWa(h, waInbound({ at: h.clock.now() }));
    const { lead, thread } = await waLead(h);
    for (const [role, body] of [
      ['sales', WITH_LEAD_IN],
      ['attention', TERMS_LINKS_MESSAGE_ES],
    ] as const) {
      const r = await h.call(role, 'send_message', {
        lead_id: lead.id,
        thread_id: thread.id,
        kind: 'reply',
        body,
      });
      expect(r.data).toMatchObject({ band: 'auto', status: 'sent' });
      expect(h.wa!.sent.at(-1)).toEqual({ to: `+${TEST_WA_CUSTOMER}`, type: 'text', body });
    }
  });
});

describe('create_quote next_step: the terms step is the links message, then accept_quote_terms', () => {
  it('quotes the message word for word and no longer asks to disclose (summarize) the policies', async () => {
    const h = await createHarness();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    await verifyLeadContact(h, lead.data.lead_id, 'sales');
    const q = await h.call('sales', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts: { domain: 'example-customer.test' },
    });
    const next: string = q.data.next_step;
    expect(next).toContain(`«${TERMS_LINKS_MESSAGE_ES}»`);
    expect(next).toContain('do not summarize the policies');
    expect(next).toContain('Only after an explicit yes, record acceptance with accept_quote_terms');
    expect(next).toContain('policies_to_disclose exactly');
    expect(next).not.toContain('Disclose the policies');
    expect(next.indexOf('accept_quote_terms')).toBeLessThan(next.indexOf('issue_charge'));
  });
});
