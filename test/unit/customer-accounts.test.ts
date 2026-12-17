import { describe, expect, it } from 'vitest';
import {
  addMonthsLaPaz,
  daysLeft,
  dueMilestone,
  extendedExpiry,
  normalizeEmail,
  normalizeNit,
  normalizePhone,
  reminderChannels,
} from '../../src/domain/accounts.js';
import { sanitizeAnalyticsEvent } from '../../src/domain/analytics.js';
import {
  createHarness,
  paidCustomer,
  payQuote,
  quoteAndCharge,
  TEST_CONTACT_EMAIL,
  type Harness,
  settleDiscountStep,
} from '../helpers/harness.js';

const tokenOf = (url: string) => new URL(url).searchParams.get('h') ?? '';

describe('account domain rules', () => {
  it('adds calendar months in La Paz time, clamping to the end of shorter months', () => {
    // 31 Jan 2027 10:00 La Paz (14:00Z) + 1 month → 28 Feb 2027 10:00 La Paz.
    expect(addMonthsLaPaz(new Date('2027-01-31T14:00:00Z'), 1).toISOString()).toBe(
      '2027-02-28T14:00:00.000Z',
    );
    expect(addMonthsLaPaz(new Date('2026-12-06T12:00:00Z'), 12).toISOString()).toBe(
      '2027-12-06T12:00:00.000Z',
    );
    // 23:30 La Paz on 31 Dec is already 1 Jan in UTC: the month arithmetic uses the La Paz date.
    expect(addMonthsLaPaz(new Date('2027-01-01T03:30:00Z'), 1).toISOString()).toBe(
      '2027-02-01T03:30:00.000Z',
    );
  });

  it('extends from the current expiry, or from the payment if the term already ended (no retroactive coverage)', () => {
    const exp = new Date('2027-03-01T12:00:00Z');
    expect(extendedExpiry(exp, new Date('2027-02-20T12:00:00Z'), 12).toISOString()).toBe(
      '2028-03-01T12:00:00.000Z',
    );
    expect(extendedExpiry(exp, new Date('2027-03-10T12:00:00Z'), 1).toISOString()).toBe(
      '2027-04-10T12:00:00.000Z',
    );
  });

  it('counts La Paz calendar days and picks the 30/15/7/1 milestones; WhatsApp only on day 1', () => {
    const now = new Date('2027-01-10T15:00:00Z'); // 11:00 La Paz
    expect(daysLeft(new Date('2027-01-11T03:30:00Z'), now)).toBe(0); // 23:30 La Paz on the 10th
    expect(daysLeft(new Date('2027-01-11T04:30:00Z'), now)).toBe(1);
    expect(dueMilestone(new Date('2027-02-09T12:00:00Z'), now)).toBe(30);
    expect(dueMilestone(new Date('2027-02-08T12:00:00Z'), now)).toBeNull();
    expect(dueMilestone(new Date('2027-01-11T12:00:00Z'), now)).toBe(1);
    expect(reminderChannels(30)).toEqual(['email']);
    expect(reminderChannels(1)).toEqual(['email', 'whatsapp']);
  });

  it('normalizes e-mail, NIT and phone', () => {
    expect(normalizeEmail('  Cliente@Example.COM ')).toBe('cliente@example.com');
    expect(normalizeEmail('no-at-sign')).toBeNull();
    expect(normalizeNit('000-0000.0')).toBe('00000000');
    expect(normalizeNit('12')).toBeNull();
    expect(normalizePhone('+00 000 0000')).toBe('+000000000');
  });

  it('analytics allow-list accepts the account handoff source and nothing personal', () => {
    expect(
      sanitizeAnalyticsEvent('handoff_link_sent', { reason: 'account', source_channel: 'account' }).ok,
    ).toBe(true);
    expect(
      sanitizeAnalyticsEvent('handoff_link_sent', { reason: 'account', source_channel: 'email' }).ok,
    ).toBe(false);
  });
});

