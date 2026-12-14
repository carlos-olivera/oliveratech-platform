/**
 * Regression tests for the independent review of 2026-12-01 (docs/reviews/2026-12-01-antigravity.md).
 * Each `describe` is named after the finding it covers.
 */
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from 'jose';
import { describe, expect, it } from 'vitest';
import { HashingEmbedder } from '../../src/adapters/embeddings/index.js';
import { MemoryLedger } from '../../src/adapters/memory/index.js';
import { KaiaPayRestProvider } from '../../src/adapters/payments/kaia-pay/rest-provider.js';
import { isTransientProviderError, isUnreadableSuccess } from '../../src/application/charge-service.js';
import { KbService } from '../../src/application/kb-service.js';
import { sameRefs } from '../../src/application/quote-service.js';
import { parseBoolEnv } from '../../src/config/env.js';
import { ManualClock, SequentialIds } from '../../src/domain/clock.js';
import { findPriceLikeContent, findPriceLikeFacts } from '../../src/domain/kb/lint.js';
import type { KbCandidate, KbDocument } from '../../src/domain/kb/model.js';
import type { LedgerEntryInput } from '../../src/domain/model.js';
import { JwtAuthenticator } from '../../src/mcp/auth.js';
import { RateLimiter } from '../../src/mcp/rate-limit.js';
import { redactString } from '../../src/observability/logger.js';
import { ProviderError } from '../../src/ports/payments.js';
import type { KbStore } from '../../src/ports/repositories.js';
import {
  createWorkspacePlugin,
  FakeWholesaler,
  StaticDnsResolver,
} from '../../src/products/workspace/index.js';
import {
  createHarness,
  kaiaWebhook,
  paidData,
  quoteAndCharge,
  type Harness,
  verifyLeadContact,
} from '../helpers/harness.js';

const CONFIRM = {
  values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
  read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
};

async function pay(h: Harness, quoteId: string, eventId: string, overrides: Record<string, unknown> = {}) {
  await h.services.paymentEvents.ingest(
    kaiaWebhook({
      eventId,
      type: 'charge.paid',
      data: await paidData(h, quoteId, overrides),
      at: h.clock.now(),
    }),
  );
  await h.services.paymentEvents.processPending();
}

// ---------------------------------------------------------------- HIGH
describe('H1 paid orders whose provisioning fails are still reported paid and confirmed', () => {
  it('H1: pre-confirmed data + failing provisioning → payment_confirmed delivered, get_order_status paid=true', async () => {
    const h = await createHarness({ wholesaler: new FakeWholesaler('fail') });
    const { orderId, quoteId } = await quoteAndCharge(h);
    await h.call('sales', 'confirm_provisioning_data', { order_id: orderId, ...CONFIRM });
    await pay(h, quoteId, 'evt_h1');
    expect((await h.repos.orders.get(orderId))?.state).toBe('failed');
    expect(h.email.sent.some((m) => /Pago confirmado/.test(m.text))).toBe(true);
    const st = await h.call('support', 'get_order_status', { order_id: orderId });
    expect(st.data.paid).toBe(true);
    expect(st.data.state).toBe('failed');
  });

  it('H1: orders held for review after a verified payment (awaiting_human) also report paid=true', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    h.clock.advanceHours(25); // quote expired → payment held for review
    await pay(h, quoteId, 'evt_h1b');
    const st = await h.call('support', 'get_order_status', { order_id: orderId });
    expect(st.data.state).toBe('awaiting_human');
    expect(st.data.paid).toBe(true);
  });
});

describe('H2 charge.paid must carry status paid|paid_late', () => {
  it.each([['pending'], ['failed'], [null]])(
    'H2: status %s → rejected, no ledger, order unchanged',
    async (status) => {
      const h = await createHarness();
      const { orderId, quoteId } = await quoteAndCharge(h);
      await pay(h, quoteId, `evt_h2_${String(status)}`, { status });
      expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
      expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
      expect(
        (await h.repos.boardTasks.listOpen()).some((t) => t.reason === 'paid_event_unexpected_status'),
      ).toBe(true);
    },
  );
});

