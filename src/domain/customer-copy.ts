import type { PolicyRef } from './model.js';
import type { OrderState } from './order/state-machine.js';

/**
 * Customer-facing Spanish copy for transactional template parameters. Internal identifiers (order
 * states, KB doc ids) are never sent to the customer as-is.
 */

/** A term in months, singular for one (`1 mes`, `12 meses`). */
export const monthsEs = (n: number): string => (n === 1 ? '1 mes' : `${n} meses`);
/** English counterpart of `monthsEs` (`1 month`, `12 months`). */
export const monthsEn = (n: number): string => (n === 1 ? '1 month' : `${n} months`);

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
  awaiting_balance: 'pagado, en espera de activación',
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

/**
 * Fixed message of the agents' terms step (owner request, 17 Dec 2026): links to the service conditions and an explicit
 * acceptance question, instead of a summary of each policy. Agents record the acceptance with accept_quote_terms only
 * after an explicit yes. Mirrored in oliveratech-agents (`src/agents/terms-copy.ts`).
 */
export const TERMS_LINKS_MESSAGE_ES =
  'Antes de pagar, lee nuestras condiciones del servicio: https://oliveratech.com/terminos/\n' +
  'También aplican las condiciones de Google Workspace: https://workspace.google.com/terms/premier_terms/?hl=es\n' +
  '\n' +
  '¿Aceptas nuestras condiciones del servicio para continuar?';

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

// ---------------------------------------------------------------- renewal reminders

/**
 * Renewal reminder copy (Spanish), rendered by code from the subscription. Only absolute dates (the
 * text stays true between board approval and delivery), no amounts (the quote is made in Mi cuenta from
 * the price table), no "paid"/"active" claims and no token in the link. WhatsApp utility template
 * parameters, in order: {{1}} domain, {{2}} expiry date, {{3}} Mi cuenta link.
 */
export function renewalReminderCopy(r: {
  plan: string;
  seats: number;
  domain: string | null;
  expiresOn: string;
  portalUrl: string;
}): { subject: string; text: string; whatsappParams: string[] } {
  const what = r.domain ?? 'tu cuenta';
  return {
    subject: `Tu suscripción para ${what} vence el ${r.expiresOn}`,
    text:
      `Hola:\n\nTu suscripción ${r.plan} (${r.seats} ${r.seats === 1 ? 'usuario' : 'usuarios'}) para ${what} ` +
      `vence el ${r.expiresOn}. No se renueva automáticamente.\n\n` +
      `Para renovarla entra a Mi cuenta: ${r.portalUrl}\n` +
      'Ahí verás la cotización, las condiciones y el QR para pagar.\n\n' +
      'Si ya la renovaste, ignora este mensaje.',
    whatsappParams: [what, r.expiresOn, r.portalUrl],
  };
}

// ---------------------------------------------------------------- wholesaler balance gate (reseller provider)

/** ETA phrases of the pending-balance notice (business calendar of docs/reseller-provider-balance.md). */
export const ACTIVATION_ETA_ES = {
  within_business_hours: 'dentro de las 2 horas hábiles siguientes al pago',
  next_business_day: 'el próximo día hábil antes de las 10:00',
} as const;

/**
 * Notice the agent reads to the customer BEFORE the QR when the wholesaler balance does not cover the
 * order right now (fulfillment_mode = pending_balance). Exact board-approved text: the ETA phrase changes
 * when the quote is made outside business hours, and the invoice sentence is said only when an invoice
 * will be issued (`withInvoice` = false for an order recorded "sin factura").
 */
export function pendingBalanceNoticeEs(o: {
  eta: keyof typeof ACTIVATION_ETA_ES;
  withInvoice: boolean;
}): string {
  return (
    `Tu licencia se activa ${ACTIVATION_ETA_ES[o.eta]} (lunes a viernes y sábados hasta las 16:00). ` +
    (o.withInvoice
      ? 'Tu factura está siendo emitida, te llega por correo apenas la emita nuestro proveedor. '
      : '') +
    '¿Deseas continuar?'
  );
}

/** Short order reference shown to customers (same as the QR description "Pedido …"). */
export const customerOrderRef = (orderId: string): string => orderId.slice(-12);

/** E-mail to the customer when a held activation was released (licence active). */
export function licenseActiveEmailEs(r: {
  orderId: string;
  plan: string;
  seats: number;
  domain: string | null;
}): { subject: string; text: string } {
  const what = r.domain ? ` para ${r.domain}` : '';
  return {
    subject: 'Tu licencia ya está activa',
    text:
      `Hola:\n\nTu licencia ${r.plan} (${r.seats} ${r.seats === 1 ? 'usuario' : 'usuarios'})${what} ya está activa.\n` +
      `Pedido: ${customerOrderRef(r.orderId)}.\n\n` +
      'Si necesitas ayuda con la configuración, escríbenos por nuestros canales de atención.',
  };
}

