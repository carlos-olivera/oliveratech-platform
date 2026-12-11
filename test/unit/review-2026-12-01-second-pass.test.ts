/**
 * Regression tests for the SECOND pass of the 2026-12-01 review (docs/reviews/2026-12-01-antigravity.md).
 * Test names are prefixed with the finding id (M-2, M-3, M-4, L-1, L-2, L-3). M-1 is covered by
 * test/unit/migrations.test.ts and the Postgres integration test "M-1 (pg)".
 */
import { describe, expect, it } from 'vitest';
import { HashingEmbedder } from '../../src/adapters/embeddings/index.js';
import { KbService } from '../../src/application/kb-service.js';
import { loadConfig } from '../../src/config/env.js';
import { ManualClock, SequentialIds } from '../../src/domain/clock.js';
import { RateLimiter } from '../../src/mcp/rate-limit.js';
import { ProviderError } from '../../src/ports/payments.js';
import type { KbStore } from '../../src/ports/repositories.js';
import {
  createWorkspacePlugin,
  FakeWholesaler,
  StaticDnsResolver,
} from '../../src/products/workspace/index.js';
import { createHarness, kaiaWebhook, paidData, quoteAndCharge, type Harness } from '../helpers/harness.js';

async function pay(h: Harness, quoteId: string, eventId: string) {
  await h.services.paymentEvents.ingest(
    kaiaWebhook({ eventId, type: 'charge.paid', data: await paidData(h, quoteId), at: h.clock.now() }),
  );
  await h.services.paymentEvents.processPending();
}

/** First issue_charge hits a transient provider error, leaving the charge in `creating`. */
async function transientFirstAttempt(h: Harness) {
  h.provider.nextErrors.push(new ProviderError('INTERNAL', 'bad gateway', 502));
  const first = await quoteAndCharge(h);
  expect(first.charge.error.code).toBe('charge_in_progress');
  return first;
}

describe('M-2 a retried charge is offered only if it is still payable', () => {
  it('M-2: provider replays an already-expired QR → not offered; charge/order expired; provider ids kept', async () => {
    const h = await createHarness();
    const { quoteId, orderId } = await transientFirstAttempt(h);
    h.clock.advanceMs(16 * 60_000);
    h.provider.chargeOverride = { expiresAt: new Date(h.clock.now().getTime() - 60_000) };
    const r = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe('quote_not_chargeable');
    const charge = await h.repos.charges.getByQuote(quoteId);
    expect(charge?.status).toBe('expired');
    expect(charge?.providerChargeId).toMatch(/^ch_fake_/);
    expect((await h.repos.orders.get(orderId))?.state).toBe('expired');
  });

  it('M-2: provider replays an already-paid charge → no QR offered; order waits for the verified webhook', async () => {
    const h = await createHarness();
    const { quoteId, orderId } = await transientFirstAttempt(h);
    h.provider.chargeOverride = { status: 'paid' };
    const r = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(r.data.status).toBe('awaiting_payment_confirmation');
    expect(JSON.stringify(r.data)).not.toContain('fake-qr');
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
    h.provider.chargeOverride = null;
    await pay(h, quoteId, 'evt_m2_second_pass');
    expect((await h.repos.orders.get(orderId))?.state).toBe('paid');
  });

  it.each([['failed'], ['cancelled'], ['weird_status']])(
    'M-2: provider replays a charge in status %s → fail closed + escalate',
    async (status) => {
      const h = await createHarness();
      const { quoteId, orderId } = await transientFirstAttempt(h);
      h.provider.chargeOverride = { status };
      const r = await h.call('sales', 'issue_charge', { quote_id: quoteId });
      expect(r.error.code).toBe('provider_error');
      expect((await h.repos.orders.get(orderId))?.state).toBe('awaiting_human');
      const tasks = await h.repos.boardTasks.listOpen();
      expect(tasks.some((t) => t.reason === `provider_charge_status:${status}`)).toBe(true);
    },
  );
});

