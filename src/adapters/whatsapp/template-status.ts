import type { Logger } from '../../observability/logger.js';
import type {
  WhatsAppTemplateInfo,
  WhatsAppTemplateLookup,
  WhatsAppTemplateStatusReader,
} from '../../ports/whatsapp.js';
import { GRAPH_BASE_URL } from './graph-client.js';

/**
 * Status of a registered template in WhatsApp Manager (read-only):
 *
 *   GET https://graph.facebook.com/{version}/{waba-id}/message_templates?name=<name>&fields=name,status,category,language
 *   Authorization: Bearer {access token}
 *
 * Answers are cached per (name, language) for `cacheTtlMs` (default 10 min); errors are not cached, so the
 * next notice asks again. Never throws; logs only the HTTP status / reason code (never the token or URL).
 */
export interface TemplateStatusOptions {
  accessToken: string;
  wabaId: string;
  graphVersion: string;
  timeoutMs: number;
  cacheTtlMs?: number;
  baseUrl?: string;
  fetch?: typeof fetch;
  logger?: Logger;
  now?: () => number;
}

export const TEMPLATE_STATUS_CACHE_MS = 10 * 60_000;

export class GraphWhatsAppTemplateStatusReader implements WhatsAppTemplateStatusReader {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; template: WhatsAppTemplateInfo | null }>();

  constructor(private readonly opts: TemplateStatusOptions) {
    if (!/^v\d{1,3}\.\d$/.test(opts.graphVersion)) throw new Error('Invalid Graph API version');
    if (!/^\d{5,30}$/.test(opts.wabaId)) throw new Error('Invalid WhatsApp Business Account id');
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  async lookup(name: string, language: string): Promise<WhatsAppTemplateLookup> {
    const key = `${name}\u0000${language}`;
    const hit = this.cache.get(key);
    const ttl = this.opts.cacheTtlMs ?? TEMPLATE_STATUS_CACHE_MS;
    if (hit && this.now() - hit.at < ttl) return { ok: true, template: hit.template };
    const r = await this.fetchTemplate(name, language);
    if (r.ok) this.cache.set(key, { at: this.now(), template: r.template });
    return r;
  }

  private async fetchTemplate(name: string, language: string): Promise<WhatsAppTemplateLookup> {
    const qs = new URLSearchParams({ name, fields: 'name,status,category,language' });
    const url = `${this.opts.baseUrl ?? GRAPH_BASE_URL}/${this.opts.graphVersion}/${this.opts.wabaId}/message_templates?${qs.toString()}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.opts.accessToken}` },
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      const reason = timeout ? 'timeout' : 'network';
      this.opts.logger?.warn('whatsapp template status unavailable', { reason });
      return { ok: false, reason };
    }
    if (!res.ok) {
      this.opts.logger?.warn('whatsapp template status unavailable', {
        reason: 'http_error',
        httpStatus: res.status,
      });
      return { ok: false, reason: 'http_error' };
    }
    const json: unknown = await res.json().catch(() => null);
    const data = (json as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) {
      this.opts.logger?.warn('whatsapp template status unavailable', { reason: 'invalid_response' });
      return { ok: false, reason: 'invalid_response' };
    }
    // `name=` filters by prefix on Meta's side: keep only the exact name and language.
    for (const t of data as Array<Record<string, unknown>>) {
      if (
        t &&
        t.name === name &&
        t.language === language &&
        typeof t.status === 'string' &&
        typeof t.category === 'string'
      )
        return { ok: true, template: { name, language, status: t.status, category: t.category } };
    }
    return { ok: true, template: null };
  }
}
