import { randomInt } from 'node:crypto';
import { maskEmail, maskPhone, normalizeEmail, otpCodeHash, safeEqual } from '../domain/accounts.js';
import {
  CONTACT_CODE_ATTEMPTS_ES,
  CONTACT_CODE_EXPIRED_ES,
  CONTACT_CODE_INVALID_ES,
  CONTACT_CODE_LOCKED_ES,
  CONTACT_CODE_NOT_REQUESTED_ES,
  CONTACT_CODE_RATE_LIMITED_ES,
  CONTACT_CODE_SEND_FAILED_ES,
  CONTACT_CODES_PER_CONVERSATION_HOUR,
  CONTACT_VERIFICATION_VALIDITY_MS,
  contactCodeEmailEs,
  contactConversationKey,
  contactHash,
  type ContactVerificationChannel,
  EMAIL_CODE_SENT_ES,
  EMAIL_NOT_VERIFIED_ES,
  EMAIL_VERIFICATION_REQUEST_ES,
  EMAIL_VERIFICATION_UNAVAILABLE_ES,
  EMAIL_VERIFIED_ES,
  normalizeContactCode,
  PHONE_CODE_SENT_ES,
  PHONE_NOT_VERIFIED_ES,
  PHONE_VERIFICATION_UNAVAILABLE_ES,
  PHONE_VERIFIED_ES,
} from '../domain/contact-verification.js';
import { DomainError, notFound } from '../domain/errors.js';
import type { Lead } from '../domain/model.js';
import {
  CONTACT_EMAIL_INVALID_ES,
  CONTACT_PHONE_INVALID_ES,
  normalizeContactPhone,
} from '../domain/order-contact.js';
import { accountsOf, type AppContext, phoneCodesOf, waRequireContactEmail } from './context.js';
import { OTP_FAILURES_PER_EMAIL_DAY } from './customer-auth-service.js';
import { contactRuleOf, whatsappNumberOf } from './order-contact-service.js';

const MIN_15 = 15 * 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Never escalate on these errors: the customer fixes the address or asks for a new code. */
const NO_ESCALATION =
  'Never invent a code and never repeat a code back to the customer. Do not open a case or escalate because of this.';

/**
 * The conversation a tool call belongs to: the client's X-Correlation-Id (ElevenLabs conversation id), else the agent
 * identity; plus the customer bound to it by a "Mi cuenta" handoff (whose verified contacts need no new code).
 */
export interface ContactConversation {
  agentId: string;
  clientCorrelationId: string | null;
  boundCustomerId: string | null;
}

/**
 * Contact verification (owner rule, 14 Dec 2026): «Un correo siempre se verifica por OTP. Un celular que se ingresa
 * desde la web se verifica por OTP. Solo el celular que se ingresa desde WhatsApp no se verifica.»
 *
 * Reuses the portal OTP machinery (AUTH_CODE_PEPPER HMACs, `otpCodeHash`, the AUTH_OTP_* TTL, attempts and per-address
 * limits, the daily wrong-code brake, the portal e-mail sender) with codes bound to the lead and the conversation.
 * Tool results never carry the code or its hash: the code travels only by e-mail (or WhatsApp) to the customer, who
 * types it in the chat. Logs carry outcomes only (never the address, the code or the conversation id).
 */
export class ContactVerificationService {
  constructor(private readonly ctx: AppContext) {}

  private get phoneCodes() {
    return phoneCodesOf(this.ctx);
  }

  private get pepper(): string | null {
    return accountsOf(this.ctx).pepper;
  }

  /** E-mail codes can be sent: AUTH_CODE_PEPPER and the e-mail sender are configured. */
  get emailAvailable(): boolean {
    return !!this.pepper && accountsOf(this.ctx).email.configured;
  }

  /** Typed mobiles can be verified: a phone-code adapter (WhatsApp authentication template) is configured. */
  get phoneAvailable(): boolean {
    return !!this.pepper && this.phoneCodes.configured;
  }

  private convHash(pepper: string, c: ContactConversation, leadId: string): string {
    return contactHash(pepper, 'conv', contactConversationKey(c, leadId));
  }

  private get limits() {
    const a = accountsOf(this.ctx);
    return (
      a.contactCodes ?? {
        perValue15m: a.otp.perEmail15m,
        perValueDay: a.otp.perEmailDay,
        perConversationHour: CONTACT_CODES_PER_CONVERSATION_HOUR,
      }
    );
  }

