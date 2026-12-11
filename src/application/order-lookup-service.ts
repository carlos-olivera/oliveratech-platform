import { randomInt } from 'node:crypto';
import { normalizeEmail, safeEqual } from '../domain/accounts.js';
import type { Order } from '../domain/model.js';
import {
  type CustomerOrderStatus,
  customerOrderStatus,
  customerStatusMessage,
  customerStatusNextStep,
  LOOKUP_CODE_INVALID_MESSAGE_ES,
  LOOKUP_CODE_RATE_LIMITED_MESSAGE_ES,
  LOOKUP_CODE_SENT_MESSAGE_ES,
  LOOKUP_CODE_UNAVAILABLE_MESSAGE_ES,
  LOOKUP_RATE_LIMITED_MESSAGE_ES,
  lookupCodeEmailEs,
  NEED_CONTACT_EMAIL_MESSAGE_ES,
  NEED_DOMAIN_MESSAGE_ES,
  NO_ESCALATION_RULE,
  normalizeLookupDomain,
  ORDER_NOT_FOUND_MESSAGE_ES,
  qrLinkKey,
} from '../domain/order/customer-status.js';
import {
  deriveLookupCodeKey,
  lookupCodeHash,
  lookupHash,
  normalizeLookupCode,
  normalizeOrderRef,
  ORDER_LOOKUP_CODE_MAX_ATTEMPTS,
  ORDER_LOOKUP_CODE_TTL_MS,
} from '../domain/order-lookup-code.js';
import { WindowLimiter } from '../domain/rate-limit.js';
import { formatBoliviaNumericDateTime } from '../domain/time.js';
import { accountsOf, type AppContext } from './context.js';
import { isOrderPaid } from './orders.js';

/** find_my_order only looks at orders created in the last 30 days (a "recent purchase"). */
export const ORDER_LOOKUP_WINDOW_DAYS = 30;
/**
 * Per conversation: 5 lookups per 10 minutes. A real customer needs 2–3 (domain, then the contact e-mail, maybe a
 * corrected spelling) plus a re-check after a few minutes; 5 leaves room for that while an LLM looping on the tool,
 * or someone enumerating domains/e-mails from one chat, is stopped quickly.
 */
export const LOOKUPS_PER_CONVERSATION = 5;
export const LOOKUP_CONVERSATION_WINDOW_MS = 10 * 60_000;
/**
 * Per normalized domain, across all conversations: 10 lookups per hour. Opening new chats does not reset it, so
 * guessing the contact e-mail of a domain is limited to a handful of tries per hour; a real customer checking
 * their own purchase a few times stays far below it.
 */
export const LOOKUPS_PER_DOMAIN = 10;
export const LOOKUP_DOMAIN_WINDOW_MS = 3_600_000;
/**
 * send_order_lookup_code, per contact e-mail (keyed by its HMAC, never the address): 1 per 2 minutes and 3 per
 * hour — a slow inbox gets one resend, and nobody can flood a mailbox with codes from the chat. Per conversation:
 * 3 per hour — together with the 5-attempt cap per code, at most 15 guesses of a 1-in-a-million code per hour.
 */
export const CODE_SENDS_PER_EMAIL_2MIN = 1;
export const CODE_SENDS_PER_EMAIL_HOUR = 3;
export const CODE_SENDS_PER_CONVERSATION_HOUR = 3;

export type FindMyOrderStatus =
  CustomerOrderStatus | 'not_found' | 'need_contact_email' | 'need_domain' | 'code_invalid' | 'rate_limited';

export interface FindMyOrderResult {
  found: boolean;
  status: FindMyOrderStatus;
  /** Normalized domain, only when found (never a QR link). */
  domain?: string;
  customer_message: string;
  next_step: string;
}

/**
 * Coarse order status for customers: find_my_order (a NEW anonymous chat, second factor = contact e-mail or the
 * QR link this browser visit already showed) and the customer fields of get_order_status. Results never carry
 * ids, amounts, plans, QR links or contact data; logs carry the outcome only (no domain, no e-mail).
 *
 * Rate limits are in-memory per process (the platform runs a single instance); a restart resets them, which is
 * acceptable for a read-only, coarse answer. The executor's per-agent token bucket still applies on top.
 */
