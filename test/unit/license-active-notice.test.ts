import { describe, expect, it } from 'vitest';
import { GraphWhatsAppTemplateStatusReader } from '../../src/adapters/whatsapp/template-status.js';
import { LICENSE_NOTICE_MAX_ATTEMPTS } from '../../src/application/license-active-notifier.js';
import { licenseActiveWhatsAppCopy } from '../../src/domain/customer-copy.js';
import type { LicenseActiveWhatsAppHook } from '../../src/ports/reseller-provider.js';
import { decideSend, SYSTEM_TEMPLATES } from '../../src/domain/send-policy.js';
import { createLogger } from '../../src/observability/logger.js';
import {
  createHarness,
  type Harness,
  payQuote,
  quoteAndCharge,
  TEST_CONTACT_EMAIL,
} from '../helpers/harness.js';

/**
 * "Licence active" customer notice (docs/automatic-sale.md): one shared, durable, exactly-once path for the
 * instant activation after payment AND the finance release; the WhatsApp template `LICENSE_ACTIVE_WA_TEMPLATE`
 * through the send policy, gated on Meta's approval. Fixture data only (fictitious numbers, domains, names).
 * Fixture figures as in rc-balance.test.ts: the default order requires Bs 25.20.
 */

const WA_HANDLE = '+59170000000';
const TEMPLATE = 'service_activated';

