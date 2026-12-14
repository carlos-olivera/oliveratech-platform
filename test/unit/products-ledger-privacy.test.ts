import { describe, expect, it } from 'vitest';
import { MemoryLedger } from '../../src/adapters/memory/index.js';
import { GENESIS_HASH, ledgerEntryHash } from '../../src/domain/ledger.js';
import type { LedgerEntryInput } from '../../src/domain/model.js';
import { createHarness, kaiaWebhook, paidData, quoteAndCharge } from '../helpers/harness.js';

describe('multi-product', () => {
  it('a non-Workspace stub product (mobile-topup) goes through the same quote/charge/payment path and escalates at fulfilment', async () => {
    const h = await createHarness();
    const { orderId, quoteId, quote, charge } = await quoteAndCharge(h, {
      productType: 'mobile-topup',
      sku: 'topup-small',
      quantity: 1,
      facts: { operator: 'operator-a', phoneNumber: '+591 7000 0002' },
    });
    expect(quote.data.quote.amount_minor).toBe(1111); // EXAMPLE BOB price, no FX
    expect(quote.data.quote.policies_to_disclose.map((p: { doc_id: string }) => p.doc_id)).toContain(
      'policy.mobile-topup.terms',
    );
    expect(charge.data.status).toBe('charge_issued');

    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_topup',
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(orderId))?.state).toBe('paid');

    const conf = await h.call('support', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { phoneNumber: '+59170000002', operator: 'operator-a' },
      read_back_values: { phoneNumber: '+591 7000-0002', operator: 'OPERATOR-A' },
    });
    expect(conf.ok).toBe(true);
    // NotImplementedProvisioner → failed + escalation (never silently "done").
    expect(conf.data.state).toBe('failed');
    const order = await h.repos.orders.get(orderId);
    expect(order?.provisioningResult?.reason).toBe('provisioning_not_implemented:mobile-topup');
    expect(
      (await h.repos.boardTasks.listOpen()).some(
        (t) => t.kind === 'provisioning_failure' && t.orderId === orderId,
      ),
    ).toBe(true);
    // Ledger and CRM are shared across product types.
    expect((await h.repos.ledgerReader.list({}))[0]?.orderId).toBe(orderId);
  });

  it('virtual-card eligibility and confirmation fields come from the plugin', async () => {
    const h = await createHarness();
    expect(
      (
        await h.call('sales', 'check_eligibility', {
          product_type: 'virtual-card',
          facts: { holderIsAdult: false, intendedUse: 'online_shopping' },
        })
      ).data,
    ).toMatchObject({
      eligible: false,
      reasons: ['holder_must_be_adult'],
    });
    const { orderId } = await quoteAndCharge(h, {
      productType: 'virtual-card',
      sku: 'vc-load-tier-a',
      quantity: 1,
      facts: { holderIsAdult: true, intendedUse: 'online_shopping' },
    });
    const bad = await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { cardHolderName: 'ANA P' },
      read_back_values: { cardHolderName: 'ANA Q' },
    });
    expect(bad.error.details.problems).toContain('readback_mismatch:cardHolderName');
  });

  it('workspace eligibility: unresolvable domain and existing tenant (transfer → human)', async () => {
    const h = await createHarness();
    expect(
      (
        await h.call('sales', 'check_eligibility', {
          product_type: 'workspace',
          facts: { domain: 'nope.test' },
        })
      ).data.reasons,
    ).toEqual(['domain_not_resolvable']);
    const t = await h.call('sales', 'check_eligibility', {
      product_type: 'workspace',
      facts: { domain: 'existing-tenant.test' },
    });
    // Google MX (owner decision, 14 Dec 2026): not eligible for an automatic sale, manual review; the copy claims no
    // active licence and no other provider (the DNS cannot tell).
    expect(t.data).toMatchObject({
      eligible: false,
      reasons: ['google_mx_manual_review', 'google_mx_detected'],
      details: {
        customer_message:
          'Tu dominio tiene registros de Google en el DNS; puede ser una cuenta anterior. Una persona del equipo lo revisa contigo antes de activarlo. ¿Quieres que abra un caso para que te contacten?',
      },
    });
    expect(t.data.requiresHuman).toBeUndefined();
    expect(t.data.details.next_step).toMatch(/Do NOT create a quote/);
    expect(t.data.details.customer_message).not.toMatch(/proveedor|transferencia|licencia activa/);
    expect(
      (
        await h.call('sales', 'check_eligibility', {
          product_type: 'workspace',
          facts: { domain: 'not a domain' },
        })
      ).error.code,
    ).toBe('invalid_input');
  });

  it('get_prices returns code-computed figures for every product type', async () => {
    const h = await createHarness();
    for (const pt of ['workspace', 'virtual-card', 'mobile-topup', 'software-subscription']) {
      const r = await h.call('qa', 'get_prices', { product_type: pt });
      expect(r.ok).toBe(true);
      expect(r.data.items.length).toBeGreaterThan(0);
      // SKUs without a price entry (ws-plus, ws-enterprise in the example table) are listed as unavailable.
      for (const i of r.data.items)
        if (!i.unavailable) expect(Number.isInteger(i.amount_minor)).toBe(true);
        else expect(i).not.toHaveProperty('amount_minor');
      if (pt === 'workspace')
        expect(
          r.data.items
            .filter((i: { unavailable?: boolean }) => i.unavailable)
            .map((i: { sku: string }) => i.sku),
        ).toEqual(['ws-plus', 'ws-enterprise']);
    }
  });
});

