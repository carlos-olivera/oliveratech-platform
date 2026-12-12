import { describe, expect, it } from 'vitest';
import {
  convertMinor,
  decimalToMinor,
  formatMoney,
  minorToDecimalString,
  parseRateMicros,
} from '../../src/domain/money.js';
import {
  allowedTransitions,
  assertTransition,
  canTransition,
  ORDER_STATES,
} from '../../src/domain/order/state-machine.js';
import { computePrice, priceTableSchema } from '../../src/domain/pricing/price-table.js';
import { findPriceLikeContent } from '../../src/domain/kb/lint.js';
import { decideSend, type SendPolicyInput } from '../../src/domain/send-policy.js';
import type { Thread } from '../../src/domain/model.js';

describe('money (integer minor units, exact conversions)', () => {
  it('converts minor units to exact 2-decimal strings and back', () => {
    for (const [minor, s] of [
      [1, '0.01'],
      [5, '0.05'],
      [10, '0.10'],
      [1593, '15.93'],
      [10000, '100.00'],
      [123456789, '1234567.89'],
    ] as const) {
      expect(minorToDecimalString(minor)).toBe(s);
      expect(decimalToMinor(s)).toBe(minor);
      // JSON number serialization of the decimal is exact (no float drift in the request body).
      expect(decimalToMinor(JSON.parse(JSON.stringify(Number(s))) as number)).toBe(minor);
    }
    expect(decimalToMinor('0.30')).toBe(30);
  });

  it('rejects more than 2 decimals and non-numbers (fail closed)', () => {
    expect(() => decimalToMinor('1.005')).toThrow();
    expect(() => decimalToMinor(0.1 + 0.2)).toThrow(); // 0.30000000000000004
    expect(() => decimalToMinor('abc')).toThrow();
    expect(() => minorToDecimalString(1.5)).toThrow();
  });

  it('applies FX with integer arithmetic and rounds up', () => {
    expect(parseRateMicros('6.96')).toBe(6_960_000n);
    expect(convertMinor(100n, 7_000_000n, 0n)).toBe(700n);
    expect(convertMinor(222n, 7_000_000n, 250n)).toBe(1593n); // 1592.85 → 1593
    expect(() => parseRateMicros('-1')).toThrow();
  });

  it('formats for display only', () => {
    expect(formatMoney({ amountMinor: 1593, currency: 'BOB' })).toBe('Bs 15.93');
  });
});

describe('order state machine', () => {
  it('allows the canonical happy path', () => {
    const path = [
      'draft',
      'quoted',
      'charge_issued',
      'paid',
      'data_confirmed',
      'provisioning',
      'active',
    ] as const;
    for (let i = 0; i < path.length - 1; i++)
      expect(() => assertTransition(path[i]!, path[i + 1]!)).not.toThrow();
  });

  it('throws on illegal transitions', () => {
    expect(() => assertTransition('quoted', 'paid')).toThrow(/Illegal/);
    expect(() => assertTransition('draft', 'active')).toThrow();
    expect(() => assertTransition('paid', 'provisioning')).toThrow();
    expect(() => assertTransition('active', 'cancelled')).toThrow();
    expect(() => assertTransition('awaiting_human', 'paid')).toThrow();
  });

  it('paid is reachable only from charge_issued (or a verified late payment on expired)', () => {
    const into = ORDER_STATES.filter((s) => canTransition(s, 'paid'));
    expect(into.sort()).toEqual(['charge_issued', 'expired']);
    expect(ORDER_STATES.filter((s) => canTransition(s, 'active'))).toEqual(['provisioning']);
  });

  it('active and cancelled are terminal', () => {
    expect(allowedTransitions('active')).toEqual([]);
    expect(allowedTransitions('cancelled')).toEqual([]);
  });
});

