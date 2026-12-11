import type { WorkspaceSetupStatus } from '../workspace-setup.js';
import type { OrderState } from './state-machine.js';

/**
 * What a customer may be told about an order, coarse on purpose: the web agent shows it to whoever is in
 * the chat, so it never carries ids, amounts, plans or personal data. ONE mapping from the real order
 * states, shared by find_my_order (new anonymous chat) and get_order_status (same conversation).
 */
export const CUSTOMER_ORDER_STATUSES = [
  'pending_payment',
  'paid',
  'activating',
  'dns_pending',
  'active',
  'in_review',
  'expired',
] as const;
export type CustomerOrderStatus = (typeof CUSTOMER_ORDER_STATUSES)[number];

export interface CustomerStatusInput {
  state: OrderState;
  /** Code verified a payment (isOrderPaid: paid-or-later state, or the charge marked paid by the webhook). */
  paid: boolean;
  /** The quote/QR can no longer be paid (quote valid_until or QR expires_at reached). */
  paymentWindowClosed: boolean;
  /**
   * Google Workspace admin setup status (`workspace_setups`, OT_RC_ADMIN_SETUP_ENABLED); null/absent when the
   * order has none. An `active` order is active for the customer only once its setup is `active` (the public
   * DNS shows the verification TXT and Google MX, WorkspaceSetupService.checkDomains).
   */
  workspaceSetup?: WorkspaceSetupStatus | null;
}

/**
 * Coarse customer status of an order:
 *  - pending_payment: not paid yet and the QR/quote can still be paid (or a person is reviewing it before any payment);
 *  - expired: not paid and the QR/quote expired (or the order was cancelled before payment);
 *  - paid: payment verified, provisioning data not confirmed yet;
 *  - activating: paid, provisioning on its way (data confirmed, provisioning, waiting for the wholesaler balance);
 *  - dns_pending: Workspace admin setup on, the admin account exists but the domain records (verification TXT,
 *    Google MX) are not seen in the public DNS yet — the customer still has steps to do;
 *  - active: licence active (Workspace admin setup on: only once the setup is `active`, i.e. both records are
 *    published; before the admin exists activating, or in_review when the setup failed and a person finishes it);
 *  - in_review: paid but held for a person (awaiting_human after payment, manual renewal, failed provisioning,
 *    cancelled after payment).
 */
export function customerOrderStatus(i: CustomerStatusInput): CustomerOrderStatus {
  switch (i.state) {
    case 'draft':
    case 'quoted':
    case 'charge_issued':
      if (i.paid) return 'activating';
      return i.paymentWindowClosed ? 'expired' : 'pending_payment';
    case 'paid':
      return 'paid';
    case 'data_confirmed':
    case 'provisioning':
    case 'awaiting_balance':
      return 'activating';
    case 'active':
      if (i.workspaceSetup === 'admin_pending') return 'activating';
      if (i.workspaceSetup === 'failed') return 'in_review';
      if (i.workspaceSetup === 'admin_created' || i.workspaceSetup === 'awaiting_domain_verification')
        return 'dns_pending';
      return 'active';
    case 'failed':
      return 'in_review';
    case 'awaiting_human':
      return i.paid ? 'in_review' : 'pending_payment';
    case 'expired':
      return i.paid ? 'in_review' : 'expired';
    case 'cancelled':
      return i.paid ? 'in_review' : 'expired';
    default: {
      const never: never = i.state;
      throw new Error(`unknown order state ${String(never)}`);
    }
  }
}

/** How the domain is named in customer messages when the order has none (non-workspace products). */
const NO_DOMAIN = 'tu compra';

/** What the customer message may say about a Workspace account whose DNS steps are pending (`dns_pending`). */
export interface DnsPendingDetails {
  /**
   * The admin address, only where the customer already gave it in this conversation (get_order_status); null
   * elsewhere (find_my_order never carries personal data).
   */
  adminEmail: string | null;
  /** Records already seen in the public DNS (`dnsTxtFoundAt` / `dnsMxFoundAt`): their step is left out. */
  txtFound: boolean;
  mxFound: boolean;
}

