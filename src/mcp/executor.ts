import { isDomainError } from '../domain/errors.js';
import type { AgentIdentity, AuditRecord } from '../domain/model.js';
import type { Services } from '../application/services.js';
import type { RateLimiter } from './rate-limit.js';
import { isToolAllowed } from './roles.js';
import { TOOLS_BY_NAME } from './tools.js';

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
    const parsed = tool.input.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      await audit('invalid', 'invalid_input');
      return {
        ok: false,
        error: {
          code: 'invalid_input',
          message: 'Invalid arguments',
          details: {
            issues: parsed.error.issues
              .slice(0, 10)
              .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
          },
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
