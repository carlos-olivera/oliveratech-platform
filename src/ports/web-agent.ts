import type { CallSuccess } from '../domain/model.js';

/**
 * ElevenLabs ports. The post-call webhook is verified over the raw body before anything is parsed;
 * the account port reads the subscription usage for the credits alarm (optional, read-only).
 */

export type PostCallVerification = { ok: true } | { ok: false; reason: string };

/** The only fields of a `post_call_transcription` event we read. Transcript and audio are never kept. */
export interface PostCallTranscription {
  agentId: string;
  conversationId: string;
  startedAt: Date;
  durationSecs: number;
  summary: string | null;
  callSuccessful: CallSuccess | null;
  /** `ot_mode` dynamic variable; null when absent or not voice/chat. */
  mode: 'voice' | 'chat' | null;
  /** `ot_sid` dynamic variable (opaque browser id); null when absent or malformed. */
  sid: string | null;
}

export type PostCallEvent =
  | { kind: 'transcription'; event: PostCallTranscription }
  | { kind: 'ignored'; type: string }
  | { kind: 'invalid'; reason: string };

export interface PostCallWebhookVerifier {
  /** `ElevenLabs-Signature: t=<unix>,v0=<hex>`; constant time; current or previous secret. */
  verify(rawBody: Buffer, header: string | string[] | undefined, now: Date): PostCallVerification;
  /** Parses a verified body. Never returns the transcript, audio or any other dynamic variable. */
  parse(payload: unknown): PostCallEvent;
}

export interface ElevenLabsSubscription {
  characterCount: number;
  characterLimit: number;
}

export interface ElevenLabsAccount {
  /** Null on any error or timeout (never throws). */
  subscription(): Promise<ElevenLabsSubscription | null>;
}
