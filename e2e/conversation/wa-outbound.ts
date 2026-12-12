/**
 * What the customer received on WhatsApp, read from the Graph simulator ledger: only requests the simulator
 * accepted (200 — a 5xx/401 answer is a message the customer never got), in ledger order, with the text the
 * customer sees (free text body; template name + body parameters, which carry e.g. the QR URLs).
 */
export interface GraphLedgerEntry {
  seq: number;
  route: string;
  status: number;
  keys: Record<string, string>;
  body?: unknown;
}

const MESSAGES_ROUTE = 'POST /:version/:phoneNumberId/messages';

/** Customer-visible text of one Graph `messages` request body. */
export function graphOutboundText(body: unknown): string {
  const b = (body ?? {}) as {
    type?: string;
    text?: { body?: unknown };
    template?: {
      name?: unknown;
      components?: Array<{ type?: string; parameters?: Array<{ text?: unknown }> }>;
    };
  };
  if (b.type === 'text' || typeof b.text?.body === 'string') return String(b.text?.body ?? '');
  if (b.template) {
    const params = (b.template.components ?? [])
      .filter((c) => c.type === 'body')
      .flatMap((c) => c.parameters ?? [])
      .map((p) => String(p.text ?? ''));
    return `[template ${String(b.template.name ?? '')}]${params.length ? ` ${params.join(' | ')}` : ''}`;
  }
  return `[${b.type ?? 'unknown'}]`;
}

/** Messages delivered to `to` (the run's own number), oldest first. */
export function deliveredTo(entries: GraphLedgerEntry[], to: string): string[] {
  return entries
    .filter((e) => e.route === MESSAGES_ROUTE && e.keys.to === to && e.status === 200)
    .sort((a, b) => a.seq - b.seq)
    .map((e) => graphOutboundText(e.body));
}
