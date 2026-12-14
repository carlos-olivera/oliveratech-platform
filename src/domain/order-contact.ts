import { normalizePhone } from './accounts.js';

/**
 * Contact details of a purchase (order_contacts), captured and read back BEFORE the QR so the customer hears
 * from us when the payment is confirmed and the licence is active. Every e-mail is verified by a one-time code, and so
 * is a typed mobile; only the WhatsApp sender's own number is trusted as is (owner rule, 14 Dec 2026; see
 * contact-verification.ts). Channel rules (owner decisions):
 *  - web (any lead that is not a WhatsApp lead): contact e-mail required, mobile optional;
 *  - WhatsApp: the WhatsApp number is confirmed as the contact mobile (required) AND, while
 *    OT_WA_REQUIRE_CONTACT_EMAIL=true (default: the licence-active WhatsApp template is not approved, so the
 *    confirmation goes by e-mail), a contact e-mail; with the flag off the e-mail is optional.
 * PII: never logged, audited or sent to analytics; erased with the lead, purged with the retention window.
 */
export type ContactChannelRule = 'web' | 'whatsapp';
export type ContactPhoneSource = 'whatsapp' | 'customer';

export interface OrderContact {
  orderId: string;
  /** Normalized (lowercase) e-mail the customer already uses today; never on the order's new domain. */
  email: string | null;
  /** E.164 (`+` and digits). */
  phone: string | null;
  /** `whatsapp`: the lead's WhatsApp number, confirmed by the customer; `customer`: typed by the customer. */
  phoneSource: ContactPhoneSource | null;
  /** Read back to and confirmed by the customer (customer_confirmed=true). */
  confirmedAt: Date;
  /**
   * When `email` was proven by a one-time code (verify_contact_code) or is a verified contact of the customer bound
   * to the conversation ("Mi cuenta"). Null = not verified: issue_charge refuses (email_not_verified). Rows written
   * before 14 Dec 2026 have null.
   */
  emailVerifiedAt: Date | null;
  /**
   * When `phone` was proven: a typed mobile by a one-time code; the lead's own WhatsApp number (phoneSource
   * `whatsapp`) is trusted as is (WhatsApp already proved it) and stamped when recorded. Null with a phone =
   * issue_charge refuses (phone_not_verified).
   */
  phoneVerifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** What the agent says before the QR when the contact is missing (verbatim, per channel). */
export const CONTACT_REQUEST_WEB_ES =
  'Antes de generar el QR necesito un correo de contacto para avisarte cuando se confirme el pago y se active tu ' +
  'licencia. Si quieres, también puedes dejarme un celular. Solo los usamos para esos avisos.';
/** Web, while a typed mobile cannot be verified (no WhatsApp authentication template): no mobile is offered. */
export const CONTACT_REQUEST_WEB_EMAIL_ONLY_ES =
  'Antes de generar el QR necesito un correo de contacto para avisarte cuando se confirme el pago y se active tu ' +
  'licencia. Solo lo usamos para esos avisos.';

/** The web request for the current phone-verification availability. */
export function contactRequestWebEs(phoneVerification: boolean): string {
  return phoneVerification ? CONTACT_REQUEST_WEB_ES : CONTACT_REQUEST_WEB_EMAIL_ONLY_ES;
}
/**
 * WhatsApp, OT_WA_REQUIRE_CONTACT_EMAIL=true (owner-approved wording, 11 Dec 2026). Never promises a WhatsApp
 * notice: the payment/licence confirmation goes by e-mail until the WhatsApp licence-active template is approved.
 */
export const CONTACT_REQUEST_WHATSAPP_EMAIL_REQUIRED_ES =
  'Te enviaremos por correo la confirmación del pago y de tu licencia. ¿Usamos este número de WhatsApp como ' +
  'celular de contacto? Y pásame tu correo, por favor.';
/** WhatsApp, OT_WA_REQUIRE_CONTACT_EMAIL=false: the number is confirmed, the e-mail optional. */
export const CONTACT_REQUEST_WHATSAPP_EMAIL_OPTIONAL_ES =
  '¿Usamos este número de WhatsApp como celular de contacto? Si quieres, también puedes dejarme un correo.';

/** The WhatsApp request for the current OT_WA_REQUIRE_CONTACT_EMAIL value. */
export function contactRequestWhatsAppEs(requireEmail: boolean): string {
  return requireEmail
    ? CONTACT_REQUEST_WHATSAPP_EMAIL_REQUIRED_ES
    : CONTACT_REQUEST_WHATSAPP_EMAIL_OPTIONAL_ES;
}
export const CONTACT_EMAIL_ON_NEW_DOMAIN_ES =
  'Ese correo es de tu dominio nuevo y todavía no existe. Necesito un correo que ya uses hoy (por ejemplo tu Gmail) ' +
  'para avisarte del pago y la activación. ¿Cuál es?';
export const CONTACT_EMAIL_INVALID_ES =
  'Ese correo no parece completo. ¿Me lo escribes de nuevo, por ejemplo nombre@gmail.com?';
export const CONTACT_PHONE_INVALID_ES =
  'No pude anotar ese celular. ¿Me lo pasas de nuevo? Por ejemplo 70000000, o con el código de país si no es de Bolivia.';
export const CONTACT_LOCKED_ES =
  'Los datos de contacto de esta compra ya no se pueden cambiar desde el chat porque el QR ya fue generado. Si ' +
  'quieres, puedo pasar tu pedido a una persona del equipo para que los corrija.';

/** True when `email` is on `domain` or one of its subdomains (that mailbox does not exist before activation). */
export function emailOnDomain(email: string, domain: string): boolean {
  const host = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  const d = domain.toLowerCase();
  return host === d || host.endsWith(`.${d}`);
}

/**
 * Contact mobile as E.164. Bolivian mobiles: 8 digits starting with 6 or 7, with or without +591 / 591,
 * spaces, dashes, dots or parentheses → `+591XXXXXXXX`. Other numbers only in international form (`+` or `00`
 * and the country code), 8–15 digits. Anything else (letters, a Bolivian landline, a bare short number) → null.
 */
export function normalizeContactPhone(raw: string): string | null {
  const t = raw.trim();
  if (!/^\+?[\d\s().-]{6,24}$/.test(t)) return null;
  const digits = t.replace(/\D/g, '');
  if (/^[67]\d{7}$/.test(digits)) return `+591${digits}`;
  if (/^591[67]\d{7}$/.test(digits)) return `+${digits}`;
  const intl = t.startsWith('+') ? digits : digits.startsWith('00') ? digits.slice(2) : null;
  if (intl === null || intl.startsWith('591') || intl.startsWith('0') || intl.length < 8) return null;
  return normalizePhone(intl);
}