  private async requireLead(leadId: string): Promise<Lead> {
    const lead = await this.ctx.repos.leads.get(leadId);
    if (!lead || lead.erasedAt) throw notFound('Lead', leadId);
    return lead;
  }

  private emailUnavailable(): DomainError {
    return new DomainError('email_verification_unavailable', 'E-mail verification codes cannot be sent', {
      customer_message: EMAIL_VERIFICATION_UNAVAILABLE_ES,
      next_step:
        'Say customer_message word for word. Do NOT create a quote or issue a charge: without a verified e-mail the ' +
        'purchase cannot continue. Offer a person; only if the customer accepts, escalate_to_human (or open_case).',
    });
  }

  private phoneUnavailable(): DomainError {
    return new DomainError('phone_verification_unavailable', 'Mobile numbers cannot be verified here', {
      customer_message: PHONE_VERIFICATION_UNAVAILABLE_ES,
      next_step:
        'Say customer_message word for word and continue with the verified e-mail only: call set_contact_details ' +
        'WITHOUT contact_phone. Do not ask for a mobile again. ' +
        NO_ESCALATION,
    });
  }

  /**
   * send_contact_code: a 6-digit code to the e-mail (or, for a typed mobile, by WhatsApp), bound to the lead and the
   * conversation. A new code supersedes the conversation's previous open code of that channel (a corrected address,
   * a resend). Limits (DB-backed): AUTH_OTP_PER_EMAIL_15MIN / _DAY per address, CONTACT_CODES_PER_CONVERSATION_HOUR per
   * conversation, and OTP_FAILURES_PER_EMAIL_DAY wrong codes per address and day.
   */
  async sendCode(input: {
    leadId: string;
    conversation: ContactConversation;
    channel: ContactVerificationChannel;
    value: string;
  }) {
    const { repos, clock, ids } = this.ctx;
    const pepper = this.pepper;
    const lead = await this.requireLead(input.leadId);
    const isEmail = input.channel === 'email';
    const value = isEmail ? normalizeEmail(input.value) : normalizeContactPhone(input.value);
    if (!value) {
      throw new DomainError('datos_contacto_invalidos', 'Contact value is not valid', {
        problems: [isEmail ? 'invalid:contact_email' : 'invalid:contact_phone'],
        customer_message: isEmail ? CONTACT_EMAIL_INVALID_ES : CONTACT_PHONE_INVALID_ES,
        next_step:
          'Say customer_message word for word, then call send_contact_code with the corrected value.',
      });
    }
    const masked = isEmail ? { email_masked: maskEmail(value) } : { phone_masked: maskPhone(value) };
    // The WhatsApp sender's own number is proven by WhatsApp: no code.
    if (!isEmail && value === whatsappNumberOf(lead)) {
      return {
        status: 'not_needed' as const,
        channel: input.channel,
        ...masked,
        next_step:
          'This is the WhatsApp number of this conversation: it needs no code. Record it with set_contact_details ' +
          'use_whatsapp_number=true (never type the number).',
      };
    }
    if (await this.isVerified(input.leadId, input.conversation, input.channel, value)) {
      return {
        status: 'already_verified' as const,
        channel: input.channel,
        ...masked,
        next_step: 'Already verified in this conversation: continue (no new code is needed).',
      };
    }
    if (isEmail ? !this.emailAvailable : !this.phoneAvailable) {
      this.ctx.logger.info('contact code', { channel: input.channel, outcome: 'unavailable' });
      throw isEmail ? this.emailUnavailable() : this.phoneUnavailable();
    }
    const p = pepper as string;
    const conv = this.convHash(p, input.conversation, lead.id);
    const valueHash = contactHash(p, input.channel, value);
    const now = clock.now();
    const o = accountsOf(this.ctx).otp;
    const lim = this.limits;
    const ago = (ms: number) => new Date(now.getTime() - ms);
    if (
      (await repos.contactVerifications.sumAttemptsForValueSince(input.channel, valueHash, ago(DAY))) >=
      OTP_FAILURES_PER_EMAIL_DAY
    ) {
      this.ctx.logger.warn('contact code refused: too many wrong codes for this address today');
      throw new DomainError('contact_code_attempts_exceeded', 'Too many wrong codes for this address today', {
        locked: true,
        customer_message: CONTACT_CODE_LOCKED_ES,
        next_step:
          'Say customer_message word for word. Do not send another code to this address today; another address may ' +
          'be verified with send_contact_code. ' +
          NO_ESCALATION,
      });
    }
    if (
      (await repos.contactVerifications.countForValueSince(input.channel, valueHash, ago(MIN_15))) >=
        lim.perValue15m ||
      (await repos.contactVerifications.countForValueSince(input.channel, valueHash, ago(DAY))) >=
        lim.perValueDay ||
      (await repos.contactVerifications.countForConversationSince(conv, ago(HOUR))) >= lim.perConversationHour
    ) {
      this.ctx.logger.info('contact code', { channel: input.channel, outcome: 'rate_limited' });
      throw new DomainError('contact_code_rate_limited', 'Too many codes sent; wait a few minutes', {
        customer_message: CONTACT_CODE_RATE_LIMITED_ES,
        next_step:
          'Say customer_message word for word. Do not call send_contact_code again for a few minutes; when the ' +
          'customer types the code, call verify_contact_code. ' +
          NO_ESCALATION,
      });
    }
    const id = ids.next('cvc');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.ctx.tx.run(async (tx) => {
      // A new code supersedes the previous open one (DB: at most one open code per lead, conversation, channel).
      await tx.contactVerifications.invalidateOpen(lead.id, conv, input.channel, now);
      await tx.contactVerifications.insert({
        id,
        leadId: lead.id,
        conversationKeyHash: conv,
        channel: input.channel,
        valueHash,
        codeHash: otpCodeHash(p, id, code),
        createdAt: now,
        expiresAt: new Date(now.getTime() + o.ttlMinutes * 60_000),
        attempts: 0,
        maxAttempts: o.maxAttempts,
        verifiedAt: null,
        verifiedUntil: null,
        invalidatedAt: null,
      });
    });
    // Sent directly, like the sign-in codes (a code that waits for approval is useless), and awaited: the agent
    // must not tell the customer a code is on its way when the provider refused it.
    const sent = isEmail
      ? await accountsOf(this.ctx)
          .email.send({
            to: value,
            from: 'auth',
            tag: 'contact_verification',
            ...contactCodeEmailEs(code, o.ttlMinutes),
            idempotencyKey: `contact-code-${id}`,
          })
          .then((r) => (r.ok ? { ok: true as const } : { ok: false as const, reason: 'rejected' as const }))
          .catch(() => ({ ok: false as const, reason: 'unavailable' as const }))
      : await this.phoneCodes
          .send(value, code)
          .catch(() => ({ ok: false as const, reason: 'unavailable' as const }));
    if (!sent.ok) {
      await repos.contactVerifications.invalidateOpen(lead.id, conv, input.channel, clock.now());
      this.ctx.logger.warn('contact code not sent', { channel: input.channel, reason: sent.reason });
      if (!isEmail && (sent.reason === 'not_configured' || sent.reason === 'not_approved'))
        throw this.phoneUnavailable();
      throw new DomainError('contact_code_send_failed', 'The code could not be sent', {
        customer_message: CONTACT_CODE_SEND_FAILED_ES,
        next_step:
          'Say customer_message word for word. If the customer wants, call send_contact_code again in a moment (or ' +
          'with another address). ' +
          NO_ESCALATION,
      });
    }
    this.ctx.logger.info('contact code', { channel: input.channel, outcome: 'sent' });
    return {
      status: 'code_sent' as const,
      channel: input.channel,
      ...masked,
      expires_in_minutes: o.ttlMinutes,
      customer_message: isEmail ? EMAIL_CODE_SENT_ES : PHONE_CODE_SENT_ES,
      next_step:
        'Say customer_message word for word and WAIT for the customer to type the 6 digits; then call ' +
        'verify_contact_code with exactly what they typed. If the customer says the address is wrong, call ' +
        'send_contact_code with the corrected one (the previous code stops working). ' +
        NO_ESCALATION,
    };
  }