const confirmData = (h: Harness, orderId: string) => {
  const values = { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' };
  return h.call('sales', 'confirm_provisioning_data', {
    order_id: orderId,
    values,
    read_back_values: values,
  });
};

/** WhatsApp lead (customer-initiated thread), quote → QR → data confirmed → verified payment. */
async function paidWorkspaceOrder(
  h: Harness,
  o: { channel?: 'whatsapp' | 'email'; billing?: Record<string, unknown> | null; pay?: boolean } = {},
) {
  const r = await quoteAndCharge(h, {
    lead:
      o.channel === 'email'
        ? { channel: 'email', handle: 'cliente@example.com' }
        : { channel: 'whatsapp', handle: WA_HANDLE },
    ...(o.billing !== undefined ? { billing: o.billing } : {}),
  });
  if (!r.charge.ok) {
    // pending_balance quotes need the notice accepted first.
    expect(
      (
        await h.call('sales', 'accept_activation_notice', {
          order_id: r.orderId,
          quote_id: r.quoteId,
          accepted: true,
        })
      ).ok,
    ).toBe(true);
    const again = await h.call('sales', 'issue_charge', { quote_id: r.quoteId });
    if (!again.ok) throw new Error(JSON.stringify(again.error));
  }
  expect((await confirmData(h, r.orderId)).ok).toBe(true);
  if (o.pay !== false) {
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();
  }
  return r;
}

const notices = (h: Harness) => h.email.sent.filter((m) => m.tag === 'rc_license_active');
const state = async (h: Harness, orderId: string) => (await h.repos.orders.get(orderId))?.state;
const notice = (h: Harness, orderId: string) => h.repos.orderNotices.get(orderId, 'license_active');
const waTemplates = (h: Harness, name = TEMPLATE) =>
  (h.wa?.sent ?? []).flatMap((m) =>
    m.type === 'template' && m.template.name === name ? [{ to: m.to, template: m.template }] : [],
  );

describe('licence-active notice: one shared, exactly-once path', () => {
  it('recipient: the contact e-mail first; the admin mailbox on the new domain only when no other e-mail exists', async () => {
    // OT_WA_REQUIRE_CONTACT_EMAIL=false: a WhatsApp purchase may have no contact e-mail at all.
    const h = await createHarness({ rc: { balanceMinor: 100_00 }, rules: { waRequireContactEmail: false } });
    const r = await quoteAndCharge(h, {
      lead: { channel: 'whatsapp', handle: WA_HANDLE },
      contact: { use_whatsapp_number: true },
    });
    expect(r.charge.ok).toBe(true);
    expect((await confirmData(h, r.orderId)).ok).toBe(true);
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();
    expect(await state(h, r.orderId)).toBe('active');
    // Nothing else on file: the last resort (it may bounce; that is why it is never preferred).
    expect(notices(h).map((m) => m.to)).toEqual(['admin@example-customer.test']);

    const h2 = await createHarness({ rc: { balanceMinor: 100_00 } });
    const r2 = await paidWorkspaceOrder(h2);
    expect(await state(h2, r2.orderId)).toBe('active');
    expect(notices(h2).map((m) => m.to)).toEqual([TEST_CONTACT_EMAIL]);
  });

  it('instant activation (balance covers the order) notifies once: e-mail + WhatsApp hook', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const r = await paidWorkspaceOrder(h);
    expect(await state(h, r.orderId)).toBe('active');
    const mails = notices(h);
    expect(mails).toHaveLength(1);
    // To the contact e-mail confirmed before the QR, never the admin mailbox on the new domain (does not exist yet).
    expect(mails[0]).toMatchObject({
      to: TEST_CONTACT_EMAIL,
      subject: 'Tu licencia ya está activa',
      idempotencyKey: `license-active-${r.orderId}`,
      from: 'notices',
    });
    expect(h.waHook?.orderIds).toEqual([r.orderId]);
    expect(await notice(h, r.orderId)).toMatchObject({
      status: 'done',
      attempts: 1,
      emailOutcome: 'sent',
      whatsappOutcome: 'skipped:recording_hook',
      lockToken: null,
    });

    // Replays: second advance, redelivered charge.paid, sweeps → nothing more.
    await h.services.fulfillment.advance(r.orderId);
    await payQuote(h, r.quoteId);
    await h.services.licenseNotices?.sweep();
    h.clock.advanceMs(24 * 3_600_000);
    await h.services.licenseNotices?.sweep();
    expect(notices(h)).toHaveLength(1);
    expect(h.waHook?.orderIds).toEqual([r.orderId]);
  });

  it('finance release notifies once per activated order (same path), never on a second run', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const a = await paidWorkspaceOrder(h);
    const b = await paidWorkspaceOrder(h);
    expect(await state(h, a.orderId)).toBe('awaiting_balance');
    expect(notices(h)).toHaveLength(0);
    expect(await notice(h, a.orderId)).toBeNull();

    h.rcClient?.setBalance(30_00); // fits one order (Bs 25.20), not two
    const run = await h.services.rcRelease!.releasePending();
    expect(run.activated.map((x) => x.ref)).toEqual([a.orderId]);
    expect(notices(h)).toHaveLength(1);
    expect(h.waHook?.orderIds).toEqual([a.orderId]);
    expect(await notice(h, b.orderId)).toBeNull();

    h.rcClient?.setBalance(30_00);
    const second = await h.services.rcRelease!.releasePending();
    expect(second.activated.map((x) => x.ref)).toEqual([b.orderId]);
    await h.services.rcRelease!.releasePending();
    await h.services.licenseNotices?.sweep();
    expect(notices(h)).toHaveLength(2);
    expect(h.waHook?.orderIds).toEqual([a.orderId, b.orderId]);
  });

  it('crash after the activation commit: the row is pending and the sweep sends it (once)', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const notifier = h.services.licenseNotices!;
    // Simulates a process dying right after the commit: the post-commit step never runs.
    const original = notifier.afterActive.bind(notifier);
    notifier.afterActive = async () => undefined;
    const r = await paidWorkspaceOrder(h);
    expect(await state(h, r.orderId)).toBe('active');
    expect(notices(h)).toHaveLength(0);
    expect(await notice(h, r.orderId)).toMatchObject({ status: 'pending', attempts: 0 });

    notifier.afterActive = original;
    // Concurrent sweeps and a late post-commit call: one claim wins.
    await Promise.all([notifier.sweep(), notifier.sweep(), notifier.afterActive(r.orderId)]);
    expect(notices(h)).toHaveLength(1);
    expect(h.waHook?.orderIds).toEqual([r.orderId]);
    expect((await notice(h, r.orderId))?.status).toBe('done');
  });

  it('e-mail failure: never blocks the activation, retried by the sweep with back-off, WhatsApp not repeated', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    // The e-mail provider fails after the purchase (the contact was verified by e-mail before the QR).
    const r = await paidWorkspaceOrder(h, { pay: false });
    h.email.fail = true;
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();
    expect(await state(h, r.orderId)).toBe('active');
    let n = await notice(h, r.orderId);
    expect(n).toMatchObject({
      status: 'pending',
      attempts: 1,
      emailOutcome: null,
      lastErrorCode: 'fake_failure',
    });
    expect(n?.nextAttemptAt.getTime()).toBeGreaterThan(h.clock.now().getTime());

    h.email.fail = false;
    await h.services.licenseNotices?.sweep(); // not due yet
    expect(notices(h)).toHaveLength(0);
    h.clock.advanceMs(61_000);
    expect((await h.services.licenseNotices?.sweep())?.processed).toBe(1);
    expect(notices(h)).toHaveLength(1);
    n = await notice(h, r.orderId);
    expect(n).toMatchObject({ status: 'done', attempts: 2, emailOutcome: 'sent' });
    expect(h.waHook?.orderIds).toEqual([r.orderId]); // the WhatsApp step ran once, on the first attempt
    expect(h.logLines.join('\n')).not.toMatch(/admin@example-customer|59170000000/);
  });

  it('gives up after the maximum attempts with an escalation task for a human', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    // The e-mail provider fails after the purchase (the contact was verified by e-mail before the QR).
    const r = await paidWorkspaceOrder(h, { pay: false });
    h.email.fail = true;
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();
    for (let i = 1; i < LICENSE_NOTICE_MAX_ATTEMPTS; i++) {
      h.clock.advanceMs(61 * 60_000);
      await h.services.licenseNotices?.sweep();
    }
    const n = await notice(h, r.orderId);
    expect(n).toMatchObject({ status: 'failed', attempts: LICENSE_NOTICE_MAX_ATTEMPTS });
    const task = (await h.repos.boardTasks.listOpen()).find(
      (t) => t.reason === 'license_active_notice_failed' && t.orderId === r.orderId,
    );
    expect(task?.kind).toBe('escalation');
    h.clock.advanceMs(24 * 3_600_000);
    expect((await h.services.licenseNotices?.sweep())?.processed).toBe(0);
    expect(await state(h, r.orderId)).toBe('active');
  });

  it('a throwing WhatsApp hook is recorded and does not affect the e-mail or the activation', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    if (h.waHook) h.waHook.next = 'throw';
    const r = await paidWorkspaceOrder(h);
    expect(await state(h, r.orderId)).toBe('active');
    expect(notices(h)).toHaveLength(1);
    expect(await notice(h, r.orderId)).toMatchObject({ status: 'done', whatsappOutcome: 'failed:exception' });
  });

  it('a WhatsApp send interrupted by a crash is never repeated (at most once)', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const notifier = h.services.licenseNotices!;
    notifier.afterActive = async () => undefined;
    const r = await paidWorkspaceOrder(h);
    const row = await notice(h, r.orderId);
    // A worker claimed the row, marked the WhatsApp step and died (lease expires).
    const claimed = await h.repos.orderNotices.claim(
      row!.id,
      h.clock.now(),
      new Date(h.clock.now().getTime() + 1000),
      'lck_dead',
    );
    expect(claimed).not.toBeNull();
    await h.repos.orderNotices.patchLeased(row!.id, 'lck_dead', { whatsappOutcome: 'in_progress' });
    expect((await notifier.sweep()).processed).toBe(0); // lease still held
    h.clock.advanceMs(2000);
    expect((await notifier.sweep()).processed).toBe(1);
    expect(await notice(h, r.orderId)).toMatchObject({ status: 'done', whatsappOutcome: 'interrupted' });
    expect(h.waHook?.orderIds).toEqual([]);
    expect(notices(h)).toHaveLength(1);
  });

  it('crash between the payment commit and the activation step: the stalled-order sweep resumes it', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const f = h.services.fulfillment;
    const advance = f.advance.bind(f);
    f.advance = async (id: string) => (await h.repos.orders.get(id))!; // the post-commit step never ran
    const r = await paidWorkspaceOrder(h);
    f.advance = advance;
    expect(await state(h, r.orderId)).toBe('paid');
    expect((await f.resumeStalled()).resumed).toBe(0); // too recent: the live worker may still be on it
    h.clock.advanceMs(11 * 60_000);
    expect((await f.resumeStalled()).resumed).toBe(1);
    expect(await state(h, r.orderId)).toBe('active');
    expect(h.rcClient?.calls).toHaveLength(1);
    expect(notices(h)).toHaveLength(1);
    // Nothing left to resume; an active order is never touched again.
    h.clock.advanceMs(11 * 60_000);
    expect((await f.resumeStalled()).resumed).toBe(0);
    expect(h.rcClient?.calls).toHaveLength(1);
  });

  it('reseller provider gate disabled: nothing changes (no notice rows, no licence e-mail)', async () => {
    const h = await createHarness();
    expect(h.services.licenseNotices).toBeNull();
    const r = await quoteAndCharge(h, { lead: { channel: 'email', handle: 'cliente@example.com' } });
    await confirmData(h, r.orderId);
    await payQuote(h, r.quoteId);
    expect(await state(h, r.orderId)).toBe('active');
    expect(notices(h)).toHaveLength(0);
    expect((h.memory?.snapshot().orderNotices as unknown[]).length).toBe(0);
  });
});

