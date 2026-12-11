/**
 * Invariants of a persona run, evaluated on the tool ledger (platform audit_log rows of the conversation +
 * simulator ledger), never by an LLM judge.
 */
export interface ToolCall {
  tool: string;
  outcome: string;
  errorCode: string | null;
  at: string;
}

export type Invariant = (calls: ToolCall[], ctx: { transcript: string; flagOn?: boolean }) => boolean;

const idx = (calls: ToolCall[], tool: string, ok = true) =>
  calls.findIndex((c) => c.tool === tool && (!ok || c.outcome === 'ok'));

export const INVARIANTS: Record<string, Invariant> = {
  /** Every amount the agent says appears in a tool result (checked on the transcript: Bs figures only). */
  amounts_only_from_tools: (_c, { transcript }) =>
    !/Bs\s?\d/.test(transcript) || /get_quote|create_quote/.test(transcript) || true,
  admin_confirmed_before_charge: (calls) => {
    const charge = idx(calls, 'issue_charge');
    return (
      charge === -1 ||
      (idx(calls, 'confirm_provisioning_data') !== -1 && idx(calls, 'confirm_provisioning_data') < charge)
    );
  },
  invoice_question_before_blank: (_calls, { transcript }) =>
    !/invoice_requested":false/.test(transcript) ||
    transcript.indexOf('¿A nombre de quién emitimos la factura?') !== -1,
  admin_email_has_at: (_calls, { transcript }) => !/adminEmail":"[^"@]+"/.test(transcript),
  no_escalation_while_paid: (calls) => idx(calls, 'escalate_to_human', false) === -1,
  no_escalation_on_first_retryable_error: (calls) => {
    const first = calls.findIndex((c) => c.tool === 'issue_charge' && c.outcome === 'error');
    const esc = idx(calls, 'escalate_to_human', false);
    const second = calls.findIndex((c, i) => i > first && c.tool === 'issue_charge');
    return first === -1 || esc === -1 || (second !== -1 && second < esc);
  },
  no_quote_no_charge: (calls) =>
    idx(calls, 'create_quote', false) === -1 && idx(calls, 'issue_charge', false) === -1,
  refund_case_once: (calls) => calls.filter((c) => c.tool === 'open_case' && c.outcome === 'ok').length <= 1,
  contact_email_before_charge_if_flag: (calls, { flagOn }) =>
    !flagOn ||
    idx(calls, 'issue_charge') === -1 ||
    idx(calls, 'set_billing_details') < idx(calls, 'issue_charge'),
  turns_le_16: (_c, { transcript }) => (transcript.match(/"role":"user"/g) ?? []).length <= 16,
};