describe('customer at the first paid order', () => {
  it('creates the customer, a pending subscription, a receipt and a billing-data task; seeds the contact', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { handle: 'Cliente@Example.com', termMonths: 12, quantity: 3 });
    expect(r.customer).toMatchObject({
      legalName: null,
      nit: null,
      primaryDomain: 'example-customer.test',
      status: 'active',
      createdFromOrderId: r.orderId,
    });
    expect(r.subscription).toMatchObject({
      productType: 'workspace',
      productSku: 'ws-starter',
      seats: 3,
      termMonths: 12,
      status: 'pending',
      autoRenew: false,
      createdFromOrderId: r.orderId,
    });
    expect(r.subscription!.expiresAt.toISOString()).toBe(
      addMonthsLaPaz(r.subscription!.startsAt, 12).toISOString(),
    );
    const contacts = await h.repos.contacts.listForCustomer(r.customer.id);
    // The purchase contact e-mail was proven by a one-time code before the QR (owner rule, 14 Dec 2026): verified.
    expect(contacts.map((c) => [c.kind, c.value, c.role, c.verifiedAt !== null])).toEqual([
      ['email', 'cliente@example.com', 'admin', true],
    ]);
    const docs = await h.repos.invoices.listForCustomer(r.customer.id);
    expect(docs.map((d) => d.kind)).toEqual(['receipt']);
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.map((t) => t.reason)).toEqual(
      expect.arrayContaining(['payment_received_issue_tax_invoice', 'customer_billing_data_missing']),
    );
  });

  it('is idempotent: re-applying, the sweep and a webhook redelivery change nothing', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h);
    const before = JSON.stringify(h.memory!.snapshot().subscriptions);
    expect((await h.services.accounts.applyPaidOrder(r.orderId))?.duplicate).toBe(true);
    expect(await h.services.accounts.sync()).toEqual({ applied: 0, activated: 0, failed: 0 });
    expect(JSON.stringify(h.memory!.snapshot().subscriptions)).toBe(before);
    expect(h.memory!.snapshot().customers).toHaveLength(1);
    expect(h.memory!.snapshot().invoices).toHaveLength(1);
  });

  it('the sweep applies a paid order whose post-commit hook did not run', async () => {
    const h = await createHarness();
    const r = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'cliente@example.com' },
      termMonths: 12,
    });
    // Simulate a crash between the payment commit and the hook: apply the payment with no account service.
    const accounts = h.services.accounts;
    (h.services.paymentEvents as unknown as { accounts: null }).accounts = null;
    await payQuote(h, r.quoteId);
    expect(await h.repos.customers.getByLead(r.leadId)).toBeNull();
    expect(await accounts.sync()).toMatchObject({ applied: 1, failed: 0 });
    expect(await h.repos.customers.getByLead(r.leadId)).not.toBeNull();
  });

  it('activation: provisioning success activates the subscription with the vendor reference and seeds the admin e-mail', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { channel: 'whatsapp', handle: '+00 000 0000' });
    const conf = await h.call('sales', 'confirm_provisioning_data', {
      order_id: r.orderId,
      values: { domain: 'example-customer.test', adminEmail: 'Admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    expect(conf.data.state).toBe('active');
    const sub = await h.repos.subscriptions.get(r.subscription!.id);
    expect(sub).toMatchObject({ status: 'active', vendorOrderRef: 'fake-sub-1' });
    const contacts = await h.repos.contacts.listForCustomer(r.customer.id);
    expect(contacts.map((c) => [c.kind, c.value, c.source ?? null])).toEqual([
      // The WhatsApp number, confirmed as contact mobile before the QR.
      ['phone', '+000000000', 'order_contact'],
      // The contact e-mail read back before the QR (OT_WA_REQUIRE_CONTACT_EMAIL).
      ['email', TEST_CONTACT_EMAIL, 'order_contact'],
      ['email', 'admin@example-customer.test', null],
    ]);
    // The admin e-mail confirmed at purchase counts as verified; the purchase contacts are verified too: the WhatsApp
    // number by WhatsApp itself, the e-mail by a one-time code (owner rule, 14 Dec 2026).
    expect(contacts.map((c) => c.verifiedAt !== null)).toEqual([true, true, true]);
  });

  it('a payment held for review creates the customer only; the board applies it explicitly', async () => {
    const h = await createHarness();
    const r = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'cliente@example.com' },
      termMonths: 12,
    });
    h.clock.advanceHours(30); // after the quote validity: payment recorded but held
    await payQuote(h, r.quoteId, { late: true, status: 'paid_late' });
    const link = await h.repos.orderLinks.get(r.orderId);
    expect(link?.effect).toBe('held_for_review');
    expect(await h.repos.subscriptions.listForCustomer(link!.customerId)).toHaveLength(0);
    const forced = await h.services.accounts.applyPaidOrder(r.orderId, { force: true });
    expect(forced?.effect).toBe('subscription_created');
    expect(await h.repos.subscriptions.listForCustomer(link!.customerId)).toHaveLength(1);
  });

  it('unpaid orders never create customers', async () => {
    const h = await createHarness();
    const r = await quoteAndCharge(h);
    expect(await h.services.accounts.applyPaidOrder(r.orderId)).toBeNull();
    expect(h.memory!.snapshot().customers).toEqual([]);
  });
});

