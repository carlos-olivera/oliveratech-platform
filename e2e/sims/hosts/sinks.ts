import { createHash } from 'node:crypto';
import { financeWebhookBody } from '../../lib/contracts/finance.js';
import { sendMessageRequest } from '../../lib/contracts/graph.js';
import { batchRequest, captureRequest } from '../../lib/contracts/posthog.js';
import { sendEmailRequest } from '../../lib/contracts/resend.js';
import { verifyFinanceHeader } from '../../lib/signing.js';
import { bearerOf, parseJson, randHex, sendJson, sendText } from '../http.js';
import type { RequestCtx, World } from '../world.js';

const issuesOf = (r: {
  success: boolean;
  error?: { issues: Array<{ path: PropertyKey[]; code: string }> };
}) => (r.success ? [] : (r.error?.issues ?? []).map((i) => `${i.path.map(String).join('.')}:${i.code}`));

// ------------------------------------------------------------------ e-mail (Resend)

/** Received e-mails registered by the runner (what the invoice provider "replied"). */
export const inbound = new Map<
  string,
  { email: Record<string, unknown>; files: Map<string, { name: string; type: string; body: Buffer }> }
>();

/** Body of GET /emails/receiving/:id/attachments/:attachmentId (exported for the T1 contract test). */
export function attachmentResponse(
  emailId: string,
  attachmentId: string,
  file: { name: string; type: string },
) {
  return {
    object: 'attachment' as const,
    id: attachmentId,
    filename: file.name,
    content_type: file.type,
    download_url: `https://files.sandbox.test/att/${emailId}/${attachmentId}`,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  };
}

export async function handleResend(ctx: RequestCtx, world: World): Promise<void> {
  const { method, url, res } = ctx;
  const path = url.pathname;
  if (bearerOf(ctx.req) !== world.secrets.resendApiKey) {
    ctx.log({ route: `${method} ${path}`, status: 401, keys: {}, reqOk: false, issues: ['bad_api_key'] });
    return sendJson(res, 401, { name: 'validation_error', message: 'API key is invalid' });
  }
  if (method === 'POST' && path === '/emails') {
    const json = parseJson(ctx.raw);
    const v = sendEmailRequest.safeParse(json);
    const body = (json ?? {}) as Record<string, unknown>;
    const to = Array.isArray(body.to) ? String(body.to[0] ?? '') : '';
    const tag = Array.isArray(body.tags) ? String((body.tags[0] as { value?: unknown })?.value ?? '') : '';
    const keys = { to: to.toLowerCase(), tag, subject: String(body.subject ?? '').slice(0, 200) };
    const fault = world.faults.take('resend', 'POST /emails', keys);
    if (fault?.kind === '5xx') {
      ctx.log({
        route: 'POST /emails',
        status: 503,
        keys,
        reqOk: v.success,
        issues: issuesOf(v),
        body,
        fault: fault.kind,
      });
      return sendJson(res, 503, { name: 'internal_server_error', message: 'unavailable' });
    }
    const id = `e2e-email-${randHex(16)}`;
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.map((a: { filename?: string; content_type?: string; content?: string }) => ({
          filename: a.filename,
          contentType: a.content_type,
          size: Buffer.from(a.content ?? '', 'base64').length,
        }))
      : [];
    ctx.log({
      route: 'POST /emails',
      status: v.success ? 200 : 422,
      keys: { ...keys, emailId: id },
      reqOk: v.success,
      issues: issuesOf(v),
      body: { ...body, attachments },
      note: { idempotencyKey: ctx.req.headers['idempotency-key'] ?? null },
    });
    if (!v.success) return sendJson(res, 422, { name: 'validation_error', message: 'invalid' });
    return sendJson(res, 200, { id });
  }
  const recv = /^\/emails\/receiving\/([A-Za-z0-9_-]+)$/.exec(path);
  if (method === 'GET' && recv) {
    const item = inbound.get(recv[1] as string);
    ctx.log({
      route: 'GET /emails/receiving/:id',
      status: item ? 200 : 404,
      keys: { emailId: recv[1] as string },
      reqOk: true,
    });
    if (!item) return sendJson(res, 404, { name: 'not_found', message: 'not found' });
    return sendJson(res, 200, item.email);
  }
  const att = /^\/emails\/receiving\/([A-Za-z0-9_-]+)\/attachments\/([A-Za-z0-9_-]+)$/.exec(path);
  if (method === 'GET' && att) {
    const item = inbound.get(att[1] as string);
    const file = item?.files.get(att[2] as string);
    ctx.log({
      route: 'GET /emails/receiving/:id/attachments/:attachmentId',
      status: file ? 200 : 404,
      keys: { emailId: att[1] as string },
      reqOk: true,
    });
    if (!file) return sendJson(res, 404, { name: 'not_found', message: 'not found' });
    return sendJson(res, 200, attachmentResponse(att[1] as string, att[2] as string, file));
  }
  ctx.log({ route: 'unknown', status: 404, keys: {}, reqOk: false, unknown: true });
  return sendJson(res, 404, { name: 'not_found', message: 'unknown route' });
}

