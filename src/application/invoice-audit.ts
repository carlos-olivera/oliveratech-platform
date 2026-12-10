import type { AuditRecord } from '../domain/model.js';
import type { AppContext } from './context.js';

/**
 * Invoicing events in the append-only `audit_log` (tool = `invoice:<event>`): job id, charge id (in the
 * correlation id), status/event, reason code and actor. Never NIT/CI, legal names, e-mails, amounts or
 * provider payloads. Failures to audit are logged, never thrown.
 */
export async function auditInvoice(
  ctx: Pick<AppContext, 'repos' | 'clock' | 'ids' | 'logger'>,
  e: {
    event: string;
    actor: string;
    role: 'system' | 'board' | 'agent' | 'customer';
    jobId?: string | null;
    chargeId?: string | null;
    orderId?: string | null;
    reason?: string | null;
    outcome?: AuditRecord['outcome'];
  },
): Promise<void> {
  const parts = [
    e.jobId ? `invoice-job:${e.jobId}` : null,
    e.chargeId ? `charge:${e.chargeId}` : null,
    e.orderId ? `order:${e.orderId}` : null,
  ].filter(Boolean);
  const rec: AuditRecord = {
    at: ctx.clock.now(),
    agentId: e.actor.slice(0, 120),
    role: e.role,
    tool: `invoice:${e.event}`.slice(0, 80),
    outcome: e.outcome ?? 'ok',
    errorCode: e.reason ? safeReason(e.reason) : null,
    correlationId: parts.length ? parts.join(':') : ctx.ids.next('req'),
    durationMs: 0,
  };
  try {
    await ctx.repos.audit.insert(rec);
  } catch (err) {
    ctx.logger.error('invoice audit insert failed', { event: e.event, err });
  }
}

/** Reason codes are machine codes: anything else is cut down to a safe charset. */
export function safeReason(r: string): string {
  return r.replace(/[^a-z0-9_:.-]/gi, '_').slice(0, 80) || 'unknown';
}
