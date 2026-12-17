import { describe, expect, it } from 'vitest';
import { chargeIdempotencyKey } from '../../src/application/charge-service.js';
import { ProviderError } from '../../src/ports/payments.js';
import {
  confirmContact,
  createHarness,
  kaiaWebhook,
  paidData,
  quoteAndCharge,
  verifyLeadContact,
  settleDiscountStep,
} from '../helpers/harness.js';

describe('money path: quote', () => {
  it('computes the amount by code from the price table (FX + buffer), never from input', async () => {
    const h = await createHarness();
    const { quote } = await quoteAndCharge(h);
    // EXAMPLE table: 111 USD-cents × 2 seats × 12 months × 7.000000 × 1.025 = 19114.2 → ceil 19115
    expect(quote.data.quote.amount_minor).toBe(19115);
    expect(quote.data.quote.currency).toBe('BOB');
  });

  it('rejects any amount/price passed in tool input (strict schemas)', async () => {
    const h = await createHarness();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    const base = {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
    };
    for (const extra of [
      { amount_minor: 1 },
      { price: 1 },
      { amount: 1 },
      { currency: 'USD' },
      { total: 5 },
    ]) {
      const r = await h.call('sales', 'create_quote', {
        ...base,
        facts: { domain: 'example-customer.test' },
        ...extra,
      });
      expect(r.ok).toBe(false);
      expect(r.error.code).toBe('invalid_input');
    }
    // Smuggling a price inside customer facts is rejected by the product's strict facts schema.
    const smuggled = await h.call('sales', 'create_quote', {
      ...base,
      facts: { domain: 'example-customer.test', amount: 1 },
    });
    expect(smuggled.ok).toBe(false);
    expect(smuggled.error.code).toBe('invalid_input');
  });

  it('checks eligibility before any quote exists', async () => {
    const h = await createHarness();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    await verifyLeadContact(h, lead.data.lead_id, 'sales');
    const r = await h.call('sales', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts: { domain: 'does-not-exist.test' },
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe('not_eligible');
    expect((await h.repos.orders.listForLead(lead.data.lead_id)).length).toBe(0);
  });

  it('caps (quantity/amount) put the order in awaiting_human and escalate', async () => {
    const h = await createHarness({ rules: { caps: { maxQuantity: 5, maxAmountMinor: 500_000 } } });
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    await verifyLeadContact(h, lead.data.lead_id, 'sales');
    const r = await h.call('sales', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 6,
      term_months: 12,
      facts: { domain: 'example-customer.test' },
    });
    expect(r.ok).toBe(true);
    expect(r.data.order_state).toBe('awaiting_human');
    expect(r.data.hold_reason).toContain('quantity_cap_exceeded');
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.some((t) => t.kind === 'cap_review' && t.orderId === r.data.order_id)).toBe(true);
    const charge = await h.call('sales', 'issue_charge', { quote_id: r.data.quote.quote_id });
    expect(charge.ok).toBe(false);
    expect(charge.error.code).toBe('quote_not_chargeable');
  });

  it('fails closed when a required policy is not published', async () => {
    const h = await createHarness({ seedKb: false });
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    await verifyLeadContact(h, lead.data.lead_id, 'sales');
    const r = await h.call('sales', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts: { domain: 'example-customer.test' },
    });
    expect(r.error.code).toBe('policy_not_available');
  });
});