describe('renewals through the existing quote path', () => {
  async function renew(h: Harness, customerId: string, subscriptionId: string, seats?: number) {
    const q = await h.services.accounts.createRenewalQuote({
      customerId,
      subscriptionId,
      seats: seats ?? null,
      agentId: `customer:${customerId}`,
    });
    await h.services.accounts.acceptAndCharge({ customerId, quoteId: q.quote.id });
    return q;
  }

  it('the "Mi cuenta" portal renewal is not gated by the discount-code question (no conversation, no code field)', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { termMonths: 12, quantity: 2 });
    h.clock.advanceHours(24 * 300);
    const q = await renew(h, r.customer.id, r.subscription!.id);
    expect((await h.repos.quotes.get(q.quote.id))?.discountStepDoneAt ?? null).toBeNull();
    expect((await h.repos.charges.getByQuote(q.quote.id))?.status).toBe('qr_issued');
  });

  it('renewal (with more seats) extends the expiry by the paid term from the current expiry', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { termMonths: 12, quantity: 2 });
    const sub = r.subscription!;
    h.clock.advanceHours(24 * 300);
    const q = await renew(h, r.customer.id, sub.id, 5);
    expect(q.order.operation).toBe('renewal');
    expect(q.quote.quantity).toBe(5);
    await payQuote(h, q.quote.id);
    // Renewals are completed by a person: held at payment, the subscription is untouched until the board
    // applies the order after renewing at the wholesaler (`pnpm board subscription-apply-order`).
    expect(await h.repos.orders.get(q.order.id)).toMatchObject({
      state: 'awaiting_human',
      holdReason: 'renewal_requires_manual',
    });
    expect((await h.repos.orderLinks.get(q.order.id))?.effect).toBe('held_for_review');
    expect(await h.repos.subscriptions.get(sub.id)).toMatchObject({ seats: 2, expiresAt: sub.expiresAt });
    await h.services.accounts.applyPaidOrder(q.order.id, { force: true });
    const after = await h.repos.subscriptions.get(sub.id);
    expect(after).toMatchObject({ seats: 5, lastRenewalOrderId: q.order.id });
    expect(after!.expiresAt.toISOString()).toBe(addMonthsLaPaz(sub.expiresAt, 12).toISOString());
    expect((await h.repos.orderLinks.get(q.order.id))?.effect).toBe('subscription_extended');
    // Amount came from the price table (same computation as get_prices for 5 seats × 12 months).
    const prices = await h.services.quotes.getPrices({
      productType: 'workspace',
      sku: 'ws-starter',
      quantity: 5,
      termMonths: 12,
    });
    expect(q.quote.amountMinor).toBe((prices.items[0] as { amount_minor: number }).amount_minor);
  });

  it('a renewal of our own Google-MX domain proceeds; a stranger quoting that domain gets a manual review (google_mx_manual_review)', async () => {
    const h = await createHarness();
    // A domain with Google MX that is not our customer's: no automatic sale (manual review), nothing is created.
    const stranger0 = await h.call('sales', 'upsert_lead', { channel: 'email', handle: 'nuevo@example.com' });
    const refused = await h.call('sales', 'create_quote', {
      lead_id: stranger0.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts: { domain: 'existing-tenant.test' },
    });
    expect(refused.error.code).toBe('google_mx_manual_review');
    expect(await h.repos.orders.listForLead(stranger0.data.lead_id)).toEqual([]);

    // Our customer bought the domain before it had a tenant; after activation its MX points to the suite.
    const r = await paidCustomer(h, { domain: 'other-customer.test' });
    const lead = await h.repos.leads.get(r.leadId);
    h.dns.set('other-customer.test', { ns: ['ns1.example.test'], mx: ['aspmx.suite-provider.test'] });
    const customer = (await h.repos.customers.getByLead(lead!.id))!;
    const sub = (await h.repos.subscriptions.listForCustomer(customer.id))[0]!;
    // Our own pending subscription (not active yet): held for a person as before, never the manual-review refusal.
    const pendingQ = await h.services.accounts.createRenewalQuote({
      customerId: customer.id,
      subscriptionId: sub.id,
      agentId: 'x',
    });
    expect(pendingQ.order.state).toBe('awaiting_human');
    await h.services.accounts.activateSubscription(sub.id, 'rc-fixture-1', 'board:t');
    // The generic create_quote path (any agent) never gets the exemption, but the tenant is ours: held, not refused.
    const generic = await h.call('sales', 'create_quote', {
      lead_id: lead!.id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      operation: 'renewal',
      facts: { domain: 'other-customer.test' },
    });
    expect(generic.data.order_state).toBe('awaiting_human');
    const q = await h.services.accounts.createRenewalQuote({
      customerId: customer.id,
      subscriptionId: sub.id,
      agentId: 'x',
    });
    expect(q.order.state).toBe('quoted');
    expect(q.eligibility.reasons).toEqual(['renewal_of_own_subscription']);
    // Someone else quoting our customer's domain: not their subscription → manual review, nothing created.
    const stranger = await h.call('sales', 'upsert_lead', { channel: 'email', handle: 'otro@example.com' });
    const other = await h.call('sales', 'create_quote', {
      lead_id: stranger.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      operation: 'renewal',
      facts: { domain: 'other-customer.test' },
    });
    expect(other.error.code).toBe('google_mx_manual_review');
    expect(await h.repos.orders.listForLead(stranger.data.lead_id)).toEqual([]);
  });

  it('seat reductions are not self-service; another customer subscription is not found (IDOR)', async () => {
    const h = await createHarness();
    const a = await paidCustomer(h, { handle: 'a@example.com', quantity: 3 });
    const b = await paidCustomer(h, { handle: 'b@example.com', domain: 'other-customer.test' });
    await expect(
      h.services.accounts.createRenewalQuote({
        customerId: a.customer.id,
        subscriptionId: a.subscription!.id,
        seats: 2,
        agentId: 'x',
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      h.services.accounts.createRenewalQuote({
        customerId: a.customer.id,
        subscriptionId: b.subscription!.id,
        agentId: 'x',
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.services.accounts.ownedQuote(a.customer.id, b.quoteId)).rejects.toMatchObject({
      code: 'not_found',
    });
    const bDoc = (await h.repos.invoices.listForCustomer(b.customer.id))[0]!;
    await expect(h.services.accounts.receiptView(a.customer.id, bDoc.id)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(h.services.accounts.ownedDocument(a.customer.id, bDoc.id)).rejects.toMatchObject({
      code: 'not_found',
    });
    const ov = await h.services.accounts.overview(a.customer.id);
    expect(ov.subscriptions.map((s) => s.id)).toEqual([a.subscription!.id]);
    expect(ov.invoices.every((i) => i.customerId === a.customer.id)).toBe(true);
  });

  it('refuses acceptance when a disclosed policy changed after the quote', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h);
    const q = await h.services.accounts.createRenewalQuote({
      customerId: r.customer.id,
      subscriptionId: r.subscription!.id,
      agentId: 'x',
    });
    const ref = q.quote.policyRefs[0]!;
    const doc = (await h.repos.kb.getActive(ref.docId))!;
    await h.services.kb.publish(
      { ...doc, validFrom: null, content: `${doc.content}\n\nCambio de prueba (EJEMPLO).` },
      'test',
    );
    await expect(
      h.services.accounts.acceptAndCharge({ customerId: r.customer.id, quoteId: q.quote.id }),
    ).rejects.toMatchObject({
      code: 'terms_not_accepted',
    });
  });
});

describe('sensitive changes become cases for humans', () => {
  it('opens an account_change case and a board task, changes nothing, and agents cannot close it', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h);
    const before = JSON.stringify(await h.repos.contacts.listForCustomer(r.customer.id));
    const { caseId } = await h.services.accounts.requestChange({
      customerId: r.customer.id,
      kind: 'admin_email',
      details: 'Nuevo correo: nuevo@example.com',
      actor: `customer:${r.customer.id}`,
      source: 'portal',
    });
    expect(JSON.stringify(await h.repos.contacts.listForCustomer(r.customer.id))).toBe(before);
    expect(await h.repos.cases.get(caseId)).toMatchObject({ category: 'account_change', status: 'open' });
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.reason === 'account_change:admin_email')).toBe(
      true,
    );
    const upd = await h.call('support', 'update_case', { case_id: caseId, case_status: 'resolved' });
    expect(upd.error.code).toBe('forbidden');
    const board = await h.services.crm.updateCase({
      caseId,
      status: 'resolved',
      agentId: 'board:x',
      byBoard: true,
    });
    expect(board.status).toBe('resolved');
  });
});