/** Fallback of the licence-active WhatsApp greeting when no name is on file. */
export const LICENSE_ACTIVE_NAME_FALLBACK_ES = 'cliente';

/**
 * WhatsApp licence-active notice (utility template `LICENSE_ACTIVE_WA_TEMPLATE`, Meta name e.g.
 * `service_activated`). Body parameters in order: {{1}} customer name, {{2}} domain, {{3}} plan title,
 * {{4}} number of users. Never empty; the stored body reuses the same strings.
 */
export function licenseActiveWhatsAppCopy(r: {
  name: string | null;
  domain: string | null;
  plan: string;
  seats: number;
}): { text: string; params: string[] } {
  const name = r.name?.trim() || LICENSE_ACTIVE_NAME_FALLBACK_ES;
  const domain = r.domain?.trim() || 'tu dominio';
  const seats = String(r.seats);
  return {
    text:
      `Hola ${name}: tu servicio ${r.plan} para ${domain} (${seats} ${r.seats === 1 ? 'usuario' : 'usuarios'}) ` +
      'ya está activo.',
    params: [name, domain, r.plan, seats],
  };
}

/**
 * E-mail to the customer when a REAL extra payment arrived for an order (a second payment of the same QR, a
 * payment of an older QR of an order already paid, a payment for a cancelled order). Owner-approved text: the
 * refund is promised within 48 hours and done by a person (refund case); nothing is refunded automatically.
 */
export function extraPaymentEmailEs(r: { orderId: string }): { subject: string; text: string } {
  return {
    subject: 'Recibimos un pago adicional',
    text:
      `Hola: recibimos un pago adicional para tu pedido ${customerOrderRef(r.orderId)}. No tienes que hacer nada: ` +
      'te lo devolvemos dentro de 48 horas. Si tienes dudas, responde a este correo.',
  };
}

/** E-mail to the customer when the promised activation time passed (delay notice + refund option). */
export function activationDelayEmailEs(r: { orderId: string }): { subject: string; text: string } {
  return {
    subject: 'Tu licencia está demorando más de lo previsto',
    text:
      `Hola:\n\nTu pago del pedido ${customerOrderRef(r.orderId)} está confirmado, pero la activación de tu ` +
      'licencia está tardando más de lo que te indicamos. Estamos trabajando para activarla lo antes posible.\n\n' +
      'Si prefieres no esperar, puedes pedir la devolución de tu pago escribiéndonos por nuestros canales de ' +
      'atención: una persona del equipo lo gestiona.\n\n' +
      'Disculpá las molestias.',
  };
}

/**
 * Subject of an order e-mail sent instead of a channel message (web chat/voice have no outbound push; see
 * MessagingService.deliverByEmail). The body is the rendered template, unchanged.
 */
export function transactionalEmailSubject(templateId: string | null, locale: string): string {
  const es = locale.startsWith('es');
  switch (templateId) {
    case 'payment_confirmed':
      return es ? 'Pago confirmado' : 'Payment confirmed';
    case 'charge_qr_link':
      return es ? 'Tu QR de pago' : 'Your payment QR';
    case 'quote_summary':
      return es ? 'Tu cotización' : 'Your quote';
    case 'quote_reminder':
      return es ? 'Recordatorio de tu cotización' : 'Quote reminder';
    case 'purchase_details':
      return es ? 'Detalles de tu compra' : 'Your purchase details';
    default:
      return es ? 'Mensaje de Olivera Tech' : 'Message from Olivera Tech';
  }
}

// ---------------------------------------------------------------- Google Workspace admin setup

/** Sign-off of the Workspace setup e-mails (the other customer e-mails carry no signature). */
export const CUSTOMER_EMAIL_SIGNATURE_ES = 'Olivera Tech';

const helloEs = (name: string | null): string => (name?.trim() ? `Hola ${name.trim()}:` : 'Hola:');

/**
 * Sent to the CONTACT e-mail once the reseller provider created the admin account (never before). Exact
 * approved text; the admin mailbox cannot receive mail until the MX records point to Google.
 */
export function workspaceAccountCreatedEmailEs(r: {
  firstName: string | null;
  domain: string;
  adminEmail: string;
  contactEmail: string;
}): { subject: string; text: string } {
  return {
    subject: `Tu cuenta de Google Workspace para ${r.domain} ya está creada`,
    text:
      `${helloEs(r.firstName)}\n\n` +
      `Ya creamos tu cuenta de Google Workspace para ${r.domain}. Tu usuario administrador es ${r.adminEmail}.\n\n` +
      'Para empezar a usarla, sigue estos pasos:\n\n' +
      `1. Crea tu contraseña. Google te envió a este correo (${r.contactEmail}) un mensaje con un enlace para crearla. ` +
      `Si no lo ves, revisa la carpeta de spam. También puedes entrar a admin.google.com con ${r.adminEmail} y elegir ` +
      '«¿Olvidaste tu contraseña?».\n' +
      '2. Acepta el acuerdo de Google Workspace cuando la consola te lo pida.\n' +
      '3. Verifica tu dominio. En la consola, abre «Verificar dominio», copia el registro TXT que empieza con ' +
      'google-site-verification= y agrégalo en el DNS de tu dominio (host @).\n' +
      '4. Activa el correo. En el DNS de tu dominio agrega un registro MX: host @, prioridad 1, valor ' +
      'smtp.google.com. Borra los demás registros MX.\n\n' +
      'Los cambios de DNS pueden tardar hasta 72 horas. Nunca te pediremos tu contraseña de Google.\n\n' +
      'Si necesitas ayuda con el DNS, escríbenos y cuéntanos dónde administras tu dominio.\n\n' +
      CUSTOMER_EMAIL_SIGNATURE_ES,
  };
}