describe('money path: charge', () => {
  it('issues a charge only after terms are accepted, and stores the accepted policy versions', async () => {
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
    const early = await h.call('sales', 'issue_charge', { quote_id: q.data.quote.quote_id });
    expect(early.error.code).toBe('terms_not_accepted');

    const wrong = await h.call('sales', 'accept_quote_terms', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted_policies: q.data.quote.policies_to_disclose.slice(1),
    });
    expect(wrong.error.code).toBe('terms_not_accepted');
    // The error carries exactly what the agent must resend (doc_id, version, content_hash) and a next step.
    expect(wrong.error.details.expected_policies).toEqual(
      q.data.quote.policies_to_disclose.map(
        (p: { doc_id: string; version: number; content_hash: string }) => ({
          doc_id: p.doc_id,
          version: p.version,
          content_hash: p.content_hash,
        }),
      ),
    );
    expect(wrong.error.details.next_step).toContain('expected_policies');

    await h.call('sales', 'accept_quote_terms', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    const order = await h.repos.orders.get(q.data.order_id);
    expect(order?.acceptedPolicies?.map((p) => p.docId).sort()).toEqual(
      ['policy.quote-validity.es', 'policy.refunds.es', 'policy.workspace.terms'].sort(),
    );
    await confirmContact(h, q.data.order_id);
    await settleDiscountStep(h, q.data.quote.quote_id);
    const ok = await h.call('sales', 'issue_charge', { quote_id: q.data.quote.quote_id });
    expect(ok.ok).toBe(true);
    expect(ok.data.status).toBe('charge_issued');
  });

  it('passes QR data through exactly as the provider returned it', async () => {
    const h = await createHarness();
    const { charge } = await quoteAndCharge(h);
    expect(charge.data.charge.qr_page_url).toBe('https://example.invalid/fake-qr/1');
    expect(charge.data.charge.qr_image_url).toBe('https://example.invalid/fake-qr/1.png');
    expect(charge.data.charge.provider_reference).toMatch(/^KPY-[0-9A-F]{16}$/);
  });

  it('an expired quote cannot be charged (and the order expires)', async () => {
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
    await h.call('sales', 'accept_quote_terms', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    h.clock.advanceHours(25);
    const r = await h.call('sales', 'issue_charge', { quote_id: q.data.quote.quote_id });
    expect(r.error.code).toBe('quote_expired');
    expect((await h.repos.orders.get(q.data.order_id))?.state).toBe('expired');
    expect(h.provider.calls).toHaveLength(0);
  });

  it('is idempotent: one charge per quote, same provider charge on retry', async () => {
    const h = await createHarness();
    const { quoteId, charge } = await quoteAndCharge(h);
    const again = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(again.ok).toBe(true);
    expect(again.data.reused).toBe(true);
    expect(again.data.charge.charge_id).toBe(charge.data.charge.charge_id);
    expect(h.provider.calls).toHaveLength(1);
  });

  it('derives the Idempotency-Key deterministically from the quote id (8–64 chars)', () => {
    const k = chargeIdempotencyKey('quo_000123');
    expect(k).toBe(chargeIdempotencyKey('quo_000123'));
    expect(k).not.toBe(chargeIdempotencyKey('quo_000124'));
    expect(k.length).toBeGreaterThanOrEqual(8);
    expect(k.length).toBeLessThanOrEqual(64);
  });

  it('sends the derived idempotency key and the code-computed amount to the provider', async () => {
    const h = await createHarness();
    const { quoteId } = await quoteAndCharge(h);
    expect(h.provider.calls[0]?.idempotencyKey).toBe(chargeIdempotencyKey(quoteId));
    expect(h.provider.calls[0]?.amountMinor).toBe(19115);
  });

  it('IDEMPOTENCY_IN_PROGRESS → retries with the same key, then succeeds', async () => {
    const h = await createHarness();
    h.provider.nextErrors.push(new ProviderError('IDEMPOTENCY_IN_PROGRESS', 'busy', 409));
    const { charge, quoteId } = await quoteAndCharge(h);
    expect(charge.ok).toBe(true);
    expect(h.provider.calls).toHaveLength(2);
    expect(new Set(h.provider.calls.map((c) => c.idempotencyKey))).toEqual(
      new Set([chargeIdempotencyKey(quoteId)]),
    );
  });

  it('IDEMPOTENCY_IN_PROGRESS persisting → charge_in_progress; a later call resumes with the same key', async () => {
    const h = await createHarness();
    for (let i = 0; i < 3; i++)
      h.provider.nextErrors.push(new ProviderError('IDEMPOTENCY_IN_PROGRESS', 'busy', 409));
    const { charge, quoteId, orderId } = await quoteAndCharge(h);
    expect(charge.error.code).toBe('charge_in_progress');
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
    const retry = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(retry.ok).toBe(true);
    expect(h.provider.calls.every((c) => c.idempotencyKey === chargeIdempotencyKey(quoteId))).toBe(true);
  });

  it('IDEMPOTENCY_KEY_REUSED → charge failed, retry-first; awaiting_human + escalation on the last attempt', async () => {
    const h = await createHarness();
    for (let i = 0; i < 3; i++)
      h.provider.nextErrors.push(new ProviderError('IDEMPOTENCY_KEY_REUSED', 'reused', 409));
    const { charge, orderId, quoteId } = await quoteAndCharge(h);
    expect(charge.error.code).toBe('provider_error');
    expect(charge.error.details.retryable).toBe(true);
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
    await h.call('sales', 'issue_charge', { quote_id: quoteId });
    await h.call('sales', 'issue_charge', { quote_id: quoteId });
    const order = await h.repos.orders.get(orderId);
    expect(order?.state).toBe('awaiting_human');
    expect(order?.holdReason).toBe('provider_error:IDEMPOTENCY_KEY_REUSED');
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.kind === 'payment_review')).toBe(true);
  });

  it('amount mismatch returned by the provider fails closed and escalates', async () => {
    const h = await createHarness();
    h.provider.reportAmountCentsOverride = 1;
    const { charge, orderId, quoteId } = await quoteAndCharge(h);
    expect(charge.error.code).toBe('provider_amount_mismatch');
    expect((await h.repos.orders.get(orderId))?.state).toBe('awaiting_human');
    expect((await h.repos.charges.getByQuote(quoteId))?.status).toBe('rejected_mismatch');
  });

  it('provider limits exceeded → no QR, order awaiting_human + escalation', async () => {
    const h = await createHarness();
    h.provider.limits = { perChargeMaxMinor: 1000, windowRemainingMinor: 50_000, source: 'fixture' };
    const { charge, orderId } = await quoteAndCharge(h);
    expect(charge.ok).toBe(true);
    expect(charge.data.status).toBe('awaiting_human');
    expect(charge.data.reason).toBe('provider_per_charge_limit_exceeded');
    expect(h.provider.calls).toHaveLength(0);
    expect((await h.repos.orders.get(orderId))?.state).toBe('awaiting_human');
  });

  it('board can release a provider-limit hold after an extension; limits are re-checked on issue', async () => {
    const h = await createHarness();
    h.provider.limits = { perChargeMaxMinor: 1000, windowRemainingMinor: 50_000, source: 'fixture' };
    const { orderId, quoteId } = await quoteAndCharge(h);
    await h.services.board.decideHeldOrder(orderId, 'approve', 'board:test');
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
    h.provider.limits = {
      perChargeMaxMinor: 100_000,
      windowRemainingMinor: 500_000,
      source: 'fixture-extended',
    };
    h.clock.advanceMs(31_000); // limits cache TTL
    const r = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(r.data.status).toBe('charge_issued');
  });

  it('rolling-window remaining exceeded → awaiting_human', async () => {
    const h = await createHarness();
    h.provider.limits = { perChargeMaxMinor: 100_000, windowRemainingMinor: 1000, source: 'fixture' };
    const { charge } = await quoteAndCharge(h);
    expect(charge.data.reason).toBe('provider_window_limit_exceeded');
  });

  it('limits unreadable → fail closed (no charge)', async () => {
    const h = await createHarness();
    h.provider.limits = new Error('limits: could not determine');
    const { charge, orderId } = await quoteAndCharge(h);
    expect(charge.ok).toBe(false);
    expect(charge.error.code).toBe('provider_error');
    expect(h.provider.calls).toHaveLength(0);
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
  });
});