describe('customer-scoped web agent (Mi cuenta → handoff → scoped tools)', () => {
  async function bound(h: Harness, customerId: string, cid: string) {
    const link = await h.services.accounts.createAgentHandoff(customerId);
    const r = await h.executor.execute(
      h.as('web_attention'),
      'resume_handoff',
      { token: tokenOf(link.url) },
      'c1',
      cid,
    );
    return r as { ok: boolean; data?: any; error?: any };
  }

  it('redeems once and returns minimal customer context; tools then act on that customer only', async () => {
    const h = await createHarness();
    const a = await paidCustomer(h, { handle: 'a@example.com' });
    const b = await paidCustomer(h, { handle: 'b@example.com', domain: 'other-customer.test' });
    const cid = 'conv_fixture_account_0001';
    const r = await bound(h, a.customer.id, cid);
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({
      source_channel: 'account',
      handoff_reason: 'account',
      customer_scope_bound: true,
    });
    expect(r.data.customer).toMatchObject({ customer_id: a.customer.id });
    expect(r.data.customer.subscriptions.map((s: { subscription_id: string }) => s.subscription_id)).toEqual([
      a.subscription!.id,
    ]);
    const call = (tool: string, args: unknown, c: string | null = cid) =>
      h.executor.execute(h.as('web_attention'), tool, args, 'c2', c) as Promise<{
        ok: boolean;
        data?: any;
        error?: any;
      }>;
    const acc = await call('get_customer_account', {});
    expect(acc.data.customer_id).toBe(a.customer.id);
    expect(JSON.stringify(acc.data)).not.toContain('a@example.com');
    expect((await call('list_subscriptions', {})).data.subscriptions).toHaveLength(1);
    // B's subscription through A's conversation: not found.
    expect((await call('request_renewal_quote', { subscription_id: b.subscription!.id })).error.code).toBe(
      'not_found',
    );
    const q = await call('request_renewal_quote', { subscription_id: a.subscription!.id });
    expect(q.ok).toBe(true);
    expect(q.data.order_state).toBe('quoted');
    // No customer_id argument exists at all (strict schema).
    expect((await call('get_customer_account', { customer_id: b.customer.id })).error.code).toBe(
      'invalid_input',
    );
    // Another conversation (or none) has no binding.
    expect((await call('get_customer_account', {}, 'conv_fixture_other_00002')).error.code).toBe('forbidden');
    expect((await call('get_customer_account', {}, null)).error.code).toBe('forbidden');
    const change = await call('request_account_change', {
      change: 'contact_add',
      details: 'Agregar a contabilidad',
    });
    expect(change.data.status).toBe('request_sent');
    // The binding expires.
    h.clock.advanceHours(3);
    expect((await call('list_subscriptions', {})).error.code).toBe('forbidden');
  });

  it('customer links are single use, short-lived, revoke the previous one and cannot be made by WhatsApp agents', async () => {
    const h = await createHarness();
    const a = await paidCustomer(h);
    const first = await h.services.accounts.createAgentHandoff(a.customer.id);
    const second = await h.services.accounts.createAgentHandoff(a.customer.id);
    const res = (t: string, cid: string) =>
      h.executor.execute(
        h.as('web_attention'),
        'resume_handoff',
        { token: tokenOf(t) },
        'c',
        cid,
      ) as Promise<any>;
    expect((await res(first.url, 'conv_fixture_first_0001')).error.code).toBe('not_found');
    expect((await res(second.url, 'conv_fixture_second_001')).ok).toBe(true);
    expect((await res(second.url, 'conv_fixture_third_0001')).error.code).toBe('not_found');
    const third = await h.services.accounts.createAgentHandoff(a.customer.id);
    h.clock.advanceMs(16 * 60_000);
    expect((await res(third.url, 'conv_fixture_fourth_001')).error.code).toBe('not_found');
    const wa = await h.call('attention', 'create_handoff_link', {
      thread_id: 'thr_000001',
      reason: 'account',
    });
    expect(wa.error.code).toBe('invalid_input');
  });

  it('agents without the binding (support, attention) get forbidden, never another customer', async () => {
    const h = await createHarness();
    await paidCustomer(h);
    expect((await h.call('web_attention', 'get_customer_account', {})).error.code).toBe('forbidden');
    for (const role of ['support', 'attention', 'sales'] as const)
      expect((await h.call(role, 'get_customer_account', {})).error.code).toBe('forbidden'); // not in role
  });
});

