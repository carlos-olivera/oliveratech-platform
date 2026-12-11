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
  | 'term_not_supported'
  /** Billing identity (SIAT invoice) missing before the QR; Spanish codes, relayed to the customer. */
  | 'datos_facturacion_faltantes'
  | 'datos_facturacion_invalidos'
  /** Only one of NIT/CI and razón social: both, or neither ("sin factura", no invoice). */
  | 'datos_facturacion_incompletos'
  | 'datos_facturacion_nit_invalido'
  /** Anulación outside the SIN window (5th business day of the following month). */
  | 'invoice_void_window_closed'
  /** Contact details (notices of payment/activation) missing before the QR, or not valid. */
  | 'datos_contacto_faltantes'
  | 'datos_contacto_invalidos'
  /** get_order_status in a customer conversation with something that is not an order of ours (ask the domain). */
  | 'order_not_found'
  /** A domain with the suite at another provider: transfers are not offered (yet); nothing was created. */
  | 'transfer_not_available'
  /** New Workspace order (admin setup on): admin names or a contact e-mail outside the domain missing (no QR). */
  | 'workspace_admin_data_missing';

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
