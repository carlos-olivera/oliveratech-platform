import type { AuditRecord } from '../domain/model.js';
import type { AppContext } from './context.js';

/** Auth and account events written to the existing append-only `audit_log` (tool = `account:<event>`). */
export const ACCOUNT_AUDIT_EVENTS = [
  'otp_requested',
  'otp_verified',
  'otp_failed',
  'login_google',
  'login_google_failed',
  'logout',
  'session_revoked',
  'account_switched',
  'customer_created',
  'contact_added',
  'contact_removed',
  'contact_verified',
  'billing_data_set',
  'account_change_requested',
  'invoice_recorded',
  'subscription_applied',
  'subscription_activated',
  'subscription_cancelled',
  'erasure_deferred',
  'agent_handoff_created',
  'renewal_quote_created',
  'renewal_terms_accepted',
  /** Wholesaler balance gate: the customer accepted the pending-balance activation notice in the portal. */
  'activation_notice_accepted',
] as const;
export type AccountAuditEvent = (typeof ACCOUNT_AUDIT_EVENTS)[number];

/**
 * Same mechanism and guarantees as the MCP tool audit: who (a pseudonymous actor such as
 * `customer:cus_…`, `email:<hmac prefix>`, `board:<handle>`), what, outcome — never e-mails, codes,
 * tokens, IPs or other arguments. Failures to audit are logged, never thrown.
 */
export async function auditAccount(
  ctx: Pick<AppContext, 'repos' | 'clock' | 'ids' | 'logger'>,
  e: {
    event: AccountAuditEvent;
    outcome: AuditRecord['outcome'];
    actor: string;
    role: 'customer' | 'board' | 'system' | 'agent';
    errorCode?: string | null;
    correlationId?: string | null;
  },
): Promise<void> {
  const rec: AuditRecord = {
    at: ctx.clock.now(),
    agentId: e.actor.slice(0, 120),
    role: e.role,
    tool: `account:${e.event}`,
    outcome: e.outcome,
    errorCode: e.errorCode ?? null,
    correlationId: e.correlationId ?? ctx.ids.next('req'),
    durationMs: 0,
  };
  try {
    await ctx.repos.audit.insert(rec);
  } catch (err) {
    ctx.logger.error('account audit insert failed', { event: e.event, err });
  }
}