export class OrderLookupService {
  private readonly perConversation: WindowLimiter;
  private readonly perDomain: WindowLimiter;
  private readonly codePerEmail2m: WindowLimiter;
  private readonly codePerEmailHour: WindowLimiter;
  private readonly codePerConversation: WindowLimiter;
  /** Code e-mails in flight (sent detached: the answer must not depend on whether the e-mail has an order). */
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly ctx: AppContext) {
    this.perConversation = new WindowLimiter(
      LOOKUPS_PER_CONVERSATION,
      LOOKUP_CONVERSATION_WINDOW_MS,
      ctx.clock,
    );
    this.perDomain = new WindowLimiter(LOOKUPS_PER_DOMAIN, LOOKUP_DOMAIN_WINDOW_MS, ctx.clock);
    this.codePerEmail2m = new WindowLimiter(CODE_SENDS_PER_EMAIL_2MIN, 2 * 60_000, ctx.clock);
    this.codePerEmailHour = new WindowLimiter(CODE_SENDS_PER_EMAIL_HOUR, 3_600_000, ctx.clock);
    this.codePerConversation = new WindowLimiter(CODE_SENDS_PER_CONVERSATION_HOUR, 3_600_000, ctx.clock);
  }

  /** HMAC key of the one-time codes (ORDER_LOOKUP_CODE_KEY, else derived from AUTH_CODE_PEPPER); null = off. */
  private codeKey(): string | null {
    if (this.ctx.orderLookupCodeKey) return this.ctx.orderLookupCodeKey;
    const pepper = accountsOf(this.ctx).pepper;
    return pepper ? deriveLookupCodeKey(pepper) : null;
  }

  /** Waits for the code e-mails started so far (tests, shutdown). */
  async flush(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /**
   * send_order_lookup_code: for a customer who only remembers the contact e-mail. If an order created in the last
   * ORDER_LOOKUP_WINDOW_DAYS has that confirmed contact e-mail, a 6-digit code is e-mailed to it (sent directly,
   * like the sign-in codes: a code nobody approves in time is useless). The answer is ALWAYS the same (no oracle on
   * whether the e-mail bought anything); the e-mail goes out detached so the response time does not depend on it
   * either. Stored: HMACs only, bound to this conversation and the order. Never logged: the e-mail, the code.
   */
  async sendCode(input: { contactEmail: string; conversationId: string | null }) {
    const key = this.codeKey();
    const unavailable = {
      status: 'unavailable' as const,
      customer_message: LOOKUP_CODE_UNAVAILABLE_MESSAGE_ES,
      next_step:
        'Say customer_message word for word, then call find_my_order with the domain the customer gives. ' +
        NO_ESCALATION_RULE,
    };
    // Without a conversation id the code could not be bound to this chat: refuse (fail closed).
    if (!key || !input.conversationId) {
      this.ctx.logger.info('order lookup code', { outcome: 'unavailable' });
      return unavailable;
    }
    const { repos, clock, ids } = this.ctx;
    const convHash = lookupHash(key, 'conv', input.conversationId);
    const email = normalizeEmail(input.contactEmail);
    const emailKey = lookupHash(key, 'email', email ?? input.contactEmail.trim().toLowerCase());
    const limited =
      !this.codePerConversation.peek(convHash) ||
      !this.codePerEmail2m.peek(emailKey) ||
      !this.codePerEmailHour.peek(emailKey);
    if (limited) {
      this.ctx.logger.info('order lookup code', { outcome: 'rate_limited' });
      return {
        status: 'rate_limited' as const,
        customer_message: LOOKUP_CODE_RATE_LIMITED_MESSAGE_ES,
        next_step:
          'Say customer_message word for word. Do not call send_order_lookup_code again for a few minutes; when the ' +
          'customer dictates a code, call find_my_order with lookup_code. ' +
          NO_ESCALATION_RULE,
      };
    }
    this.codePerConversation.take(convHash);
    this.codePerEmail2m.take(emailKey);
    this.codePerEmailHour.take(emailKey);
    const since = new Date(clock.now().getTime() - ORDER_LOOKUP_WINDOW_DAYS * 86_400_000);
    const orderId = email ? await repos.orderContacts.findRecentOrderIdByEmail(email, since) : null;
    if (email && orderId) {
      const now = clock.now();
      const id = ids.next('olc');
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      await repos.orderLookupCodes.insert({
        id,
        orderId,
        conversationKeyHash: convHash,
        codeHash: lookupCodeHash(key, id, code),
        expiresAt: new Date(now.getTime() + ORDER_LOOKUP_CODE_TTL_MS),
        attempts: 0,
        consumedAt: null,
        createdAt: now,
      });
      const send = accountsOf(this.ctx)
        .email.send({
          to: email,
          from: 'notices',
          tag: 'order_lookup_code',
          ...lookupCodeEmailEs(code),
          idempotencyKey: `order-lookup-code-${id}`,
        })
        .then((r) => {
          if (!r.ok) this.ctx.logger.warn('order lookup code e-mail not sent', { reason: r.reason });
        })
        .catch((err: unknown) => this.ctx.logger.error('order lookup code e-mail failed', { err }))
        .finally(() => this.pending.delete(send));
      this.pending.add(send);
    }
    // Same log line either way (no outcome that tells whether the e-mail has an order).
    this.ctx.logger.info('order lookup code', { outcome: 'requested' });
    return {
      status: 'sent_if_found' as const,
      customer_message: LOOKUP_CODE_SENT_MESSAGE_ES,
      next_step:
        'Say customer_message word for word and wait. When the customer dictates the 6 digits, call find_my_order ' +
        'with lookup_code (digits only) in THIS conversation. Never say whether a purchase with that e-mail exists. ' +
        NO_ESCALATION_RULE,
    };
  }

  /**
   * Customer status of an order (same mapping and texts for both tools). `withAdminEmail`: the dns_pending
   * message names the admin address (same conversation only, where the customer gave it).
   */
  async customerView(
    order: Order,
    opts: {
      recheckTool: 'find_my_order' | 'get_order_status';
      withQrExpiry: boolean;
      withAdminEmail?: boolean;
    },
  ) {
    const { repos, clock } = this.ctx;
    const now = clock.now();
    const quote = order.currentQuoteId ? await repos.quotes.get(order.currentQuoteId) : null;
    const charge = quote ? await repos.charges.getByQuote(quote.id) : null;
    const qrExpiresAt = charge?.status === 'qr_issued' ? charge.expiresAt : null;
    const paymentWindowClosed =
      (quote !== null && now >= quote.validUntil) || (qrExpiresAt !== null && now >= qrExpiresAt);
    const setup = order.state === 'active' ? await repos.workspaceSetups.get(order.id) : null;
    const status = customerOrderStatus({
      state: order.state,
      paid: await isOrderPaid(repos, order),
      paymentWindowClosed,
      workspaceSetup: setup?.status ?? null,
    });
    const domain = typeof order.facts.domain === 'string' ? order.facts.domain : null;
    const contact = await repos.orderContacts.get(order.id);
    return {
      status,
      domain,
      customer_message: customerStatusMessage(status, {
        domain,
        // With the admin setup the licence-active e-mail is replaced by the account-created e-mail.
        confirmationEmailed: !!contact?.email && !setup,
        qrValidUntilBo:
          opts.withQrExpiry && status === 'pending_payment' && qrExpiresAt
            ? formatBoliviaNumericDateTime(qrExpiresAt)
            : null,
        dnsPending:
          status === 'dns_pending' && setup
            ? {
                adminEmail: (opts.withAdminEmail && order.confirmation?.values.adminEmail) || null,
                txtFound: setup.dnsTxtFoundAt !== null,
                mxFound: setup.dnsMxFoundAt !== null,
              }
            : null,
      }),
      next_step: customerStatusNextStep(status, opts.recheckTool),
    };
  }

  async find(input: {
    domain: string | null;
    contactEmail: string | null;
    qrLink: string | null;
    orderRef?: string | null;
    lookupCode?: string | null;
    /** The web conversation (client correlation id); the one-time code works only there. */
    conversationId?: string | null;
    /** Rate-limit key of the conversation (client correlation id, else the agent identity). */
    conversationKey: string;
  }): Promise<FindMyOrderResult> {
    const r = await this.lookup(input);
    // Outcome only: never the domain, the e-mail or the link.
    this.ctx.logger.info('find_my_order', { outcome: r.status });
    return r;
  }

  private async lookup(input: {
    domain: string | null;
    contactEmail: string | null;
    qrLink: string | null;
    orderRef?: string | null;
    lookupCode?: string | null;
    conversationId?: string | null;
    conversationKey: string;
  }): Promise<FindMyOrderResult> {
    const { repos, clock } = this.ctx;
    if (!this.perConversation.take(`conv:${input.conversationKey}`)) return rateLimited();
    const domain = input.domain !== null ? normalizeLookupDomain(input.domain) : null;
    if (input.domain !== null && !domain) return notFound();
    if (domain && !this.perDomain.take(`dom:${domain}`)) return rateLimited();
    const since = new Date(clock.now().getTime() - ORDER_LOOKUP_WINDOW_DAYS * 86_400_000);

    let order: Order | null;
    if (input.lookupCode) {
      // One-time code (send_order_lookup_code): valid only in this conversation, unexpired, under 5 attempts.
      order = await this.redeemCode(input.lookupCode, input.conversationId ?? null);
      if (!order) return codeInvalid();
      if (domain && orderDomain(order) !== domain) return codeInvalid();
    } else if (input.orderRef) {
      // The visible order reference (48 bits) + the domain of the same order: enough on its own (no e-mail).
      const ref = normalizeOrderRef(input.orderRef);
      if (!domain)
        return {
          found: false,
          status: 'need_domain',
          customer_message: NEED_DOMAIN_MESSAGE_ES,
          next_step:
            'Ask the customer word for word (customer_message), then call find_my_order again with the same order_ref ' +
            'and the domain. ' +
            NO_ESCALATION_RULE,
        };
      order = ref ? await repos.orders.findRecentByRef(ref, since) : null;
      // A reference of another domain looks exactly like an unknown one (no oracle).
      if (!order || orderDomain(order) !== domain) return notFound();
    } else if (input.qrLink !== null) {
      // An exact QR-link match is proof of possession (unguessable URL shown only to this visitor).
      const charge = await repos.charges.findByQrLink(qrLinkKey(input.qrLink));
      order = charge ? await repos.orders.get(charge.orderId) : null;
      if (order && domain && orderDomain(order) !== domain) order = null;
      if (!order) return notFound();
    } else if (domain) {
      order = await repos.orders.findRecentByDomain(domain, since);
      if (!order) return notFound();
      // Second factor: the contact e-mail given at purchase. Legacy orders (no stored e-mail): domain only.
      const stored = (await repos.orderContacts.get(order.id))?.email ?? null;
      if (stored) {
        if (input.contactEmail === null)
          return {
            found: false,
            status: 'need_contact_email',
            customer_message: NEED_CONTACT_EMAIL_MESSAGE_ES,
            next_step:
              'Ask the customer word for word (customer_message), wait for the answer, then call find_my_order again ' +
              'with the same domain and contact_email. ' +
              NO_ESCALATION_RULE,
          };
        // A wrong e-mail looks exactly like an unknown domain (no oracle).
        if (normalizeEmail(input.contactEmail) !== stored) return notFound();
      }
    } else return notFound();

    const view = await this.customerView(order, { recheckTool: 'find_my_order', withQrExpiry: false });
    return {
      found: true,
      status: view.status,
      ...(view.domain ? { domain: view.domain } : {}),
      customer_message: view.customer_message,
      next_step: view.next_step,
    };
  }

  /**
   * The order of a valid one-time code of this conversation, consuming the code; null otherwise. A wrong code
   * counts one attempt on every live code of the conversation (cap ORDER_LOOKUP_CODE_MAX_ATTEMPTS).
   */
  private async redeemCode(raw: string, conversationId: string | null): Promise<Order | null> {
    const key = this.codeKey();
    const code = normalizeLookupCode(raw);
    if (!key || !conversationId) return null;
    const { repos, clock } = this.ctx;
    const now = clock.now();
    const open = await repos.orderLookupCodes.listOpenForConversation(
      lookupHash(key, 'conv', conversationId),
      now,
      ORDER_LOOKUP_CODE_MAX_ATTEMPTS,
    );
    if (open.length === 0) return null;
    const match = code ? open.find((c) => safeEqual(lookupCodeHash(key, c.id, code), c.codeHash)) : undefined;
    if (!match) {
      await repos.orderLookupCodes.incrementAttempts(open.map((c) => c.id));
      return null;
    }
    if (!(await repos.orderLookupCodes.consume(match.id, now))) return null;
    return repos.orders.get(match.orderId);
  }
}

const orderDomain = (o: Order) => (typeof o.facts.domain === 'string' ? o.facts.domain.toLowerCase() : null);

function notFound(): FindMyOrderResult {
  return {
    found: false,
    status: 'not_found',
    customer_message: ORDER_NOT_FOUND_MESSAGE_ES,
    next_step:
      'Say customer_message word for word. If the customer gives the domain (or a corrected spelling), call ' +
      'find_my_order again with it. ' +
      NO_ESCALATION_RULE,
  };
}

function codeInvalid(): FindMyOrderResult {
  return {
    found: false,
    status: 'code_invalid',
    customer_message: LOOKUP_CODE_INVALID_MESSAGE_ES,
    next_step:
      'Say customer_message word for word. If the customer wants another code, call send_order_lookup_code again with ' +
      'the contact e-mail (or ask for the domain and use find_my_order with domain). ' +
      NO_ESCALATION_RULE,
  };
}

function rateLimited(): FindMyOrderResult {
  return {
    found: false,
    status: 'rate_limited',
    customer_message: LOOKUP_RATE_LIMITED_MESSAGE_ES,
    next_step:
      'Say customer_message word for word. Do not call find_my_order again for a few minutes. ' +
      NO_ESCALATION_RULE,
  };
}