  /**
   * verify_contact_code: the code the customer typed, against the newest open code of the lead in THIS
   * conversation. Distinct errors: not requested, expired, wrong (attempts left), too many attempts (this code, or
   * OTP_FAILURES_PER_EMAIL_DAY for the address today). The attempt is counted atomically before comparing.
   */
  async verifyCode(input: {
    leadId: string;
    conversation: ContactConversation;
    code: string;
    channel: ContactVerificationChannel | null;
  }) {
    const { repos, clock } = this.ctx;
    const pepper = this.pepper;
    await this.requireLead(input.leadId);
    if (!pepper) throw this.emailUnavailable();
    const conv = this.convHash(pepper, input.conversation, input.leadId);
    const pending = await repos.contactVerifications.latestPending(input.leadId, conv, input.channel);
    const outcome = (o: string) => this.ctx.logger.info('contact code verification', { outcome: o });
    if (!pending) {
      outcome('not_requested');
      throw new DomainError('contact_code_not_requested', 'No code was sent in this conversation', {
        customer_message: CONTACT_CODE_NOT_REQUESTED_ES,
        next_step:
          'Say customer_message word for word; with the address the customer confirms, call send_contact_code. ' +
          NO_ESCALATION,
      });
    }
    const expired = () => {
      outcome('expired');
      return new DomainError('contact_code_expired', 'The code expired', {
        channel: pending.channel,
        customer_message: CONTACT_CODE_EXPIRED_ES,
        next_step:
          'Say customer_message word for word. If the customer wants a new code, call send_contact_code again with ' +
          'the same address. ' +
          NO_ESCALATION,
      });
    };
    const exhausted = (locked: boolean) => {
      outcome(locked ? 'locked' : 'attempts_exceeded');
      return new DomainError('contact_code_attempts_exceeded', 'Too many wrong codes', {
        channel: pending.channel,
        locked,
        customer_message: locked ? CONTACT_CODE_LOCKED_ES : CONTACT_CODE_ATTEMPTS_ES,
        next_step: locked
          ? 'Say customer_message word for word. This address cannot be verified again today; another address can ' +
            '(send_contact_code). ' +
            NO_ESCALATION
          : 'Say customer_message word for word. If the customer wants, call send_contact_code again (a new code), ' +
            'with the corrected address if it was wrong. ' +
            NO_ESCALATION,
      });
    };
    const now = clock.now();
    if (now.getTime() >= pending.expiresAt.getTime()) throw expired();
    if (pending.attempts >= pending.maxAttempts) throw exhausted(false);
    // Brake across codes: too many wrong codes for this address today → no more checks.
    if (
      (await repos.contactVerifications.sumAttemptsForValueSince(
        pending.channel,
        pending.valueHash,
        new Date(now.getTime() - DAY),
      )) >= OTP_FAILURES_PER_EMAIL_DAY
    ) {
      await repos.contactVerifications.invalidateOpen(input.leadId, conv, pending.channel, now);
      throw exhausted(true);
    }
    const code = normalizeContactCode(input.code);
    const counted = await repos.contactVerifications.registerAttempt(pending.id, now);
    if (!counted) {
      // Lost a race with another attempt or with the clock.
      if (clock.now().getTime() >= pending.expiresAt.getTime()) throw expired();
      throw exhausted(false);
    }
    if (!code || !safeEqual(otpCodeHash(pepper, counted.id, code), counted.codeHash)) {
      if (counted.attempts >= counted.maxAttempts) throw exhausted(false);
      outcome('invalid');
      throw new DomainError('contact_code_invalid', 'The code does not match', {
        channel: counted.channel,
        attempts_left: counted.maxAttempts - counted.attempts,
        customer_message: CONTACT_CODE_INVALID_ES,
        next_step:
          'Say customer_message word for word and wait: call verify_contact_code again with what the customer ' +
          'types, or send_contact_code if they want a new code. ' +
          NO_ESCALATION,
      });
    }
    // Single use: only one concurrent verification wins.
    if (
      !(await repos.contactVerifications.markVerified(
        counted.id,
        now,
        new Date(now.getTime() + CONTACT_VERIFICATION_VALIDITY_MS),
      ))
    ) {
      outcome('already_used');
      throw new DomainError('contact_code_not_requested', 'The code was already used or replaced', {
        customer_message: CONTACT_CODE_NOT_REQUESTED_ES,
        next_step: 'Call send_contact_code again if the address is not verified yet. ' + NO_ESCALATION,
      });
    }
    outcome('verified');
    const isEmail = counted.channel === 'email';
    return {
      status: 'verified' as const,
      channel: counted.channel,
      customer_message: isEmail ? EMAIL_VERIFIED_ES : PHONE_VERIFIED_ES,
      next_step: isEmail
        ? 'The e-mail is verified for this conversation. Continue where you were (create_quote if there is no quote ' +
          'yet). Use EXACTLY this address in set_contact_details (and as invoice_email, if any): a different one needs ' +
          'its own code.'
        : 'The mobile is verified for this conversation: record it with set_contact_details contact_phone (the same ' +
          'number).',
    };
  }

