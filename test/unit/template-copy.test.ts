import { describe, expect, it } from 'vitest';
import {
  CHARGE_EXPIRY_MISSING_ES,
  CHARGE_REFERENCE_MISSING_ES,
  ORDER_STATE_LABEL_DEFAULT_ES,
  ORDER_STATE_LABELS_ES,
  orderStateLabelEs,
  POLICY_NAME_DEFAULT_ES,
  POLICY_NAMES_ES,
  policyLabelEs,
} from '../../src/domain/customer-copy.js';
import { ORDER_STATES } from '../../src/domain/order/state-machine.js';
import type { TransactionalTemplate } from '../../src/domain/send-policy.js';
import { formatBoliviaDateTime } from '../../src/domain/time.js';
import { createHarness, type Harness, quoteAndCharge } from '../helpers/harness.js';

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

describe('formatBoliviaDateTime (America/La_Paz, UTC−4, no DST)', () => {
  it('formats a fixed UTC instant as Spanish La Paz wall time without seconds', () => {
    expect(formatBoliviaDateTime(new Date('2026-12-08T03:52:41.000Z'))).toBe(
      '7 dic 2026, 23:52 (hora de Bolivia)',
    );
    expect(formatBoliviaDateTime(new Date('2026-03-10T12:15:00.000Z'))).toBe(
      '10 mar 2026, 08:15 (hora de Bolivia)',
    );
  });

  it('crosses the day, month and year boundary with the −4 h offset', () => {
    expect(formatBoliviaDateTime(new Date('2027-01-01T03:59:59.999Z'))).toBe(
      '31 dic 2026, 23:59 (hora de Bolivia)',
    );
    expect(formatBoliviaDateTime(new Date('2027-01-01T04:00:00.000Z'))).toBe(
      '1 ene 2027, 00:00 (hora de Bolivia)',
    );
    expect(formatBoliviaDateTime(new Date('2026-07-01T02:05:00.000Z'))).toBe(
      '30 jun 2026, 22:05 (hora de Bolivia)',
    );
  });

  it('uses every Spanish month abbreviation and no daylight saving', () => {
    const months = Array.from({ length: 12 }, (_, m) =>
      formatBoliviaDateTime(new Date(Date.UTC(2026, m, 15, 16, 0))),
    );
    expect(months).toEqual(
      ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'].map(
        (mon) => `15 ${mon} 2026, 12:00 (hora de Bolivia)`,
      ),
    );
  });

  it('rejects an invalid date', () => {
    expect(() => formatBoliviaDateTime(new Date('nope'))).toThrow(RangeError);
  });
});

describe('order state labels (Spanish, customer-facing)', () => {
  const expected: Record<(typeof ORDER_STATES)[number], string> = {
    draft: 'en preparación',
    quoted: 'cotizado',
    charge_issued: 'pendiente de pago',
    paid: 'pagado',
    data_confirmed: 'datos confirmados',
    provisioning: 'en activación',
    active: 'activo',
    failed: 'con problema',
    awaiting_human: 'en revisión por una persona',
    awaiting_balance: 'pagado, en espera de activación',
    expired: 'vencido',
    cancelled: 'cancelado',
  };

  it.each(ORDER_STATES)('%s has a Spanish label', (state) => {
    expect(orderStateLabelEs(state)).toBe(expected[state]);
    expect(orderStateLabelEs(state)).not.toBe(state);
  });

  it('covers exactly ORDER_STATES', () => {
    expect(Object.keys(ORDER_STATE_LABELS_ES).sort()).toEqual([...ORDER_STATES].sort());
  });

  it('unknown values fall back to a safe default that does not echo the input', () => {
    expect(ORDER_STATE_LABEL_DEFAULT_ES).toBe('en proceso');
    for (const v of ['refunding', '', 'toString', '__proto__', 'PAID'])
      expect(orderStateLabelEs(v)).toBe('en proceso');
  });
});

