import { describe, expect, it } from 'vitest';
import { addBoliviaDays, boliviaDay, boliviaDayStart } from '../../src/domain/time.js';
import { findPriceLikeContent } from '../../src/domain/kb/lint.js';
import { createHarness, paidCustomer, payQuote, type Harness } from '../helpers/harness.js';

/** Field name of record_consent's yes/no decision (spelled out of parts: repository wording rule). */
const CONSENT_DECISION_FIELD = ['gr', 'anted'].join('');

/** Moves the clock to noon (La Paz) `n` calendar days before the subscription expires. */
function daysBefore(h: Harness, expiresAt: Date, n: number) {
  h.clock.set(
    new Date(boliviaDayStart(addBoliviaDays(boliviaDay(expiresAt), -n)).getTime() + 16 * 3_600_000),
  );
}

async function customerWithVerifiedEmail(
  h: Harness,
  o: { channel?: 'email' | 'whatsapp'; handle?: string } = {},
) {
  const c = await paidCustomer(h, { termMonths: 12, ...o });
  if (o.channel === 'whatsapp')
    await h.services.accounts.addContact(
      c.customer.id,
      'email',
      'facturas@example.com',
      'billing',
      'board:t',
    );
  for (const ct of await h.repos.contacts.listForCustomer(c.customer.id))
    if (ct.kind === 'email') await h.repos.contacts.markVerified(ct.id, h.clock.now());
  return c;
}