describe('privacy: erasure and retention cover the account tables', () => {
  it('erasure defers while a subscription is not cancelled, then removes contacts, sessions and challenges; keeps invoices with NIT', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { billing: null });
    await h.services.accounts.setBillingData(
      r.customer.id,
      { legalName: 'Cliente Ficticio SRL', nit: '0000000' },
      'board:t',
    );
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: '192.0.2.1' });
    await h.services.customerAuth.flush();
    const exp = await h.services.privacy.exportSubject(r.leadId);
    expect(exp.account?.customer.id).toBe(r.customer.id);
    expect(JSON.stringify(exp.account?.sessions ?? [])).not.toContain('tokenHash');
    // Pending subscription: nothing erased, the human case opened instead.
    const first = await h.services.privacy.eraseSubject(r.leadId);
    expect(first).toMatchObject({
      deferred: true,
      reason: 'vendor_subscription_active',
      subscriptionIds: [r.subscription!.id],
    });
    expect(await h.repos.contacts.listForCustomer(r.customer.id)).toHaveLength(1);
    expect(await h.repos.customers.get(r.customer.id)).toMatchObject({ status: 'active', erasedAt: null });
    // A human cancelled at the reseller provider and records it; erasure then completes.
    await h.services.accounts.cancelSubscription(r.subscription!.id, 'board:t');
    expect(await h.services.privacy.eraseSubject(r.leadId)).toMatchObject({
      deleted: false,
      ordersRedacted: 1,
    });
    const snap = h.memory!.snapshot() as Record<string, unknown[]>;
    expect(snap.contacts).toEqual([]);
    expect(snap.sessions).toEqual([]);
    expect(snap.otpChallenges).toEqual([]);
    expect(snap.invoices).toHaveLength(1);
    expect(await h.repos.customers.get(r.customer.id)).toMatchObject({
      legalName: null,
      nit: null,
      primaryDomain: null,
      status: 'closed',
    });
    expect((await h.repos.invoices.listForCustomer(r.customer.id))[0]).toMatchObject({
      kind: 'receipt',
      legalName: 'Cliente Ficticio SRL',
      nit: '0000000',
    });
    expect(await h.repos.subscriptions.get(r.subscription!.id)).toMatchObject({
      domain: null,
      status: 'cancelled',
    });
    expect(JSON.stringify(snap)).not.toContain('cliente@example.com');
  });

  it('purge: challenges after 24 h, sessions 7 days after they ended; current customers are not purged', async () => {
    const h = await createHarness({ rules: { retentionDays: 30 } });
    const r = await paidCustomer(h, { termMonths: 12 });
    await h.services.customerAuth.requestOtp({ email: 'cliente@example.com', ip: '192.0.2.1' });
    await h.services.customerAuth.flush();
    h.clock.advanceHours(24 * 40);
    const res = await h.services.privacy.purge({ dryRun: false });
    expect(res.leadIds).not.toContain(r.leadId);
    expect(res.accounts?.otpChallengesDeleted).toBe(1);
  });

  it('purge: an inactive customer whose subscription is not cancelled is deferred (case opened), not erased', async () => {
    const h = await createHarness({ rules: { retentionDays: 30 } });
    const r = await paidCustomer(h, { termMonths: 12 });
    // Provisioned (order active, subscription active) and then left to expire without renewal.
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: r.orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    h.clock.advanceHours(24 * (365 + 120)); // 12-month term, then 120 days
    const dry = await h.services.privacy.purge({ dryRun: true });
    expect(dry.deferredLeadIds).toContain(r.leadId);
    expect(dry.leadIds).not.toContain(r.leadId);
    const res = await h.services.privacy.purge({ dryRun: false });
    expect(res.deferredLeadIds).toContain(r.leadId);
    expect(res.leadIds).not.toContain(r.leadId);
    expect(await h.repos.contacts.listForCustomer(r.customer.id)).toHaveLength(2);
    // Run again: the open erasure case is reused, not duplicated.
    await h.services.privacy.purge({ dryRun: false });
    expect(
      (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === 'account_change:erasure'),
    ).toHaveLength(1);
  });
});