describe('H3 any payment after quote expiry is held for review', () => {
  it('H3: late=false, order still charge_issued, quote expired → recorded but awaiting_human, never provisioned', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    await h.call('sales', 'confirm_provisioning_data', { order_id: orderId, ...CONFIRM });
    h.clock.advanceHours(24); // exactly at validUntil (same `>=` rule as quote/charge services)
    await pay(h, quoteId, 'evt_h3', { late: false, status: 'paid' });
    const order = await h.repos.orders.get(orderId);
    expect(order?.state).toBe('awaiting_human');
    expect(order?.holdReason).toBe('payment_after_quote_expired');
    expect(await h.repos.ledgerReader.list({})).toHaveLength(1);
    expect(h.wholesaler.calls).toHaveLength(0);
  });
});

describe('H4 expired QR/quote is never reused or sent', () => {
  it('H4: QR expired (quote still valid) → issue_charge refuses reuse, order expires', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    h.clock.advanceMs(16 * 60_000); // fake QR lasts 15 min
    const r = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(r.error.code).toBe('quote_not_chargeable');
    expect((await h.repos.orders.get(orderId))?.state).toBe('expired');
    expect((await h.repos.charges.getByQuote(quoteId))?.status).toBe('expired');
  });

  it('H4: quote expired with an issued QR → quote_expired', async () => {
    const h = await createHarness();
    const { quoteId } = await quoteAndCharge(h);
    h.clock.advanceHours(25);
    expect((await h.call('sales', 'issue_charge', { quote_id: quoteId })).error.code).toBe('quote_expired');
  });

  it('H4: charge_qr_link template refuses an expired QR', async () => {
    const h = await createHarness();
    const { leadId, orderId } = await quoteAndCharge(h);
    const thread = (await h.repos.threads.listForLead(leadId))[0];
    h.clock.advanceMs(16 * 60_000);
    const r = await h.call('sales', 'send_message', {
      lead_id: leadId,
      thread_id: thread?.id,
      kind: 'transactional',
      template_id: 'charge_qr_link',
      order_id: orderId,
    });
    expect(r.error.code).toBe('quote_not_chargeable');
    expect(h.email.sent.some((m) => m.text.includes('fake-qr'))).toBe(false);
  });
});

describe('H5 policy acceptance cannot be satisfied by repeating one policy', () => {
  const P = (n: number) => ({ docId: `p${n}`, version: 1, contentHash: String(n).repeat(64).slice(0, 64) });
  it('H5: sameRefs rejects duplicates and requires exact set equality', () => {
    expect(sameRefs([P(1), P(2), P(3)], [P(1), P(1), P(1)])).toBe(false);
    expect(sameRefs([P(1), P(2)], [P(2), P(1)])).toBe(true);
    expect(sameRefs([P(1), P(1)], [P(1), P(1)])).toBe(false);
  });

  it('H5: accept_quote_terms with a repeated policy is rejected', async () => {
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
    const first = q.data.quote.policies_to_disclose[0];
    const r = await h.call('sales', 'accept_quote_terms', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted_policies: q.data.quote.policies_to_disclose.map(() => first),
    });
    expect(r.error.code).toBe('terms_not_accepted');
  });
});