describe('money path: payment confirmation', () => {
  it('cannot mark paid without a verified webhook: no tool can, and the status poll never does', async () => {
    const h = await createHarness();
    const { orderId } = await quoteAndCharge(h);
    h.provider.statusOverride = {
      status: 'paid',
      paid: true,
      paidAt: h.clock.now().toISOString(),
      amountCents: 19115,
      currency: 'BOB',
    };
    const polled = await h.call('sales', 'get_order_status', { order_id: orderId, poll_provider: true });
    expect(polled.ok).toBe(true);
    expect(polled.data.provider_poll.provider_status).toBe('paid');
    expect(polled.data.paid).toBe(false);
    expect(polled.data.state).toBe('charge_issued');
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
  });

  it('full happy path: verified webhook → paid → ledger (gross) → invoice task → confirmation → provisioning → active', async () => {
    const h = await createHarness();
    const { orderId, quoteId, leadId } = await quoteAndCharge(h);
    const ev = kaiaWebhook({
      eventId: 'evt_paid_1',
      type: 'charge.paid',
      data: await paidData(h, quoteId),
      at: h.clock.now(),
    });
    const ingest = await h.services.paymentEvents.ingest(ev);
    expect(ingest).toMatchObject({ httpStatus: 200, accepted: true, duplicate: false });
    // Persisted but not processed yet (async worker).
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(orderId))?.state).toBe('paid');

    const ledger = await h.repos.ledgerReader.list({});
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.amountMinor).toBe(19115);
    expect(
      (await h.repos.boardTasks.listOpen()).some((t) => t.kind === 'invoice_due' && t.orderId === orderId),
    ).toBe(true);
    // Transactional "payment confirmed" message went out only after the webhook transitioned the order.
    expect(h.email.sent.some((m) => /Pago confirmado/.test(m.text))).toBe(true);

    const conf = await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'Example-Customer.test', adminEmail: 'admin@example-customer.test' },
    });
    expect(conf.ok).toBe(true);
    expect(conf.data.state).toBe('active');
    // The next step asks the approved invoice question word for word and waits for the answer.
    expect(conf.data.next_step).toContain(
      '¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón social. Si no nos das NIT y razón social, queda en blanco.',
    );
    expect(conf.data.next_step).toContain('Never record invoice_requested=false without asking');
    expect(conf.data.next_step).toContain('Never say «sin factura» to the customer');
    expect(h.wholesaler.calls).toHaveLength(1);
    expect(h.wholesaler.calls[0]?.idempotencyKey).toBe(`prov-${orderId}`);
    expect((await h.repos.leads.get(leadId))?.stage).toBe('won');
  });

  it('confirmation recorded before payment: provisioning starts only after the webhook', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
    expect(h.wholesaler.calls).toHaveLength(0);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_p2',
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(orderId))?.state).toBe('active');
  });

  it('double confirmation mismatches are rejected', async () => {
    const h = await createHarness();
    const { orderId } = await quoteAndCharge(h);
    const cases = [
      {
        values: { domain: 'example-customer.test', adminEmail: 'a@example-customer.test' },
        read_back_values: { domain: 'example-customer.test', adminEmail: 'b@example-customer.test' },
        problem: 'readback_mismatch:adminEmail',
      },
      {
        values: { domain: 'other.test', adminEmail: 'a@other.test' },
        read_back_values: { domain: 'other.test', adminEmail: 'a@other.test' },
        problem: 'fact_mismatch:domain',
      },
      {
        values: { domain: 'example-customer.test', adminEmail: 'a@elsewhere.test' },
        read_back_values: { domain: 'example-customer.test', adminEmail: 'a@elsewhere.test' },
        problem: 'admin_email_must_belong_to_domain',
      },
    ];
    for (const c of cases) {
      const r = await h.call('sales', 'confirm_provisioning_data', {
        order_id: orderId,
        values: c.values,
        read_back_values: c.read_back_values,
      });
      expect(r.error.code).toBe('confirmation_mismatch');
      expect(r.error.details.problems).toContain(c.problem);
    }
  });

  it('provisioning failure → failed + escalation, never auto-retried', async () => {
    const { FakeWholesaler } = await import('../../src/products/workspace/index.js');
    const h = await createHarness({ wholesaler: new FakeWholesaler('fail') });
    const { orderId, quoteId } = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_p3',
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    expect((await h.repos.orders.get(orderId))?.state).toBe('failed');
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.kind === 'provisioning_failure')).toBe(true);
    await h.services.fulfillment.advance(orderId);
    expect(h.wholesaler.calls).toHaveLength(1);
  });
});

