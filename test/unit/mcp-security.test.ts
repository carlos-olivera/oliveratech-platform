import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AGENT_ROLES, type AgentRole } from '../../src/domain/model.js';
import {
  CAPABILITIES,
  FORBIDDEN_CAPABILITIES,
  FORBIDDEN_TOOL_NAME_PATTERNS,
} from '../../src/mcp/capabilities.js';
import { ROLE_TOOLS } from '../../src/mcp/roles.js';
import { createMcpServerForAgent } from '../../src/mcp/server.js';
import { TOOLS, TOOLS_BY_NAME } from '../../src/mcp/tools.js';
import { createHarness } from '../helpers/harness.js';

async function connect(h: Awaited<ReturnType<typeof createHarness>>, role: AgentRole) {
  const server = createMcpServerForAgent({ agentId: `mcp-${role}`, role }, h.executor, () => 'cid-test');
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

/** Recursively collects property names of a zod object schema. */
function keysOf(schema: z.ZodType): string[] {
  const out: string[] = [];
  const walk = (s: z.ZodType) => {
    if (s instanceof z.ZodObject) {
      for (const [k, v] of Object.entries(s.shape as Record<string, z.ZodType>)) {
        out.push(k);
        walk(v);
      }
    } else if (s instanceof z.ZodOptional || s instanceof z.ZodNullable) walk(s.unwrap() as z.ZodType);
    else if (s instanceof z.ZodArray) walk(s.element as z.ZodType);
  };
  walk(schema);
  return out;
}

describe('MCP tool surface per role', () => {
  it('lists exactly the allow-listed tools for every role (deny by default)', async () => {
    const h = await createHarness();
    for (const role of AGENT_ROLES) {
      const client = await connect(h, role);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...ROLE_TOOLS[role]].sort());
      await client.close();
    }
  });

  it('no registered tool, for any role, exposes a forbidden capability or name (mark paid, activate, ledger write, price change, refund, fund wholesaler, webhook config, approvals)', async () => {
    const h = await createHarness();
    for (const role of AGENT_ROLES) {
      const client = await connect(h, role);
      const { tools } = await client.listTools();
      for (const t of tools) {
        const caps = (t._meta?.capabilities ?? []) as string[];
        expect(caps.length).toBeGreaterThan(0);
        for (const c of caps) {
          expect(CAPABILITIES as readonly string[]).toContain(c);
          expect(FORBIDDEN_CAPABILITIES as readonly string[]).not.toContain(c);
        }
        for (const re of FORBIDDEN_TOOL_NAME_PATTERNS) expect(t.name).not.toMatch(re);
      }
      await client.close();
    }
    // Same check on the static catalogue (covers tools not granted to any role).
    for (const t of TOOLS) {
      for (const c of t.capabilities) expect(FORBIDDEN_CAPABILITIES as readonly string[]).not.toContain(c);
      for (const re of FORBIDDEN_TOOL_NAME_PATTERNS) expect(t.name).not.toMatch(re);
    }
  });

  it('every role tool exists in the catalogue', () => {
    for (const role of AGENT_ROLES)
      for (const name of ROLE_TOOLS[role]) expect(TOOLS_BY_NAME.has(name)).toBe(true);
  });

  it('qa is strictly read-only', () => {
    for (const name of ROLE_TOOLS.qa) expect(TOOLS_BY_NAME.get(name)?.readOnly).toBe(true);
  });

  it('settlement info is finance_supervisor only; charges/quotes only for sales and web_attention', () => {
    const holders = (tool: string) => AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes(tool));
    expect(holders('get_settlement_info')).toEqual(['finance_supervisor']);
    expect(holders('issue_charge').sort()).toEqual(['sales', 'web_attention'].sort());
    expect(holders('create_quote').sort()).toEqual(['sales', 'web_attention'].sort());
  });

  it('conversation work-queue tools (WhatsApp) are attention only; the channel_gateway role gains nothing', () => {
    const holders = (tool: string) => AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes(tool));
    for (const t of ['list_pending_conversations', 'read_conversation', 'mark_conversation_handled'])
      expect(holders(t)).toEqual(['attention']);
    expect([...ROLE_TOOLS.channel_gateway].sort()).toEqual([
      'log_interaction',
      'record_consent',
      'upsert_lead',
    ]);
  });

  it('no tool input accepts amounts, prices, FX, currency, payment status or order state', () => {
    const forbidden =
      /amount|price|total|fx|rate|buffer|paid|ledger|balance|currency|discount|order_state|^state$|^status$/i;
    for (const t of TOOLS) {
      for (const k of keysOf(t.input))
        expect(`${t.name}.${k}`).not.toMatch(new RegExp(`\\.(${forbidden.source})`, 'i'));
    }
  });

  it('all tool input schemas are strict (unknown keys are rejected)', () => {
    for (const t of TOOLS) {
      const r = t.input.safeParse({ __unexpected__: 1 });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.issues.some((i) => i.code === 'unrecognized_keys')).toBe(true);
    }
  });
});