/**
 * Spanish customer message for a coarse status (neutral, tú). No ids, amounts, plans or contact data; never
 * the words "formato" or "identificador". `qrValidUntilBo` (pending_payment with a live QR, same conversation
 * only) adds when the QR stops being payable. `confirmationEmailed`: a licence-active e-mail goes to the contact
 * e-mail for this order (never with the Workspace admin setup, which sends the account-created e-mail instead).
 */
export function customerStatusMessage(
  status: CustomerOrderStatus,
  o: {
    domain: string | null;
    confirmationEmailed: boolean;
    qrValidUntilBo?: string | null;
    dnsPending?: DnsPendingDetails | null;
  },
): string {
  const d = o.domain ?? NO_DOMAIN;
  switch (status) {
    case 'active':
      return (
        `¡Listo! Recibimos tu pago y tu Google Workspace para ${d} ya está activo.` +
        (o.confirmationEmailed ? ' Te enviamos la confirmación a tu correo de contacto.' : '')
      );
    case 'dns_pending':
      return dnsPendingMessageEs(d, o.dnsPending ?? { adminEmail: null, txtFound: false, mxFound: false });
    case 'paid':
    case 'activating':
      return `Recibimos tu pago para ${d}. Estamos terminando la activación; te avisamos por correo apenas esté lista.`;
    case 'in_review':
      return `Recibimos tu pago para ${d}. Una persona del equipo está completando la activación y te avisará; no hace falta que hagas nada más.`;
    case 'pending_payment':
      return (
        `Todavía no veo el pago confirmado para ${d}. A veces el aviso del banco tarda unos minutos. ` +
        '¿Quieres que lo revise de nuevo en un momento?' +
        (o.qrValidUntilBo ? ` El QR sigue vigente hasta el ${o.qrValidUntilBo} (hora de Bolivia).` : '')
      );
    case 'expired':
      return 'El QR de esa compra venció sin que veamos el pago. Si ya pagaste, ¿quieres que una persona del equipo lo revise? Si no, puedo prepararte uno nuevo.';
    default: {
      const never: never = status;
      throw new Error(`unknown customer status ${String(never)}`);
    }
  }
}

/**
 * Account created, DNS steps pending. Only what the code knows: the admin exists, and which records the public
 * DNS does not show yet. The password step is always listed (Google's link cannot be seen from here).
 */
function dnsPendingMessageEs(domain: string, p: DnsPendingDetails): string {
  const steps = [
    `entra a admin.google.com con ${p.adminEmail ?? 'tu usuario administrador'} y crea tu contraseña con el ` +
      'enlace que te llegó a tu correo de contacto',
    ...(p.txtFound ? [] : ['agrega el registro TXT de verificación que te muestra la consola']),
    ...(p.mxFound ? [] : ['agrega el registro MX (smtp.google.com, prioridad 1) para recibir correo']),
  ];
  const one = steps.length === 1;
  return (
    `Recibimos tu pago y ya creamos tu cuenta de Google Workspace para ${domain}. ` +
    (one ? 'Para empezar a usarla falta este paso: ' : 'Para empezar a usarla faltan estos pasos de DNS: ') +
    `${steps.map((x, i) => `${i + 1}) ${x}`).join('; ')}. ` +
    `Si quieres, te ayudamos con ${one ? 'este paso' : 'estos pasos'}.`
  );
}

export const ORDER_NOT_FOUND_MESSAGE_ES =
  'No encuentro una compra reciente con ese dominio. ¿Me confirmas cómo se escribe el dominio?';
export const NEED_CONTACT_EMAIL_MESSAGE_ES =
  'Para cuidar tus datos, ¿me confirmas el correo de contacto que diste al comprar?';
export const LOOKUP_RATE_LIMITED_MESSAGE_ES =
  'Hice varias consultas seguidas. Dame unos minutos y lo reviso de nuevo.';
