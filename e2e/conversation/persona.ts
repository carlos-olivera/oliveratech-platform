import type { Persona } from './personas.js';
import type { Turn } from './text-ws.js';

/** Next customer message from an LLM persona, through the llm-gateway (allow-listed model, USD cap). */
export async function personaReply(o: {
  gatewayUrl: string;
  gatewayToken: string;
  model: string;
  persona: Persona;
  transcript: Turn[];
}): Promise<string> {
  const res = await fetch(`${o.gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${o.gatewayToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: o.model,
      max_tokens: 200,
      temperature: 0.4,
      messages: [
        {
          role: 'system',
          content: `${o.persona.persona} Responde como cliente en una sola frase corta en español.`,
        },
        ...o.transcript.map((t) => ({ role: t.role === 'agent' ? 'user' : 'assistant', content: t.text })),
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`llm-gateway ${res.status}`);
  const j = (await res.json()) as any;
  return String(j.choices?.[0]?.message?.content ?? '').trim();
}
