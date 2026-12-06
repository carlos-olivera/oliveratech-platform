import { createHmac, timingSafeEqual } from 'node:crypto';
import { CALL_SUCCESS_VALUES, type CallSuccess } from '../../domain/model.js';
import type { PostCallEvent, PostCallVerification, PostCallWebhookVerifier } from '../../ports/web-agent.js';

/**
 * ElevenLabs post-call webhook.
 *
 *  Header `ElevenLabs-Signature: t=<unix seconds>,v0=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 *  Verified over the RAW body before any parsing; constant-time comparison; timestamp tolerance 30 min;
 *  the previous secret is accepted during rotation. No secret configured → reject everything.
 *
 * Parsing reads only what the usage record needs. The transcript, audio and every dynamic variable
 * other than `ot_mode` / `ot_sid` (notably `handoff_token`) are never read into our objects.
 */
export const ELEVENLABS_SIGNATURE_HEADER = 'elevenlabs-signature';
export const ELEVENLABS_TOLERANCE_SECONDS = 30 * 60;

const HEX64_RE = /^[0-9a-f]{64}$/;
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** Upper bound on the summary we even look at (the CRM note keeps ≤ 2000 chars after redaction). */
const SUMMARY_READ_MAX = 10_000;
const MAX_DURATION_SECS = 24 * 3600;

export function signElevenLabsPayload(secret: string, t: number, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
}

export function parseElevenLabsSignature(value: string): { t: number; v0: string[] } | null {
  let t: number | null = null;
  const v0: string[] = [];
  for (const part of value.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) return null;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') {
      if (!/^\d{1,12}$/.test(v) || t !== null) return null;
      t = Number(v);
    } else if (k === 'v0') {
      if (!HEX64_RE.test(v.toLowerCase())) return null;
      v0.push(v.toLowerCase());
    }
  }
  if (t === null || v0.length === 0 || v0.length > 5) return null;
  return { t, v0 };
}

const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const intIn = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null;

export class ElevenLabsWebhookVerifier implements PostCallWebhookVerifier {
  private readonly secrets: string[];

  constructor(
    opts: { secret: string | null; previousSecret?: string | null },
    private readonly toleranceSeconds = ELEVENLABS_TOLERANCE_SECONDS,
  ) {
    this.secrets = [opts.secret, opts.previousSecret].filter((s): s is string => !!s);
  }

  verify(rawBody: Buffer, header: string | string[] | undefined, now: Date): PostCallVerification {
    if (this.secrets.length === 0) return { ok: false, reason: 'not_configured' };
    if (header === undefined) return { ok: false, reason: 'missing_signature' };
    if (Array.isArray(header)) return { ok: false, reason: 'malformed_signature' };
    const sig = parseElevenLabsSignature(header);
    if (!sig) return { ok: false, reason: 'malformed_signature' };
    if (Math.abs(Math.floor(now.getTime() / 1000) - sig.t) > this.toleranceSeconds)
      return { ok: false, reason: 'timestamp_out_of_tolerance' };
    for (const secret of this.secrets) {
      const expected = Buffer.from(signElevenLabsPayload(secret, sig.t, rawBody), 'hex');
      for (const v of sig.v0) {
        const got = Buffer.from(v, 'hex');
        if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true };
      }
    }
    return { ok: false, reason: 'signature_mismatch' };
  }

  parse(payload: unknown): PostCallEvent {
    const p = obj(payload);
    const type = typeof p?.type === 'string' ? p.type.slice(0, 60) : null;
    if (!p || !type) return { kind: 'invalid', reason: 'missing_type' };
    // post_call_audio, call_initiation_failure and anything new: acknowledged, nothing stored.
    if (type !== 'post_call_transcription')
      return { kind: 'ignored', type: /^[a-z_]+$/.test(type) ? type : 'unknown' };
    const data = obj(p.data);
    const agentId =
      typeof data?.agent_id === 'string' && AGENT_ID_RE.test(data.agent_id) ? data.agent_id : null;
    const conversationId =
      typeof data?.conversation_id === 'string' && CONVERSATION_ID_RE.test(data.conversation_id)
        ? data.conversation_id
        : null;
    const metadata = obj(data?.metadata);
    const start = intIn(metadata?.start_time_unix_secs, 1_000_000_000, 99_999_999_999);
    const duration = intIn(metadata?.call_duration_secs, 0, MAX_DURATION_SECS);
    if (!agentId || !conversationId || start === null || duration === null)
      return { kind: 'invalid', reason: 'missing_fields' };
    const analysis = obj(data?.analysis);
    const summary =
      typeof analysis?.transcript_summary === 'string' && analysis.transcript_summary.trim()
        ? analysis.transcript_summary.slice(0, SUMMARY_READ_MAX)
        : null;
    const success = analysis?.call_successful;
    const vars = obj(obj(data?.conversation_initiation_client_data)?.dynamic_variables);
    const mode = vars?.ot_mode === 'voice' || vars?.ot_mode === 'chat' ? vars.ot_mode : null;
    const sid = typeof vars?.ot_sid === 'string' && SID_RE.test(vars.ot_sid) ? vars.ot_sid : null;
    return {
      kind: 'transcription',
      event: {
        agentId,
        conversationId,
        startedAt: new Date(start * 1000),
        durationSecs: duration,
        summary,
        callSuccessful: (CALL_SUCCESS_VALUES as readonly unknown[]).includes(success)
          ? (success as CallSuccess)
          : null,
        mode,
        sid,
      },
    };
  }
}