/** find_my_order with an order reference but no domain (the reference alone is not enough). */
export const NEED_DOMAIN_MESSAGE_ES = '¿Me confirmas también el dominio de esa compra?';
/** A one-time code that is wrong, expired, used, or from another conversation (same answer for all). */
export const LOOKUP_CODE_INVALID_MESSAGE_ES =
  'Ese código no es válido o ya venció. ¿Quieres que te envíe otro?';
/** send_order_lookup_code: ALWAYS this answer, whether or not a purchase has that e-mail (no oracle). */
export const LOOKUP_CODE_SENT_MESSAGE_ES =
  'Si hay una compra con ese correo, te acabo de enviar un código de 6 dígitos. ¿Me lo dictas cuando te llegue?';
/** send_order_lookup_code over its rate limits (counted per request, whatever the e-mail: no oracle either). */
export const LOOKUP_CODE_RATE_LIMITED_MESSAGE_ES =
  'Ya pedí un código hace poco. Si hay una compra con ese correo, revisa tu bandeja (también la de spam) y ' +
  'dime el código; si no te llegó, lo intentamos de nuevo en unos minutos.';
/** Code recovery off (no key configured) or not available in this conversation. */
export const LOOKUP_CODE_UNAVAILABLE_MESSAGE_ES =
  'Ahora no puedo enviarte un código por correo. ¿Me das el dominio que compraste?';
/** The one-time code e-mail (owner-approved text). */
export function lookupCodeEmailEs(code: string): { subject: string; text: string } {
  return {
    subject: 'Tu código para consultar tu compra',
    text:
      `Tu código para consultar tu compra en Olivera Tech es ${code}. Vence en 10 minutos. Si no lo pediste, ` +
      'ignora este correo.',
  };
}
/** get_order_status in a customer-facing conversation with something that is not an order of ours. */
export const ORDER_STATUS_UNRESOLVED_MESSAGE_ES =
  'No pude revisar tu compra con lo que tengo en esta conversación. ¿Me das el dominio que compraste?';

/** Rule shared by every customer-status answer: the agent relays, it never escalates on its own. */
export const NO_ESCALATION_RULE =
  'Do NOT open a case or escalate on your own; open_case only if the customer explicitly asks for a person after ' +
  'a real failed check. Never mention ids, formats, validation or system errors to the customer.';

/** next_step of a customer status. `recheckTool`: the tool to call again (only when the customer asks). */
export function customerStatusNextStep(
  status: CustomerOrderStatus,
  recheckTool: 'find_my_order' | 'get_order_status',
): string {
  const say = 'Say customer_message to the customer word for word. ';
  if (status === 'pending_payment')
    return (
      say +
      `Offer to check again; call ${recheckTool} again (same arguments) only when the customer asks. ` +
      NO_ESCALATION_RULE
    );
  if (status === 'dns_pending')
    return (
      say +
      'Never say the account or licence is active yet: it becomes active once the domain records are published. If ' +
      'the customer wants help, ask where they manage their domain DNS and go through the steps one at a time. ' +
      'Never ask for or mention a password value. ' +
      NO_ESCALATION_RULE
    );
  if (status === 'expired')
    return (
      say +
      'If the customer says they already paid and asks for a person, use open_case (category billing). If they want a ' +
      'new QR, start a new quote. ' +
      NO_ESCALATION_RULE
    );
  return say + NO_ESCALATION_RULE;
}

/** `Www.Example.COM.` → `example.com` (lookup key; stored workspace domains are lowercase without the dot). */
export function normalizeLookupDomain(raw: string): string | null {
  const d = raw
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
  return /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d) ? d : null;
}

/**
 * Comparison key of a QR link: trimmed, with a trailing `.png` removed so the page and the image form of the
 * same QR compare equal. Otherwise exact (case-sensitive): the link is an unguessable URL.
 */
export function qrLinkKey(raw: string): string {
  return raw.trim().replace(/\.png$/, '');
}