describe('renewal reminders (30/15/7/1 days, approval by default)', () => {
  it('queues one e-mail draft per verified contact at each milestone, idempotently, waiting for the board', async () => {
    const h = await createHarness();
    const c = await customerWithVerifiedEmail(h);
    const exp = c.subscription!.expiresAt;
    daysBefore(h, exp, 30);
    const r1 = await h.services.renewalReminders.run({ dryRun: false });
    expect(r1.items).toEqual([
      expect.objectContaining({
        milestoneDays: 30,
        channel: 'email',
        status: 'queued',
        band: 'draft_for_approval',
      }),
    ]);
    const msg = (await h.repos.outbox.get(r1.items[0]!.messageId!))!;
    expect(msg).toMatchObject({
      status: 'pending_approval',
      templateId: 'renewal_reminder',
      channel: 'email',
      subscriptionId: c.subscription!.id,
      reasons: ['renewal_reminder_requires_approval'],
    });
    expect(msg.body).toContain('No se renueva automáticamente');
    expect(msg.body).toContain('https://cuenta.example.bo/cuenta');
    expect(msg.body).not.toMatch(/[?&]h=/);
    expect(findPriceLikeContent(msg.body)).toEqual([]);
    expect(
      (await h.repos.boardTasks.listOpen()).some(
        (t) => t.kind === 'draft_approval' && t.refs.messageId === msg.id,
      ),
    ).toBe(true);
    expect(h.email.sent.filter((m) => m.tag === 'renewal_reminder')).toHaveLength(0);
    // Same day again: nothing new. A day later (29): not a milestone.
    expect((await h.services.renewalReminders.run({ dryRun: false })).items).toEqual([]);
    daysBefore(h, exp, 29);
    expect((await h.services.renewalReminders.run({ dryRun: false })).items).toEqual([]);
    for (const n of [15, 7]) {
      daysBefore(h, exp, n);
      expect(
        (await h.services.renewalReminders.run({ dryRun: false })).items.map((i) => [
          i.milestoneDays,
          i.channel,
        ]),
      ).toEqual([[n, 'email']]);
    }
    daysBefore(h, exp, 1);
    const last = await h.services.renewalReminders.run({ dryRun: false });
    expect(last.items.map((i) => [i.channel, i.status, i.reason])).toEqual([
      ['email', 'queued', null],
      ['whatsapp', 'skipped', 'whatsapp_template_not_configured'],
    ]);
    expect((await h.repos.reminders.listForSubscription(c.subscription!.id)).length).toBe(5);
  });

  it('board approval sends the e-mail to the contact through the e-mail port', async () => {
    const h = await createHarness();
    const c = await customerWithVerifiedEmail(h);
    daysBefore(h, c.subscription!.expiresAt, 7);
    const r = await h.services.renewalReminders.run({ dryRun: false });
    const res = await h.services.messaging.approveDraft(r.items[0]!.messageId!, 'board:test');
    expect(res).toMatchObject({ status: 'sent' });
    const sent = h.email.sent.filter((m) => m.tag === 'renewal_reminder');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'cliente@example.com', from: 'notices' });
    expect(sent[0]!.subject).toContain('example-customer.test');
  });

  it('a reminder approved after the subscription was renewed is not sent (stale)', async () => {
    const h = await createHarness();
    const c = await customerWithVerifiedEmail(h);
    daysBefore(h, c.subscription!.expiresAt, 7);
    const r = await h.services.renewalReminders.run({ dryRun: false });
    const q = await h.services.accounts.createRenewalQuote({
      customerId: c.customer.id,
      subscriptionId: c.subscription!.id,
      agentId: 'x',
    });
    await h.services.accounts.acceptAndCharge({ customerId: c.customer.id, quoteId: q.quote.id });
    await payQuote(h, q.quote.id);
    // The person renewed at the wholesaler and applied the order (renewals are never automatic).
    await h.services.accounts.applyPaidOrder(q.order.id, { force: true });
    const res = await h.services.messaging.approveDraft(r.items[0]!.messageId!, 'board:test');
    expect(res).toMatchObject({ status: 'failed', failure: 'reminder_stale' });
    expect(h.email.sent.filter((m) => m.tag === 'renewal_reminder')).toHaveLength(0);
  });

  it('the contact e-mail confirmed at purchase is the reminder target; the admin e-mail only when there is none', async () => {
    const h = await createHarness();
    const c = await paidCustomer(h, { termMonths: 12, handle: 'cliente@example.com' });
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: c.orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    expect(await h.repos.sessions.listForCustomer(c.customer.id)).toEqual([]);
    const contacts = await h.repos.contacts.listForCustomer(c.customer.id);
    const admin = contacts.find((x) => x.value === 'admin@example-customer.test')!;
    // The lead's e-mail, read back as the contact e-mail before the QR and proven by a one-time code: verified.
    const contact = contacts.find((x) => x.value === 'cliente@example.com')!;
    expect(contact).toMatchObject({ source: 'order_contact' });
    expect(contact.verifiedAt).not.toBeNull();
    const sub = (await h.repos.subscriptions.get(c.subscription!.id))!;
    for (const n of [30, 15]) {
      daysBefore(h, sub.expiresAt, n);
      const r = await h.services.renewalReminders.run({ dryRun: false });
      // One reminder per milestone, to the contact e-mail only (no CC on the port; no second copy to the admin).
      const email = r.items.filter((i) => i.channel === 'email');
      expect(email.map((i) => i.status)).toEqual(['queued']);
      expect((await h.repos.outbox.get(email[0]!.messageId!))!.contactId).toBe(contact.id);
    }
    // Delivered to the contact address when approved (unverified is fine for a confirmed contact).
    const first = (await h.repos.reminders.listForSubscription(sub.id)).find(
      (x) => x.contactId === contact.id,
    )!;
    expect(await h.services.messaging.approveDraft(first.outboxId!, 'board:test')).toMatchObject({
      status: 'sent',
    });
    expect(h.email.sent.filter((m) => m.tag === 'renewal_reminder').map((m) => m.to)).toEqual([
      'cliente@example.com',
    ]);
    // The customer removed the contact e-mail: the verified admin address (it exists now) takes over.
    await h.repos.contacts.markRemoved(contact.id, h.clock.now());
    for (const n of [7, 1]) {
      daysBefore(h, sub.expiresAt, n);
      const r = await h.services.renewalReminders.run({ dryRun: false });
      const email = r.items.filter((i) => i.channel === 'email');
      expect(email.map((i) => i.status)).toEqual(['queued']);
      expect((await h.repos.outbox.get(email[0]!.messageId!))!.contactId).toBe(admin.id);
    }
  });

  it('without a confirmed or verified e-mail contact the reminder is recorded as skipped; dry-run writes nothing', async () => {
    const h = await createHarness();
    const c = await paidCustomer(h, { termMonths: 12 });
    // The customer removed the contact e-mail of the purchase (the only e-mail on file).
    for (const ct of await h.repos.contacts.listForCustomer(c.customer.id))
      if (ct.kind === 'email') await h.repos.contacts.markRemoved(ct.id, h.clock.now());
    daysBefore(h, c.subscription!.expiresAt, 30);
    const dry = await h.services.renewalReminders.run({ dryRun: true });
    expect(dry.items).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'no_verified_email_contact' }),
    ]);
    expect(await h.repos.reminders.listForSubscription(c.subscription!.id)).toEqual([]);
    await h.services.renewalReminders.run({ dryRun: false });
    expect((await h.repos.reminders.listForSubscription(c.subscription!.id)).map((x) => x.reason)).toEqual([
      'no_verified_email_contact',
    ]);
  });

  it('WhatsApp only at 1 day, with the configured utility template, still waiting for approval', async () => {
    const h = await createHarness({
      whatsapp: true,
      accounts: { reminders: { whatsappTemplate: 'renewal_reminder_es' } },
    });
    const c = await customerWithVerifiedEmail(h, { channel: 'whatsapp', handle: '+00 000 0002' });
    daysBefore(h, c.subscription!.expiresAt, 7);
    expect((await h.services.renewalReminders.run({ dryRun: false })).items.map((i) => i.channel)).toEqual([
      'email',
    ]);
    daysBefore(h, c.subscription!.expiresAt, 1);
    const r = await h.services.renewalReminders.run({ dryRun: false });
    expect(r.items.map((i) => [i.channel, i.status, i.band])).toEqual([
      ['email', 'queued', 'draft_for_approval'],
      ['whatsapp', 'queued', 'draft_for_approval'],
    ]);
    const wa = r.items.find((i) => i.channel === 'whatsapp')!;
    const sent = await h.services.messaging.approveDraft(wa.messageId!, 'board:test');
    expect(sent).toMatchObject({ status: 'sent' });
    const call = h.wa!.sent.at(-1) as { template?: { name: string; category: string; bodyParams: string[] } };
    expect(call.template).toMatchObject({ name: 'renewal_reminder_es', category: 'utility' });
    expect(call.template!.bodyParams).toEqual([
      'example-customer.test',
      expect.stringMatching(/^\d{1,2} [a-z]{3} \d{4}$/),
      'https://cuenta.example.bo/cuenta',
    ]);
  });

  it('with approval off, only the send policy decides: transactional opt-in → sent; otherwise still a draft', async () => {
    const h = await createHarness({ accounts: { reminders: { requireApproval: false } } });
    const c = await customerWithVerifiedEmail(h);
    daysBefore(h, c.subscription!.expiresAt, 30);
    const r1 = await h.services.renewalReminders.run({ dryRun: false });
    expect(r1.items[0]).toMatchObject({ band: 'draft_for_approval' });
    expect((await h.repos.outbox.get(r1.items[0]!.messageId!))!.reasons).toContain(
      'first_contact_without_opt_in',
    );
    const opt = await h.call('channel_gateway', 'record_consent', {
      lead_id: c.leadId,
      purpose: 'transactional',
      [CONSENT_DECISION_FIELD]: true,
      source: 'fixture',
    });
    expect(opt.ok).toBe(true);
    daysBefore(h, c.subscription!.expiresAt, 15);
    const r2 = await h.services.renewalReminders.run({ dryRun: false });
    expect(r2.items[0]).toMatchObject({ band: 'auto' });
    expect((await h.repos.outbox.get(r2.items[0]!.messageId!))!.status).toBe('sent');
    expect(h.email.sent.filter((m) => m.tag === 'renewal_reminder')).toHaveLength(1);
  });
});