describe('pricing', () => {
  const table = priceTableSchema.parse({
    version: 't1',
    chargeCurrency: 'BOB',
    fx: [{ from: 'USD', to: 'BOB', rate: '7', bufferBps: 0 }],
    prices: [
      { productType: 'p', sku: 'monthly', currency: 'USD', unitPriceMinor: 100 },
      { productType: 'p', sku: 'unit', currency: 'BOB', unitPriceMinor: 250 },
    ],
  });
  const monthly = {
    sku: 'monthly',
    title: 'm',
    pricingUnit: 'per_unit_month' as const,
    termsMonths: [12, 1],
    minQuantity: 1,
    maxQuantity: 10,
  };
  const unit = { sku: 'unit', title: 'u', pricingUnit: 'per_unit' as const, minQuantity: 1, maxQuantity: 3 };

  it('quantity × term × unit price, converted to the charge currency', () => {
    const p = computePrice(table, monthly, 'p', 3, 12);
    expect(p.billableUnits).toBe(36);
    expect(p.amountMinor).toBe(25200);
    expect(p.fx?.rateMicros).toBe('7000000');
  });

  it('no FX when the list currency is the charge currency', () => {
    expect(computePrice(table, unit, 'p', 2, null)).toMatchObject({ amountMinor: 500, fx: null });
  });

  it('validates quantity and term, and fails when no price is configured', () => {
    expect(() => computePrice(table, monthly, 'p', 11, 1)).toThrow(/Quantity/);
    expect(() => computePrice(table, monthly, 'p', 1, 6)).toThrow(/Term/);
    expect(() => computePrice(table, { ...unit, sku: 'nope' }, 'p', 1, null)).toThrow(/No price/);
  });

  it('operation-specific entries win over generic ones; renewal falls back to the generic entry', () => {
    const t = priceTableSchema.parse({
      version: 'v',
      chargeCurrency: 'BOB',
      prices: [
        { productType: 'p', sku: 'monthly', currency: 'BOB', unitPriceMinor: 1111, operation: 'new' },
        { productType: 'p', sku: 'monthly', currency: 'BOB', unitPriceMinor: 2222, operation: 'renewal' },
        { productType: 'p', sku: 'generic', currency: 'BOB', unitPriceMinor: 500 },
      ],
    });
    const generic = { ...monthly, sku: 'generic' };
    expect(computePrice(t, monthly, 'p', 1, 12).amountMinor).toBe(1111 * 12);
    expect(computePrice(t, monthly, 'p', 1, 12, 'new').amountMinor).toBe(1111 * 12);
    expect(computePrice(t, monthly, 'p', 1, 12, 'renewal').amountMinor).toBe(2222 * 12);
    expect(computePrice(t, generic, 'p', 1, 12, 'new').amountMinor).toBe(500 * 12);
    expect(computePrice(t, generic, 'p', 1, 12, 'renewal').amountMinor).toBe(500 * 12);
  });

  it('an operation-only table does not price the other operation', () => {
    const t = priceTableSchema.parse({
      version: 'v',
      chargeCurrency: 'BOB',
      prices: [{ productType: 'p', sku: 'monthly', currency: 'BOB', unitPriceMinor: 1111, operation: 'new' }],
    });
    expect(() => computePrice(t, monthly, 'p', 1, 12, 'renewal')).toThrow(/No price/);
  });

  it('price table schema rejects floats and malformed entries', () => {
    expect(() =>
      priceTableSchema.parse({
        version: 'x',
        chargeCurrency: 'BOB',
        prices: [{ productType: 'p', sku: 's', currency: 'BOB', unitPriceMinor: 1.5 }],
      }),
    ).toThrow();
  });
});