describe('policy labels', () => {
  it('prefers the KB title', () => {
    expect(policyLabelEs({ docId: 'policy.workspace.terms', version: 3 }, 'Términos del servicio')).toBe(
      'Términos del servicio v3',
    );
  });

  it('falls back to the known-doc map when the KB has no title', () => {
    expect(policyLabelEs({ docId: 'policy.workspace.terms', version: 2 }, null)).toBe('Términos v2');
    expect(policyLabelEs({ docId: 'policy.quote-validity.es', version: 1 }, '  ')).toBe(
      'Vigencia de la cotización v1',
    );
    expect(policyLabelEs({ docId: 'policy.refunds.es', version: 4 }, null)).toBe('Reembolsos v4');
    for (const name of Object.values(POLICY_NAMES_ES)) expect(name).not.toMatch(/^policy\./);
  });

  it('uses a generic name (never the doc_id) for unknown documents', () => {
    const label = policyLabelEs({ docId: 'policy.unknown.internal', version: 7 }, null);
    expect(label).toBe(`${POLICY_NAME_DEFAULT_ES} v7`);
    expect(label).not.toContain('policy.unknown');
    expect(policyLabelEs({ docId: 'toString', version: 1 }, null)).toBe('Condiciones v1');
  });
});

describe('WhatsApp template params are human-readable', () => {
  async function send(h: Harness, leadId: string, orderId: string, templateId: TransactionalTemplate) {
    const thread = (await h.repos.threads.listForLead(leadId))[0]!;
    const r = await h.call('sales', 'send_message', {
      lead_id: leadId,
      thread_id: thread.id,
      kind: 'transactional',
      template_id: templateId,
      order_id: orderId,
    });
    const messageId = r.data.messageId as string;
    if (r.data.band === 'draft_for_approval') {
      // quote_summary cites the refunds policy, which the send policy holds for the board.
      expect(r.data.reasons).toEqual(['money_or_legal_matter']);
      expect(await h.services.messaging.approveDraft(messageId, 'board:test')).toMatchObject({
        status: 'sent',
      });
    } else {
      expect(r.data).toMatchObject({ band: 'auto', status: 'sent' });
    }
    const sent = h.wa!.sent.at(-1);
    if (sent?.type !== 'template') throw new Error('expected a template');
    expect(sent.template.name).toBe(templateId);
    const msg = await h.repos.outbox.get(messageId);
    return { params: sent.template.bodyParams, body: msg!.body };
  }

  const noEmpty = (params: string[]) => params.forEach((p) => expect(p.trim()).not.toBe(''));

  it('quote_summary: {{4}} Bolivia date, {{5}} KB policy titles with versions', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, orderId, quoteId } = await quoteAndCharge(h);
    const quote = (await h.repos.quotes.get(quoteId))!;
    const { params, body } = await send(h, leadId, orderId, 'quote_summary');
    expect(params).toHaveLength(5);
    noEmpty(params);
    expect(params[0]).toBe(quoteId);
    // Harness clock starts at 2026-03-10T12:00Z; quotes are valid 24 h.
    expect(params[3]).toBe('11 mar 2026, 08:00 (hora de Bolivia)');
    const titles = [];
    for (const p of quote.policyRefs) {
      const doc = await h.repos.kb.getActive(p.docId);
      titles.push(`${doc!.title} v${p.version}`);
    }
    expect(quote.policyRefs.length).toBeGreaterThan(0);
    expect(params[4]).toBe(titles.join(', '));
    for (const p of quote.policyRefs) expect(params[4]).not.toContain(p.docId);
    expect(params.join('|')).not.toMatch(ISO);
    expect(body).toContain(`Válida hasta ${params[3]}`);
    expect(body).toContain(`Condiciones aplicables: ${params[4]}.`);
  });

  it('quote_summary: policies without a KB title use the fallback map, then a generic name', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, orderId, quoteId } = await quoteAndCharge(h);
    const quote = (await h.repos.quotes.get(quoteId))!;
    // The quote cites documents that are no longer active in the KB, one of them unknown to the map.
    h.repos.kb.getActive = async () => null;
    await h.repos.quotes.insert({
      ...quote,
      policyRefs: [
        { docId: 'policy.workspace.terms', version: 2, contentHash: 'h1' },
        { docId: 'policy.quote-validity.es', version: 1, contentHash: 'h2' },
        { docId: 'policy.retired.internal', version: 5, contentHash: 'h3' },
      ],
    });
    const { params, body } = await send(h, leadId, orderId, 'quote_summary');
    expect(params[4]).toBe('Términos v2, Vigencia de la cotización v1, Condiciones v5');
    expect(body).not.toContain('policy.');
  });

  it('charge_qr_link: {{4}} is the Bolivia expiry date and {{3}} the provider reference', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, orderId, quoteId } = await quoteAndCharge(h);
    const charge = (await h.repos.charges.getByQuote(quoteId))!;
    const { params, body } = await send(h, leadId, orderId, 'charge_qr_link');
    expect(params).toHaveLength(4);
    noEmpty(params);
    expect(params[2]).toBe(charge.providerReference);
    expect(params[3]).toBe('10 mar 2026, 08:15 (hora de Bolivia)');
    expect(body).toContain(`(referencia ${params[2]}, vence ${params[3]}).`);
  });

  it('charge_qr_link: missing reference / expiry become fixed Spanish text, never empty', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, orderId, quoteId } = await quoteAndCharge(h);
    const charge = (await h.repos.charges.getByQuote(quoteId))!;
    await h.repos.charges.update(charge.id, { providerReference: '  ', expiresAt: null });
    const { params, body } = await send(h, leadId, orderId, 'charge_qr_link');
    expect(params).toHaveLength(4);
    noEmpty(params);
    expect(params[2]).toBe(CHARGE_REFERENCE_MISSING_ES);
    expect(params[3]).toBe(CHARGE_EXPIRY_MISSING_ES);
    expect(body).toContain('(referencia sin referencia, vence la fecha indicada en el QR).');

    await h.repos.charges.update(charge.id, { providerReference: null });
    const again = await send(h, leadId, orderId, 'charge_qr_link');
    expect(again.params[2]).toBe('sin referencia');
  });

  it('quote_reminder: {{2}} is the Bolivia date', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, orderId, quoteId } = await quoteAndCharge(h);
    const { params, body } = await send(h, leadId, orderId, 'quote_reminder');
    expect(params).toEqual([quoteId, '11 mar 2026, 08:00 (hora de Bolivia)']);
    expect(body).toBe(`Recordatorio: tu cotización ${quoteId} vence el ${params[1]}.`);
  });

  it('purchase_details: {{3}} is the Spanish state label, not the raw state', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, orderId } = await quoteAndCharge(h);
    const order = (await h.repos.orders.get(orderId))!;
    expect(order.state).toBe('charge_issued');
    const { params, body } = await send(h, leadId, orderId, 'purchase_details');
    expect(params).toHaveLength(3);
    expect(params[2]).toBe('pendiente de pago');
    expect(body).toContain('Estado: pendiente de pago.');
    expect(body).not.toContain('charge_issued');
  });
});

