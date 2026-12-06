import type { PolicyRef } from './model.js';
import type { OrderState } from './order/state-machine.js';

/**
 * Customer-facing Spanish copy for transactional template parameters. Internal identifiers (order
 * states, KB doc ids) are never sent to the customer as-is.
 */

/** Short Spanish label per order state. A Record so a new OrderState fails typecheck until labelled. */
export const ORDER_STATE_LABELS_ES: Readonly<Record<OrderState, string>> = {
  draft: 'en preparación',
  quoted: 'cotizado',
  charge_issued: 'pendiente de pago',
  paid: 'pagado',
  data_confirmed: 'datos confirmados',
  provisioning: 'en activación',
  active: 'activo',
  failed: 'con problema',
  awaiting_human: 'en revisión por una persona',
  expired: 'vencido',
  cancelled: 'cancelado',
};

/** Shown for a value outside ORDER_STATES (e.g. a stale row); never echoes the raw value. */
export const ORDER_STATE_LABEL_DEFAULT_ES = 'en proceso';

export function orderStateLabelEs(state: string): string {
  return Object.hasOwn(ORDER_STATE_LABELS_ES, state)
    ? ORDER_STATE_LABELS_ES[state as OrderState]
    : ORDER_STATE_LABEL_DEFAULT_ES;
}

/**
 * Fallback names for known policy doc_ids (kb/examples), used only when the KB has no title for the
 * document. Keep this the single place for these names.
 */
export const POLICY_NAMES_ES: Readonly<Record<string, string>> = {
  'policy.workspace.terms': 'Términos',
  'policy.virtual-card.terms': 'Términos de tarjetas virtuales',
  'policy.mobile-topup.terms': 'Términos de recargas móviles',
  'policy.quote-validity.es': 'Vigencia de la cotización',
  'policy.quote-validity.en': 'Vigencia de la cotización',
  'policy.refunds.es': 'Reembolsos',
  'policy.refunds.en': 'Reembolsos',
};

/** Generic name when neither the KB nor POLICY_NAMES_ES knows the document. */
export const POLICY_NAME_DEFAULT_ES = 'Condiciones';

/** `«title» v«version»`: KB title first, then the fallback map, then a generic name (never the doc_id). */
export function policyLabelEs(ref: Pick<PolicyRef, 'docId' | 'version'>, kbTitle: string | null): string {
  const title =
    kbTitle?.trim() ||
    (Object.hasOwn(POLICY_NAMES_ES, ref.docId) ? POLICY_NAMES_ES[ref.docId] : undefined) ||
    POLICY_NAME_DEFAULT_ES;
  return `${title} v${ref.version}`;
}

/** Charge QR template fallbacks: Meta rejects empty template parameters. */
export const CHARGE_REFERENCE_MISSING_ES = 'sin referencia';
export const CHARGE_EXPIRY_MISSING_ES = 'la fecha indicada en el QR';