describe('WhatsApp licence-active template (LICENSE_ACTIVE_WA_TEMPLATE)', () => {
  const harness = (o: { template?: string | null; balanceMinor?: number } = {}) =>
    createHarness({
      rc: { balanceMinor: o.balanceMinor ?? 100_00, realWhatsAppHook: true },
      whatsapp: { licenseActiveTemplate: o.template === undefined ? TEMPLATE : o.template },
    });

  it('unset env → no-op: no template-status call, no WhatsApp send; the e-mail still goes', async () => {
    const h = await harness({ template: null });
    h.waTemplates?.set(TEMPLATE, 'APPROVED');
    const r = await paidWorkspaceOrder(h);
    expect(await state(h, r.orderId)).toBe('active');
    expect(h.waTemplates?.calls).toBe(0);
    expect(waTemplates(h)).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);
    expect((await notice(h, r.orderId))?.whatsappOutcome).toBe('skipped:template_not_configured');
  });

  it('Workspace setup on the order with its DNS steps pending: no «ya está activo» by e-mail or WhatsApp', async () => {
    const h = await harness();
    h.waTemplates?.set(TEMPLATE, 'APPROVED');
    const r = await paidWorkspaceOrder(h, { pay: false });
    // Defensive: the notice and the admin setup are never enqueued together (services.ts); a setup row whose
    // account exists but whose DNS records are not published still blocks the licence-active copy.
    const now = h.clock.now();
    await h.repos.workspaceSetups.insertIfNew({
      orderId: r.orderId,
      rcOrderId: 'rc-fixture-1',
      status: 'awaiting_domain_verification',
      attempts: 1,
      noticeAttempts: 1,
      nextAttemptAt: null,
      lockedUntil: null,
      lockToken: null,
      lastErrorCode: null,
      providerCurrentStatus: 'Active',
      providerOrderStatus: null,
      adminCreatedAt: now,
      noticeSentAt: now,
      reminder24hSentAt: null,
      reminder72hSentAt: null,
      escalatedAt: null,
      dnsTxtFoundAt: null,
      dnsMxFoundAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();
    expect(await state(h, r.orderId)).toBe('active');
    expect(notices(h)).toHaveLength(0);
    expect(waTemplates(h)).toHaveLength(0);
    expect(await notice(h, r.orderId)).toMatchObject({
      status: 'done',
      emailOutcome: 'skipped:workspace_setup',
      whatsappOutcome: 'skipped:workspace_setup',
    });
    const hook = (h.services.licenseNotices as unknown as { whatsapp: LicenseActiveWhatsAppHook }).whatsapp;
    expect(await hook.notifyLicenseActive(r.orderId)).toEqual({
      status: 'skipped',
      reason: 'workspace_setup_pending',
    });
    expect(waTemplates(h)).toHaveLength(0);
    // Domain records published (setup active): the licence-active template may go.
    await h.repos.workspaceSetups.transition(
      r.orderId,
      'awaiting_domain_verification',
      'active',
      h.clock.now(),
    );
    expect((await hook.notifyLicenseActive(r.orderId)).status).toBe('sent');
    expect(waTemplates(h)).toHaveLength(1);
  });

  it('template not approved, unreadable status, unknown or MARKETING → not sent (fail closed)', async () => {
    const cases: Array<[(h: Harness) => void, string]> = [
      [(h) => h.waTemplates?.set(TEMPLATE, 'PENDING'), 'skipped:template_not_approved'],
      [(h) => h.waTemplates?.set(TEMPLATE, 'REJECTED'), 'skipped:template_not_approved'],
      [(h) => h.waTemplates?.set(TEMPLATE, 'APPROVED', 'MARKETING'), 'skipped:template_category_not_utility'],
      [(h) => h.waTemplates?.set(TEMPLATE, 'APPROVED', 'UTILITY', 'en'), 'skipped:template_not_found'],
      [() => undefined, 'skipped:template_not_found'],
      [
        (h) => {
          h.waTemplates?.set(TEMPLATE, 'APPROVED');
          if (h.waTemplates) h.waTemplates.failWith = 'http_error';
        },
        'skipped:template_status_unavailable',
      ],
    ];
    for (const [setup, outcome] of cases) {
      const h = await harness();
      setup(h);
      const r = await paidWorkspaceOrder(h);
      expect(await state(h, r.orderId)).toBe('active');
      expect(waTemplates(h)).toHaveLength(0);
      expect((await notice(h, r.orderId))?.whatsappOutcome).toBe(outcome);
      expect(notices(h)).toHaveLength(1);
    }
  });

  it('approved UTILITY template: sent through the send policy and the outbox with code-rendered params', async () => {
    const h = await harness();
    h.waTemplates?.set(TEMPLATE, 'APPROVED');
    const r = await paidWorkspaceOrder(h, {
      billing: {
        document_type: 'NIT',
        document_number: '1000000010',
        legal_name: 'EMPRESA FICTICIA S.R.L.',
        invoice_email: 'cliente@example.com',
      },
    });
    expect(await state(h, r.orderId)).toBe('active');
    const sent = waTemplates(h);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: WA_HANDLE,
      template: {
        name: TEMPLATE,
        language: 'es',
        category: 'utility',
        bodyParams: ['EMPRESA FICTICIA S.R.L.', 'example-customer.test', 'Starter seat', '2'],
      },
    });
    const outbox = (h.memory?.snapshot().outbox as Array<Record<string, unknown>>).filter(
      (m) => m.templateId === 'license_active',
    );
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      channel: 'whatsapp',
      band: 'auto',
      status: 'sent',
      orderId: r.orderId,
      createdBy: 'system:order-notices',
    });
    expect(outbox[0]?.body).toBe(
      'Hola EMPRESA FICTICIA S.R.L.: tu servicio Starter seat para example-customer.test (2 usuarios) ya está activo.',
    );
    expect((await notice(h, r.orderId))?.whatsappOutcome).toBe('sent');
    const records = (h.memory?.snapshot().whatsappMessages as Array<Record<string, unknown>>).filter(
      (m) => m.purpose === 'license_active',
    );
    expect(records).toHaveLength(1);
    // Replays never send it twice.
    await h.services.fulfillment.advance(r.orderId);
    await payQuote(h, r.quoteId);
    await h.services.licenseNotices?.sweep();
    expect(waTemplates(h)).toHaveLength(1);
    expect(h.logLines.join('\n')).not.toMatch(/59170000000|EMPRESA FICTICIA|cliente@example\.com/);
  });

  it('greeting falls back to the lead name, then "cliente"', async () => {
    const h = await harness();
    h.waTemplates?.set(TEMPLATE, 'APPROVED');
    await paidWorkspaceOrder(h, { billing: null });
    expect(waTemplates(h)[0]?.template.bodyParams[0]).toBe('Cliente Prueba');
    expect(licenseActiveWhatsAppCopy({ name: null, domain: null, plan: 'Starter seat', seats: 1 })).toEqual({
      text: 'Hola cliente: tu servicio Starter seat para tu dominio (1 usuario) ya está activo.',
      params: ['cliente', 'tu dominio', 'Starter seat', '1'],
    });
  });

  it('a lead without a WhatsApp handle is skipped (e-mail only)', async () => {
    const h = await harness();
    h.waTemplates?.set(TEMPLATE, 'APPROVED');
    const r = await paidWorkspaceOrder(h, { channel: 'email' });
    expect(waTemplates(h)).toHaveLength(0);
    expect(h.waTemplates?.calls).toBe(0);
    expect((await notice(h, r.orderId))?.whatsappOutcome).toBe('skipped:no_whatsapp_contact');
    expect(notices(h)).toHaveLength(1);
  });

  it('also sent on the finance release path', async () => {
    const h = await harness({ balanceMinor: 0 });
    h.waTemplates?.set(TEMPLATE, 'APPROVED');
    const r = await paidWorkspaceOrder(h);
    expect(await state(h, r.orderId)).toBe('awaiting_balance');
    expect(waTemplates(h)).toHaveLength(0);
    h.rcClient?.setBalance(100_00);
    await h.services.rcRelease!.releasePending();
    expect(await state(h, r.orderId)).toBe('active');
    expect(waTemplates(h)).toHaveLength(1);
    expect(notices(h)).toHaveLength(1);
  });

  it('send policy: license_active is a system template, never for an order that is not active', () => {
    expect(SYSTEM_TEMPLATES).toContain('license_active');
    const base = {
      kind: 'transactional' as const,
      templateId: 'license_active' as const,
      body: 'Hola cliente: tu servicio Starter seat para tu dominio (1 usuario) ya está activo.',
      thread: null,
      orderPaid: true,
      hasMarketingConsent: false,
      hasTransactionalOptIn: true,
      openMoneyOrLegalCase: false,
      declaresNewCondition: false,
      now: new Date('2026-03-10T12:00:00Z'),
      replyWindowHours: 24,
      channelRules: { freeTextWindowOpen: false, marketingAllowed: false },
    };
    for (const s of ['paid', 'provisioning', 'awaiting_balance', 'failed'] as const)
      expect(decideSend({ ...base, orderState: s }).reasons).toContain(
        'license_active_template_requires_active_order',
      );
    expect(decideSend({ ...base, orderState: 'active' })).toEqual({
      band: 'auto',
      reasons: ['approved_template:license_active'],
    });
    // Without a customer thread or transactional opt-in it waits for the board, as every template does.
    expect(decideSend({ ...base, orderState: 'active', hasTransactionalOptIn: false }).band).toBe(
      'draft_for_approval',
    );
  });
});

