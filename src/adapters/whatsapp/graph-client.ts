import { isAllowedTemplateCategory } from '../../domain/whatsapp.js';
import type { Logger } from '../../observability/logger.js';
import type {
  WhatsAppAuthenticationCode,
  WhatsAppClient,
  WhatsAppSendResult,
  WhatsAppTemplateMessage,
} from '../../ports/whatsapp.js';

/**
 * WhatsApp Cloud API (Meta Graph API) outbound adapter — direct integration, no BSP.
 *
 *   POST https://graph.facebook.com/{version}/{phone-number-id}/messages
 *   Authorization: Bearer {access token}
 *
 * Never logs the token, the recipient or message content; logs only error codes. Every request has a
 * timeout. No automatic retries: the caller records the failure (a resend would need a new decision).
 */
export const GRAPH_BASE_URL = 'https://graph.facebook.com';
export const DEFAULT_GRAPH_VERSION = 'v27.0';

export interface GraphClientOptions {
  accessToken: string;
  phoneNumberId: string;
  graphVersion: string;
  timeoutMs: number;
  baseUrl?: string;
  fetch?: typeof fetch;
  logger?: Logger;
}

const RETRIABLE_META_CODES = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 131048, 131056]);

export class GraphWhatsAppClient implements WhatsAppClient {
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly opts: GraphClientOptions) {
    if (!/^v\d{1,3}\.\d$/.test(opts.graphVersion)) throw new Error('Invalid Graph API version');
    if (!/^\d{5,30}$/.test(opts.phoneNumberId)) throw new Error('Invalid WhatsApp phone number id');
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Graph accepts digits; strip any formatting so only digits are sent. Null if not a phone/wa id. */
  private static recipient(to: string): string | null {
    const digits = to.replace(/\D/g, '');
    return /^\d{6,20}$/.test(digits) ? digits : null;
  }

  private static readonly INVALID_RECIPIENT: WhatsAppSendResult = {
    ok: false,
    errorCode: null,
    reason: 'invalid_recipient',
    retriable: false,
  };

  async sendText(to: string, body: string): Promise<WhatsAppSendResult> {
    const recipient = GraphWhatsAppClient.recipient(to);
    if (!recipient) return GraphWhatsAppClient.INVALID_RECIPIENT;
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipient,
      type: 'text',
      text: { preview_url: false, body: body.slice(0, 4096) },
    });
  }

  async sendTemplate(to: string, t: WhatsAppTemplateMessage): Promise<WhatsAppSendResult> {
    // Defense in depth: marketing (or any non-utility) templates are never sent from this system.
    if (!isAllowedTemplateCategory(t.category))
      return { ok: false, errorCode: null, reason: 'template_not_allowed', retriable: false };
    const recipient = GraphWhatsAppClient.recipient(to);
    if (!recipient) return GraphWhatsAppClient.INVALID_RECIPIENT;
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipient,
      type: 'template',
      template: {
        name: t.name,
        language: { code: t.language },
        ...(t.bodyParams.length
          ? {
              components: [
                {
                  type: 'body',
                  parameters: t.bodyParams.map((p) => ({ type: 'text', text: p.slice(0, 1024) })),
                },
              ],
            }
          : {}),
      },
    });
  }

  /**
   * AUTHENTICATION template with a copy-code button: the code is the body parameter and the URL-button parameter
   * (Meta's documented shape for one-time passwords). Only 6 digits are ever sent.
   */
  async sendAuthenticationCode(to: string, c: WhatsAppAuthenticationCode): Promise<WhatsAppSendResult> {
    if (!/^\d{6}$/.test(c.code))
      return { ok: false, errorCode: null, reason: 'template_not_allowed', retriable: false };
    const recipient = GraphWhatsAppClient.recipient(to);
    if (!recipient) return GraphWhatsAppClient.INVALID_RECIPIENT;
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipient,
      type: 'template',
      template: {
        name: c.name,
        language: { code: c.language },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: c.code }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: c.code }] },
        ],
      },
    });
  }

  private async post(payload: Record<string, unknown>): Promise<WhatsAppSendResult> {
    const url = `${this.opts.baseUrl ?? GRAPH_BASE_URL}/${this.opts.graphVersion}/${this.opts.phoneNumberId}/messages`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.opts.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      this.opts.logger?.warn('whatsapp graph request failed', { reason: timeout ? 'timeout' : 'network' });
      return { ok: false, errorCode: null, reason: timeout ? 'timeout' : 'network', retriable: true };
    }
    const json: unknown = await res.json().catch(() => null);
    const body = (json ?? {}) as {
      messages?: Array<{ id?: unknown }>;
      error?: { code?: unknown };
    };
    if (res.ok) {
      const wamid = body.messages?.[0]?.id;
      if (typeof wamid === 'string' && wamid.length > 0 && wamid.length <= 200) return { ok: true, wamid };
      this.opts.logger?.warn('whatsapp graph response without message id', { httpStatus: res.status });
      return { ok: false, errorCode: null, reason: 'invalid_response', retriable: false };
    }
    const code = typeof body.error?.code === 'number' ? body.error.code : null;
    // Only the numeric code is logged: Graph error messages can echo the recipient.
    this.opts.logger?.warn('whatsapp graph request rejected', { httpStatus: res.status, errorCode: code });
    return {
      ok: false,
      errorCode: code,
      reason: 'rejected',
      retriable: res.status >= 500 || res.status === 429 || (code !== null && RETRIABLE_META_CODES.has(code)),
    };
  }
}