describe('send policy bands', () => {
  const now = new Date('2026-03-10T12:00:00Z');
  const customerThread: Thread = {
    id: 'thr_1',
    leadId: 'lead_1',
    channel: 'whatsapp',
    initiatedBy: 'customer',
    lastInboundAt: new Date('2026-03-10T11:00:00Z'),
    createdAt: now,
  };
  const base: SendPolicyInput = {
    kind: 'reply',
    templateId: null,
    body: 'Hola, con gusto te ayudo con tu consulta.',
    thread: customerThread,
    orderState: null,
    orderPaid: false,
    hasMarketingConsent: false,
    hasTransactionalOptIn: false,
    openMoneyOrLegalCase: false,
    declaresNewCondition: false,
    now,
    replyWindowHours: 24,
  };

  it('auto: reply inside a customer-initiated thread within the window', () => {
    expect(decideSend(base).band).toBe('auto');
  });

  it('auto: approved transactional template', () => {
    expect(
      decideSend({
        ...base,
        kind: 'transactional',
        templateId: 'quote_summary',
        body: 'Cotización … Total: Bs 15.93',
      }).band,
    ).toBe('auto');
  });

  it('auto: payment_confirmed only when code says the order is paid', () => {
    const tpl = {
      ...base,
      kind: 'transactional' as const,
      templateId: 'payment_confirmed' as const,
      body: 'Pago confirmado para tu pedido',
    };
    expect(decideSend({ ...tpl, orderState: 'paid', orderPaid: true }).band).toBe('auto');
    expect(decideSend({ ...tpl, orderState: 'charge_issued' })).toMatchObject({ band: 'never' });
  });

  it('never: declaring paid/active when the order state does not say so', () => {
    expect(
      decideSend({ ...base, body: 'Listo, tu pago confirmado 👍', orderState: 'charge_issued' }).band,
    ).toBe('never');
    expect(
      decideSend({ ...base, body: 'Your service is now active', orderState: 'paid', orderPaid: true }).band,
    ).toBe('never');
    expect(
      decideSend({ ...base, body: 'Your service is now active', orderState: 'active', orderPaid: true }).band,
    ).toBe('auto');
  });

  it('never: paid ads; marketing without consent', () => {
    expect(decideSend({ ...base, kind: 'paid_ad' }).band).toBe('never');
    expect(decideSend({ ...base, kind: 'marketing', thread: null }).band).toBe('never');
  });

  it('draft: any marketing (with consent)', () => {
    expect(decideSend({ ...base, kind: 'marketing', hasMarketingConsent: true }).band).toBe(
      'draft_for_approval',
    );
  });

  it('draft: first outbound contact without opt-in', () => {
    expect(decideSend({ ...base, kind: 'first_contact', thread: null }).reasons).toContain(
      'first_contact_without_opt_in',
    );
    expect(
      decideSend({ ...base, kind: 'transactional', templateId: 'quote_summary', thread: null }).band,
    ).toBe('draft_for_approval');
  });

  it('auto: the WhatsApp web-handoff copy («vale 24 horas») is a reply, not an amount', () => {
    const body =
      'Para cotizar y confirmar tus datos con seguridad, sigue aquí: https://oliveratech.test/?h=abcDEF_123-xyz ' +
      '(el enlace es personal, vale 24 horas y se usa una vez). Si prefieres, también te atiendo por aquí.';
    expect(decideSend({ ...base, body })).toEqual({ band: 'auto', reasons: ['reply_in_customer_thread'] });
  });

  it('auto: a random link token that spells a currency+digit («Bs35», «1bs») is not an amount', () => {
    for (const token of ['9Bs35kq', 'a1bs-Qw9z', 'k_eur7x']) {
      expect(findPriceLikeContent(`?h=${token}`).length).toBeGreaterThan(0); // the token alone would be flagged
      expect(
        decideSend({ ...base, body: `Sigue aquí: https://oliveratech.test/?h=${token} (vale 24 horas).` })
          .band,
      ).toBe('auto');
    }
    // The text around the link is still linted.
    expect(decideSend({ ...base, body: 'Paga Bs 100 aquí: https://oliveratech.test/x' }).reasons).toContain(
      'free_text_contains_amounts',
    );
  });

  it('draft: new conditions, free-text amounts, money/legal complaints, closed reply window', () => {
    expect(decideSend({ ...base, declaresNewCondition: true }).band).toBe('draft_for_approval');
    expect(decideSend({ ...base, body: 'Te hago precio especial de Bs 50' }).reasons).toContain(
      'free_text_contains_amounts',
    );
    for (const body of ['El plan vale 139', 'vale 24 bolivianos', 'El precio por 12 meses: 139'])
      expect(decideSend({ ...base, body }).reasons).toContain('free_text_contains_amounts');
    expect(decideSend({ ...base, body: 'Sobre tu solicitud de reembolso…' }).reasons).toContain(
      'money_or_legal_matter',
    );
    expect(decideSend({ ...base, openMoneyOrLegalCase: true }).band).toBe('draft_for_approval');
    expect(decideSend({ ...base, now: new Date('2026-03-12T12:00:00Z') }).reasons).toContain(
      'reply_window_closed',
    );
  });
});