describe('fake payment provider ids', () => {
  it('derives charge id/reference from the idempotency key (stable across instances, unique across keys)', async () => {
    const { FakePaymentProvider } = await import('../../src/adapters/payments/fake-provider.js');
    const req = (k: string) => ({
      quoteId: 'q',
      orderId: 'o',
      amountMinor: 100,
      currency: 'BOB',
      description: 'd',
      idempotencyKey: k,
    });
    const a = await new FakePaymentProvider().createCharge(req('oat-q-key-one'));
    const b = await new FakePaymentProvider().createCharge(req('oat-q-key-one'));
    const c = await new FakePaymentProvider().createCharge(req('oat-q-key-two'));
    expect(a.providerChargeId).toBe(b.providerChargeId);
    expect(a.reference).toBe(b.reference);
    expect(a.providerChargeId).not.toBe(c.providerChargeId);
    expect(a.reference).not.toBe(c.reference);
  });
});

describe('append-only ledger', () => {
  const entry = (o: Partial<LedgerEntryInput> = {}): LedgerEntryInput => ({
    kind: 'payment_received',
    orderId: 'ord_1',
    amountMinor: 1000,
    currency: 'BOB',
    refs: { paymentProvider: 'kaia-pay', chargeId: 'ch_1' },
    reversesEntryId: null,
    memo: 'm',
    createdBy: 'test',
    ...o,
  });

  it('the LedgerWriter port has no update/delete; stored entries are immutable', async () => {
    const l = new MemoryLedger();
    const e = await l.append(entry(), new Date('2026-01-01T00:00:00Z'));
    expect(
      Object.keys(Object.getPrototypeOf(l)).concat(Object.getOwnPropertyNames(Object.getPrototypeOf(l))),
    ).not.toContain('update');
    expect('delete' in l || 'update' in l || 'remove' in l).toBe(false);
    const raw = l.rawEntries()[0] as { amountMinor: number };
    expect(() => {
      raw.amountMinor = 1;
    }).toThrow();
    expect((await l.get(e.id))?.amountMinor).toBe(1000);
  });

  it('entries form a hash chain', async () => {
    const l = new MemoryLedger();
    const at = new Date('2026-01-01T00:00:00Z');
    const a = await l.append(entry(), at);
    const b = await l.append(entry({ refs: { paymentProvider: 'kaia-pay', chargeId: 'ch_2' } }), at);
    expect(a.prevHash).toBe(GENESIS_HASH);
    expect(b.prevHash).toBe(a.entryHash);
    expect(b.entryHash).toBe(
      ledgerEntryHash(a.entryHash, 2, at, entry({ refs: { paymentProvider: 'kaia-pay', chargeId: 'ch_2' } })),
    );
  });

  it('a payment can be recorded only once per charge; settlements once per dispersionId', async () => {
    const l = new MemoryLedger();
    await l.append(entry(), new Date());
    await expect(l.append(entry(), new Date())).rejects.toThrow(/already recorded/);
    const s = entry({
      kind: 'settlement_reported',
      refs: { paymentProvider: 'kaia-pay', dispersionId: 'd1' },
    });
    await l.append(s, new Date());
    await expect(l.append(s, new Date())).rejects.toThrow(/already recorded/);
  });

  it('corrections are reversing entries written by code (board path), never edits', async () => {
    const h = await createHarness();
    const { quoteId } = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_rv',
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    const [orig] = await h.repos.ledgerReader.list({});
    const rev = await h.services.finance.reverseEntry(orig!.id, 'duplicate test', 'board:test');
    expect(rev).toMatchObject({
      kind: 'reversal',
      amountMinor: -orig!.amountMinor,
      reversesEntryId: orig!.id,
    });
    expect((await h.repos.ledgerReader.get(orig!.id))?.amountMinor).toBe(orig!.amountMinor);
    await expect(h.services.finance.reverseEntry(orig!.id, 'again', 'board:test')).rejects.toThrow(
      /already reversed/,
    );
    const sum = await h.call('finance_supervisor', 'get_ledger_summary', {});
    expect(sum.data.totals.find((t: { kind: string }) => t.kind === 'reversal').sumMinor).toBe(
      -orig!.amountMinor,
    );
  });
});