/** Signed attachment downloads (must arrive WITHOUT our API key). */
export async function handleFiles(ctx: RequestCtx): Promise<void> {
  const m = /^\/att\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/.exec(ctx.url.pathname);
  const file = m ? inbound.get(m[1] as string)?.files.get(m[2] as string) : undefined;
  ctx.log({
    route: m ? 'GET /att/:emailId/:attachmentId' : 'unknown',
    status: file ? 200 : 404,
    keys: { emailId: m?.[1] ?? '' },
    reqOk: ctx.req.headers.authorization === undefined,
    ...(m ? {} : { unknown: true }),
    note: { authorizationPresent: ctx.req.headers.authorization !== undefined },
  });
  if (!file) return sendText(ctx.res, 404, 'not found', 'text/plain');
  ctx.res.writeHead(200, { 'content-type': file.type, 'content-length': String(file.body.length) });
  ctx.res.end(file.body);
}

// ------------------------------------------------------------------ WhatsApp (Graph)

export async function handleGraph(ctx: RequestCtx, world: World): Promise<void> {
  const { method, url, res } = ctx;
  const s = world.secrets;
  const tokenOk = bearerOf(ctx.req) === s.whatsappAccessToken;
  const send = /^\/(v\d+\.0)\/(\d+)\/messages$/.exec(url.pathname);
  if (method === 'POST' && send) {
    const json = parseJson(ctx.raw);
    const v = sendMessageRequest.safeParse(json);
    const body = (json ?? {}) as Record<string, unknown>;
    const keys = {
      to: String(body.to ?? ''),
      type: String(body.type ?? ''),
      template: String((body.template as { name?: unknown } | undefined)?.name ?? ''),
    };
    const issues = [
      ...issuesOf(v),
      ...(tokenOk ? [] : ['bad_access_token']),
      ...(send[2] === s.whatsappPhoneNumberId ? [] : ['unknown_phone_number_id']),
    ];
    const fault = world.faults.take('graph', 'POST /:version/:phoneNumberId/messages', keys);
    const wamid = `wamid.E2E${randHex(24)}`;
    if (fault?.kind === '5xx' || !tokenOk) {
      ctx.log({
        route: 'POST /:version/:phoneNumberId/messages',
        status: tokenOk ? 503 : 401,
        keys,
        reqOk: issues.length === 0,
        issues,
        body,
        ...(fault ? { fault: fault.kind } : {}),
      });
      return sendJson(res, tokenOk ? 503 : 401, { error: { code: tokenOk ? 2 : 190, message: 'error' } });
    }
    ctx.log({
      route: 'POST /:version/:phoneNumberId/messages',
      status: 200,
      keys: { ...keys, wamid },
      reqOk: issues.length === 0,
      issues,
      body,
    });
    return sendJson(res, 200, {
      messaging_product: 'whatsapp',
      contacts: [{ input: keys.to, wa_id: keys.to }],
      messages: [{ id: wamid }],
    });
  }
  const tpl = /^\/(v\d+\.0)\/(\d+)\/message_templates$/.exec(url.pathname);
  if (method === 'GET' && tpl) {
    const wabaOk = tpl[2] === s.whatsappWabaId;
    const status = !tokenOk ? 401 : wabaOk ? 200 : 404;
    ctx.log({
      route: 'GET /:version/:wabaId/message_templates',
      status,
      keys: { name: url.searchParams.get('name') ?? '' },
      reqOk: tokenOk && wabaOk,
      issues: [...(tokenOk ? [] : ['bad_access_token']), ...(wabaOk ? [] : ['unknown_waba_id'])],
    });
    if (!tokenOk) return sendJson(res, 401, { error: { code: 190, message: 'Invalid OAuth access token' } });
    if (!wabaOk) return sendJson(res, 404, { error: { code: 100, message: 'Unknown WABA' } });
    return sendJson(res, 200, { data: [], paging: {} });
  }
  ctx.log({ route: 'unknown', status: 404, keys: {}, reqOk: false, unknown: true });
  return sendJson(res, 404, { error: { code: 100, message: 'Unknown path' } });
}