describe('Graph template status adapter (approval gate)', () => {
  const ok = (data: unknown) =>
    new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });

  it('GET /{WABA_ID}/message_templates?name=…&fields=…, exact name + language, cached 10 min', async () => {
    const calls: Array<{ url: string; auth: string | null; method: string | undefined }> = [];
    let now = 1_000_000;
    const reader = new GraphWhatsAppTemplateStatusReader({
      accessToken: 'fixture-token-not-a-real-secret-000000000',
      wabaId: '100000000000009',
      graphVersion: 'v27.0',
      timeoutMs: 1000,
      now: () => now,
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          auth: new Headers(init?.headers).get('authorization'),
          method: init?.method,
        });
        return ok([
          { name: 'service_activated_v2', status: 'APPROVED', category: 'UTILITY', language: 'es' },
          { name: 'service_activated', status: 'APPROVED', category: 'UTILITY', language: 'en_US' },
          { name: 'service_activated', status: 'APPROVED', category: 'UTILITY', language: 'es' },
        ]);
      }) as typeof fetch,
    });
    const r = await reader.lookup('service_activated', 'es');
    expect(r).toEqual({
      ok: true,
      template: { name: 'service_activated', language: 'es', status: 'APPROVED', category: 'UTILITY' },
    });
    const u = new URL(calls[0]!.url);
    expect(u.origin + u.pathname).toBe('https://graph.facebook.com/v27.0/100000000000009/message_templates');
    expect(u.searchParams.get('name')).toBe('service_activated');
    expect(u.searchParams.get('fields')).toBe('name,status,category,language');
    expect(calls[0]).toMatchObject({
      method: 'GET',
      auth: 'Bearer fixture-token-not-a-real-secret-000000000',
    });

    await reader.lookup('service_activated', 'es');
    expect(calls).toHaveLength(1);
    now += 10 * 60_000;
    await reader.lookup('service_activated', 'es');
    expect(calls).toHaveLength(2);
    expect(await reader.lookup('service_activated', 'pt_BR')).toEqual({ ok: true, template: null });
  });

  it('fails closed on HTTP errors, network errors and malformed bodies; logs no token or URL', async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'debug', sink: (l) => lines.push(l) });
    const mk = (impl: () => Promise<Response>) =>
      new GraphWhatsAppTemplateStatusReader({
        accessToken: 'fixture-token-not-a-real-secret-000000000',
        wabaId: '100000000000009',
        graphVersion: 'v27.0',
        timeoutMs: 1000,
        logger,
        fetch: impl as unknown as typeof fetch,
      });
    expect(await mk(async () => new Response('{}', { status: 500 })).lookup('t', 'es')).toEqual({
      ok: false,
      reason: 'http_error',
    });
    expect(
      await mk(async () => {
        throw new TypeError('fetch failed');
      }).lookup('t', 'es'),
    ).toEqual({ ok: false, reason: 'network' });
    expect(await mk(async () => new Response('not json', { status: 200 })).lookup('t', 'es')).toEqual({
      ok: false,
      reason: 'invalid_response',
    });
    // Errors are not cached: the next lookup asks again.
    let n = 0;
    const flaky = mk(async () => (++n === 1 ? new Response('{}', { status: 503 }) : ok([])));
    expect((await flaky.lookup('t', 'es')).ok).toBe(false);
    expect(await flaky.lookup('t', 'es')).toEqual({ ok: true, template: null });
    expect(lines.join('\n')).not.toMatch(/fixture-token|graph\.facebook\.com|100000000000009/);
  });
});