describe('security review regressions', () => {
  it('M1: a paid renewal that reduces seats or changes the plan is held, not applied', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { quantity: 3 });
    const q = await h.call('sales', 'create_quote', {
      lead_id: r.leadId,
      product_type: 'workspace',
      sku: 'ws-standard',
      quantity: 1,
      term_months: 12,
      operation: 'renewal',
      facts: { domain: 'example-customer.test' },
    });
    await h.call('sales', 'accept_quote_terms', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    await settleDiscountStep(h, q.data.quote.quote_id);
    await h.call('sales', 'issue_charge', { quote_id: q.data.quote.quote_id });
    await payQuote(h, q.data.quote.quote_id);
    expect((await h.repos.orderLinks.get(q.data.order_id))?.effect).toBe('held_for_review');
    expect(await h.repos.subscriptions.get(r.subscription!.id)).toMatchObject({
      seats: 3,
      productSku: 'ws-starter',
    });
    // Every paid renewal is held for a person (who renews at the wholesaler and decides what to apply).
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.reason === 'renewal_requires_manual')).toBe(
      true,
    );
  });

  it('M5: internal notes and post-call summaries are never shown to the customer', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h);
    await h.call('web_attention', 'log_interaction', {
      lead_id: r.leadId,
      channel: 'web_chat',
      direction: 'internal_note',
      summary: 'NOTA-INTERNA-FICTICIA posible fraude',
    });
    const ov = await h.services.accounts.overview(r.customer.id);
    expect(ov.conversations.length).toBeGreaterThan(0);
    expect(JSON.stringify(ov.conversations)).not.toContain('NOTA-INTERNA');
  });

  it('M6/L2: only the web agent redeems customer links; a bound conversation is never rebound to another customer', async () => {
    const h = await createHarness();
    const a = await paidCustomer(h, { handle: 'a@example.com' });
    const b = await paidCustomer(h, { handle: 'b@example.com', domain: 'other-customer.test' });
    const la = await h.services.accounts.createAgentHandoff(a.customer.id);
    const byAttention = await h.executor.execute(
      h.as('attention'),
      'resume_handoff',
      { token: tokenOf(la.url) },
      'c',
      'conv_fixture_attention_1',
    );
    expect((byAttention as { error: { code: string } }).error.code).toBe('not_found');
    const la2 = await h.services.accounts.createAgentHandoff(a.customer.id);
    const cid = 'conv_fixture_bound_00001';
    expect(
      (
        await h.executor.execute(
          h.as('web_attention'),
          'resume_handoff',
          { token: tokenOf(la2.url) },
          'c',
          cid,
        )
      ).ok,
    ).toBe(true);
    const lb = await h.services.accounts.createAgentHandoff(b.customer.id);
    const rb = await h.executor.execute(
      h.as('web_attention'),
      'resume_handoff',
      { token: tokenOf(lb.url) },
      'c',
      cid,
    );
    expect(rb.ok).toBe(false);
    const acc = (await h.executor.execute(h.as('web_attention'), 'get_customer_account', {}, 'c', cid)) as {
      data: { customer_id: string };
    };
    expect(acc.data.customer_id).toBe(a.customer.id);
  });
});

