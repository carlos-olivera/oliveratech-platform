import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { Checks } from './framework.js';

/** Loosely typed JSON (tool results, provider payloads): scenarios inspect them like tests do. */
export type Json = any;

export interface ToolResult {
  ok: boolean;
  data: Json;
  error: { code: string; message: string; details?: Json } | null;
  httpStatus: number;
  ms: number;
}

export interface LedgerEntry {
  seq: number;
  ts: string;
  scenario: string | null;
  host: string;
  method: string;
  path: string;
  route: string;
  status: number;
  keys: Record<string, string>;
  reqOk: boolean;
  issues?: string[];
  unknown?: boolean;
  viaTunnel?: boolean;
  fault?: string;
  body?: Json;
  note?: Record<string, unknown>;
}

export const API = 'https://api.sandbox.test';
const CONTROL = 'https://control.sandbox.test';
const OPS = 'http://ops.sandbox.test:8090';
export const ROLE_TOKENS = {
  attention: 'OT_MCP_TOKEN_ATTENTION',
  sales: 'OT_MCP_TOKEN_SALES',
  support: 'OT_MCP_TOKEN_SUPPORT',
  marketing: 'OT_MCP_TOKEN_MARKETING',
  finance_supervisor: 'OT_MCP_TOKEN_FINANCE_SUPERVISOR',
  ceo: 'OT_MCP_TOKEN_CEO',
  qa: 'OT_MCP_TOKEN_QA',
} as const;
export type Role = keyof typeof ROLE_TOKENS | 'web';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`runner: missing ${k}`);
  return v;
};

/** Shared by every scenario of a run: DB pools, per-token call pacing, mutation log. */
export class RunState {
  readonly read = new pg.Pool({ connectionString: env('E2E_DB_READ_URL'), max: 4 });
  readonly admin = new pg.Pool({ connectionString: env('E2E_DB_ADMIN_URL'), max: 1 });
  readonly mutations: Array<{ scenario: string; sql: string; reason: string; rows: number; at: string }> = [];
  private readonly calls = new Map<string, number[]>();
  readonly runSuffix: string;
  constructor(
    readonly runId: string,
    readonly phase: string,
  ) {
    this.runSuffix = `${phase === 'default' ? 'd' : 'v'}${randomBytes(2).toString('hex')}`;
  }

  /** Keeps each MCP token under the platform's per-agent rate limit (production value, not raised). */
  async pace(token: string, perMinute = 50) {
    for (;;) {
      const now = Date.now();
      const recent = (this.calls.get(token) ?? []).filter((t) => now - t < 60_000);
      this.calls.set(token, recent);
      if (recent.length < perMinute) {
        recent.push(now);
        return;
      }
      await new Promise((r) => setTimeout(r, 60_000 - (now - (recent[0] as number)) + 50));
    }
  }

  async close() {
    await this.read.end();
    await this.admin.end();
  }
}

let rpcId = 0;

export class TestCtx extends Checks {
  readonly webToken: string;
  startSeq = 0;
  constructor(
    readonly run: RunState,
    readonly scenarioId: string,
    lane: number,
  ) {
    super();
    this.webToken = env(`OT_MCP_TOKEN_WEB_${(lane % 8) + 1}`);
  }

  get phase() {
    return this.run.phase;
  }
  secret(k: string) {
    return env(k);
  }

  /** Customer domain of this scenario (DNS simulator conventions: `nodns-`, `xfer-` prefixes). */
  domain(label?: string): string {
    const base = (label ?? this.scenarioId).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    return `${base}-${this.run.runSuffix}.ejemplo-e2e.test`;
  }
  /** An ElevenLabs-like conversation id (also the X-Correlation-Id the live MCP entry sends). */
  conversationId(): string {
    return `conv_${randomBytes(12).toString('hex')}`;
  }
  /** Per-scenario customer e-mail (a shared address would merge leads across scenarios). */
  email(local: string, domain = 'example.com') {
    return `${local}.${this.scenarioId.toLowerCase()}.${this.run.runSuffix}@${domain}`;
  }

