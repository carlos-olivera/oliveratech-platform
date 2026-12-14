/**
 * Delivery of a mobile verification code (verify a mobile typed in the web chat). The only adapter sends a WhatsApp
 * AUTHENTICATION template (WHATSAPP_CONTACT_CODE_TEMPLATE, approved in WhatsApp Manager); without it the port is
 * not configured and typed mobiles cannot be verified (phone_verification_unavailable). An SMS provider would be
 * another adapter of this port. Implementations never log the number or the code.
 */
export type PhoneCodeSendResult =
  { ok: true } | { ok: false; reason: 'not_configured' | 'not_approved' | 'rejected' | 'unavailable' };

export interface PhoneCodeSender {
  /** Configured at all (a template name / provider is set). Approval may still be checked on each send. */
  readonly configured: boolean;
  /** `to`: E.164 mobile. `code`: the 6 digits (PII-free, but never logged). */
  send(to: string, code: string): Promise<PhoneCodeSendResult>;
}

export const NOT_CONFIGURED_PHONE_CODES: PhoneCodeSender = {
  configured: false,
  send: async () => ({ ok: false, reason: 'not_configured' }),
};