describe('blank invoice: customer-facing text never says «sin factura»', () => {
  it('copy the customer can see or the agent repeats uses only the approved wording', async () => {
    const { SIN_FACTURA_LABEL_ES, SIN_FACTURA_NOTICE_ES } = await import('../../src/domain/invoicing.js');
    const { BILLING_QUESTION_ES } = await import('../../src/application/billing-identity-service.js');
    const { pendingBalanceNoticeEs } = await import('../../src/domain/customer-copy.js');
    const copy = [
      SIN_FACTURA_LABEL_ES,
      SIN_FACTURA_NOTICE_ES,
      BILLING_QUESTION_ES,
      pendingBalanceNoticeEs({ eta: 'next_business_day', withInvoice: false }),
    ];
    for (const c of copy) expect(c).not.toMatch(/sin factura|no se emite factura|no se emitirá/i);
    expect(BILLING_QUESTION_ES).toContain('Si no nos das NIT y razón social, queda en blanco.');
    expect(SIN_FACTURA_LABEL_ES).toBe('Factura en blanco (no se proporcionó NIT ni razón social)');
  });

  it('after a blank answer: the next_step confirms «la factura queda en blanco» and issue_charge never mentions the invoice; with NIT it does', async () => {
    const h = await createHarness();
    const blank = await quoteAndCharge(h, { billing: null, contact: null });
    const b = await h.call('sales', 'set_billing_details', {
      order_id: blank.orderId,
      invoice_requested: false,
    });
    expect(b.data.status).toBe('saved_sin_factura');
    expect(b.data.next_step).toContain('«Perfecto, la factura queda en blanco.»');
    expect(b.data.next_step).toContain('No vuelvas a mencionar la factura');
    expect(b.data.next_step).not.toMatch(/Registrado "sin factura"|no se emitirá factura/);
    const { confirmContact } = await import('../helpers/harness.js');
    await confirmContact(h, blank.orderId);
    const blankQr = await h.call('sales', 'issue_charge', { quote_id: blank.quoteId });
    expect(blankQr.data.next_step).toMatch(/^Do not mention the invoice/);
    expect(blankQr.data.next_step).not.toMatch(/factura\) is e-mailed/);

    const withNit = await quoteAndCharge(h, { lead: { channel: 'email', handle: 'nit@example.com' } });
    expect(withNit.charge.data.next_step).toMatch(/^Tell the customer the invoice \(factura\) is e-mailed/);
  });
});
