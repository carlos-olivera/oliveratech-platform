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

export const ROLE_TOOLS: Readonly<Record<AgentRole, readonly string[]>> = {
  attention: [
    ...CUSTOMER_FACING_READ,
    'upsert_lead',
    'record_consent',
    'log_interaction',
    'schedule_follow_up',
    'check_eligibility',
    'open_case',
    'escalate_to_human',
    'send_message',
    // Channel work queue (WhatsApp): replies go through send_message (send policy).
    'list_pending_conversations',
    'read_conversation',
    'mark_conversation_handled',
    'record_conversation_outcome',
    'report_unanswered_question',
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
    'issue_charge',
    'confirm_provisioning_data',
    'escalate_to_human',
    'send_message',
    'list_abandoned_quotes',
    'record_conversation_outcome',
    'report_unanswered_question',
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
    'list_board_tasks',
    'escalate_to_human',
    'get_funnel_stats',
    'list_abandoned_quotes',
  ],
  ceo: [
    'get_order',
    'get_order_status',
    'get_quote',
    'get_ledger_summary',
    'list_board_tasks',
    'search_knowledge',
    'get_policy',
    'get_prices',
    'escalate_to_human',
    'get_funnel_stats',
    'list_abandoned_quotes',
    'list_unanswered_questions',
    'get_conversation_stats',
  ],
  qa: [
    'search_knowledge',
    'get_policy',
    'get_prices',
    'get_quote',
    'get_order_status',
    'list_unanswered_questions',
    'get_conversation_stats',
  ],
  // Deterministic channel bridge (not an LLM): records verified inbound messages and opt-ins.
  channel_gateway: ['upsert_lead', 'log_interaction', 'record_consent'],
};

export function isToolAllowed(role: AgentRole, tool: string): boolean {
  return ROLE_TOOLS[role]?.includes(tool) ?? false;
}
