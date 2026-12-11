import { createHash } from 'node:crypto';

/**
 * ElevenLabs SANDBOX copy of the live web agent (T3). The live agent is only ever READ; every write goes to
 * resources whose name starts with `ot-e2e-` (agents AND MCP server entries) — anything else is refused
 * before a request is made. The operator's key stays in the operator's shell (never in a container).
 *
 * Endpoint paths follow the public ElevenLabs Conversational AI API; check them against the current API
 * reference before the first real run (docs/testing/e2e-runbook.md). simulate-conversation is NOT used
 * (deprecated, removal announced for 31 Oct 2026).
 */
export const SANDBOX_PREFIX = 'ot-e2e-';
export const EL_API = process.env.ELEVENLABS_API_BASE ?? 'https://api.elevenlabs.io';

export class SandboxNameError extends Error {}

export function assertSandboxName(kind: 'agent' | 'mcp server', name: string | undefined | null): string {
  if (!name || !name.startsWith(SANDBOX_PREFIX))
    throw new SandboxNameError(
      `refusing to modify ${kind} "${name ?? ''}": only names starting with ${SANDBOX_PREFIX} may be written`,
    );
  return name;
}

export interface LiveAgentSnapshot {
  prompt: string;
  llm: string;
  temperature: number;
  firstMessage: string;
  language: string;
}

export interface SandboxPlan {
  agentName: string;
  mcpServerName: string;
  mcpUrl: string;
  /** Mirrors the live MCP entry: Authorization (secret ref) + X-Correlation-Id = {{system__conversation_id}}. */
  mcpHeaders: Record<string, string>;
  approvalPolicy: 'auto_approve_all';
  responseTimeoutSecs: number;
  livePromptSha256: string | null;
  dynamicVariables: string[];
}

export function promptHash(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex');
}

export function buildPlan(o: { runId: string; mcpUrl: string; live: LiveAgentSnapshot | null }): SandboxPlan {
  return {
    agentName: assertSandboxName('agent', `${SANDBOX_PREFIX}web-${o.runId}`),
    mcpServerName: assertSandboxName('mcp server', `${SANDBOX_PREFIX}mcp-${o.runId}`),
    mcpUrl: o.mcpUrl,
    mcpHeaders: {
      Authorization: 'secret:<ot-e2e-web-token>',
      'X-Correlation-Id': '{{system__conversation_id}}',
    },
    approvalPolicy: 'auto_approve_all',
    responseTimeoutSecs: 20,
    livePromptSha256: o.live ? promptHash(o.live.prompt) : null,
    dynamicVariables: ['ot_mode', 'ot_sid', 'handoff_token'],
  };
}

/** Thin client; every mutating call re-checks the sandbox name of its target. */
export class ElevenLabsSandbox {
  constructor(
    private readonly apiKey: string,
    private readonly liveAgentId: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.fetchImpl(`${EL_API}${path}`, {
      method,
      headers: { 'xi-api-key': this.apiKey, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`ElevenLabs ${method} ${path.split('?')[0]} → ${res.status}`);
    return res.status === 204 ? null : res.json();
  }

  /** Read-only snapshot of the live agent (prompt, model, temperature, first message, language). */
  async readLive(): Promise<LiveAgentSnapshot> {
    const a = await this.call('GET', `/v1/convai/agents/${encodeURIComponent(this.liveAgentId)}`);
    const agent = a?.conversation_config?.agent ?? {};
    return {
      prompt: agent.prompt?.prompt ?? '',
      llm: agent.prompt?.llm ?? '',
      temperature: agent.prompt?.temperature ?? 0,
      firstMessage: agent.first_message ?? '',
      language: agent.language ?? 'es',
    };
  }

  /** Credits left (pre-run check and hard cap: the run aborts below the threshold). */
  async creditsLeft(): Promise<number> {
    const s = await this.call('GET', '/v1/user/subscription');
    return Number(s?.character_limit ?? 0) - Number(s?.character_count ?? 0);
  }

  async listSandboxAgents(): Promise<Array<{ agent_id: string; name: string }>> {
    const r = await this.call('GET', `/v1/convai/agents?search=${encodeURIComponent(SANDBOX_PREFIX)}`);
    return ((r?.agents ?? []) as Array<{ agent_id: string; name: string }>).filter((a) =>
      a.name?.startsWith(SANDBOX_PREFIX),
    );
  }

  async createMcpServer(plan: SandboxPlan, webToken: string): Promise<string> {
    assertSandboxName('mcp server', plan.mcpServerName);
    const r = await this.call('POST', '/v1/convai/mcp-servers', {
      config: {
        name: plan.mcpServerName,
        url: plan.mcpUrl,
        transport: 'STREAMABLE_HTTP',
        approval_policy: plan.approvalPolicy,
        request_headers: {
          Authorization: `Bearer ${webToken}`,
          'X-Correlation-Id': plan.mcpHeaders['X-Correlation-Id'],
        },
        response_timeout_secs: plan.responseTimeoutSecs,
      },
    });
    return r.id as string;
  }

  async createAgent(plan: SandboxPlan, live: LiveAgentSnapshot, mcpServerId: string): Promise<string> {
    assertSandboxName('agent', plan.agentName);
    const r = await this.call('POST', '/v1/convai/agents/create', {
      name: plan.agentName,
      conversation_config: {
        agent: {
          first_message: live.firstMessage,
          language: live.language,
          prompt: {
            prompt: live.prompt,
            llm: live.llm,
            temperature: live.temperature,
            mcp_server_ids: [mcpServerId],
          },
        },
        conversation: { text_only: true },
      },
    });
    return r.agent_id as string;
  }

  async listSandboxMcpServers(): Promise<Array<{ id: string; name: string }>> {
    const r = await this.call('GET', '/v1/convai/mcp-servers');
    return ((r?.mcp_servers ?? []) as Array<{ id: string; config?: { name?: string } }>)
      .map((m) => ({ id: m.id, name: m.config?.name ?? '' }))
      .filter((m) => m.name.startsWith(SANDBOX_PREFIX));
  }

  /** Deletes only after reading the REMOTE name back (a caller-supplied name is never trusted). */
  async deleteAgent(agentId: string) {
    if (agentId === this.liveAgentId) throw new SandboxNameError('refusing to delete the live agent');
    const remote = await this.call('GET', `/v1/convai/agents/${encodeURIComponent(agentId)}`);
    assertSandboxName('agent', remote?.name);
    await this.call('DELETE', `/v1/convai/agents/${encodeURIComponent(agentId)}`);
  }

  async deleteMcpServer(id: string) {
    const remote = await this.call('GET', `/v1/convai/mcp-servers/${encodeURIComponent(id)}`);
    assertSandboxName('mcp server', remote?.config?.name ?? remote?.name);
    await this.call('DELETE', `/v1/convai/mcp-servers/${encodeURIComponent(id)}`);
  }

  async signedUrl(agentId: string): Promise<string> {
    const r = await this.call(
      'GET',
      `/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`,
    );
    return r.signed_url as string;
  }
}