  /**
   * Whether `value` (e-mail or E.164 mobile, normalized) may be used for this lead in this conversation: a live
   * verification of this conversation, a verified contact of the customer bound to it ("Mi cuenta"), or — mobile
   * only — the lead's own WhatsApp number.
   */
  async isVerified(
    leadId: string,
    conversation: ContactConversation | null,
    channel: ContactVerificationChannel,
    value: string,
  ): Promise<boolean> {
    const { repos, clock } = this.ctx;
    if (channel === 'phone' && value === whatsappNumberOf(await repos.leads.get(leadId))) return true;
    if (!conversation) return false;
    if (await this.boundContactVerified(leadId, conversation, channel, value)) return true;
    const pepper = this.pepper;
    if (!pepper) return false;
    const rows = await repos.contactVerifications.listVerified(
      leadId,
      this.convHash(pepper, conversation, leadId),
      channel,
      clock.now(),
      contactHash(pepper, channel, value),
    );
    return rows.length > 0;
  }

  /** A verified, active contact of the customer bound to the conversation (its lead only). */
  private async boundContactVerified(
    leadId: string,
    conversation: ContactConversation,
    channel: ContactVerificationChannel,
    value: string | null,
  ): Promise<boolean> {
    if (!conversation.boundCustomerId) return false;
    const { repos } = this.ctx;
    const customer = await repos.customers.get(conversation.boundCustomerId);
    if (!customer || customer.erasedAt || customer.leadId !== leadId) return false;
    return (await repos.contacts.listForCustomer(customer.id)).some(
      (c) =>
        c.kind === channel && !c.removedAt && c.verifiedAt !== null && (value === null || c.value === value),
    );
  }

