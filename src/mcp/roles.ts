import type { AgentRole } from '../domain/model.js';

/**
 * Tool allow-list per role. Deny by default: a tool not listed for a role is neither listed nor
 * callable by agents with that role.
 */
const CUSTOMER_FACING_READ = [
  'get_lead',
  'search_knowledge',
  'get_policy',
  'get_prices',
  'get_order_status',
] as const;

/**
 * Account tools for the customer bound to the conversation by a customer-scoped handoff ("Mi cuenta" →
 * web agent; web_attention only, whose conversation id is per visitor). Without that binding they refuse; they take no customer id, so they cannot reach others.
 */
const CUSTOMER_ACCOUNT = [
  'get_customer_account',
  'list_subscriptions',
  'request_renewal_quote',
  'request_account_change',
] as const;

/**
 * Who the SIAT invoice is issued to, captured before the QR (docs/siat-invoicing.md). In a web
 * conversation bound to a customer ("Mi cuenta") they act on that customer's orders only.
 */
const BILLING = ['get_billing_details', 'set_billing_details'] as const;

/** Customer attention common to the WhatsApp (attention) and web (web_attention) agents. */
const ATTENTION_CORE = [
  ...CUSTOMER_FACING_READ,
  'upsert_lead',
  'record_consent',
  'log_interaction',
  'schedule_follow_up',
  'check_eligibility',
  'open_case',
  'escalate_to_human',
  'send_message',
  'record_conversation_outcome',
  'report_unanswered_question',
  ...BILLING,
] as const;

export const ROLE_TOOLS: Readonly<Record<AgentRole, readonly string[]>> = {
  attention: [
    ...ATTENTION_CORE,
    // Channel work queue (WhatsApp): replies go through send_message (send policy).
    'list_pending_conversations',
    'read_conversation',
    'mark_conversation_handled',
    // WhatsApp → web handoff (issue a link in a WhatsApp thread / redeem one).
    'create_handoff_link',
    'resume_handoff',
  ],
  // Web agent (ElevenLabs chat + voice): attention without the WhatsApp work queue, plus redeeming
  // handoff links and the purchase money path (binding quotes and QR charges). It cannot read or list
  // WhatsApp conversations except through a valid handoff token. Amounts come only from tools; the QR
  // is issued by code (issue_charge); payment is confirmed only by the signed provider webhook;
  // critical provisioning data is confirmed in writing (confirm_provisioning_data).
  web_attention: [
    ...ATTENTION_CORE,
    'resume_handoff',
    'create_quote',
    'get_quote',
    'accept_quote_terms',
    'accept_activation_notice',
    'issue_charge',
    'confirm_provisioning_data',
    ...CUSTOMER_ACCOUNT,
  ],
  sales: [
    ...CUSTOMER_FACING_READ,
    'upsert_lead',
    'record_consent',
    'move_lead_stage',
    'log_interaction',
    'schedule_follow_up',
    'check_eligibility',
    'create_quote',
    'get_quote',
    'accept_quote_terms',
    'accept_activation_notice',
    // issue_charge refuses without a billing identity, so the agent that issues QRs can record it.
    ...BILLING,
    'issue_charge',
    'confirm_provisioning_data',
    'escalate_to_human',
    'send_message',
    'list_abandoned_quotes',
    'record_conversation_outcome',
    'report_unanswered_question',
    'create_handoff_link',
  ],
  support: [
    ...CUSTOMER_FACING_READ,
    'get_order',
    'log_interaction',
    'schedule_follow_up',
    'confirm_provisioning_data',
    'open_case',
    'update_case',
    'escalate_to_human',
    'send_message',
    'list_unanswered_questions',
    'get_conversation_stats',
    'record_conversation_outcome',
    'report_unanswered_question',
    'create_handoff_link',
  ],
  marketing: [
    'get_lead',
    'search_knowledge',
    'get_policy',
    'get_prices',
    'upsert_lead',
    'record_consent',
    'log_interaction',
    'send_message',
    'get_funnel_stats',
    'list_unanswered_questions',
    'get_conversation_stats',
  ],
  finance_supervisor: [
    'get_order',
    'get_order_status',
    'get_quote',
    'get_ledger_summary',
    'get_settlement_info',
    'get_wholesaler_reconciliation',
    'list_board_tasks',
    'escalate_to_human',
    'get_funnel_stats',
    'list_abandoned_quotes',
    'get_channel_usage',
  ],
  ceo: [
    'get_order',
    'get_order_status',
    'get_quote',
    'get_ledger_summary',
    'get_wholesaler_reconciliation',
    'list_board_tasks',
    'search_knowledge',
    'get_policy',
    'get_prices',
    'escalate_to_human',
    'get_funnel_stats',
    'list_abandoned_quotes',
    'list_unanswered_questions',
    'get_conversation_stats',
    'get_channel_usage',
  ],
  qa: [
    'search_knowledge',
    'get_policy',
    'get_prices',
    'get_quote',
    'get_order_status',
    'list_unanswered_questions',
    'get_conversation_stats',
    'get_channel_usage',
  ],
  // Deterministic channel bridge (not an LLM): records verified inbound messages and opt-ins.
  channel_gateway: ['upsert_lead', 'log_interaction', 'record_consent'],
};

export function isToolAllowed(role: AgentRole, tool: string): boolean {
  return ROLE_TOOLS[role]?.includes(tool) ?? false;
}
