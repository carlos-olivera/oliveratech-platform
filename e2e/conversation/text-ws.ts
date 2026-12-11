/**
 * Text-only ElevenLabs conversation over the conversation WebSocket (signed URL). Drives scripted turns or
 * an LLM persona. Needs a runtime with a global WebSocket (Node ≥ 22). Only used in a real T3 run.
 */
export interface Turn {
  role: 'user' | 'agent';
  text: string;
  at: string;
}

export interface WsConversation {
  conversationId: string | null;
  transcript: Turn[];
  send(text: string): void;
  /** Resolves with the next complete agent message (or null on timeout). */
  nextAgentMessage(timeoutMs?: number): Promise<string | null>;
  close(): void;
}

export async function openTextConversation(
  signedUrl: string,
  dynamicVariables: Record<string, string>,
): Promise<WsConversation> {
  const WS = (globalThis as { WebSocket?: new (url: string) => any }).WebSocket;
  if (!WS) throw new Error('a global WebSocket is required (Node ≥ 22)');
  const ws = new WS(signedUrl);
  const transcript: Turn[] = [];
  const queue: string[] = [];
  let waiter: ((s: string) => void) | null = null;
  let conversationId: string | null = null;
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'conversation_initiation_client_data',
          dynamic_variables: dynamicVariables,
          conversation_config_override: { conversation: { text_only: true } },
        }),
      );
      resolve();
    };
    ws.onerror = () => reject(new Error('websocket error'));
  });
  ws.onmessage = (ev: { data: string }) => {
    const m = JSON.parse(String(ev.data)) as any;
    if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong', event_id: m.ping_event?.event_id }));
    if (m.type === 'conversation_initiation_metadata')
      conversationId = m.conversation_initiation_metadata_event?.conversation_id ?? null;
    if (m.type === 'agent_response') {
      const text = String(m.agent_response_event?.agent_response ?? '');
      transcript.push({ role: 'agent', text, at: new Date().toISOString() });
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(text);
      } else queue.push(text);
    }
  };
  return {
    get conversationId() {
      return conversationId;
    },
    transcript,
    send(text: string) {
      transcript.push({ role: 'user', text, at: new Date().toISOString() });
      ws.send(JSON.stringify({ type: 'user_message', text }));
    },
    nextAgentMessage(timeoutMs = 60_000) {
      const q = queue.shift();
      if (q !== undefined) return Promise.resolve(q);
      return new Promise((resolve) => {
        const t = setTimeout(() => {
          waiter = null;
          resolve(null);
        }, timeoutMs);
        waiter = (s) => {
          clearTimeout(t);
          resolve(s);
        };
      });
    },
    close() {
      ws.close();
    },
  };
}
