import { isDomainError } from '../domain/errors.js';
import type { AgentIdentity, AuditRecord } from '../domain/model.js';
import type { Services } from '../application/services.js';
import type { RateLimiter } from './rate-limit.js';
import { isCustomerFacingRole, isToolAllowed } from './roles.js';
import { TOOLS_BY_NAME, type ToolDefinition } from './tools.js';

/** invalid_input in a customer conversation: the agent fixes its own call, the customer never hears about it. */
export const INVALID_INPUT_NEXT_STEP =
  'Fix the arguments yourself from what the customer already said and call the tool again. Never tell the customer ' +
  'about ids, formats, validation or system errors. Do not open a case or escalate because of this.';

/**
 * LLM clients often send `null` for an argument they do not have (e.g. thread_id: null). A top-level key whose
 * value is null is dropped when the key is optional in the tool schema, so null means "absent"; nulls on required
 * keys still fail validation.
 */
export function dropNullOptionals(schema: ToolDefinition['input'], args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const shape = schema.shape as Record<string, { safeParse(v: unknown): { success: boolean } }>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === null && shape[k]?.safeParse(undefined).success) continue;
    out[k] = v;
  }
  return out;
}

export type ToolResult =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

/**
 * Single entry point for every tool call (MCP or otherwise): authorization (deny by default), rate
 * limiting, strict input validation, execution, error mapping and audit. The audit record holds no
 * arguments or results — only who called what, when, and the outcome.
 */
export class ToolExecutor {
  constructor(
    private readonly services: Services,
    private readonly limiter: RateLimiter,
  ) {}

  async execute(
    identity: AgentIdentity,
    toolName: string,
    rawArgs: unknown,
    correlationId: string,
    /** The client's own X-Correlation-Id, when it sent a valid one (web conversation id). */
    clientCorrelationId: string | null = null,
  ): Promise<ToolResult> {
    const started = Date.now();
    const { logger, repos, clock } = this.services.ctx;
    const audit = async (outcome: AuditRecord['outcome'], errorCode: string | null) => {
      const rec: AuditRecord = {
        at: clock.now(),
        agentId: identity.agentId,
        role: identity.role,
        tool: toolName.slice(0, 80),
        outcome,
        errorCode,
        correlationId,
        durationMs: Date.now() - started,
      };
      try {
        await repos.audit.insert(rec);
      } catch (err) {
        logger.error('audit insert failed', { correlationId, err });
      }
      logger.info('tool call', { ...rec });
    };

    const tool = TOOLS_BY_NAME.get(toolName);
    if (!tool || !isToolAllowed(identity.role, toolName)) {
      await audit('denied', 'forbidden');
      return { ok: false, error: { code: 'forbidden', message: 'Tool not available for this agent' } };
    }
    if (!this.limiter.take(identity.agentId)) {
      await audit('rate_limited', 'rate_limited');
      return { ok: false, error: { code: 'rate_limited', message: 'Too many requests; slow down' } };
    }
    const parsed = tool.input.safeParse(dropNullOptionals(tool.input, rawArgs ?? {}));
    if (!parsed.success) {
      await audit('invalid', 'invalid_input');
      const issues = parsed.error.issues
        .slice(0, 10)
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
      return {
        ok: false,
        error: {
          code: 'invalid_input',
          message: 'Invalid arguments',
          details: isCustomerFacingRole(identity.role)
            ? { issues, customer_message: null, next_step: INVALID_INPUT_NEXT_STEP }
            : { issues },
        },
      };
    }
    try {
      const data = await tool.handler(
        parsed.data,
        { identity, correlationId, clientCorrelationId },
        this.services,
      );
      await audit('ok', null);
      return { ok: true, data };
    } catch (e) {
      if (isDomainError(e)) {
        await audit('error', e.code);
        return {
          ok: false,
          error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) },
        };
      }
      logger.error('tool failed', { tool: toolName, correlationId, err: e });
      await audit('error', 'internal');
      return { ok: false, error: { code: 'internal', message: 'Internal error; the incident was logged' } };
    }
  }
}
