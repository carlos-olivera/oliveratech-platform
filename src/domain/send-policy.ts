import { findPriceLikeContent } from './kb/lint.js';
import type { OutboundKind, Thread } from './model.js';
import type { OrderState } from './order/state-machine.js';

/**
 * Outbound send policy. Three bands:
 *  - auto: replies inside a customer-initiated thread (within the reply window) and approved
 *    transactional templates whose data comes from code.
 *  - draft_for_approval: first contact without opt-in, any marketing, possible new conditions,
 *    complaints involving money or legal matters. Stored for board approval.
 *  - never: claiming paid/active when code-written state says otherwise; paid ads; marketing
 *    without consent; anything the delivery channel cannot carry (WhatsApp: free text outside the
 *    24 h service window, marketing).
 * Anything not explicitly auto falls to draft_for_approval (deny-to-draft default).
 */
export type SendBand = 'auto' | 'draft_for_approval' | 'never';

export const TRANSACTIONAL_TEMPLATES = [
  'quote_summary',
  'charge_qr_link',
  'quote_reminder',
  'payment_confirmed',
  'purchase_details',
] as const;
export type TransactionalTemplate = (typeof TRANSACTIONAL_TEMPLATES)[number];

/**
 * Templates used only by deterministic jobs (never by agents through send_message): the renewal
 * reminder is rendered by code from the subscription and goes through this same policy; the invoice
 * delivery e-mail (fiscal documents attached) and the void notice are rendered by the invoicing worker;
 * the licence-active notice (WhatsApp template `LICENSE_ACTIVE_WA_TEMPLATE`) is sent by the order-notice
 * worker once the order is `active`.
 */
export const SYSTEM_TEMPLATES = [
  'renewal_reminder',
  'invoice_delivery',
  'invoice_void_notice',
  'license_active',
] as const;
export type SystemTemplate = (typeof SYSTEM_TEMPLATES)[number];

export interface SendPolicyInput {
  kind: OutboundKind;
  templateId: TransactionalTemplate | SystemTemplate | null;
  body: string;
  thread: Thread | null;
  orderState: OrderState | null;
  /**
   * True only when code verified a payment for the order (paid-or-later state, or its charge marked
   * paid by a verified webhook — e.g. an order held for human review after payment).
   */
  orderPaid: boolean;
  hasMarketingConsent: boolean;
  hasTransactionalOptIn: boolean;
  openMoneyOrLegalCase: boolean;
  declaresNewCondition: boolean;
  now: Date;
  replyWindowHours: number;
  /**
   * Constraints of the delivery channel, when it has any (WhatsApp Cloud API: free-form text only
   * inside the 24 h customer service window, no marketing at all). Null/absent: no channel rules.
   */
  channelRules?: { freeTextWindowOpen: boolean; marketingAllowed: boolean } | null;
}

export interface SendDecision {
  band: SendBand;
  reasons: string[];
}

const PAID_CLAIM_RE =
  /\b(?:pagad[oa]s?|pago (?:confirmado|recibido|acreditado)|ya pag[oó]|paid|payment (?:received|confirmed)|we received your payment)\b/iu;
const ACTIVE_CLAIM_RE =
  /\b(?:activad[oa]s?|ya est[aá] activ[oa]|servicio activo|is (?:now )?active|activated|has been provisioned|provisionad[oa])\b/iu;
const MONEY_LEGAL_RE =
  /\b(?:reembols\w*|devoluci[oó]n|refund\w*|chargeback|contracargo|abogad\w*|lawyer|legal|demanda\w*|denuncia\w*|lawsuit|defensa del consumidor)\b/iu;

/**
 * Links are opaque to the price lint: a random token (handoff link `?h=…`, base64url) can spell «Bs35» or
 * «1bs» by chance (~0.2 % of handoff links), which would hold the link for approval. The text around the
 * link is still linted.
 */
const URL_RE = /\bhttps?:\/\/\S+/giu;
const withoutUrls = (body: string) => body.replace(URL_RE, ' ');

export function decideSend(input: SendPolicyInput): SendDecision {
  const never: string[] = [];
  const draft: string[] = [];
  const isTemplate = input.kind === 'transactional' && input.templateId !== null;

  // ---- never
  if (input.kind === 'paid_ad') never.push('paid_ads_not_allowed');
  const paid = input.orderPaid;
  if (PAID_CLAIM_RE.test(input.body) && !paid) never.push('claims_paid_but_order_not_paid');
  if (ACTIVE_CLAIM_RE.test(input.body) && input.orderState !== 'active') {
    never.push('claims_active_but_order_not_active');
  }
  if (input.templateId === 'payment_confirmed' && !paid)
    never.push('payment_confirmed_template_requires_paid_order');
  if (input.templateId === 'license_active' && input.orderState !== 'active')
    never.push('license_active_template_requires_active_order');
  if (input.kind === 'marketing' && !input.hasMarketingConsent) never.push('marketing_requires_consent');
  if (input.channelRules) {
    // Undeliverable on the channel: approving a draft could not change that, so these are `never`.
    if (input.kind === 'marketing' && !input.channelRules.marketingAllowed)
      never.push('channel_marketing_not_allowed');
    if (!isTemplate && !input.channelRules.freeTextWindowOpen)
      never.push('channel_free_text_outside_service_window');
  }
  if (never.length > 0) return { band: 'never', reasons: never };

  // ---- draft_for_approval
  if (input.kind === 'marketing') draft.push('marketing_requires_board_approval');
  const customerThread = input.thread !== null && input.thread.initiatedBy === 'customer';
  if (input.kind === 'first_contact' || (!customerThread && !input.hasTransactionalOptIn)) {
    draft.push('first_contact_without_opt_in');
  }
  if (input.kind === 'transactional' && input.templateId === null)
    draft.push('transactional_without_template');
  if (!isTemplate && findPriceLikeContent(withoutUrls(input.body)).length > 0)
    draft.push('free_text_contains_amounts');
  if (input.declaresNewCondition) draft.push('new_condition_not_in_kb');
  if (input.openMoneyOrLegalCase || MONEY_LEGAL_RE.test(input.body)) draft.push('money_or_legal_matter');
  if (input.kind === 'reply') {
    if (!customerThread) draft.push('reply_outside_customer_thread');
    else {
      const last = input.thread?.lastInboundAt;
      const windowMs = input.replyWindowHours * 3_600_000;
      if (!last || input.now.getTime() - last.getTime() > windowMs) draft.push('reply_window_closed');
    }
  }
  if (draft.length > 0) return { band: 'draft_for_approval', reasons: draft };

  if (input.kind === 'reply') return { band: 'auto', reasons: ['reply_in_customer_thread'] };
  if (isTemplate) return { band: 'auto', reasons: [`approved_template:${input.templateId}`] };
  return { band: 'draft_for_approval', reasons: ['default_requires_approval'] };
}
