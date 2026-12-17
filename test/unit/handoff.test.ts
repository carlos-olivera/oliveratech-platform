import { describe, expect, it } from 'vitest';
import { generateHandoffToken, summarizeText } from '../../src/application/handoff-service.js';
import { AGENT_ROLES } from '../../src/domain/model.js';
import { handoffOpenBucket, hashHandoffToken, HANDOFF_TOKEN_RE } from '../../src/domain/web-agent.js';
import { ROLE_TOOLS } from '../../src/mcp/roles.js';
import { TOOLS_BY_NAME } from '../../src/mcp/tools.js';
import {
  createHarness,
  deliverWa,
  type Harness,
  RecordingAnalyticsSink,
  TEST_WA_CUSTOMER,
  waInbound,
} from '../helpers/harness.js';

const WA_QUEUE = ['list_pending_conversations', 'read_conversation', 'mark_conversation_handled'];
const GENERIC = { code: 'not_found', message: 'handoff link invalid or expired' };

/** A WhatsApp conversation with a text and a voice note; returns its lead and thread. */
async function waConversation(h: Harness, text = 'Hola, quiero cotizar correo para 3 personas') {
  await deliverWa(h, waInbound({ at: h.clock.now(), text }));
  h.clock.advanceMs(1000);
  await deliverWa(h, waInbound({ at: h.clock.now(), type: 'audio' }));
  const lead = await h.repos.leads.findByContact('whatsapp', `+${TEST_WA_CUSTOMER}`);
  const thread = (await h.repos.threads.listForLead(lead!.id)).find((t) => t.channel === 'whatsapp');
  return { leadId: lead!.id, threadId: thread!.id };
}

const tokenOf = (url: string) => new URL(url).searchParams.get('h') as string;

async function issue(
  h: Harness,
  threadId: string,
  reason = 'quote',
  role: 'attention' | 'sales' | 'support' = 'attention',
) {
  const r = await h.call(role, 'create_handoff_link', { thread_id: threadId, reason });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.data as { handoff_id: string; url: string; expires_at: string };
}

describe('handoff tokens (domain)', () => {
  it('32 random bytes as base64url (43 chars), unique, hashed with sha256 hex', () => {
    const a = generateHandoffToken();
    const b = generateHandoffToken();
    expect(a).toMatch(HANDOFF_TOKEN_RE);
    expect(a).not.toBe(b);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
    expect(hashHandoffToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashHandoffToken(a)).not.toContain(a);
  });

  it('buckets minutes between issue and open coarsely', () => {
    expect([0, 14.9, 15, 59, 60, 359, 360, 1439, 1440].map(handoffOpenBucket)).toEqual([
      'lt_15m',
      'lt_15m',
      '15m_1h',
      '15m_1h',
      '1h_6h',
      '1h_6h',
      '6h_24h',
      '6h_24h',
      'gt_24h',
    ]);
  });

  it('summary text drops earlier handoff links, redacts contact data and is capped at 300 chars', () => {
    const t = summarizeText(
      `mira https://www.example.com/?h=${'A'.repeat(43)} y escríbeme a cliente@example.com o al +00 000 0000 000`,
    );
    expect(t).toContain('[enlace]');
    expect(t).not.toContain('AAAA');
    expect(t).not.toContain('cliente@example.com');
    expect(t).toContain('[REDACTED_EMAIL]');
    expect(summarizeText('x'.repeat(500))).toHaveLength(300);
  });
});