/** Minimal KbStore whose search returns fixed candidates (for scoring tests). */
function fixedStore(candidates: KbCandidate[]): KbStore {
  return { search: async () => candidates } as unknown as KbStore;
}
function candidate(id: string, vectorScore: number, textRank: number, text: string): KbCandidate {
  const document: KbDocument = {
    id: `doc_${id}`,
    docId: `faq.${id}`,
    version: 1,
    kind: 'faq',
    title: id,
    locale: 'es',
    productType: null,
    policyKey: null,
    sourceRef: 't',
    facts: {},
    content: text,
    status: 'active',
    validFrom: new Date('2026-01-01T00:00:00Z'),
    validTo: null,
    publishedBy: 't',
    contentHash: '0'.repeat(64),
    embeddingModel: 'm',
    syncSource: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
  return {
    chunk: { id: `chk_${id}`, documentId: document.id, chunkIndex: 0, text, embeddingModel: 'm' },
    document,
    vectorScore,
    textRank,
  };
}
const kbWith = (store: KbStore) =>
  new KbService(store, new HashingEmbedder(), new ManualClock(), new SequentialIds(), {
    minConfidence: 0.3,
    defaultLocale: 'es',
    globalRequiredPolicyKeys: [],
  });

describe('H6 NaN scores (zero-norm vectors in pgvector) fail closed', () => {
  it('H6: NaN vector scores → confirmed=false, never confirmed with empty results', async () => {
    const kb = kbWith(
      fixedStore([candidate('a', Number.NaN, Number.NaN, 'texto'), candidate('b', Number.NaN, 0, 'otro')]),
    );
    const r = await kb.search({ query: '¿qué es?' });
    expect(r.confirmed).toBe(false);
    expect(r.results).toEqual([]);
    expect(Number.isFinite(r.confidence)).toBe(true);
  });

  it('H6: stopword-only query against the real corpus is not confirmed', async () => {
    const h = await createHarness();
    const r = await h.call('attention', 'search_knowledge', { query: '¿qué es?' });
    expect(r.data.confirmed).toBe(false);
  });
});

// ---------------------------------------------------------------- MEDIUM
describe('M1 transient provider errors keep the charge retryable with the same key', () => {
  it.each([[502], [503], [429]])(
    'M1: HTTP %i → charge_in_progress, charge stays creating, retry succeeds',
    async (status) => {
      const h = await createHarness();
      h.provider.nextErrors.push(new ProviderError('INVALID_RESPONSE', 'bad gateway', status));
      const { charge, orderId, quoteId } = await quoteAndCharge(h);
      expect(charge.error.code).toBe('charge_in_progress');
      expect((await h.repos.charges.getByQuote(quoteId))?.status).toBe('creating');
      expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
      const retry = await h.call('sales', 'issue_charge', { quote_id: quoteId });
      expect(retry.data.status).toBe('charge_issued');
      expect(new Set(h.provider.calls.map((c) => c.idempotencyKey)).size).toBe(1);
    },
  );

  it('M1: definitive 4xx → failed, retry-first; awaiting_human + escalation after the last attempt', async () => {
    const h = await createHarness();
    for (let i = 0; i < 3; i++)
      h.provider.nextErrors.push(new ProviderError('MERCHANT_INACTIVE', 'inactive', 403));
    const { charge, orderId, quoteId } = await quoteAndCharge(h);
    expect(charge.error.code).toBe('provider_error');
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
    await h.call('sales', 'issue_charge', { quote_id: quoteId });
    const last = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(last.error.code).toBe('provider_error');
    expect(last.error.details.retryable).toBe(false);
    expect((await h.repos.orders.get(orderId))?.state).toBe('awaiting_human');
  });

  it('M1: REST adapter — proxy 502 HTML is transient; malformed 201 payload is an unreadable success', async () => {
    const make = (status: number, body: string) =>
      new KaiaPayRestProvider({
        baseUrl: 'https://sandbox.pay.kaialatam.com',
        apiKey: 'pbk_test_FIXTUREKEY000000',
        fetchImpl: (async () => new Response(body, { status })) as unknown as typeof fetch,
      });
    const req = {
      quoteId: 'quo_1',
      orderId: 'ord_1',
      amountMinor: 100,
      currency: 'BOB',
      description: 'x',
      idempotencyKey: 'oat-q-0123456789', // gitleaks:allow (idempotency key fixture)
    };
    const e502 = (await make(502, '<html>bad gateway</html>')
      .createCharge(req)
      .catch((e: unknown) => e)) as ProviderError;
    expect(isTransientProviderError(e502)).toBe(true);
    const e201 = (await make(201, JSON.stringify({ ok: true, data: { weird: 1 } }))
      .createCharge(req)
      .catch((e: unknown) => e)) as ProviderError;
    expect(e201.httpStatus).toBe(201);
    expect(isTransientProviderError(e201)).toBe(false);
    expect(isUnreadableSuccess(e201)).toBe(true);
    // Only schema paths/codes travel with the error (no payload values).
    expect(e201.details?.issues?.some((i) => i.path === 'chargeId')).toBe(true);
    const local = (await make(201, '{}')
      .createCharge({ ...req, currency: 'USD' })
      .catch((e: unknown) => e)) as ProviderError;
    expect(isTransientProviderError(local)).toBe(false);
    expect(isUnreadableSuccess(local)).toBe(false);
  });
});

describe('M2 compromised agents cannot unlock auto-send', () => {
  it('M2: agent-logged "inbound" does not create a customer thread nor open the reply window', async () => {
    const h = await createHarness();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'whatsapp', handle: '+59170000077' });
    const fake = await h.call('sales', 'log_interaction', {
      lead_id: lead.data.lead_id,
      channel: 'whatsapp',
      direction: 'inbound',
      summary: 'hola',
    });
    expect(fake.data.verified).toBe(false);
    const r = await h.call('sales', 'send_message', {
      lead_id: lead.data.lead_id,
      thread_id: fake.data.thread_id,
      kind: 'reply',
      body: 'Hola, ¿en qué te ayudo?',
    });
    expect(r.data.band).toBe('draft_for_approval');

    const real = await h.call('channel_gateway', 'log_interaction', {
      lead_id: lead.data.lead_id,
      channel: 'whatsapp',
      direction: 'inbound',
      summary: 'hola',
    });
    expect(real.data.verified).toBe(true);
    const ok = await h.call('sales', 'send_message', {
      lead_id: lead.data.lead_id,
      thread_id: real.data.thread_id,
      kind: 'reply',
      body: 'Hola, ¿en qué te ayudo?',
    });
    expect(ok.data.band).toBe('auto');
  });

  it('M2: agents cannot grant consent without a verified inbound message as evidence; withdrawals always allowed', async () => {
    const h = await createHarness();
    const lead = await h.call('marketing', 'upsert_lead', { channel: 'whatsapp', handle: '+59170000078' });
    const id = lead.data.lead_id;
    const base = { lead_id: id, purpose: 'marketing', granted: true, source: 'chat' };
    expect((await h.call('marketing', 'record_consent', base)).error.code).toBe('forbidden');
    const fake = await h.call('marketing', 'log_interaction', {
      lead_id: id,
      channel: 'whatsapp',
      direction: 'inbound',
      summary: 'sí acepto',
    });
    expect(
      (await h.call('marketing', 'record_consent', { ...base, evidence_ref: fake.data.interaction_id })).error
        .code,
    ).toBe('forbidden');
    const real = await h.call('channel_gateway', 'log_interaction', {
      lead_id: id,
      channel: 'whatsapp',
      direction: 'inbound',
      summary: 'sí acepto',
    });
    expect(
      (await h.call('marketing', 'record_consent', { ...base, evidence_ref: real.data.interaction_id })).ok,
    ).toBe(true);
    expect((await h.call('attention', 'record_consent', { ...base, granted: false })).ok).toBe(true);
  });

  it('M2: agents cannot resolve money/legal cases (board CLI path only)', async () => {
    const h = await createHarness();
    const l = await h.call('attention', 'upsert_lead', { channel: 'web_chat' });
    const c = await h.call('support', 'open_case', {
      lead_id: l.data.lead_id,
      category: 'refund_request',
      summary: 'quiere reembolso',
    });
    const r = await h.call('support', 'update_case', { case_id: c.data.case_id, case_status: 'resolved' });
    expect(r.error.code).toBe('forbidden');
    expect((await h.call('support', 'update_case', { case_id: c.data.case_id, note: 'nota' })).ok).toBe(true);
    await h.services.crm.updateCase({
      caseId: c.data.case_id,
      status: 'resolved',
      agentId: 'board:test',
      byBoard: true,
    });
    expect((await h.repos.cases.get(c.data.case_id))?.status).toBe('resolved');
  });

  it('M2: channel_gateway is not an LLM role and has no money-path tools', async () => {
    const { ROLE_TOOLS } = await import('../../src/mcp/roles.js');
    expect([...ROLE_TOOLS.channel_gateway].sort()).toEqual([
      'log_interaction',
      'record_consent',
      'upsert_lead',
    ]);
  });
});