/** Reminder lines, one per DNS record not seen yet. */
export const WORKSPACE_DNS_MISSING_ES = {
  txt:
    '- Registro TXT de verificación (host @): el valor que empieza con google-site-verification=, que aparece ' +
    'en la consola de Google, en «Verificar dominio».',
  mx: '- Registro MX (host @, prioridad 1, valor smtp.google.com). Borra los demás registros MX.',
} as const;

/** DNS reminder (24 h and 72 h after the account-created notice), listing only the missing record(s). */
export function workspaceDnsReminderEmailEs(r: {
  firstName: string | null;
  domain: string;
  missingTxt: boolean;
  missingMx: boolean;
}): { subject: string; text: string } {
  const lines = [
    ...(r.missingTxt ? [WORKSPACE_DNS_MISSING_ES.txt] : []),
    ...(r.missingMx ? [WORKSPACE_DNS_MISSING_ES.mx] : []),
  ];
  return {
    subject: `Falta configurar el DNS de ${r.domain} para Google Workspace`,
    text:
      `${helloEs(r.firstName)}\n\n` +
      `Todavía no vemos ${lines.length === 1 ? 'este registro' : 'estos registros'} en el DNS de ${r.domain}:\n\n` +
      `${lines.join('\n')}\n\n` +
      'Si ya lo hiciste, los cambios de DNS pueden tardar hasta 72 horas en verse. Si necesitas ayuda con el DNS, ' +
      'escríbenos y cuéntanos dónde administras tu dominio.\n\n' +
      CUSTOMER_EMAIL_SIGNATURE_ES,
  };
}

/** `a`, `a y b`, `a, b y c`. */
const listEs = (xs: readonly string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`;

/**
 * customer_message of the `workspace_admin_data_missing` refusal (before the QR, nothing charged), built from
 * its `missing` (adminFirstName, adminLastName, adminEmail, contactEmail) and `invalid` (contactEmail) fields.
 */
export function workspaceAdminDataRequestEs(r: {
  domain: string | null;
  missing: readonly string[];
  invalid: readonly string[];
}): string {
  const at = r.domain ? `@${r.domain}` : 'tu dominio';
  const first = r.missing.includes('adminFirstName');
  const last = r.missing.includes('adminLastName');
  const contactMissing = r.missing.includes('contactEmail');
  const contactInvalid = !contactMissing && r.invalid.includes('contactEmail');
  const needs = [
    ...(first && last ? ['tu nombre y apellido'] : first ? ['tu nombre'] : last ? ['tu apellido'] : []),
    ...(r.missing.includes('adminEmail')
      ? [`el correo que quieres usar como administrador (termina en ${at})`]
      : []),
    ...(contactMissing ? [`un correo de contacto que ya uses hoy y que no termine en ${at}`] : []),
    ...(contactInvalid ? [`otro correo de contacto que no termine en ${at}`] : []),
  ];
  if (needs.length === 0) needs.push('confirmar tus datos de administrador');
  return (
    `Para crear tu cuenta de administrador necesito ${listEs(needs)}.` +
    (contactMissing || contactInvalid
      ? ` Ahí te llega el enlace para crear tu contraseña, porque los correos ${at} todavía no reciben mensajes.`
      : '') +
    ' Con eso genero tu QR.'
  );
}

/** Customer-facing label of an active Workspace order while its setup is not finished. */
export const WORKSPACE_SETUP_LABELS_ES = {
  in_setup: 'en configuración',
  awaiting_domain: 'cuenta creada; falta verificar el dominio y activar el correo',
} as const;

/** Next steps shown to the customer (agents, portal) once the admin account exists. */
export const WORKSPACE_SETUP_NEXT_STEPS_ES: readonly string[] = [
  'Crear la contraseña con el enlace que Google envió al correo de contacto (o «¿Olvidaste tu contraseña?» en admin.google.com).',
  'Aceptar el acuerdo de Google Workspace en la consola.',
  'Agregar en el DNS el registro TXT google-site-verification= que muestra «Verificar dominio».',
  'Agregar el registro MX: host @, prioridad 1, valor smtp.google.com, y borrar los demás MX.',
];