describe('create_handoff_link', () => {
  it('issues a 24 h single-use link for a WhatsApp thread; only the token hash is stored', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, threadId } = await waConversation(h);
    const r = await issue(h, threadId);
    expect(r.handoff_id).toMatch(/^hof_/);
    expect(r.url).toMatch(/^https:\/\/www\.example\.com\/\?h=[A-Za-z0-9_-]{43}$/);
    expect(r.expires_at).toBe(new Date(h.clock.now().getTime() + 24 * 3_600_000).toISOString());
    const token = tokenOf(r.url);
    const stored = await h.repos.handoffs.get(r.handoff_id);
    expect(stored).toMatchObject({ leadId, threadId, reason: 'quote', tokenHash: hashHandoffToken(token) });
    // The token is nowhere: not in storage, audit, or logs.
    const dump = JSON.stringify(h.memory?.snapshot());
    expect(dump).toContain(r.handoff_id);
    expect(dump).not.toContain(token);
    expect(h.logLines.join('\n')).not.toContain(token);
  });

  it('uses PUBLIC_WEB_BASE_URL and HANDOFF_TTL_HOURS', async () => {
    const h = await createHarness({
      whatsapp: true,
      web: { publicWebBaseUrl: 'https://preview.example.test', handoffTtlHours: 2 },
    });
    const { threadId } = await waConversation(h);
    const r = await issue(h, threadId);
    expect(r.url.startsWith('https://preview.example.test/?h=')).toBe(true);
    expect(r.expires_at).toBe(new Date(h.clock.now().getTime() + 2 * 3_600_000).toISOString());
  });

  it('only for existing WhatsApp threads', async () => {
    const h = await createHarness({ whatsapp: true });
    const lead = await h.call('attention', 'upsert_lead', { channel: 'web_chat' });
    const note = await h.call('attention', 'log_interaction', {
      lead_id: lead.data.lead_id,
      channel: 'web_chat',
      direction: 'internal_note',
      summary: 'nota',
    });
    for (const thread_id of [note.data.thread_id, 'thr_missing']) {
      const r = await h.call('attention', 'create_handoff_link', { thread_id, reason: 'quote' });
      expect(r.error.code).toBe('not_found');
    }
    expect(
      (await h.call('attention', 'create_handoff_link', { thread_id: 'thr_x1', reason: 'gift' })).error.code,
    ).toBe('invalid_input');
  });

  it('a new link revokes the earlier unused one; at most 5 per thread per rolling 24 h', async () => {
    const h = await createHarness({ whatsapp: true });
    const { threadId } = await waConversation(h);
    const first = await issue(h, threadId);
    const second = await issue(h, threadId, 'voice_note', 'sales');
    expect((await h.repos.handoffs.get(first.handoff_id))?.revokedAt).not.toBeNull();
    expect((await h.call('web_attention', 'resume_handoff', { token: tokenOf(first.url) })).error).toEqual(
      GENERIC,
    );
    expect((await h.call('web_attention', 'resume_handoff', { token: tokenOf(second.url) })).ok).toBe(true);
    await issue(h, threadId, 'other', 'support');
    await issue(h, threadId);
    await issue(h, threadId);
    const sixth = await h.call('attention', 'create_handoff_link', { thread_id: threadId, reason: 'quote' });
    expect(sixth.error.code).toBe('rate_limited');
    h.clock.advanceHours(24);
    expect(
      (await h.call('attention', 'create_handoff_link', { thread_id: threadId, reason: 'quote' })).ok,
    ).toBe(true);
  });
});