  /** Any e-mail verified for this lead in this conversation (or a verified e-mail of the bound customer). */
  async hasVerifiedEmail(leadId: string, conversation: ContactConversation): Promise<boolean> {
    if (await this.boundContactVerified(leadId, conversation, 'email', null)) return true;
    const pepper = this.pepper;
    if (!pepper) return false;
    const rows = await this.ctx.repos.contactVerifications.listVerified(
      leadId,
      this.convHash(pepper, conversation, leadId),
      'email',
      this.ctx.clock.now(),
    );
    return rows.length > 0;
  }

  /**
   * create_quote / request_renewal_quote: when the channel needs a contact e-mail (web; WhatsApp while
   * OT_WA_REQUIRE_CONTACT_EMAIL=true) an e-mail must be verified in this conversation first. Nothing is created.
   */
  async assertQuoteReady(leadId: string, conversation: ContactConversation): Promise<void> {
    const lead = await this.requireLead(leadId);
    const needsEmail = contactRuleOf(lead) === 'web' || waRequireContactEmail(this.ctx);
    if (!needsEmail || (await this.hasVerifiedEmail(leadId, conversation))) return;
    if (!this.emailAvailable) throw this.emailUnavailable();
    throw new DomainError('email_not_verified', 'Verify the customer e-mail before the quote', {
      required: 'contact_email',
      customer_message: EMAIL_VERIFICATION_REQUEST_ES,
      next_step:
        'Say customer_message word for word and wait for the e-mail. Read it back ("Anoto: correo {correo}. ¿Es ' +
        'correcto?"), then call send_contact_code (channel email) and follow its next_step; after verify_contact_code ' +
        'returns verified, call create_quote again with the same arguments. ' +
        NO_ESCALATION,
    });
  }

  /** The error of a contact e-mail / mobile that was not verified in this conversation (set_contact_details, billing). */
  notVerifiedError(channel: ContactVerificationChannel, field: string): DomainError {
    if (channel === 'phone' && !this.phoneAvailable) return this.phoneUnavailable();
    if (channel === 'email' && !this.emailAvailable) return this.emailUnavailable();
    return new DomainError(
      channel === 'email' ? 'email_not_verified' : 'phone_not_verified',
      channel === 'email'
        ? 'The e-mail was not verified in this conversation'
        : 'The mobile was not verified in this conversation',
      {
        field,
        customer_message: channel === 'email' ? EMAIL_NOT_VERIFIED_ES : PHONE_NOT_VERIFIED_ES,
        next_step:
          `Say customer_message word for word, call send_contact_code (channel ${channel}) with that ${channel === 'email' ? 'e-mail' : 'mobile'}, ` +
          'wait for the 6 digits and call verify_contact_code; then repeat this call with the same value. ' +
          NO_ESCALATION,
      },
    );
  }
}