  async mcp(
    role: Role,
    tool: string,
    args: Record<string, unknown>,
    opts: { cid?: string; token?: string } = {},
  ): Promise<ToolResult> {
    const token = opts.token ?? (role === 'web' ? this.webToken : env(ROLE_TOKENS[role]));
    await this.run.pace(token);
    const t0 = Date.now();
    const res = await fetch(`${API}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        ...(opts.cid ? { 'x-correlation-id': opts.cid } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++rpcId,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const ms = Date.now() - t0;
    const body = (await res.json().catch(() => null)) as Json;
    const sc = body?.result?.structuredContent;
    if (sc && typeof sc === 'object' && 'ok' in sc)
      return {
        ok: sc.ok === true,
        data: sc.ok ? sc.data : null,
        error: sc.ok ? null : sc.error,
        httpStatus: res.status,
        ms,
      };
    return {
      ok: false,
      data: null,
      error: {
        code: body?.error?.code ? `jsonrpc_${body.error.code}` : `http_${res.status}`,
        message: JSON.stringify(body ?? null).slice(0, 300),
      },
      httpStatus: res.status,
      ms,
    };
  }

  /** Same as mcp() but throws when the tool fails (steps that are preconditions, not assertions). */
  async must(
    role: Role,
    tool: string,
    args: Record<string, unknown>,
    opts: { cid?: string } = {},
  ): Promise<Json> {
    const r = await this.mcp(role, tool, args, opts);
    if (!r.ok)
      throw new Error(
        `${tool} failed: ${r.error?.code} ${r.error?.message ?? ''} ${JSON.stringify(r.error?.details ?? '').slice(0, 300)}`,
      );
    return r.data;
  }

  async http(
    method: string,
    url: string,
    o: {
      headers?: Record<string, string>;
      body?: string | Buffer;
      clientIp?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<{ status: number; json: Json; text: string; headers: Headers; ms: number }> {
    const t0 = Date.now();
    const res = await fetch(url, {
      method,
      headers: { ...(o.headers ?? {}), ...(o.clientIp ? { 'x-e2e-client-ip': o.clientIp } : {}) },
      ...(o.body !== undefined ? { body: o.body } : {}),
      signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
    });
    const text = await res.text();
    let json: Json;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text, headers: res.headers, ms: Date.now() - t0 };
  }

  async control(method: string, path: string, body?: unknown): Promise<Json> {
    const res = await fetch(`${CONTROL}${path}`, {
      method,
      headers: { authorization: `Bearer ${env('E2E_CONTROL_TOKEN')}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60_000),
    });
    return res.json();
  }

  fault(
    host: string,
    route: string,
    kind: string,
    o: { match?: Record<string, string>; times?: number; params?: Record<string, unknown> } = {},
  ) {
    return this.control('POST', '/control/faults', {
      host,
      route,
      kind,
      match: o.match ?? {},
      times: o.times ?? 1,
      params: o.params ?? {},
    });
  }

  async ops(cli: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const res = await fetch(`${OPS}/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env('E2E_OPS_TOKEN')}`, 'content-type': 'application/json' },
      body: JSON.stringify({ cli, args }),
      signal: AbortSignal.timeout(150_000),
    });
    return (await res.json()) as { code: number; stdout: string; stderr: string };
  }

  async db<T = Json>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.run.read.query(sql, params)).rows as T[];
  }
  async one<T = Json>(sql: string, params: unknown[] = []): Promise<T | null> {
    return ((await this.db<T>(sql, params))[0] ?? null) as T | null;
  }

  /** The only DB writes of the suite: explicit, privileged, recorded in the report (time travel). */
  async mutate(sql: string, params: unknown[], reason: string) {
    const r = await this.run.admin.query(sql, params);
    this.run.mutations.push({
      scenario: this.scenarioId,
      sql,
      reason,
      rows: r.rowCount ?? 0,
      at: new Date().toISOString(),
    });
    return r.rowCount ?? 0;
  }

  async ledger(filter?: (e: LedgerEntry) => boolean): Promise<LedgerEntry[]> {
    const r = (await this.control('GET', `/control/ledger?since=${this.startSeq}`)) as {
      entries: LedgerEntry[];
    };
    return filter ? r.entries.filter(filter) : r.entries;
  }

  async waitFor<T>(
    what: string,
    fn: () => Promise<T | null | undefined | false>,
    timeoutMs = 20_000,
    everyMs = 300,
  ): Promise<T | null> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(everyMs);
    }
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