describe('resume_handoff', () => {
  it('consumes once and returns lead context with a redacted thread summary, cases and order ids', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, threadId } = await waConversation(
      h,
      'Hola, mi correo es cliente@example.com, cotiza 3 cuentas',
    );
    await h.call('attention', 'send_message', {
      lead_id: leadId,
      thread_id: threadId,
      kind: 'reply',
      body: 'Claro, te ayudo por la web.',
    });
    const kase = await h.call('attention', 'open_case', {
      lead_id: leadId,
      category: 'technical',
      summary: 'acceso',
    });
    const link = await issue(h, threadId, 'voice_note');
    h.clock.advanceMs(20 * 60_000);
    const r = await h.call('web_attention', 'resume_handoff', { token: tokenOf(link.url) });
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({
      status: 'ok',
      lead_id: leadId,
      display_name: null,
      locale: 'es',
      source_channel: 'whatsapp',
      handoff_reason: 'voice_note',
      expires_at: link.expires_at,
    });
    expect(r.data.summary.open_cases).toEqual([
      { case_id: kase.data.case_id, category: 'technical', status: 'open' },
    ]);
    expect(r.data.summary.order_ids).toEqual([]);
    const msgs = r.data.summary.messages as Array<{ direction: string; text: string; at: string }>;
    expect(msgs.map((m) => [m.direction, m.text])).toEqual([
      ['inbound', 'Hola, mi correo es [REDACTED_EMAIL], cotiza 3 cuentas'],
      ['inbound', '[audio]'],
      // The automatic notice for the voice note, then the agent's reply.
      ['outbound', 'Por ahora solo leemos texto; para hablar por voz usa el chat de la web.'],
      ['outbound', 'Claro, te ayudo por la web.'],
    ]);
    expect(JSON.stringify(r.data)).not.toContain(TEST_WA_CUSTOMER);

    // Single use: the same token again → the generic error.
    expect((await h.call('web_attention', 'resume_handoff', { token: tokenOf(link.url) })).error).toEqual(
      GENERIC,
    );
  });

  it('keeps at most the last 10 messages, each ≤ 300 chars', async () => {
    const h = await createHarness({ whatsapp: true });
    for (let i = 0; i < 12; i++) {
      await deliverWa(h, waInbound({ at: h.clock.now(), text: `mensaje ${i} ${'x'.repeat(400)}` }));
      h.clock.advanceMs(1000);
    }
    const lead = await h.repos.leads.findByContact('whatsapp', `+${TEST_WA_CUSTOMER}`);
    const thread = (await h.repos.threads.listForLead(lead!.id))[0]!;
    const r = await h.call('attention', 'resume_handoff', {
      token: tokenOf((await issue(h, thread.id)).url),
    });
    const msgs = r.data.summary.messages as Array<{ text: string }>;
    expect(msgs).toHaveLength(10);
    expect(msgs[0]!.text.startsWith('mensaje 2 ')).toBe(true);
    expect(msgs.every((m) => m.text.length <= 300)).toBe(true);
  });

  it('expired, used, revoked, unknown and malformed tokens are indistinguishable', async () => {
    const h = await createHarness({ whatsapp: true });
    const { threadId } = await waConversation(h);
    const expired = await issue(h, threadId);
    h.clock.advanceHours(24);
    const errors = [
      (await h.call('web_attention', 'resume_handoff', { token: tokenOf(expired.url) })).error,
      (await h.call('web_attention', 'resume_handoff', { token: generateHandoffToken() })).error,
    ];
    const revoked = await issue(h, threadId);
    const used = await issue(h, threadId); // revokes `revoked`
    await h.call('web_attention', 'resume_handoff', { token: tokenOf(used.url) });
    errors.push((await h.call('web_attention', 'resume_handoff', { token: tokenOf(revoked.url) })).error);
    errors.push((await h.call('web_attention', 'resume_handoff', { token: tokenOf(used.url) })).error);
    for (const e of errors) expect(e).toEqual(GENERIC);
    // Malformed tokens get the same generic error (and never reach the store); only absurd sizes are
    // rejected by the input schema.
    expect((await h.call('web_attention', 'resume_handoff', { token: 'short' })).error).toEqual(GENERIC);
    expect((await h.call('web_attention', 'resume_handoff', { token: `${'a'.repeat(42)}!` })).error).toEqual(
      GENERIC,
    );
    expect((await h.call('web_attention', 'resume_handoff', { token: 'a'.repeat(201) })).error.code).toBe(
      'invalid_input',
    );
  });

  it('rate limits failed attempts per agent (token guessing); other agents are unaffected', async () => {
    const h = await createHarness({ whatsapp: true, web: { resumeFailuresPerMinute: 3 } });
    const { threadId } = await waConversation(h);
    for (let i = 0; i < 3; i++)
      expect(
        (await h.call('web_attention', 'resume_handoff', { token: generateHandoffToken() })).error,
      ).toEqual(GENERIC);
    const good = await issue(h, threadId);
    const blocked = await h.call('web_attention', 'resume_handoff', { token: tokenOf(good.url) });
    expect(blocked.error.code).toBe('rate_limited');
    // Blocked attempts do not consume the link; another identity can still redeem it.
    const other = await h.executor.execute(
      { agentId: 'agent-web-2', role: 'web_attention' },
      'resume_handoff',
      { token: tokenOf(good.url) },
      'cid-x',
    );
    expect(other.ok).toBe(true);
    h.clock.advanceMs(60_000);
    expect(
      (await h.call('web_attention', 'resume_handoff', { token: generateHandoffToken() })).error,
    ).toEqual(GENERIC);
  });

  it('failures are counted per web conversation: one visitor cannot block the shared web identity', async () => {
    const h = await createHarness({ whatsapp: true, web: { resumeFailuresPerMinute: 2 } });
    const { threadId } = await waConversation(h);
    const web = { agentId: 'agent-web', role: 'web_attention' as const };
    const attempt = (token: string, cid: string) =>
      h.executor.execute(web, 'resume_handoff', { token }, `${cid}:1`, cid);
    for (let i = 0; i < 2; i++) await attempt(generateHandoffToken(), 'conv_fixture_abuser1');
    expect((await attempt(generateHandoffToken(), 'conv_fixture_abuser1')) as unknown).toMatchObject({
      ok: false,
      error: { code: 'rate_limited' },
    });
    const good = await issue(h, threadId);
    expect((await attempt(tokenOf(good.url), 'conv_fixture_honest1')).ok).toBe(true);
    // The per-agent brake (×30) still bounds guessing spread over many conversations.
    for (let i = 0; i < 60; i++)
      await attempt(generateHandoffToken(), `conv_fixture_spread${String(i).padStart(3, '0')}`);
    expect((await attempt(generateHandoffToken(), 'conv_fixture_fresh01')) as unknown).toMatchObject({
      error: { code: 'rate_limited' },
    });
  });

  it('records web conversation → lead links from the client X-Correlation-Id (web roles only)', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, threadId } = await waConversation(h);
    const link = await issue(h, threadId);
    const web = { agentId: 'agent-web', role: 'web_attention' as const };
    await h.executor.execute(
      web,
      'resume_handoff',
      { token: tokenOf(link.url) },
      'conv_A:1',
      'conv_fixture_A01',
    );
    expect(await h.repos.webConversations.getLink('conv_fixture_A01')).toMatchObject({
      leadId,
      handoffId: link.handoff_id,
    });

    // upsert_lead / log_interaction link too (idempotent: first link wins unless a handoff arrives).
    const lead2 = await h.executor.execute(
      web,
      'upsert_lead',
      { channel: 'web_voice' },
      'c:1',
      'conv_fixture_B01',
    );
    const leadB = (lead2 as { data: { lead_id: string } }).data.lead_id;
    await h.executor.execute(
      web,
      'log_interaction',
      { lead_id: leadId, channel: 'web_voice', direction: 'internal_note', summary: 'n' },
      'c:2',
      'conv_fixture_B01',
    );
    expect((await h.repos.webConversations.getLink('conv_fixture_B01'))?.leadId).toBe(leadB);

    // Other roles, or no client correlation id: nothing recorded.
    await h.executor.execute(
      { agentId: 'agent-sales', role: 'sales' },
      'upsert_lead',
      { channel: 'web_chat' },
      'c:3',
      'conv_fixture_C01',
    );
    expect(await h.repos.webConversations.getLink('conv_fixture_C01')).toBeNull();
    await h.executor.execute(web, 'upsert_lead', { channel: 'web_chat' }, 'conv_fixture_D01:1');
    expect(await h.repos.webConversations.getLink('conv_fixture_D01')).toBeNull();
  });

  it('erasure deletes handoff links and conversation links of the subject', async () => {
    const h = await createHarness({ whatsapp: true });
    const { leadId, threadId } = await waConversation(h);
    const link = await issue(h, threadId);
    await h.executor.execute(
      { agentId: 'w', role: 'web_attention' },
      'resume_handoff',
      { token: tokenOf(link.url) },
      'x:1',
      'conv_fixture_E01',
    );
    const exported = await h.services.privacy.exportSubject(leadId);
    expect(exported.handoffLinks).toHaveLength(1);
    expect(JSON.stringify(exported.handoffLinks)).not.toContain('tokenHash');
    await h.services.privacy.eraseSubject(leadId);
    expect(await h.repos.handoffs.listForLead(leadId)).toEqual([]);
    expect(await h.repos.webConversations.getLink('conv_fixture_E01')).toBeNull();
  });
});

