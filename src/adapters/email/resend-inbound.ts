import { authDomain, authVerdict } from '../../domain/inbound-email.js';
import type { Logger } from '../../observability/logger.js';
import {
  type InboundAttachmentMeta,
  type InboundEmailDetail,
  type InboundEmailSource,
  InboundFetchError,
} from '../../ports/invoicing.js';

/**
 * Resend Inbound (received e-mails). The `email.received` webhook carries metadata only; the message is
 * fetched with `GET /emails/receiving/{id}` and each attachment with
 * `GET /emails/receiving/{email_id}/attachments/{id}`, which returns a short-lived signed `download_url`.
 *
 * SSRF guard: the download URL must be https on the default port, without credentials, and its host must
 * equal or end with one of the allow-listed suffixes (default `resend.app`, `resend.com`). The download
 * never carries our API key, refuses redirects, has a timeout and is streamed with a hard size cap.
 * Bodies, addresses and URLs are never logged.
 */
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_JSON_BYTES = 2 * 1024 * 1024;

const str = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.slice(0, max) : null);

/** Header value by name from `{ name: value }` or `[{ name, value }]` shapes (case-insensitive). */
export function headerValue(headers: unknown, name: string): string | null {
  const want = name.toLowerCase();
  if (Array.isArray(headers)) {
    for (const h of headers.slice(0, 500)) {
      if (h && typeof h === 'object') {
        const o = h as Record<string, unknown>;
        if (typeof o.name === 'string' && o.name.toLowerCase() === want) return str(o.value, 20_000);
      }
    }
    return null;
  }
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>).slice(0, 500))
      if (k.toLowerCase() === want) return Array.isArray(v) ? str(v.join(' '), 20_000) : str(v, 20_000);
  }
  return null;
}

/** Normalizes the Resend "received e-mail" JSON into the port shape (unknown fields ignored). */
export function parseReceivedEmail(id: string, json: unknown): InboundEmailDetail {
  const o = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const auth = (o.authentication && typeof o.authentication === 'object' ? o.authentication : {}) as Record<
    string,
    unknown
  >;
  const from = Array.isArray(o.from) ? o.from[0] : o.from;
  const attachments: InboundAttachmentMeta[] = Array.isArray(o.attachments)
    ? o.attachments
        .slice(0, 50)
        .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object')
        .filter((a) => typeof a.id === 'string' && ID_RE.test(a.id))
        .map((a) => ({
          id: a.id as string,
          filename: str(a.filename, 300),
          contentType: str(a.content_type, 200),
          size: typeof a.size === 'number' && Number.isFinite(a.size) ? a.size : null,
        }))
    : [];
  return {
    id,
    from: str(typeof from === 'object' && from ? (from as Record<string, unknown>).email : from, 500),
    subject: str(o.subject, 2000),
    text: str(o.text, 200_000),
    messageId: str(o.message_id, 1000) ?? headerValue(o.headers, 'message-id'),
    inReplyTo: str(o.in_reply_to, 20_000) ?? headerValue(o.headers, 'in-reply-to'),
    references: str(o.references, 20_000) ?? headerValue(o.headers, 'references'),
    dkim: authVerdict(
      Array.isArray(auth.dkim)
        ? (auth.dkim.find((x) => authVerdict(x) === 'pass') ?? auth.dkim[0])
        : auth.dkim,
    ),
    dkimDomain: authDomain(auth.dkim),
    dmarc: authVerdict(auth.dmarc),
    attachments,
  };
}

