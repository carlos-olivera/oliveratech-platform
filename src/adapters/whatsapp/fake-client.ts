import { isAllowedTemplateCategory } from '../../domain/whatsapp.js';
import type {
  WhatsAppAuthenticationCode,
  WhatsAppClient,
  WhatsAppSendResult,
  WhatsAppTemplateInfo,
  WhatsAppTemplateLookup,
  WhatsAppTemplateMessage,
  WhatsAppTemplateStatusReader,
} from '../../ports/whatsapp.js';

/** Test double for the Graph API: records sends and returns fake wamids (or scripted failures). */
export class FakeWhatsAppClient implements WhatsAppClient {
  readonly sent: Array<
    | { to: string; type: 'text'; body: string }
    | { to: string; type: 'template'; template: WhatsAppTemplateMessage }
    | { to: string; type: 'authentication'; auth: WhatsAppAuthenticationCode }
  > = [];
  /** Next results to return instead of success (FIFO). */
  readonly failures: Array<Extract<WhatsAppSendResult, { ok: false }>> = [];
  private n = 0;

  private next(): WhatsAppSendResult {
    const f = this.failures.shift();
    if (f) return f;
    this.n += 1;
    return { ok: true, wamid: `wamid.FAKE${String(this.n).padStart(6, '0')}` };
  }

  async sendText(to: string, body: string): Promise<WhatsAppSendResult> {
    const r = this.next();
    if (r.ok) this.sent.push({ to, type: 'text', body });
    return r;
  }

  async sendTemplate(to: string, template: WhatsAppTemplateMessage): Promise<WhatsAppSendResult> {
    if (!isAllowedTemplateCategory(template.category))
      return { ok: false, errorCode: null, reason: 'template_not_allowed', retriable: false };
    const r = this.next();
    if (r.ok) this.sent.push({ to, type: 'template', template });
    return r;
  }

  async sendAuthenticationCode(to: string, auth: WhatsAppAuthenticationCode): Promise<WhatsAppSendResult> {
    const r = this.next();
    if (r.ok) this.sent.push({ to, type: 'authentication', auth });
    return r;
  }
}

/** Test/dev fake: templates by name (language ignored unless given), plus a forced failure. */
export class FakeWhatsAppTemplateStatusReader implements WhatsAppTemplateStatusReader {
  readonly templates = new Map<string, Omit<WhatsAppTemplateInfo, 'name'>>();
  failWith: 'timeout' | 'network' | 'http_error' | 'invalid_response' | null = null;
  calls = 0;

  set(name: string, status: string, category = 'UTILITY', language = 'es'): this {
    this.templates.set(name, { status, category, language });
    return this;
  }

  async lookup(name: string, language: string): Promise<WhatsAppTemplateLookup> {
    this.calls++;
    if (this.failWith) return { ok: false, reason: this.failWith };
    const t = this.templates.get(name);
    return { ok: true, template: t && t.language === language ? { name, ...t } : null };
  }
}