describe('M3 reversed entries are excluded from reconciliation', () => {
  it('M3: after reversing a payment, a settlement matching the remaining payments raises no alert', async () => {
    const h = await createHarness();
    const a = await quoteAndCharge(h);
    await pay(h, a.quoteId, 'evt_m3a');
    const b = await quoteAndCharge(h);
    await pay(h, b.quoteId, 'evt_m3b');
    const entry = (await h.repos.ledgerReader.list({})).find((e) => e.orderId === b.orderId)!;
    const rev = await h.services.finance.reverseEntry(entry.id, 'test', 'board:test');
    expect(rev.refs.paymentProvider).toBe('kaia-pay');
    expect(await h.repos.ledgerReader.reconciliationTotals('kaia-pay', 'BOB')).toMatchObject({
      paymentsGrossMinor: 19115,
      paymentsCount: 1,
    });
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_m3s',
        type: 'settlement.confirmed',
        data: { dispersionId: 'd_m3', grossCents: 19115, commissionCents: 20, netCents: 19095, count: 1 },
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.kind === 'settlement_alert')).toBe(false);
  });
});

describe('M4 finance views do not truncate', () => {
  it('M4: summary counts every entry and settlement info shows the newest settlements', async () => {
    const l = new MemoryLedger();
    const at = new Date('2026-01-01T00:00:00Z');
    const e = (i: number, o: Partial<LedgerEntryInput> = {}): LedgerEntryInput => ({
      kind: 'payment_received',
      orderId: null,
      amountMinor: 1,
      currency: 'BOB',
      refs: { paymentProvider: 'kaia-pay', chargeId: `ch_${i}` },
      reversesEntryId: null,
      memo: 'm',
      createdBy: 't',
      ...o,
    });
    for (let i = 0; i < 10_010; i++) await l.append(e(i), at);
    for (let i = 1; i <= 7; i++)
      await l.append(
        e(i, { kind: 'settlement_reported', refs: { paymentProvider: 'kaia-pay', dispersionId: `d${i}` } }),
        at,
      );
    const sum = await l.summarize({});
    expect(sum.find((t) => t.kind === 'payment_received')).toMatchObject({ count: 10_010, sumMinor: 10_010 });
    const recent = await l.listRecentByKind('settlement_reported', 5);
    expect(recent.map((r) => r.refs.dispersionId)).toEqual(['d7', 'd6', 'd5', 'd4', 'd3']);
  });

  it('M4: get_settlement_info lists the most recent recorded settlements', async () => {
    const h = await createHarness();
    for (let i = 1; i <= 7; i++) {
      await h.services.paymentEvents.ingest(
        kaiaWebhook({
          eventId: `evt_m4_${i}`,
          type: 'settlement.confirmed',
          data: { dispersionId: `dm${i}`, grossCents: 0, commissionCents: 0, netCents: 0, count: 0 },
          at: h.clock.now(),
        }),
      );
    }
    await h.services.paymentEvents.processPending();
    const r = await h.call('finance_supervisor', 'get_settlement_info', {});
    expect(
      r.data.recorded_settlements.map((s: { refs: { dispersionId: string } }) => s.refs.dispersionId),
    ).toEqual(['dm7', 'dm6', 'dm5', 'dm4', 'dm3']);
  });
});

