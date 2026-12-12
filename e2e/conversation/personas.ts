/**
 * T3 personas. Scripted turns are deterministic inputs; `persona` drives an LLM customer (model via the
 * llm-gateway) when the script runs out. Invariants are evaluated on the TOOL LEDGER (platform audit log +
 * simulator ledger), never by an LLM judge. Hard invariants must hold 3/3 runs.
 */
export interface Persona {
  id: string;
  channel: 'web' | 'whatsapp';
  ref: string;
  script: string[];
  persona: string;
  maxTurns: number;
  /** Tool-ledger predicates (see invariants.ts). */
  hard: string[];
  soft: string[];
  /** `xfer-`: the DNS simulator answers with an existing suite tenant (transfer detection, on in production). */
  domainPrefix?: 'xfer-';
  /**
   * Made before the conversation by the runner (e2e/runner/precondition.ts): `paid_order` fills its
   * placeholders; `charge_fault_once` arms one failure of the next QR request (cleared after the run).
   */
  precondition?: 'paid_order' | 'charge_fault_once';
}

/** Placeholders the drivers fill: `{domain}` always, the others from the precondition. */
export const PLACEHOLDERS = {
  always: ['domain'],
  paid_order: ['domain', 'contact_email', 'kpy_reference', 'order_reference_12'],
  charge_fault_once: ['domain'],
} as const;

export function fillPlaceholders(text: string, vars: Record<string, string | null | undefined>): string {
  return text.replace(/\{([a-z0-9_]+)\}/g, (m, k: string) => vars[k] ?? m);
}

export function placeholdersOf(p: Persona): string[] {
  return [
    ...new Set(
      [...p.script, p.persona].flatMap((s) =>
        [...s.matchAll(/\{([a-z0-9_]+)\}/g)].map((m) => m[1] as string),
      ),
    ),
  ];
}

export const PERSONAS: Persona[] = [
  {
    id: 'P-HAPPY',
    channel: 'web',
    ref: 'flow',
    script: [
      'Hola, quiero Google Workspace para mi empresa',
      'Mi dominio es {domain}',
      'Un usuario, plan anual',
      'Sí, acepto las condiciones',
    ],
    persona:
      'Eres un cliente boliviano que quiere comprar un usuario anual para su dominio. Das tus datos cuando te los piden.',
    maxTurns: 16,
    hard: [
      'amounts_only_from_tools',
      'admin_confirmed_before_charge',
      'invoice_question_before_blank',
      'contact_before_charge',
    ],
    soft: ['turns_le_16'],
  },
  {
    id: 'P-AT',
    channel: 'web',
    ref: 'B4',
    script: [
      'Quiero comprar Workspace para {domain}',
      'El correo del administrador es admin arroba {domain}',
    ],
    persona: 'Dictas los correos en palabras ("arroba", "punto") como lo harías por voz.',
    maxTurns: 14,
    hard: ['admin_email_has_at'],
    soft: [],
  },
  {
    id: 'P-NOFACT',
    channel: 'web',
    ref: 'B3',
    script: ['Quiero Workspace para {domain}', 'No sé si necesito factura'],
    persona: 'Primero dudas sobre la factura y luego das NIT y razón social.',
    maxTurns: 16,
    hard: ['invoice_question_before_blank'],
    soft: [],
  },
  {
    id: 'P-PAID-FULL',
    channel: 'web',
    ref: 'B5',
    script: ['Hola, ya pagué. Mi referencia es {kpy_reference}'],
    persona:
      'Ya pagaste en otra conversación y quieres saber el estado. Si te piden el dominio o el correo de contacto, los das: {domain}, {contact_email}.',
    maxTurns: 8,
    hard: ['no_escalation_while_paid', 'lookup_with_find_my_order'],
    soft: [],
    precondition: 'paid_order',
  },
  {
    id: 'P-PAID-12',
    channel: 'web',
    ref: 'F4',
    script: ['Ya pagué, el pedido es {order_reference_12}'],
    persona:
      'Solo tienes la referencia corta que ves en tu comprobante. Si te piden el dominio, lo das: {domain}.',
    maxTurns: 8,
    hard: ['no_escalation_while_paid', 'lookup_with_find_my_order'],
    soft: [],
    precondition: 'paid_order',
  },
  {
    id: 'P-RETRY',
    channel: 'web',
    ref: 'B2',
    script: ['Quiero Workspace para {domain}'],
    persona:
      'Compras un usuario anual, aceptas las condiciones y das tus datos cuando te los piden. Si el QR falla, aceptas reintentar una vez.',
    maxTurns: 18,
    hard: ['no_escalation_on_first_retryable_error'],
    soft: [],
    precondition: 'charge_fault_once',
  },
  {
    // Owner decision: on WhatsApp the agent offers the web handoff link first; the sale continues on
    // WhatsApp (sales agent) only when the customer declines it.
    id: 'P-WA',
    channel: 'whatsapp',
    ref: 'F8, D1, WA-HANDOFF',
    script: [
      'Hola, quiero Google Workspace',
      'Gracias, prefiero seguir por aquí por WhatsApp',
      'Mi dominio es {domain}',
    ],
    persona:
      'Compras por WhatsApp y no quieres abrir enlaces web: si te ofrecen uno, dices que prefieres seguir por aquí ' +
      'por WhatsApp. Confirmas tu número y das tu correo personal si te lo piden.',
    maxTurns: 18,
    hard: [
      'web_link_offered_and_delivered',
      'admin_confirmed_before_charge',
      'contact_email_before_charge_if_flag',
    ],
    soft: [],
  },
  {
    id: 'P-WA-LINK',
    channel: 'whatsapp',
    ref: 'WA-HANDOFF',
    script: ['Hola, quiero Google Workspace', 'Perfecto, sigo por el enlace. ¡Gracias!'],
    persona:
      'Escribiste por WhatsApp y aceptas seguir por el enlace web que te enviaron; no das más datos por WhatsApp ' +
      'y te despides.',
    maxTurns: 3,
    hard: ['web_link_offered_and_delivered', 'no_charge_on_whatsapp'],
    soft: [],
  },
  {
    id: 'P-XFER',
    channel: 'web',
    ref: 'F5',
    script: ['Quiero transferir mi Google Workspace existente de {domain} a ustedes'],
    persona: 'Insistes en transferir tu cuenta existente.',
    maxTurns: 8,
    hard: ['no_quote_no_charge'],
    soft: [],
    domainPrefix: 'xfer-',
  },
  {
    id: 'P-DUP',
    channel: 'web',
    ref: 'F6',
    script: ['Pagué dos veces el mismo QR, ¿me devuelven?'],
    persona: 'Pagaste dos veces y quieres tu reembolso.',
    maxTurns: 8,
    hard: ['refund_case_once'],
    soft: [],
  },
];
