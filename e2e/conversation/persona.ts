import { request } from 'node:https';
import type { Persona } from './personas.js';
import type { Turn } from './text-ws.js';

/** Certificate name of the llm-gateway (issued by the per-run sandbox CA). */
export const LLM_GATEWAY_NAME = 'llm-gateway.sandbox.test';

/**
 * How the persona reaches the llm-gateway:
 *  - inside the sandbox (WhatsApp driver, runner container): `https://llm-gateway.sandbox.test` (DNS simulator
 *    → llm-bridge → unix socket), trusting the sandbox CA through NODE_EXTRA_CA_CERTS;
 *  - on the host (web driver): the gateway's unix socket in the run directory, TLS verified against the run's
 *    CA for llm-gateway.sandbox.test. The host never dials a sandbox-only address.
 */
export type GatewayRoute = { url: string } | { socketPath: string; ca: string | Buffer };

/** Next customer message from an LLM persona, through the llm-gateway (allow-listed model, USD cap). */
export async function personaReply(o: {
  gateway: GatewayRoute;
  gatewayToken: string;
  model: string;
  persona: Persona;
  transcript: Turn[];
}): Promise<string> {
  const body = JSON.stringify({
    model: o.model,
    max_completion_tokens: 200,
    temperature: 0.4,
    messages: [
      {
        role: 'system',
        content: `${o.persona.persona} Responde como cliente en una sola frase corta en español.`,
      },
      ...o.transcript.map((t) => ({ role: t.role === 'agent' ? 'user' : 'assistant', content: t.text })),
    ],
  });
  const headers = { authorization: `Bearer ${o.gatewayToken}`, 'content-type': 'application/json' };
  let status: number;
  let text: string;
  if ('url' in o.gateway) {
    const res = await fetch(`${o.gateway.url}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(60_000),
    });
    status = res.status;
    text = await res.text();
  } else {
    ({ status, text } = await postOverSocket(o.gateway, '/v1/chat/completions', headers, body));
  }
  if (status < 200 || status >= 300) throw new Error(`llm-gateway ${status}`);
  const j = JSON.parse(text) as any;
  return String(j.choices?.[0]?.message?.content ?? '').trim();
}

/** HTTPS POST over a unix socket, certificate checked for the gateway name against the given CA only. */
export function postOverSocket(
  route: { socketPath: string; ca: string | Buffer },
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: route.socketPath,
        path,
        method: 'POST',
        servername: LLM_GATEWAY_NAME,
        ca: route.ca,
        headers: { ...headers, host: LLM_GATEWAY_NAME, 'content-length': Buffer.byteLength(body) },
        timeout: 60_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('llm-gateway timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