describe('M5 complete erasure', () => {
  it('M5: escalations linked only via order_id are redacted; consents removed; erased leads not re-purged', async () => {
    const h = await createHarness();
    const { leadId, orderId } = await quoteAndCharge(h);
    await h.call('support', 'escalate_to_human', {
      order_id: orderId,
      reason: 'Customer Ana Pérez complained',
    });
    await h.call('channel_gateway', 'record_consent', {
      lead_id: leadId,
      purpose: 'marketing',
      granted: true,
      source: 'form',
    });
    await h.services.privacy.eraseSubject(leadId);
    const tasks = (await h.repos.boardTasks.listOpen()).filter(
      (t) => t.kind === 'escalation' && t.orderId === orderId,
    );
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks.every((t) => t.reason === '[erased]')).toBe(true);
    expect(await h.repos.consents.listForLead(leadId)).toEqual([]);
    expect((await h.repos.leads.get(leadId))?.erasedAt).toBeInstanceOf(Date);
    h.clock.advanceHours(24 * 400);
    expect((await h.services.privacy.purge({ dryRun: true })).leadIds).not.toContain(leadId);
  });
});

describe('M6 scheduled (future) KB versions can be superseded and retired', () => {
  const doc = (content: string, validFrom: Date | null) => ({
    docId: 'policy.future.es',
    kind: 'policy' as const,
    title: 'Política futura',
    locale: 'es',
    productType: null,
    policyKey: 'future',
    sourceRef: 't',
    validFrom,
    facts: {},
    content,
  });
  it('M6: superseding/retiring a future-dated version keeps valid_to >= valid_from', async () => {
    const h = await createHarness({ seedKb: false });
    const future = new Date(h.clock.now().getTime() + 7 * 86_400_000);
    await h.services.kb.publish(doc('Texto programado para la próxima semana, versión uno.', future), 't');
    await h.services.kb.publish(doc('Texto corregido antes de entrar en vigor, versión dos.', null), 't');
    await h.services.kb.retireMissing('none', new Set());
    await h.repos.kb.retire('policy.future.es', h.clock.now());
    const all = h.memory!.kb.docs.all().filter((d) => d.docId === 'policy.future.es');
    expect(all).toHaveLength(2);
    for (const d of all)
      if (d.validTo) expect(d.validTo.getTime()).toBeGreaterThanOrEqual(d.validFrom.getTime());
  });
});