describe('handoff analytics', () => {
  it('emits handoff_link_sent / handoff_link_opened (allow-listed, pseudonymous, no token)', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ whatsapp: true, analyticsSink: sink });
    const { leadId, threadId } = await waConversation(h);
    const link = await issue(h, threadId, 'purchase');
    h.clock.advanceMs(90 * 60_000);
    await h.call('web_attention', 'resume_handoff', { token: tokenOf(link.url) });
    const evs = sink.events.filter((e) => e.event.startsWith('handoff_'));
    expect(evs.map((e) => [e.event, e.properties])).toEqual([
      ['handoff_link_sent', { reason: 'purchase', source_channel: 'whatsapp' }],
      ['handoff_link_opened', { reason: 'purchase', minutes_since_sent: '1h_6h' }],
    ]);
    for (const e of evs) {
      expect(e.distinctId).toMatch(/^u_[0-9a-f]{24}$/);
      expect(JSON.stringify(e)).not.toContain(leadId);
      expect(JSON.stringify(e)).not.toContain(tokenOf(link.url));
    }
  });
});

describe('role web_attention (deny by default)', () => {
  const holders = (tool: string) => AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes(tool));

  it('= attention minus the WhatsApp work queue and link issuing, plus resume_handoff and the quote/QR money path', () => {
    const expected = [
      ...ROLE_TOOLS.attention.filter((t) => !WA_QUEUE.includes(t) && t !== 'create_handoff_link'),
      'create_quote',
      'get_quote',
      'accept_quote_terms',
      // Wholesaler balance gate: records the customer's acceptance of the pending-balance notice before the QR.
      'accept_activation_notice',
      // One-time discount codes, asked right before the QR (16 Dec 2026).
      'apply_discount_code',
      'remove_discount_code',
      // Records a «no» to «¿Tienes un código de descuento?» (17 Dec 2026): issue_charge refuses until it is settled.
      'decline_discount_code',
      'issue_charge',
      'confirm_provisioning_data',
      // «ya pagué» from a new chat (coarse status only) and its one-time code (attention has them too).
      'find_my_order',
      'send_order_lookup_code',
      // Customer-scoped account tools (only work in a conversation opened from "Mi cuenta").
      'get_customer_account',
      'list_subscriptions',
      'request_renewal_quote',
      'request_account_change',
    ];
    expect([...ROLE_TOOLS.web_attention].sort()).toEqual([...new Set(expected)].sort());
    expect(ROLE_TOOLS.web_attention).toContain('resume_handoff');
    for (const t of [
      'send_message',
      'search_knowledge',
      'get_prices',
      'open_case',
      'record_conversation_outcome',
      'create_quote',
      'get_quote',
      'accept_quote_terms',
      'issue_charge',
      'confirm_provisioning_data',
    ])
      expect(ROLE_TOOLS.web_attention).toContain(t);
    expect(holders('create_handoff_link')).toEqual(['attention', 'sales', 'support']);
    expect(holders('resume_handoff')).toEqual(['attention', 'web_attention']);
    expect(holders('create_quote').sort()).toEqual(['sales', 'web_attention'].sort());
    expect(holders('issue_charge').sort()).toEqual(['sales', 'web_attention'].sort());
    expect(holders('find_my_order').sort()).toEqual(['attention', 'web_attention']);
    expect(holders('send_order_lookup_code').sort()).toEqual(['attention', 'web_attention']);
    expect(holders('set_contact_details').sort()).toEqual(['attention', 'sales', 'web_attention'].sort());
    expect(holders('accept_quote_terms').sort()).toEqual(['sales', 'web_attention'].sort());
    expect(holders('confirm_provisioning_data').sort()).toEqual(['sales', 'support', 'web_attention'].sort());
    expect(TOOLS_BY_NAME.get('create_handoff_link')?.capabilities).toEqual(['handoff:create']);
    expect(TOOLS_BY_NAME.get('resume_handoff')?.capabilities).toEqual(['handoff:resume']);
  });

  it('cannot list, read or mark WhatsApp conversations, nor issue links', async () => {
    const h = await createHarness({ whatsapp: true });
    const { threadId } = await waConversation(h);
    for (const [tool, args] of [
      ['list_pending_conversations', {}],
      ['read_conversation', { thread_id: threadId }],
      ['mark_conversation_handled', { work_item_id: 'wki_000001' }],
      ['create_handoff_link', { thread_id: threadId, reason: 'quote' }],
    ] as const) {
      expect((await h.call('web_attention', tool, args)).error.code).toBe('forbidden');
    }
    for (const role of AGENT_ROLES.filter((r) => r !== 'attention' && r !== 'web_attention'))
      expect((await h.call(role, 'resume_handoff', { token: generateHandoffToken() })).error.code).toBe(
        'forbidden',
      );
    expect(
      (await h.call('web_attention', 'create_handoff_link', { thread_id: threadId, reason: 'quote' })).error
        .code,
    ).toBe('forbidden');
  });
});