describe('money path: web_attention', () => {
  const facts = { domain: 'example-customer.test' };
  const confirm = {
    values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
  };

  it('quotes, accepts terms, confirms provisioning data in writing and issues a QR (amounts from code only)', async () => {
    const h = await createHarness();
    const lead = await h.call('web_attention', 'upsert_lead', { channel: 'web_chat' });
    expect(lead.ok).toBe(true);
    const base = {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 2,
      term_months: 12,
      facts,
    };
    const smuggled = await h.call('web_attention', 'create_quote', { ...base, amount_minor: 1 });
    expect(smuggled.ok).toBe(false);
    expect(smuggled.error.code).toBe('invalid_input');

    await verifyLeadContact(h, lead.data.lead_id, 'web_attention');
    const q = await h.call('web_attention', 'create_quote', base);
    expect(q.ok).toBe(true);
    expect(q.data.quote.amount_minor).toBe(19115);
    expect(q.data.quote.currency).toBe('BOB');

    const early = await h.call('web_attention', 'issue_charge', { quote_id: q.data.quote.quote_id });
    expect(early.error.code).toBe('terms_not_accepted');

    const acc = await h.call('web_attention', 'accept_quote_terms', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    expect(acc.ok).toBe(true);

    const mismatch = await h.call('web_attention', 'confirm_provisioning_data', {
      order_id: q.data.order_id,
      values: confirm.values,
      read_back_values: { domain: 'example-customer.test', adminEmail: 'other@example-customer.test' },
    });
    expect(mismatch.error.code).toBe('confirmation_mismatch');

    const conf = await h.call('web_attention', 'confirm_provisioning_data', {
      order_id: q.data.order_id,
      ...confirm,
    });
    expect(conf.ok).toBe(true);

    await confirmContact(h, q.data.order_id, undefined, 'web_attention');
    await settleDiscountStep(h, q.data.quote.quote_id, 'web_attention');
    const charge = await h.call('web_attention', 'issue_charge', { quote_id: q.data.quote.quote_id });
    expect(charge.ok).toBe(true);
    expect(charge.data.status).toBe('charge_issued');
    expect(charge.data.charge.qr_page_url).toBe('https://example.invalid/fake-qr/1');
    expect(charge.data.charge.qr_image_url).toBe('https://example.invalid/fake-qr/1.png');
    expect(charge.data.charge.amount_minor).toBe(19115);

    const status = await h.call('web_attention', 'get_order_status', { order_id: q.data.order_id });
    expect(status.ok).toBe(true);
    expect(status.data.state).toBe('charge_issued');
    expect(status.data.state).not.toBe('paid');
    // A restarted chat of the same lead can describe the open purchase (domain, plan, term, amount, validity).
    expect(status.data.domain).toBe('example-customer.test');
    expect(status.data.quote.term_months).toBe(12);
    expect(status.data.quote.expired).toBe(false);
    expect(typeof status.data.quote.valid_until).toBe('string');

    // Payment is still only confirmed by the signed provider webhook, not by the agent.
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_web_paid',
        type: 'charge.paid',
        data: await paidData(h, q.data.quote.quote_id),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(q.data.order_id))?.state).toBe('active');
  });

  it('confirm_provisioning_data: both keys together; an admin e-mail outside the domain is refused with the real reason', async () => {
    const h = await createHarness();
    const lead = await h.call('web_attention', 'upsert_lead', { channel: 'web_chat' });
    await verifyLeadContact(h, lead.data.lead_id, 'web_attention');
    const q = await h.call('web_attention', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts,
    });
    expect(q.ok).toBe(true);
    const order_id = q.data.order_id;
    const domain = 'example-customer.test';
    const call = (values: Record<string, string>, read_back_values: Record<string, string> = values) =>
      h.call('web_attention', 'confirm_provisioning_data', { order_id, values, read_back_values });

    // Only the e-mail: the domain is a required field too.
    const onlyEmail = await call({ adminEmail: `admin@${domain}` });
    expect(onlyEmail.error.code).toBe('confirmation_mismatch');
    expect(onlyEmail.error.details.problems).toContain('missing:domain');

    // A consumer mailbox is refused with the plain reason (the agent explains it to the customer).
    const gmail = await call({ domain, adminEmail: 'kaos.tech@gmail.com' });
    expect(gmail.error.code).toBe('confirmation_mismatch');
    expect(gmail.error.details.problems).toEqual(['admin_email_must_belong_to_domain']);

    // A look-alike domain is refused too.
    const lookalike = await call({ domain, adminEmail: `admin@evil-${domain}` });
    expect(lookalike.error.details.problems).toEqual(['admin_email_must_belong_to_domain']);

    // The two typed copies must match.
    const mismatch = await call(
      { domain, adminEmail: `admin@${domain}` },
      { domain, adminEmail: `other@${domain}` },
    );
    expect(mismatch.error.details.problems).toEqual(['readback_mismatch:adminEmail']);

    // The customer's own wording (case, spaces) is normalised; accepted before the terms and before any QR.
    const ok = await call({ domain: ` ${domain.toUpperCase()} `, adminEmail: ` Admin@${domain} ` });
    expect(ok.ok).toBe(true);
    expect(ok.data.confirmedFields.sort()).toEqual(['adminEmail', 'domain']);
  });

  it('WhatsApp attention still cannot quote or issue a QR', async () => {
    const h = await createHarness();
    const lead = await h.call('attention', 'upsert_lead', { channel: 'whatsapp' });
    const q = await h.call('attention', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts,
    });
    expect(q.error.code).toBe('forbidden');
    expect((await h.call('attention', 'issue_charge', { quote_id: 'quo_000001' })).error.code).toBe(
      'forbidden',
    );
  });
});