describe('M7 RRF ordering and linter coverage', () => {
  it('M7: final order follows RRF fusion (full-text contributes), confidence only gates', async () => {
    const kb = kbWith(
      fixedStore([candidate('vec', 0.9, 0, 'alpha beta'), candidate('both', 0.85, 5, 'alpha beta gamma')]),
    );
    const r = await kb.search({ query: 'zzz' });
    expect(r.confirmed).toBe(true);
    expect(r.results.map((x) => x.citation.doc_id)).toEqual(['faq.both', 'faq.vec']);
  });

  it.each([
    'Aplicamos un 3% de margen',
    'a 2.5% commission applies',
    'Hay 10% descuento',
    '5 % recargo por FX',
  ])('M7: reversed percentage phrasing is flagged: %s', (t) =>
    expect(findPriceLikeContent(t).length).toBeGreaterThan(0),
  );

  it('M7: numeric money-like facts are flagged; booleans/non-money facts are not', () => {
    expect(findPriceLikeFacts({ buffer_bps: 250 })).toHaveLength(1);
    expect(findPriceLikeFacts({ commission_pct: 2.5 })).toHaveLength(1);
    expect(findPriceLikeFacts({ fx_rate: '6.96' })).toHaveLength(1);
    expect(
      findPriceLikeFacts({ refund_allowed: false, holder_must_be_adult: true, max_seats_documented: true }),
    ).toEqual([]);
  });

  it('M7: KB publish rejects money facts', async () => {
    const h = await createHarness({ seedKb: false });
    await expect(
      h.services.kb.publish(
        {
          docId: 'policy.x.es',
          kind: 'policy',
          title: 'X',
          locale: 'es',
          productType: null,
          policyKey: 'x',
          sourceRef: 't',
          validFrom: null,
          facts: { buffer_bps: 250 },
          content: 'Texto de política sin cifras de dinero.',
        },
        't',
      ),
    ).rejects.toThrow(/price-like/);
  });
});