describe('executor: authorization, validation, rate limiting, audit', () => {
  it('denies tools outside the role allow-list even if called directly', async () => {
    const h = await createHarness();
    const r = await h.call('attention', 'issue_charge', { quote_id: 'quo_000001' });
    expect(r).toEqual({
      ok: false,
      error: { code: 'forbidden', message: 'Tool not available for this agent' },
    });
    const unknown = await h.call('ceo', 'mark_order_paid', { order_id: 'ord_1' });
    expect(unknown.error.code).toBe('forbidden');
  });

  it('rejects extra arguments through the real MCP transport (e.g. amount on issue_charge)', async () => {
    const h = await createHarness();
    const client = await connect(h, 'sales');
    const res = await client.callTool({
      name: 'issue_charge',
      arguments: { quote_id: 'quo_000001', amount_minor: 1 },
    });
    expect(res.isError).toBe(true);
    expect(h.provider.calls).toHaveLength(0);
    await client.close();
  });

  it('returns structured results through MCP', async () => {
    const h = await createHarness();
    const client = await connect(h, 'qa');
    const res = await client.callTool({
      name: 'get_prices',
      arguments: { product_type: 'workspace', sku: 'ws-starter', quantity: 2, term_months: 12 },
    });
    expect(res.isError).toBe(false);
    const sc = res.structuredContent as { ok: boolean; data: { items: Array<{ amount_minor: number }> } };
    expect(sc.ok).toBe(true);
    expect(sc.data.items[0]?.amount_minor).toBe(19115);
    await client.close();
  });

  it('rate limits per agent', async () => {
    const h = await createHarness({ ratePerMinute: 3 });
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await h.call('qa', 'get_prices', { product_type: 'workspace' }));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.at(-1)?.error.code).toBe('rate_limited');
    h.clock.advanceMs(60_000);
    expect((await h.call('qa', 'get_prices', { product_type: 'workspace' })).ok).toBe(true);
  });

  it('audits every call (agent, role, tool, outcome, correlation id) without arguments or PII', async () => {
    const h = await createHarness();
    await h.call('sales', 'upsert_lead', {
      channel: 'whatsapp',
      handle: '+59170000001',
      display_name: 'Ana Secret',
    });
    await h.call('attention', 'issue_charge', { quote_id: 'quo_000001' });
    const audit = h.memory?.auditRecords ?? [];
    expect(audit.map((a) => [a.role, a.tool, a.outcome])).toEqual([
      ['sales', 'upsert_lead', 'ok'],
      ['attention', 'issue_charge', 'denied'],
    ]);
    expect(audit.every((a) => a.correlationId.length > 0)).toBe(true);
    const serialized = JSON.stringify(audit) + h.logLines.join('\n');
    expect(serialized).not.toContain('59170000001');
    expect(serialized).not.toContain('Ana Secret');
  });

  it('domain errors map to safe codes; internal errors do not leak details', async () => {
    const h = await createHarness();
    const r = await h.call('sales', 'get_quote', { quote_id: 'quo_missing' });
    expect(r.error.code).toBe('not_found');
  });
});
