/**
 * Domain errors carry a stable machine-readable `code`. MCP tool responses expose the code and a
 * safe message only — never stack traces, SQL, or provider payloads.
 */
export type DomainErrorCode =
  | 'not_found'
  | 'invalid_input'
  | 'forbidden'
  | 'rate_limited'
  | 'conflict'
  | 'illegal_transition'
  | 'not_eligible'
  | 'price_not_configured'
  | 'policy_not_available'
  | 'quote_expired'
  | 'quote_not_chargeable'
  | 'terms_not_accepted'
  | 'charge_in_progress'
  | 'provider_error'
  | 'provider_amount_mismatch'
  | 'webhook_rejected'
  | 'confirmation_mismatch'
  | 'kb_lint_failed'
  | 'send_blocked'
  | 'not_implemented'
  | 'unauthenticated'
  /** pending_balance order: the customer has not accepted the activation notice yet (no QR). */
  | 'balance_notice_not_accepted'
  /** The SKU is not sold with the requested term (e.g. workspace: 12 months only). */
  | 'term_not_supported';

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export const isDomainError = (e: unknown): e is DomainError => e instanceof DomainError;

export function notFound(what: string, id?: string): DomainError {
  return new DomainError('not_found', id ? `${what} not found: ${id}` : `${what} not found`);
}
