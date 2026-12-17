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
  /**
   * A domain whose MX points to Google (not our customer's): no automatic sale, a person reviews it; nothing was
   * created. Replaced `transfer_not_available` (14 Dec 2026): the DNS does not show an active licence or provider.
   */
  | 'google_mx_manual_review'
  /** New Workspace order (admin setup on): admin names or a contact e-mail outside the domain missing (no QR). */
  | 'workspace_admin_data_missing'
  /**
   * Contact verification (owner rule, 14 Dec 2026): an e-mail / a typed mobile is used (quote, contact, invoice
   * e-mail, QR) only after a one-time code proved it in this conversation (send_contact_code → verify_contact_code).
   */
  | 'email_not_verified'
  | 'phone_not_verified'
  /** verify_contact_code: wrong code (attempts left). */
  | 'contact_code_invalid'
  /** verify_contact_code: the code expired; send a new one. */
  | 'contact_code_expired'
  /** verify_contact_code: too many wrong codes (this code, or this address today). */
  | 'contact_code_attempts_exceeded'
  /** verify_contact_code: no code was sent in this conversation (or it was superseded). */
  | 'contact_code_not_requested'
  /** send_contact_code: per-address or per-conversation send limit reached. */
  | 'contact_code_rate_limited'
  /** send_contact_code: the e-mail / WhatsApp provider did not take the code; nothing to verify. */
  | 'contact_code_send_failed'
  /** E-mail codes cannot be sent (no AUTH_CODE_PEPPER or e-mail sender): no purchase can proceed. */
  | 'email_verification_unavailable'
  /** Typed mobiles cannot be verified (no WhatsApp authentication template): continue with the e-mail only. */
  | 'phone_verification_unavailable'
  /**
   * apply_discount_code (owner request, 16 Dec 2026). Unknown, malformed and disabled codes share one code and copy
   * (no enumeration).
   */
  | 'discount_code_invalid'
  /** The code was used by a paid order, or is reserved for another live order. */
  | 'discount_code_used'
  /** The code exists but is bound to another purchase (plan, term or seats); details.applies_to says which. */
  | 'discount_code_does_not_match_purchase'
  /** Too many failed attempts for this order, lead or conversation. */
  | 'discount_code_rate_limited'
  /** The quote already has a charge (QR): a code is applied before the QR only. */
  | 'discount_code_charge_already_issued'
  /** The quote already carries another code (one code per purchase; remove it first). */
  | 'discount_code_already_applied'
  /** The code's fixed total is not lower than the quote total: nothing applied. */
  | 'discount_code_no_saving'
  /**
   * An agent's issue_charge before the discount-code question was settled (owner request, 17 Dec 2026): no charge;
   * details.customer_message is «¿Tienes un código de descuento?».
   */
  | 'discount_step_required';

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