describe('M-3 case-only escalations are linked and erased', () => {
  it('M-3: escalate_to_human with only case_id derives lead/order and is redacted on erasure (incl. legacy rows)', async () => {
    const h = await createHarness();
    const { leadId, orderId } = await quoteAndCharge(h);
    const c = await h.call('support', 'open_case', {
      lead_id: leadId,
      order_id: orderId,
      category: 'technical',
      summary: 'x',
    });
    const t = await h.call('support', 'escalate_to_human', {
      case_id: c.data.case_id,
      reason: 'Ana Pérez says …',
    });
    expect(await h.repos.boardTasks.get(t.data.task_id)).toMatchObject({ leadId, orderId });
    // A task written before this fix (case reference only, no lead/order) is redacted too.
    await h.repos.boardTasks.insert({
      id: 'tsk_legacy',
      kind: 'escalation',
      reason: 'legacy free text',
      orderId: null,
      leadId: null,
      refs: { caseId: c.data.case_id },
      status: 'open',
      createdBy: 'agent',
      createdAt: h.clock.now(),
      resolvedAt: null,
      resolvedBy: null,
    });
    await h.services.privacy.eraseSubject(leadId);
    expect((await h.repos.boardTasks.get(t.data.task_id))?.reason).toBe('[erased]');
    expect((await h.repos.boardTasks.get('tsk_legacy'))?.reason).toBe('[erased]');
  });

  it('M-3: a case of another lead (or a missing case) cannot be referenced', async () => {
    const h = await createHarness();
    const a = await h.call('attention', 'upsert_lead', { channel: 'web_chat' });
    const b = await h.call('attention', 'upsert_lead', { channel: 'web_chat' });
    const c = await h.call('support', 'open_case', {
      lead_id: a.data.lead_id,
      category: 'technical',
      summary: 'x',
    });
    const r = await h.call('support', 'escalate_to_human', {
      lead_id: b.data.lead_id,
      case_id: c.data.case_id,
      reason: 'r',
    });
    expect(r.error.code).toBe('not_found');
    const missing = await h.call('support', 'escalate_to_human', { case_id: 'case_missing', reason: 'r' });
    expect(missing.error.code).toBe('not_found');
  });
});

describe('M-4 consent evidence cannot be replayed', () => {
  it('M-4: evidence older than the latest decision (e.g. from before an opt-out) is rejected', async () => {
    const h = await createHarness();
    const lead = await h.call('marketing', 'upsert_lead', { channel: 'whatsapp', handle: '+59170000099' });
    const id = lead.data.lead_id;
    const msg = await h.call('channel_gateway', 'log_interaction', {
      lead_id: id,
      channel: 'whatsapp',
      direction: 'inbound',
      summary: 'sí',
    });
    const grant = {
      lead_id: id,
      purpose: 'marketing',
      granted: true,
      source: 'chat',
      evidence_ref: msg.data.interaction_id,
    };
    h.clock.advanceMs(1000);
    expect((await h.call('marketing', 'record_consent', grant)).ok).toBe(true);
    h.clock.advanceMs(1000);
    await h.call('channel_gateway', 'record_consent', {
      lead_id: id,
      purpose: 'marketing',
      granted: false,
      source: 'STOP',
    });
    h.clock.advanceMs(1000);
    expect((await h.call('marketing', 'record_consent', grant)).error.code).toBe('forbidden');
    expect(await h.services.crm.hasConsent(id, 'marketing')).toBe(false);
  });

  it('M-4: stale evidence outside the reply window is rejected', async () => {
    const h = await createHarness();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'whatsapp', handle: '+59170000098' });
    const msg = await h.call('channel_gateway', 'log_interaction', {
      lead_id: lead.data.lead_id,
      channel: 'whatsapp',
      direction: 'inbound',
      summary: 'ok',
    });
    h.clock.advanceHours(25);
    const r = await h.call('sales', 'record_consent', {
      lead_id: lead.data.lead_id,
      purpose: 'transactional',
      granted: true,
      source: 'chat',
      evidence_ref: msg.data.interaction_id,
    });
    expect(r.error.code).toBe('forbidden');
  });
});

describe('LOW findings (second pass)', () => {
  it('L-1: an empty candidate set is never confirmed, and KB_MIN_CONFIDENCE must be > 0', async () => {
    const empty = { search: async () => [] } as unknown as KbStore;
    const kb = new KbService(empty, new HashingEmbedder(), new ManualClock(), new SequentialIds(), {
      minConfidence: 0,
      defaultLocale: 'es',
      globalRequiredPolicyKeys: [],
    });
    expect((await kb.search({ query: 'anything' })).confirmed).toBe(false);
    expect(() => loadConfig({ KB_MIN_CONFIDENCE: '0' })).toThrow(/KB_MIN_CONFIDENCE/);
  });

  it('L-2: the rate limiter evicts the least recently used identity (O(1))', () => {
    const rl = new RateLimiter(5, new ManualClock(), 3);
    rl.take('a');
    rl.take('b');
    rl.take('c');
    rl.take('a'); // refresh a → b becomes least recently used
    rl.take('d'); // evicts b
    expect(rl.size()).toBe(3);
    expect(rl.oldestKey()).toBe('c');
  });

  it('L-3: configured MX suffixes are normalized (case, leading/trailing dots)', async () => {
    const plugin = createWorkspacePlugin({
      dns: new StaticDnsResolver({ 'b.test': { ns: ['ns'], mx: ['aspmx.suite-provider.test'] } }),
      wholesaler: new FakeWholesaler(),
      existingTenantMxSuffixes: ['.Suite-Provider.test.'],
    });
    expect(await plugin.checkEligibility({ domain: 'b.test' })).toMatchObject({
      eligible: false,
      reasons: ['transfer_not_available', 'existing_tenant_detected_transfer_required'],
    });
  });
});