describe('messaging and board approval', () => {
  it('marketing goes to draft and needs board approval; approval is not an agent tool', async () => {
    const h = await createHarness();
    const lead = await h.call('marketing', 'upsert_lead', { channel: 'whatsapp', handle: '+59170000009' });
    await h.call('channel_gateway', 'record_consent', {
      lead_id: lead.data.lead_id,
      purpose: 'marketing',
      granted: true,
      source: 'web_form',
    });
    const r = await h.call('marketing', 'send_message', {
      lead_id: lead.data.lead_id,
      kind: 'marketing',
      body: 'Novedades del mes para tu equipo.',
    });
    expect(r.data).toMatchObject({ band: 'draft_for_approval', status: 'pending_approval' });
    expect(h.email.sent).toHaveLength(0);
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.kind === 'draft_approval')).toBe(true);
    // Approved, but this harness has no WhatsApp adapter: never counted as sent (no log-only delivery).
    expect(await h.services.messaging.approveDraft(r.data.messageId, 'board:test')).toMatchObject({
      status: 'failed',
      failure: 'channel_not_supported',
    });
    expect((await h.repos.outbox.get(r.data.messageId))?.status).toBe('failed');
    expect(h.email.sent).toHaveLength(0);
  });

  it('board approval cannot override a never rule (consent withdrawn after drafting)', async () => {
    const h = await createHarness();
    const lead = await h.call('marketing', 'upsert_lead', { channel: 'whatsapp', handle: '+59170000010' });
    await h.call('channel_gateway', 'record_consent', {
      lead_id: lead.data.lead_id,
      purpose: 'marketing',
      granted: true,
      source: 'web_form',
    });
    const r = await h.call('marketing', 'send_message', {
      lead_id: lead.data.lead_id,
      kind: 'marketing',
      body: 'Novedades.',
    });
    h.clock.advanceMs(1000);
    await h.call('marketing', 'record_consent', {
      lead_id: lead.data.lead_id,
      purpose: 'marketing',
      granted: false,
      source: 'whatsapp_stop',
    });
    await expect(h.services.messaging.approveDraft(r.data.messageId, 'board:test')).rejects.toThrow(
      /never be sent/,
    );
    expect(h.email.sent).toHaveLength(0);
  });

  it('transactional templates are rendered by code with provider QR links passed through', async () => {
    const h = await createHarness();
    const { leadId, orderId } = await quoteAndCharge(h);
    const thread = (await h.repos.threads.listForLead(leadId))[0];
    const r = await h.call('sales', 'send_message', {
      lead_id: leadId,
      thread_id: thread?.id,
      kind: 'transactional',
      template_id: 'charge_qr_link',
      order_id: orderId,
    });
    expect(r.data.band).toBe('auto');
    expect(h.email.sent.at(-1)?.text).toContain('https://example.invalid/fake-qr/1');
    // Expiry in Bolivia time (charge QR valid 15 min from 2026-03-10T12:00Z), never raw ISO.
    expect(h.email.sent.at(-1)?.text).toContain('vence 10 mar 2026, 08:15 (hora de Bolivia)');
    expect(h.email.sent.at(-1)?.text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    const blocked = await h.call('sales', 'send_message', {
      lead_id: leadId,
      thread_id: thread?.id,
      kind: 'transactional',
      template_id: 'payment_confirmed',
      order_id: orderId,
    });
    expect(blocked.data).toMatchObject({ band: 'never', status: 'blocked' });
  });

  it('a free-text reply claiming payment is blocked while the order is unpaid', async () => {
    const h = await createHarness();
    const { leadId, orderId } = await quoteAndCharge(h);
    const thread = (await h.repos.threads.listForLead(leadId))[0];
    const r = await h.call('sales', 'send_message', {
      lead_id: leadId,
      thread_id: thread?.id,
      kind: 'reply',
      order_id: orderId,
      body: 'Ya recibimos tu pago confirmado, gracias',
    });
    expect(r.data.band).toBe('never');
  });
});