/** Allow-listed https download URL (SSRF guard); null when refused. */
export function safeDownloadUrl(raw: unknown, hostSuffixes: readonly string[]): URL | null {
  if (typeof raw !== 'string' || raw.length > 4000) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port !== '' && u.port !== '443')) return null;
  const host = u.hostname.toLowerCase();
  // IP literals are never allowed (suffix match is on DNS names only).
  if (/^[0-9.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return null;
  const ok = hostSuffixes.some((s) => {
    const suffix = s.toLowerCase().replace(/^\.+/, '');
    return suffix.length > 0 && (host === suffix || host.endsWith(`.${suffix}`));
  });
  return ok ? u : null;
}

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) throw new InboundFetchError('attachment_too_large', false);
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new InboundFetchError('attachment_too_large', false);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export class ResendInboundClient implements InboundEmailSource {
  readonly configured = true;
  constructor(
    private readonly opts: {
      apiKey: string;
      baseUrl?: string;
      /** Allowed host suffixes of signed download URLs. */
      downloadHostSuffixes: readonly string[];
      logger: Logger;
      timeoutMs?: number;
      fetchImpl?: typeof fetch;
    },
  ) {}

  private get base() {
    return (this.opts.baseUrl ?? 'https://api.resend.com').replace(/\/+$/, '');
  }

  private async api(path: string): Promise<Record<string, unknown> | null> {
    const f = this.opts.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await f(`${this.base}${path}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.opts.apiKey}`, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
    } catch {
      throw new InboundFetchError('network', true);
    }
    if (res.status === 404) return null;
    if (res.status === 429 || res.status >= 500) throw new InboundFetchError(`http_${res.status}`, true);
    if (!res.ok) throw new InboundFetchError(`http_${res.status}`, false);
    let body: Buffer;
    try {
      body = await readCapped(res, MAX_JSON_BYTES);
    } catch (e) {
      if (e instanceof InboundFetchError) throw new InboundFetchError('response_too_large', false);
      throw new InboundFetchError('network', true);
    }
    try {
      const json: unknown = JSON.parse(body.toString('utf8'));
      return json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
    } catch {
      throw new InboundFetchError('invalid_json', false);
    }
  }

  async getEmail(id: string): Promise<InboundEmailDetail | null> {
    if (!ID_RE.test(id)) return null;
    const json = await this.api(`/emails/receiving/${id}`);
    return json ? parseReceivedEmail(id, json) : null;
  }

  async downloadAttachment(emailId: string, attachmentId: string, maxBytes: number): Promise<Buffer> {
    if (!ID_RE.test(emailId) || !ID_RE.test(attachmentId)) throw new InboundFetchError('invalid_id', false);
    const meta = await this.api(`/emails/receiving/${emailId}/attachments/${attachmentId}`);
    if (!meta) throw new InboundFetchError('attachment_not_found', false);
    const url = safeDownloadUrl(meta.download_url, this.opts.downloadHostSuffixes);
    if (!url) {
      this.opts.logger.warn('inbound attachment download url refused', { reason: 'host_not_allowed' });
      throw new InboundFetchError('download_url_refused', false);
    }
    const f = this.opts.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await f(url.toString(), {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
    } catch {
      throw new InboundFetchError('network', true);
    }
    if (res.status === 429 || res.status >= 500) throw new InboundFetchError(`http_${res.status}`, true);
    // An expired signed URL (403/404): fetching the attachment again yields a fresh one → transient.
    if (res.status === 403 || res.status === 404) throw new InboundFetchError(`http_${res.status}`, true);
    if (!res.ok) throw new InboundFetchError(`http_${res.status}`, false);
    try {
      return await readCapped(res, maxBytes);
    } catch (e) {
      if (e instanceof InboundFetchError) throw e;
      throw new InboundFetchError('network', true);
    }
  }
}

/** Test double: received e-mails and attachments held in memory. */
export class MemoryInboundEmailSource implements InboundEmailSource {
  readonly configured = true;
  readonly emails = new Map<string, InboundEmailDetail>();
  readonly files = new Map<string, Buffer>();
  /** The next N calls fail with a transient error. */
  transientFailures = 0;
  readonly downloads: string[] = [];

  add(e: InboundEmailDetail, files: Record<string, Buffer> = {}): void {
    this.emails.set(e.id, structuredClone(e));
    for (const [attId, body] of Object.entries(files)) this.files.set(`${e.id}/${attId}`, Buffer.from(body));
  }

  private gate() {
    if (this.transientFailures > 0) {
      this.transientFailures--;
      throw new InboundFetchError('http_503', true);
    }
  }

  async getEmail(id: string): Promise<InboundEmailDetail | null> {
    this.gate();
    const e = this.emails.get(id);
    return e ? structuredClone(e) : null;
  }

  async downloadAttachment(emailId: string, attachmentId: string, maxBytes: number): Promise<Buffer> {
    this.gate();
    this.downloads.push(`${emailId}/${attachmentId}`);
    const f = this.files.get(`${emailId}/${attachmentId}`);
    if (!f) throw new InboundFetchError('attachment_not_found', false);
    if (f.length > maxBytes) throw new InboundFetchError('attachment_too_large', false);
    return Buffer.from(f);
  }
}
