import { discountStepNextStep, discountStepOf } from '../domain/discount-code.js';
import { maskEmail, maskPhone, normalizeEmail, normalizePhone } from '../domain/accounts.js';
import { DomainError, notFound } from '../domain/errors.js';
import type { Lead, Order } from '../domain/model.js';
import {
  CONTACT_EMAIL_INVALID_ES,
  CONTACT_EMAIL_ON_NEW_DOMAIN_ES,
  CONTACT_LOCKED_ES,
  CONTACT_PHONE_INVALID_ES,
  type ContactChannelRule,
  contactRequestWebEs,
  contactRequestWhatsAppEs,
  emailOnDomain,
  normalizeContactPhone,
  type OrderContact,
} from '../domain/order-contact.js';
import { PAID_OR_LATER } from '../domain/order/state-machine.js';
import type { Repos } from '../ports/repositories.js';
import { BILLING_QUESTION_ES } from './billing-identity-service.js';
import type { ContactConversation, ContactVerificationService } from './contact-verification-service.js';
import { type AppContext, invoicingOf, waRequireContactEmail } from './context.js';

/** The lead's WhatsApp number (E.164) when the purchase comes from a WhatsApp lead; else null (web rule). */
export function whatsappNumberOf(lead: Lead | null): string | null {
  if (!lead || lead.erasedAt || lead.contactChannel !== 'whatsapp' || !lead.contactHandle) return null;
  return normalizePhone(lead.contactHandle);
}

export function contactRuleOf(lead: Lead | null): ContactChannelRule {
  return whatsappNumberOf(lead) ? 'whatsapp' : 'web';
}

/** Every e-mail (and a typed mobile) must be verified in the conversation before set_contact_details takes it. */
const VERIFY_FIRST =
  'The e-mail must be one verified in this conversation (send_contact_code → verify_contact_code; the one verified ' +
  'before the quote is fine); a typed mobile too. ';

function contactNextStep(rule: ContactChannelRule, requireEmail: boolean): string {
  if (rule === 'web')
    return (
      'Say customer_message to the customer word for word and wait for the answer. Read the data back ("Anoto: ' +
      'correo {correo}[, celular {celular}]. ¿Es correcto?") and, only after the customer says yes, call ' +
      'set_contact_details with contact_email (and contact_phone if given) and customer_confirmed=true. ' +
      VERIFY_FIRST +
      'Then call issue_charge again with the same quote_id. Do not open a case or escalate because of this.'
    );
  return (
    'Say customer_message to the customer word for word and wait for the answer. If the customer accepts the ' +
    'number, send use_whatsapp_number=true (never type the number yourself). ' +
    (requireEmail
      ? 'A contact e-mail is REQUIRED too (the confirmation goes by e-mail): read it back first ("Anoto: correo ' +
        '{correo}. ¿Es correcto?") and send it as contact_email. '
      : 'Add contact_email only if the customer gave one, read back first ("Anoto: correo {correo}. ¿Es correcto?"). ') +
    'Call set_contact_details with customer_confirmed=true only after the yes, then issue_charge again with the ' +
    'same quote_id. ' +
    VERIFY_FIRST +
    'Do not open a case or escalate because of this.'
  );
}

/** Masked view for agents (never the raw values). */
export function presentOrderContact(c: OrderContact | null) {
  return {
    email_masked: c?.email ? maskEmail(c.email) : null,
    phone_masked: c?.phone ? maskPhone(c.phone) : null,
    phone_source: c?.phoneSource ?? null,
    email_verified: !!c?.email && !!c.emailVerifiedAt,
    phone_verified: !!c?.phone && !!c.phoneVerifiedAt,
  };
}

/**
 * Contact details of a purchase (order_contacts): captured and read back before the QR, per channel (web: e-mail
 * required + optional mobile; WhatsApp: the WhatsApp number confirmed, e-mail optional). Values are PII: never
 * logged, audited or sent to analytics; agents only see them masked.
 */
export class OrderContactService {
  constructor(
    private readonly ctx: AppContext,
    private readonly verification: ContactVerificationService,
  ) {}

