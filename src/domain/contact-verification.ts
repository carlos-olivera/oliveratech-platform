import { pepperHash } from './accounts.js';
import { normalizeLookupCode } from './order-lookup-code.js';

/**
 * Contact verification (owner rule, 14 Dec 2026): «Un correo siempre se verifica por OTP. Un celular que se ingresa
 * desde la web se verifica por OTP. Solo el celular que se ingresa desde WhatsApp no se verifica.»
 *
 * A 6-digit code goes to the e-mail (or, for a typed mobile, by WhatsApp authentication template when configured);
 * the customer types it in the same conversation and the agent submits it (verify_contact_code). Only HMACs are
 * stored (never the code, the address or the conversation id): the row is bound to the lead AND the conversation
 * (X-Correlation-Id, else the agent identity), so a verification made in one conversation cannot be used in another.
 * A proven address stays usable in that conversation for CONTACT_VERIFICATION_VALIDITY_MS; once recorded on an
 * order (set_contact_details) the order keeps its own stamp (order_contacts.email_verified_at / phone_verified_at).
 */
export type ContactVerificationChannel = 'email' | 'phone';

export interface ContactVerification {
  id: string;
  leadId: string;
  /** HMAC of the conversation key: a code or a verification works only in the conversation that asked for it. */
  conversationKeyHash: string;
  channel: ContactVerificationChannel;
  /** HMAC of the normalized e-mail / E.164 mobile. */
  valueHash: string;
  /** HMAC of the code, bound to this row id (same derivation as the portal sign-in codes). */
  codeHash: string;
  createdAt: Date;
  /** The code can be entered until then. */
  expiresAt: Date;
  /** Codes entered against this challenge (right or wrong); counted atomically before comparing. */
  attempts: number;
  maxAttempts: number;
  /** Set once the right code was entered. */
  verifiedAt: Date | null;
  /** The proven address can be used in this conversation until then. */
  verifiedUntil: Date | null;
  /** Superseded by a newer code of the same conversation and channel (a corrected address, a resend). */
  invalidatedAt: Date | null;
}

/** How long a proven address stays usable in its conversation (a quote is valid 24 h by default). */
export const CONTACT_VERIFICATION_VALIDITY_MS = 24 * 3_600_000;
/** Codes sent per conversation per hour (a corrected address and a resend fit; an LLM loop does not). */
export const CONTACT_CODES_PER_CONVERSATION_HOUR = 5;

export type ContactHashPurpose = 'conv' | 'email' | 'phone';

/** HMAC-SHA256 hex with the account pepper (AUTH_CODE_PEPPER); `purpose` separates the hash families. */
export const contactHash = (pepper: string, purpose: ContactHashPurpose, value: string) =>
  pepperHash(pepper, `contact_verification:${purpose}`, value);

/**
 * Conversation key: the client's X-Correlation-Id (web conversation id), else the agent identity together with the
 * lead (an orchestrated agent without a correlation id serves many customers: each lead is its own conversation).
 */
export function contactConversationKey(
  ref: { agentId: string; clientCorrelationId: string | null },
  leadId: string,
): string {
  return ref.clientCorrelationId ? `cid:${ref.clientCorrelationId}` : `agent:${ref.agentId}:lead:${leadId}`;
}

/** «123 456» / «123-456» → `123456`; anything that is not 6 digits → null. */
export const normalizeContactCode = normalizeLookupCode;

// ---------------------------------------------------------------- customer copy (neutral Spanish, tú)

/** Before a quote, when no e-mail was verified in this conversation yet. */
export const EMAIL_VERIFICATION_REQUEST_ES =
  'Antes de preparar tu cotización necesito tu correo. Te voy a mandar un código de 6 dígitos para confirmar que es ' +
  'tuyo: ahí te llegan la confirmación del pago, tu factura y el acceso a Mi cuenta. ¿Cuál es tu correo?';
/** After the e-mail code was sent (owner-approved wording). */
export const EMAIL_CODE_SENT_ES =
  'Te mandé un código de 6 dígitos a tu correo. Escríbelo aquí para confirmar que es tuyo. Si no te llegó, revisa ' +
  'spam o dime si el correo está mal y lo corregimos.';
export const PHONE_CODE_SENT_ES =
  'Te mandé un código de 6 dígitos por WhatsApp a ese celular. Escríbelo aquí para confirmar que es tuyo. Si no te ' +
  'llegó, dime si el número está mal y lo corregimos.';
export const EMAIL_VERIFIED_ES = 'Listo, tu correo quedó confirmado.';
export const PHONE_VERIFIED_ES = 'Listo, tu celular quedó confirmado.';
export const CONTACT_CODE_INVALID_ES =
  'Ese código no coincide. Revísalo y escríbelo de nuevo, o dime si quieres que te mande uno nuevo.';
export const CONTACT_CODE_EXPIRED_ES = 'Ese código ya venció. Si quieres, te mando uno nuevo.';
export const CONTACT_CODE_ATTEMPTS_ES =
  'Se ingresaron demasiados códigos incorrectos. Si quieres, te mando un código nuevo; si el correo o el número ' +
  'estaba mal, dime el correcto.';
export const CONTACT_CODE_LOCKED_ES =
  'Por seguridad no puedo verificar ese dato por ahora porque hubo demasiados intentos. Podemos seguir con otro ' +
  'correo, o puedes intentarlo de nuevo más tarde.';
export const CONTACT_CODE_NOT_REQUESTED_ES =
  'Todavía no te mandé un código en esta conversación. ¿Me confirmas tu correo para enviártelo?';
export const CONTACT_CODE_RATE_LIMITED_ES =
  'Ya te mandé varios códigos hace poco. Revisa tu bandeja de entrada y spam; si en unos minutos no llega, te mando ' +
  'otro o lo intentamos con otro correo.';
export const EMAIL_VERIFICATION_UNAVAILABLE_ES =
  'En este momento no puedo enviarte el código de verificación, así que no puedo continuar con la compra desde ' +
  'aquí. Si quieres, una persona del equipo te ayuda.';
/** A typed mobile cannot be verified (no WhatsApp authentication template configured): continue with the e-mail. */
export const PHONE_VERIFICATION_UNAVAILABLE_ES =
  'Por ahora no puedo confirmar celulares desde aquí, así que seguimos solo con tu correo: ahí te llegan todos los ' +
  'avisos.';
export const CONTACT_CODE_SEND_FAILED_ES =
  'No pude enviar el código en este momento. ¿Lo intento de nuevo en un momento, o prefieres usar otro correo?';
/** set_contact_details / set_billing_details with an e-mail that was not verified in this conversation. */
export const EMAIL_NOT_VERIFIED_ES =
  'Antes de anotar ese correo necesito confirmar que es tuyo: te voy a mandar un código de 6 dígitos.';
export const PHONE_NOT_VERIFIED_ES =
  'Antes de anotar ese celular necesito confirmar que es tuyo: te voy a mandar un código de 6 dígitos por WhatsApp.';

/** E-mail with the code (sent directly, like the sign-in codes: a code that waits for approval is useless). */
export function contactCodeEmailEs(code: string, ttlMinutes: number): { subject: string; text: string } {
  return {
    subject: 'Tu código para confirmar tu correo',
    text:
      `Tu código es ${code}. Vence en ${ttlMinutes} minutos.\n\n` +
      'Escríbelo en la conversación con nuestro asistente para confirmar que este correo es tuyo. Ahí te ' +
      'enviaremos la confirmación del pago, tu factura y el acceso a Mi cuenta.\n\n' +
      'Si no lo pediste, ignora este correo: sin el código nadie puede usar tu dirección.',
  };
}