// ------------------------------------------------------------------ analytics (PostHog)

export async function handlePosthog(ctx: RequestCtx, world: World): Promise<void> {
  const { method, url, res } = ctx;
  const json = parseJson(ctx.raw);
  if (method === 'POST' && url.pathname === '/batch/') {
    const v = batchRequest.safeParse(json);
    const body = json as { api_key?: string; batch?: Array<{ event: string }> } | undefined;
    const keyOk = body?.api_key === world.secrets.posthogApiKey;
    const events = (body?.batch ?? []).map((e) => e.event).join(',');
    ctx.log({
      route: 'POST /batch/',
      status: 200,
      keys: { events },
      reqOk: v.success && keyOk,
      issues: issuesOf(v),
      body: { batch: body?.batch ?? [] },
    });
    return sendJson(res, 200, { status: 1 });
  }
  if (method === 'POST' && url.pathname === '/i/v0/e/') {
    const v = captureRequest.safeParse(json);
    const body = json as { api_key?: string; event?: string } | undefined;
    const keyOk = body?.api_key === world.secrets.posthogApiKey;
    const { api_key: _k, ...rest } = (json ?? {}) as Record<string, unknown>;
    ctx.log({
      route: 'POST /i/v0/e/',
      status: 200,
      keys: { events: String(body?.event ?? '') },
      reqOk: v.success && keyOk,
      issues: issuesOf(v),
      body: rest,
    });
    return sendJson(res, 200, { status: 'Ok' });
  }
  ctx.log({ route: 'unknown', status: 404, keys: {}, reqOk: false, unknown: true });
  return sendJson(res, 404, { error: 'unknown' });
}

// ------------------------------------------------------------------ finance agent webhook

export async function handleFinance(ctx: RequestCtx, world: World): Promise<void> {
  const { method, url, res, req } = ctx;
  if (method === 'POST' && url.pathname === '/hook') {
    const raw = ctx.raw.toString('utf8');
    const json = parseJson(ctx.raw);
    const v = financeWebhookBody.safeParse(json);
    const sig = String(req.headers['x-ot-signature'] ?? '');
    const sigOk = verifyFinanceHeader(
      world.secrets.financeWebhookSecret,
      sig,
      raw,
      Math.floor(Date.now() / 1000),
    );
    const event = String(req.headers['x-ot-event'] ?? '');
    ctx.log({
      route: 'POST /hook',
      status: sigOk ? 200 : 401,
      keys: { event, delivery: String(req.headers['x-ot-delivery'] ?? '') },
      reqOk: v.success && sigOk && (json as { event?: string })?.event === event,
      issues: [...issuesOf(v), ...(sigOk ? [] : ['bad_signature'])],
      body: json,
    });
    return sendJson(res, sigOk ? 200 : 401, { ok: sigOk });
  }
  ctx.log({ route: 'unknown', status: 404, keys: {}, reqOk: false, unknown: true });
  return sendJson(res, 404, { error: 'unknown' });
}

/** Registers a received e-mail (control API) and returns its id. */
export function registerInbound(o: {
  from: string;
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  attachments?: Array<{ filename: string; contentType: string; contentBase64: string }>;
  dkim?: string;
  dmarc?: string;
}): string {
  const id = `inb_${randHex(20)}`;
  const files = new Map<string, { name: string; type: string; body: Buffer }>();
  const metas = (o.attachments ?? []).map((a) => {
    const attId = `att_${randHex(12)}`;
    const body = Buffer.from(a.contentBase64, 'base64');
    files.set(attId, { name: a.filename, type: a.contentType, body });
    return { id: attId, filename: a.filename, content_type: a.contentType, size: body.length };
  });
  const domain = o.from.split('@')[1] ?? 'sandbox.test';
  inbound.set(id, {
    files,
    email: {
      object: 'email',
      id,
      from: o.from,
      to: [o.to],
      subject: o.subject,
      text: o.text,
      message_id: `<${createHash('sha256').update(id).digest('hex').slice(0, 24)}@${domain}>`,
      in_reply_to: o.inReplyTo ?? null,
      references: o.references ?? o.inReplyTo ?? null,
      headers: {},
      authentication: {
        dkim: [{ result: o.dkim ?? 'pass', domain }],
        dmarc: { result: o.dmarc ?? 'pass' },
      },
      attachments: metas,
    },
  });
  return id;
}