  async set(input: {
    orderId: string;
    contactEmail: string | null;
    contactPhone: string | null;
    useWhatsAppNumber: boolean;
    /** Customer-scoped conversation ("Mi cuenta"): only that customer's orders. */
    customerId?: string | null;
    /**
     * The conversation of the call: an e-mail (and a typed mobile) is taken only when verified in it. Null = nothing
     * new can be verified (only the WhatsApp number and values already stamped on the order are kept).
     */
    conversation: ContactConversation | null;
  }) {
    const { repos, clock } = this.ctx;
    const order = await repos.orders.get(input.orderId);
    if (!order) throw notFound('Order', input.orderId);
    if (input.customerId) {
      const customer = await repos.customers.get(input.customerId);
      if (!customer || customer.leadId !== order.leadId) throw notFound('Order', input.orderId);
    }
    const lead = await repos.leads.get(order.leadId);
    const rule = contactRuleOf(lead);
    if (await this.locked(repos, order)) {
      throw new DomainError('conflict', 'The QR was already issued: contact details are locked', {
        problems: ['locked'],
        customer_message: CONTACT_LOCKED_ES,
        next_step:
          'Say customer_message word for word. Only if the customer explicitly asks for a person, use open_case ' +
          '(category other). Never open a case or escalate on your own.',
      });
    }

    // A later call corrects what it carries; fields it omits keep the previous (confirmed) values.
    const previous = await repos.orderContacts.get(order.id);
    const problems: string[] = [];
    let customerMessage: string | null = null;
    const fail = (problem: string, message: string) => {
      problems.push(problem);
      customerMessage ??= message;
    };
    const domain = typeof order.facts.domain === 'string' ? order.facts.domain : null;
    let email: string | null = previous?.email ?? null;
    let emailVerifiedAt: Date | null = previous?.emailVerifiedAt ?? null;
    if (input.contactEmail !== null) {
      email = normalizeEmail(input.contactEmail);
      if (!email) fail('invalid:contact_email', CONTACT_EMAIL_INVALID_ES);
      else if (domain && order.operation === 'new' && emailOnDomain(email, domain)) {
        // That mailbox is created by the customer after the purchase: it cannot receive our notices.
        fail('contact_email_on_new_domain', CONTACT_EMAIL_ON_NEW_DOMAIN_ES);
        email = null;
      }
    }
    let phone: string | null = previous?.phone ?? null;
    let phoneSource: OrderContact['phoneSource'] = previous?.phoneSource ?? null;
    let phoneVerifiedAt: Date | null = previous?.phoneVerifiedAt ?? null;
    const wa = whatsappNumberOf(lead);
    if (input.useWhatsAppNumber) {
      if (!wa)
        fail('use_whatsapp_number_not_whatsapp_lead', contactRequestWebEs(this.verification.phoneAvailable));
      else {
        phone = wa;
        phoneSource = 'whatsapp';
      }
    } else if (input.contactPhone !== null) {
      phone = normalizeContactPhone(input.contactPhone);
      // The WhatsApp sender's own number typed out is still that number (trusted as is).
      phoneSource = phone ? (phone === wa ? 'whatsapp' : 'customer') : null;
      if (!phone) fail('invalid:contact_phone', CONTACT_PHONE_INVALID_ES);
    }
    if (problems.length === 0 && rule === 'web' && !email)
      fail('missing:contact_email', contactRequestWebEs(this.verification.phoneAvailable));
    const requireEmail = waRequireContactEmail(this.ctx);
    if (problems.length === 0 && rule === 'whatsapp' && !phone)
      fail('missing:contact_phone', contactRequestWhatsAppEs(requireEmail));
    if (problems.length === 0 && rule === 'whatsapp' && requireEmail && !email)
      fail('missing:contact_email', contactRequestWhatsAppEs(requireEmail));
    if (problems.length > 0) {
      throw new DomainError('datos_contacto_invalidos', 'Contact details not saved', {
        channel: rule,
        problems,
        customer_message: customerMessage,
        next_step:
          'Say customer_message to the customer word for word and wait for the answer. Then read the data back and ' +
          'call set_contact_details again with customer_confirmed=true. Do not open a case or escalate because of this.',
      });
    }

    // Owner rule (14 Dec 2026): every e-mail and every typed mobile is proven by a one-time code in this conversation;
    // only the WhatsApp sender's own number is trusted as is. An unchanged, already stamped value keeps its stamp.
    const now = clock.now();
    if (email && !(email === previous?.email && previous.emailVerifiedAt)) {
      if (!(await this.verification.isVerified(order.leadId, input.conversation, 'email', email)))
        throw this.verification.notVerifiedError('email', 'contact_email');
      emailVerifiedAt = now;
    }
    if (!email) emailVerifiedAt = null;
    if (phone && phoneSource === 'whatsapp') {
      phoneVerifiedAt =
        previous?.phone === phone && previous.phoneVerifiedAt ? previous.phoneVerifiedAt : now;
    } else if (phone && !(phone === previous?.phone && previous.phoneVerifiedAt)) {
      if (!(await this.verification.isVerified(order.leadId, input.conversation, 'phone', phone)))
        throw this.verification.notVerifiedError('phone', 'contact_phone');
      phoneVerifiedAt = now;
    }
    if (!phone) phoneVerifiedAt = null;

    const contact: OrderContact = {
      orderId: order.id,
      email,
      phone,
      phoneSource,
      confirmedAt: now,
      emailVerifiedAt,
      phoneVerifiedAt,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    // Re-checked right before writing: a QR issued meanwhile locks the contact.
    if (await this.locked(repos, order.id))
      throw new DomainError('conflict', 'The QR was already issued: contact details are locked', {
        problems: ['locked'],
        customer_message: CONTACT_LOCKED_ES,
        next_step: 'Say customer_message word for word. Never open a case or escalate on your own.',
      });
    await repos.orderContacts.upsert(contact);
    // Ids and outcome only: the values are PII.
    this.ctx.logger.info('order contact saved', {
      orderId: order.id,
      channel: rule,
      hasEmail: email !== null,
      hasPhone: phone !== null,
    });
    const billingMissing =
      invoicingOf(this.ctx).requireBillingIdentity && !(await repos.billingIdentities.get(order.id));
    // The discount-code question comes right before the QR (owner request, 17 Dec 2026): never straight to
    // issue_charge while it is pending (an agent's issue_charge refuses with discount_step_required).
    const quoteId = order.currentQuoteId ?? '(the quote of this order)';
    const quote = order.currentQuoteId ? await repos.quotes.get(order.currentQuoteId) : null;
    const step = quote ? discountStepOf(quote) : 'pending';
    return {
      status: 'saved' as const,
      contact: presentOrderContact(contact),
      discount_step: step,
      next_step: billingMissing
        ? 'Before the QR the invoice choice is still missing: in a NEW message ask the customer word for word: "' +
          BILLING_QUESTION_ES +
          '" and WAIT for the answer; record it with set_billing_details. After that: ' +
          discountStepNextStep(step, quoteId)
        : discountStepNextStep(step, quoteId),
    };
  }

  /** After a QR exists (any charge that is not a definitive failure) or a payment, the contact is fixed. */
  private async locked(repos: Repos, orderOrId: Order | string): Promise<boolean> {
    const order = typeof orderOrId === 'string' ? await repos.orders.get(orderOrId) : orderOrId;
    if (!order) return true;
    if (PAID_OR_LATER.includes(order.state) || order.state === 'charge_issued') return true;
    const charge = order.currentQuoteId ? await repos.charges.getByQuote(order.currentQuoteId) : null;
    return !!charge && charge.status !== 'failed' && charge.status !== 'creating';
  }
}

/**
 * issue_charge (ChargeService, after the billing check, before any provider call): refuses the QR until the
 * channel's contact is recorded AND verified — web: e-mail; WhatsApp: the confirmed number and, with
 * OT_WA_REQUIRE_CONTACT_EMAIL=true (`requireWaEmail`), an e-mail too. Every recorded e-mail and typed mobile must
 * carry its verification stamp (owner rule, 14 Dec 2026): `email_not_verified` / `phone_not_verified` otherwise. A
 * renewal for a customer whose account already has a VERIFIED contact (an e-mail / phone contact; for a mobile, also
 * the lead's own WhatsApp number) passes ("Mi cuenta" renewals).
 */
export async function assertContactReady(
  repos: Repos,
  order: Order,
  opts: { requireWaEmail: boolean; phoneVerification?: boolean },
): Promise<void> {
  const lead = await repos.leads.get(order.leadId);
  const rule = contactRuleOf(lead);
  const needed: Array<'email' | 'phone'> =
    rule === 'web' ? ['email'] : opts.requireWaEmail ? ['phone', 'email'] : ['phone'];
  const contact = await repos.orderContacts.get(order.id);
  const verifyAgain = (kind: 'email' | 'phone') =>
    new DomainError(
      kind === 'email' ? 'email_not_verified' : 'phone_not_verified',
      `The recorded contact ${kind === 'email' ? 'e-mail' : 'mobile'} is not verified; QR not issued`,
      {
        channel: rule,
        field: kind === 'email' ? 'contact_email' : 'contact_phone',
        charged: false,
        next_step:
          `Verify the ${kind === 'email' ? 'contact e-mail' : 'typed mobile'} first: send_contact_code (channel ${kind}) ` +
          'with it, wait for the 6 digits, verify_contact_code, then set_contact_details again with the same value ' +
          '(customer_confirmed=true) and issue_charge again with the same quote_id' +
          (kind === 'phone'
            ? ' (or set_contact_details without contact_phone: the mobile is optional on the web).'
            : '.') +
          ' Do not open a case or escalate because of this.',
      },
    );
  // An unverified value on the order is never used (even an optional mobile).
  if (contact?.email && !contact.emailVerifiedAt) throw verifyAgain('email');
  if (contact?.phone && !contact.phoneVerifiedAt) throw verifyAgain('phone');
  const has = new Set<'email' | 'phone'>();
  if (contact?.email) has.add('email');
  if (contact?.phone) has.add('phone');
  if (needed.some((k) => !has.has(k))) {
    const customer = await repos.customers.getByLead(order.leadId);
    const wa = whatsappNumberOf(lead);
    if (customer && !customer.erasedAt)
      for (const c of await repos.contacts.listForCustomer(customer.id))
        if (!c.removedAt && (c.verifiedAt || (c.kind === 'phone' && c.value === wa))) has.add(c.kind);
  }
  const missing = needed.filter((k) => !has.has(k));
  if (missing.length === 0) return;
  throw new DomainError(
    'datos_contacto_faltantes',
    'Contact details are required before the QR (set_contact_details)',
    {
      channel: rule,
      missing: missing.map((k) => (k === 'email' ? 'contact_email' : 'contact_phone')),
      customer_message:
        rule === 'web'
          ? contactRequestWebEs(opts.phoneVerification ?? false)
          : contactRequestWhatsAppEs(opts.requireWaEmail),
      next_step: contactNextStep(rule, opts.requireWaEmail),
    },
  );
}
