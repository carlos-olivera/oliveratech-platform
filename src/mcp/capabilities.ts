/**
 * Capability tags attached to every MCP tool. Roles get tools, tools declare capabilities, and a
 * test asserts that no registered tool (for any role) carries a forbidden capability or name.
 */
export const CAPABILITIES = [
  'crm:read',
  'crm:write',
  'consent:write',
  'kb:read',
  'prices:read',
  'eligibility:check',
  'quote:create',
  'quote:read',
  'terms:record',
  'charge:issue',
  'order:read',
  'order:confirm_data',
  'case:write',
  'escalate',
  'message:send',
  'conversation:read',
  'conversation:write',
  'finance:read',
  'tasks:read',
  /** Aggregated business metrics, abandonment list and KB-gap list (read-only). */
  'analytics:read',
  /** Conversation outcomes and unanswered questions only (no PII, nothing money-related). */
  'analytics:write',
  /** Issue a single-use WhatsApp → web handoff link for an existing WhatsApp thread. */
  'handoff:create',
  /** Redeem a handoff token once (returns the lead context behind the token). */
  'handoff:resume',
  /** Read the account of the customer bound to this conversation (customer-scoped handoff only). */
  'account:read',
  /** Ask a human to change account data (becomes a case); never changes anything itself. */
  'account:request',
  /** Read the (masked) billing identity of an order and the customer-record proposal. */
  'billing:read',
  /** Record who the SIAT invoice is issued to, before the QR (no amounts; locked after the QR). */
  'billing:write',
  /** Record the buyer's contact e-mail / mobile for the payment and activation notices (before the QR). */
  'contact:write',
  /**
   * Send a one-time code to a contact e-mail / typed mobile and submit the code the customer typed (contact
   * verification). The code is never returned to the agent.
   */
  'contact:verify',
  /**
   * Apply / remove a one-time discount code the CUSTOMER gave, before the QR, or record that they have none
   * (decline). Takes a code, never an amount: the fixed total comes from the admin-created code, matched by code to
   * the exact purchase.
   */
  'discount:apply',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/**
 * Operations that are NEVER available to agents through MCP, for any role. They exist only as code
 * paths (verified webhook processing, provisioning workflow) or board CLI commands.
 */
export const FORBIDDEN_CAPABILITIES = [
  'payment:mark_paid',
  'order:set_state',
  'order:activate',
  'provision:run',
  'ledger:write',
  'ledger:edit',
  'price:write',
  'refund:issue',
  'wholesaler:fund',
  'webhook:configure',
  'draft:approve',
  'agent:manage',
  'privacy:erase',
  /** Fiscal documents are issued only by the invoicing worker after a verified payment. */
  'invoice:issue',
  /** Anulación only through `pnpm board invoice-void` with an open case. */
  'invoice:void',
] as const;

/** Name patterns that must never appear among tool names. */
export const FORBIDDEN_TOOL_NAME_PATTERNS: readonly RegExp[] = [
  /mark.*paid/,
  /set_.*(paid|price|state|status)/,
  /(^|_)activate/,
  /^provision|run_provision|provision_order/,
  /ledger_(write|append|edit|update|delete|insert|add|create|entry)/,
  /(write|append|add|create|edit|update|delete|insert)_ledger/,
  /refund/,
  /top_?up|fund|balance/,
  /approve|reject_draft/,
  /(update|set|change|override)_(price|amount|fx|rate)/,
  /webhook/,
  /rotate|secret/,
  /erase|purge|delete_(lead|subject)/,
  /create_agent|agent_token/,
  /void|anul|cancel_invoice|credit_note/,
  /(issue|emit|reissue)_invoice|invoice_(issue|emit|reissue)/,
];