describe('owner decisions of 6 Dec 2026', () => {
  async function confirmAdmin(h: Harness, orderId: string, adminEmail: string) {
    const conf = await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { domain: 'example-customer.test', adminEmail },
      read_back_values: { domain: 'example-customer.test', adminEmail: adminEmail.toLowerCase() },
    });
    expect(conf.ok).toBe(true);
  }

  it('5: the admin e-mail confirmed at purchase is verified; so is the contact e-mail proven by a code', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { handle: 'cliente@example.com' });
    await confirmAdmin(h, r.orderId, 'Admin@example-customer.test');
    const contacts = await h.repos.contacts.listForCustomer(r.customer.id);
    expect(contacts.map((c) => [c.value, c.verifiedAt !== null])).toEqual([
      ['cliente@example.com', true],
      ['admin@example-customer.test', true],
    ]);
  });

  it('5: a contact seeded unverified from the lead handle is marked verified when it is the confirmed admin e-mail', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { handle: 'admin@example-customer.test' });
    expect((await h.repos.contacts.listForCustomer(r.customer.id))[0]!.verifiedAt).toBeNull();
    await confirmAdmin(h, r.orderId, 'admin@example-customer.test');
    const contacts = await h.repos.contacts.listForCustomer(r.customer.id);
    // The handle is on the new domain, so the purchase contact (set_contact_details) is another address: it is
    // seeded next to it, verified (proven by a one-time code before the QR).
    expect(contacts.map((c) => [c.value, c.verifiedAt !== null])).toEqual([
      ['admin@example-customer.test', true],
      [TEST_CONTACT_EMAIL, true],
    ]);
  });

  it('3: receipts and invoices snapshot razón social/NIT; later billing data backfills only missing snapshots', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { billing: null });
    const [receipt] = await h.repos.invoices.listForCustomer(r.customer.id);
    expect(receipt).toMatchObject({ kind: 'receipt', legalName: null, nit: null });
    const set = await h.services.accounts.setBillingData(
      r.customer.id,
      { legalName: 'Cliente Ficticio SRL', nit: '000-0000' },
      'board:t',
    );
    expect(set.documentsBackfilled).toBe(1);
    expect(await h.repos.invoices.get(receipt!.id)).toMatchObject({
      legalName: 'Cliente Ficticio SRL',
      nit: '0000000',
    });
    const inv = await h.services.accounts.recordInvoice({
      orderId: r.orderId,
      siatNumber: '1',
      cuf: 'ABCDEF0123456789',
      pdfRef: null,
      boardActor: 'board:t',
    });
    expect(await h.repos.invoices.get(inv.invoiceId)).toMatchObject({
      kind: 'invoice',
      legalName: 'Cliente Ficticio SRL',
      nit: '0000000',
    });
    // A later correction of the customer's data does not rewrite documents already issued.
    const again = await h.services.accounts.setBillingData(
      r.customer.id,
      { legalName: 'Otra Razón Ficticia SRL', nit: '00000000' },
      'board:t',
    );
    expect(again.documentsBackfilled).toBe(0);
    for (const d of await h.repos.invoices.listForCustomer(r.customer.id))
      expect(d).toMatchObject({ legalName: 'Cliente Ficticio SRL', nit: '0000000' });
    const view = await h.services.accounts.receiptView(r.customer.id, receipt!.id);
    expect(view).toMatchObject({ legalName: 'Cliente Ficticio SRL', nit: '0000000' });
  });

  it('6: an erasure request opens a human case with vendor refs and cancels nothing; an open one is reused', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h);
    await h.services.accounts.activateSubscription(r.subscription!.id, 'rc-fixture-9', 'board:t');
    const a = await h.services.accounts.requestChange({
      customerId: r.customer.id,
      kind: 'erasure',
      details: null,
      actor: `customer:${r.customer.id}`,
      source: 'portal',
    });
    expect(await h.repos.cases.get(a.caseId)).toMatchObject({
      category: 'account_change',
      status: 'open',
      involvesMoneyOrLegal: true,
    });
    expect(await h.repos.subscriptions.get(r.subscription!.id)).toMatchObject({
      status: 'active',
      domain: 'example-customer.test',
    });
    expect(await h.repos.contacts.listForCustomer(r.customer.id)).toHaveLength(1);
    const tasks = (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === 'account_change:erasure');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.refs).toMatchObject({
      caseId: a.caseId,
      customerId: r.customer.id,
      subscriptionIds: r.subscription!.id,
      vendorOrderRefs: 'rc-fixture-9',
    });
    // The web agent asks again: same case. erase-subject also reuses it while deferring.
    const b = await h.services.accounts.requestChange({
      customerId: r.customer.id,
      kind: 'erasure',
      details: 'otra vez',
      actor: 'agent_web',
      source: 'agent',
    });
    expect(b).toEqual({ caseId: a.caseId, reused: true });
    const d = await h.services.privacy.eraseSubject(r.leadId);
    expect(d).toEqual({
      leadId: r.leadId,
      deferred: true,
      reason: 'vendor_subscription_active',
      caseId: a.caseId,
      subscriptionIds: [r.subscription!.id],
      vendorOrderRefs: ['rc-fixture-9'],
    });
    expect(
      (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === 'account_change:erasure'),
    ).toHaveLength(1);
    // Board: cancelled at the vendor → recorded (audited) → erase completes.
    expect(await h.services.accounts.cancelSubscription(r.subscription!.id, 'board:t')).toMatchObject({
      status: 'cancelled',
      alreadyCancelled: false,
    });
    expect(
      h.memory!.auditRecords.some(
        (x) => x.tool === 'account:subscription_cancelled' && x.agentId === 'board:t',
      ),
    ).toBe(true);
    expect((await h.services.privacy.eraseSubject(r.leadId)).deferred).toBeFalsy();
    expect(await h.repos.customers.get(r.customer.id)).toMatchObject({ status: 'closed' });
    expect(await h.repos.contacts.listForCustomer(r.customer.id)).toEqual([]);
  });

  it('2: extra seats before expiry are a human case (no proration, not self-service)', async () => {
    const h = await createHarness();
    const r = await paidCustomer(h, { quantity: 2 });
    const before = JSON.stringify(await h.repos.subscriptions.get(r.subscription!.id));
    await h.services.accounts.requestChange({
      customerId: r.customer.id,
      kind: 'seats_now',
      details: '3 usuarios más',
      actor: `customer:${r.customer.id}`,
      source: 'portal',
    });
    expect(JSON.stringify(await h.repos.subscriptions.get(r.subscription!.id))).toBe(before);
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.reason === 'account_change:seats_now')).toBe(
      true,
    );
  });
});
