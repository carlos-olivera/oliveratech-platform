/**
 * WhatsApp persona driver (T3), run INSIDE the sandbox namespace (runner image): the customer side posts
 * Meta-signed inbound messages and reads the replies the orchestrator sends to the Graph simulator; the
 * next customer message comes from the script, then from the LLM persona through the llm-gateway bridge.
 * The agent side of the transcript is exactly what the Graph simulator accepted for this number (see
 * wa-outbound.ts): a reply held for approval or refused by Graph is not in it.
 * Prints one JSON line: { persona, run, hard, soft, turns }.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inboundTextPayload } from '../lib/contracts/graph.js';
import { metaSignature } from '../lib/signing.js';
import { factsSql, INVARIANTS, type RunFacts, type ToolCall } from './invariants.js';
import { personaReply } from './persona.js';
import { fillPlaceholders, PERSONAS } from './personas.js';
import type { Turn } from './text-ws.js';
import { deliveredTo, type GraphLedgerEntry } from './wa-outbound.js';

const [personaId, runArg] = process.argv.slice(2);
const p = PERSONAS.find((x) => x.id === personaId && x.channel === 'whatsapp');
if (!p) throw new Error(`unknown WhatsApp persona ${personaId}`);
const env = (k: string) => process.env[k] ?? '';
const from = `5917${Math.floor(1_000_000 + Math.random() * 8_999_999)}`;
const domain = `t3wa-${randomBytes(3).toString('hex')}.ejemplo-e2e.test`;
const transcript: Turn[] = [];
// Tool calls are scoped to this driver's own run window (the orchestrator sends no correlation id).
const startedAt = new Date();

async function send(text: string) {
  const raw = JSON.stringify(
    inboundTextPayload({
      phoneNumberId: '100000000000001',
      wabaId: '100000000000002',
      from,
      wamid: `wamid.E2EIN${randomBytes(12).toString('hex')}`,
      text,
      at: new Date(),
    }),
  );
  transcript.push({ role: 'user', text, at: new Date().toISOString() });
  await fetch('https://api.sandbox.test/webhooks/whatsapp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': metaSignature(env('WHATSAPP_APP_SECRET'), raw),
    },
    body: raw,
  });
}

async function replies(since: number): Promise<{ seq: number; texts: string[] }> {
  const r = (await (
    await fetch(`https://control.sandbox.test/control/ledger?since=${since}`, {
      headers: { authorization: `Bearer ${env('E2E_CONTROL_TOKEN')}` },
    })
  ).json()) as { entries: GraphLedgerEntry[] };
  return { seq: r.entries.at(-1)?.seq ?? since, texts: deliveredTo(r.entries, from) };
}

/**
 * Waits up to `maxMs` for the first reply, then until 3 s pass without another one: an agent turn can be
 * several messages (e.g. the handoff link, then a question), and they all belong before the next customer turn.
 */
async function collect(since: number, maxMs: number): Promise<{ seq: number; texts: string[] }> {
  let seq = since;
  const texts: string[] = [];
  let quiet = 0;
  for (let waited = 0; waited < maxMs; waited += 1000) {
    await new Promise((r) => setTimeout(r, 1000));
    const r = await replies(seq);
    seq = r.seq;
    texts.push(...r.texts);
    quiet = r.texts.length ? 0 : quiet + 1;
    if (texts.length && quiet >= 3) break;
  }
  return { seq, texts };
}

async function main() {
  let seq = 0;
  for (let turn = 0; turn < (p as NonNullable<typeof p>).maxTurns; turn++) {
    const line = p?.script[turn];
    const scripted = line === undefined ? undefined : fillPlaceholders(line, { domain });
    const text =
      scripted ??
      (await personaReply({
        gateway: { url: 'https://llm-gateway.sandbox.test' },
        gatewayToken: env('E2E_LLM_GATEWAY_TOKEN'),
        model: 'gpt-5.4-nano',
        persona: p as NonNullable<typeof p>,
        transcript,
      }));
    await send(text);
    const got = await collect(seq, 90_000);
    seq = got.seq;
    if (!got.texts.length) break;
    for (const t of got.texts) transcript.push({ role: 'agent', text: t, at: new Date().toISOString() });
  }
  // Late messages after the last customer turn (e.g. a slow follow-up) are still part of what was delivered.
  for (const t of (await collect(seq, 5_000)).texts)
    transcript.push({ role: 'agent', text: t, at: new Date().toISOString() });
  const db = new pg.Client({ connectionString: env('E2E_DB_READ_URL') });
  await db.connect();
  const lead = (await db.query("select id from leads where contact_handle in ($1, '+' || $1)", [from]))
    .rows[0] as { id: string } | undefined;
  const calls = lead
    ? ((
        await db.query(
          "select a.tool, a.outcome, a.error_code as \"errorCode\", a.at from audit_log a where a.role in ('attention','sales') and a.at >= $1 order by a.id",
          [startedAt],
        )
      ).rows as ToolCall[])
    : [];
  const facts = (await db.query(factsSql(domain))).rows[0]?.facts as RunFacts | undefined;
  await db.end();
  const ctx = {
    transcript,
    domain,
    facts: facts ?? { orders: [] },
    flagOn: env('E2E_PHASE') !== 'variant',
  };
  const evalSet = (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, INVARIANTS[id]?.(calls, ctx) ?? false]));
  console.log(
    JSON.stringify({
      persona: p?.id,
      run: Number(runArg ?? 0),
      hard: evalSet(p?.hard ?? []),
      soft: evalSet(p?.soft ?? []),
      turns: transcript.length,
    }),
  );
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
