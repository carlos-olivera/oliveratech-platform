import type { Logger } from '../../observability/logger.js';
import type { ElevenLabsAccount, ElevenLabsSubscription } from '../../ports/web-agent.js';

export const ELEVENLABS_API_BASE = 'https://api.elevenlabs.io';

/**
 * Read-only `GET /v1/user/subscription` for the credits alarm. Timeout, no retries, never throws:
 * any failure yields null (credits status `unknown`). The API key is never logged.
 */
export class ElevenLabsAccountClient implements ElevenLabsAccount {
  constructor(
    private readonly opts: {
      apiKey: string;
      timeoutMs?: number;
      baseUrl?: string;
      logger?: Logger;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async subscription(): Promise<ElevenLabsSubscription | null> {
    const f = this.opts.fetchImpl ?? fetch;
    try {
      const res = await f(`${this.opts.baseUrl ?? ELEVENLABS_API_BASE}/v1/user/subscription`, {
        method: 'GET',
        headers: { 'xi-api-key': this.opts.apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5000),
      });
      if (!res.ok) {
        this.opts.logger?.warn('elevenlabs subscription read failed', { status: res.status });
        return null;
      }
      const body = (await res.json()) as Record<string, unknown>;
      const count = body.character_count;
      const limit = body.character_limit;
      if (typeof count !== 'number' || typeof limit !== 'number' || !(limit > 0) || count < 0) return null;
      return { characterCount: count, characterLimit: limit };
    } catch {
      this.opts.logger?.warn('elevenlabs subscription read failed', { status: 'network_or_timeout' });
      return null;
    }
  }
}