describe('M8 provider limits cache accounts for charges issued in the window', () => {
  it('M8: second charge within the cache TTL is held when the cached remaining window is used up', async () => {
    const h = await createHarness();
    h.provider.limits = { perChargeMaxMinor: 100_000, windowRemainingMinor: 20_000, source: 'fixture' };
    const first = await quoteAndCharge(h);
    expect(first.charge.data.status).toBe('charge_issued');
    const second = await quoteAndCharge(h);
    expect(second.charge.data).toMatchObject({
      status: 'awaiting_human',
      reason: 'provider_window_limit_exceeded',
    });
    expect(h.provider.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- LOW
describe('LOW findings', () => {
  it('L1: negative or inconsistent settlement figures → unparseable, no ledger entry', async () => {
    const h = await createHarness();
    for (const [i, data] of [
      { dispersionId: 'dn', grossCents: -5, commissionCents: 0, netCents: -5, count: 1 },
      { dispersionId: 'dx', grossCents: 100, gross: '2.00', commissionCents: 0, netCents: 100, count: 1 },
    ].entries()) {
      await h.services.paymentEvents.ingest(
        kaiaWebhook({ eventId: `evt_l1_${i}`, type: 'settlement.confirmed', data, at: h.clock.now() }),
      );
    }
    await h.services.paymentEvents.processPending();
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
    expect(
      (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === 'settlement_event_unparseable'),
    ).toHaveLength(2);
  });

  it('L2: MX suffix matches on DNS label boundaries; existing tenant elsewhere → transfer refused, nothing created', async () => {
    const plugin = createWorkspacePlugin({
      dns: new StaticDnsResolver({
        'a.test': { ns: ['ns'], mx: ['mx.notsuite-provider.test'] },
        'b.test': { ns: ['ns'], mx: ['aspmx.suite-provider.test'] },
      }),
      wholesaler: new FakeWholesaler(),
      existingTenantMxSuffixes: ['suite-provider.test'],
    });
    expect((await plugin.checkEligibility({ domain: 'a.test' })).requiresHuman).toBeFalsy();
    expect(await plugin.checkEligibility({ domain: 'b.test' })).toMatchObject({
      eligible: false,
      reasons: ['transfer_not_available', 'existing_tenant_detected_transfer_required'],
    });

    const h = await createHarness();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    await verifyLeadContact(h, lead.data.lead_id, 'sales');
    const q = await h.call('sales', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts: { domain: 'existing-tenant.test' },
    });
    // Transfers are blocked (owner decision, 11 Dec 2026): refused, nothing created, nothing reserved.
    expect(q.ok).toBe(false);
    expect(q.error.code).toBe('transfer_not_available');
    expect(q.error.details.customer_message).toBe(
      'Ese dominio ya tiene Google Workspace con otro proveedor. Por ahora no hacemos transferencias desde el chat. Si quieres, una persona del equipo te ayuda a revisarlo.',
    );
    expect(q.error.details.reasons).toEqual([
      'transfer_not_available',
      'existing_tenant_detected_transfer_required',
    ]);
    expect(await h.repos.orders.listForLead(lead.data.lead_id)).toEqual([]);
    expect(await h.repos.boardTasks.listOpen()).toEqual([]);
  });

  it('L3: JWT with empty/oversized sub is rejected; rate limiter buckets are bounded', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), alg: 'ES256', kid: 'k1' };
    const auth = new JwtAuthenticator({
      issuer: 'iss',
      audience: 'aud',
      keySet: createLocalJWKSet({ keys: [jwk] }),
    });
    const sign = (sub: string) =>
      new SignJWT({ role: 'qa' })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer('iss')
        .setAudience('aud')
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
    expect(await auth.authenticate(`Bearer ${await sign('agent-qa-1')}`)).toEqual({
      agentId: 'agent-qa-1',
      role: 'qa',
    });
    expect(await auth.authenticate(`Bearer ${await sign('')}`)).toBeNull();
    expect(await auth.authenticate(`Bearer ${await sign('x'.repeat(200))}`)).toBeNull();

    const rl = new RateLimiter(5, new ManualClock(), 100);
    for (let i = 0; i < 500; i++) rl.take(`sub-${i}`);
    expect(rl.size()).toBeLessThanOrEqual(100);
  });

  it('L4: DATABASE_SSL accepts the same boolean forms as the app config', () => {
    expect(parseBoolEnv('1')).toBe(true);
    expect(parseBoolEnv('true')).toBe(true);
    expect(parseBoolEnv('0')).toBe(false);
    expect(parseBoolEnv(undefined)).toBe(false);
  });

  it('L5: connection-string credentials are redacted', () => {
    const s = redactString('connect failed postgres://app_user:s3cretPassw0rd@db.internal:5432/x');
    expect(s).not.toContain('s3cretPassw0rd');
    expect(s).toContain('postgres://[REDACTED_CREDENTIALS]@db.internal');
  });
});