describe('privacy', () => {
  it('export and erase a data subject; orders keep non-PII references, ledger untouched', async () => {
    const h = await createHarness();
    const { leadId, orderId, quoteId } = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_pv',
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    const exp = await h.services.privacy.exportSubject(leadId);
    expect(exp.lead.contactHandle).toBe('+59100000000');
    expect(exp.orders).toHaveLength(1);

    // The paid order created a customer with a (pending) subscription: erasure waits for the human
    // cancellation at the vendor, then completes.
    expect(await h.services.privacy.eraseSubject(leadId)).toMatchObject({ deferred: true });
    expect((await h.repos.leads.get(leadId))?.contactHandle).toBe('+59100000000');
    const customer = (await h.repos.customers.getByLead(leadId))!;
    for (const sub of await h.repos.subscriptions.listForCustomer(customer.id))
      await h.services.accounts.cancelSubscription(sub.id, 'board:t');
    const r = await h.services.privacy.eraseSubject(leadId);
    expect(r).toMatchObject({ deleted: false, ordersRedacted: 1 });
    const lead = await h.repos.leads.get(leadId);
    expect(lead?.contactHandle).toBeNull();
    expect(lead?.displayName).toBeNull();
    expect(await h.repos.interactions.listForLead(leadId)).toHaveLength(0);
    expect((await h.repos.orders.get(orderId))?.facts).toEqual({ redacted: true });
    expect(await h.repos.ledgerReader.list({})).toHaveLength(1);
  });

  it('erasure redacts free-text escalation reasons of the subject', async () => {
    const h = await createHarness();
    const lead = await h.call('attention', 'upsert_lead', { channel: 'web_chat', handle: 'visitor-x' });
    await h.call('attention', 'escalate_to_human', {
      lead_id: lead.data.lead_id,
      reason: 'Customer Ana asked about her account',
    });
    await h.services.privacy.eraseSubject(lead.data.lead_id);
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.find((t) => t.leadId === lead.data.lead_id)?.reason).toBe('[erased]');
  });

  it('retention purge removes inactive leads without consent or open orders', async () => {
    const h = await createHarness();
    const stale = await h.call('attention', 'upsert_lead', { channel: 'web_chat', handle: 'visitor-1' });
    const consenting = await h.call('attention', 'upsert_lead', { channel: 'web_chat', handle: 'visitor-2' });
    await h.call('channel_gateway', 'record_consent', {
      lead_id: consenting.data.lead_id,
      purpose: 'marketing',
      granted: true,
      source: 'web_form',
    });
    h.clock.advanceHours(24 * 400);
    const fresh = await h.call('attention', 'upsert_lead', { channel: 'web_chat', handle: 'visitor-3' });
    const dry = await h.services.privacy.purge({ dryRun: true });
    expect(dry.leadIds).toEqual([stale.data.lead_id]);
    await h.services.privacy.purge({ dryRun: false });
    expect(await h.repos.leads.get(stale.data.lead_id)).toBeNull();
    expect(await h.repos.leads.get(consenting.data.lead_id)).not.toBeNull();
    expect(await h.repos.leads.get(fresh.data.lead_id)).not.toBeNull();
  });
});
