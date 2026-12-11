import { createHmac } from 'node:crypto';

/**
 * Webhook signers of the simulated providers, re-implemented here on purpose (never imported from src/): a
 * bug shared by the platform's signer and verifier must not cancel out. T1 cross-checks both directions.
 */

/** Payment gateway provider: `t=<unix>,v1=<hex HMAC-SHA256(secret, "{t}.{raw}")>`. */
export function paySignatureHeader(secret: string, t: number, raw: string | Buffer): string {
  const v1 = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  return `t=${t},v1=${v1}`;
}

/** Meta WhatsApp: `sha256=<hex HMAC-SHA256(app secret, raw)>`. */
export function metaSignature(appSecret: string, raw: string | Buffer): string {
  return `sha256=${createHmac('sha256', appSecret).update(raw).digest('hex')}`;
}

/** ElevenLabs post-call: `t=<unix>,v0=<hex HMAC-SHA256(secret, "{t}.{raw}")>`. */
export function elevenLabsSignatureHeader(secret: string, t: number, raw: string | Buffer): string {
  return `t=${t},v0=${createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex')}`;
}

/** Svix (Resend webhooks): `v1,<base64 HMAC-SHA256(base64-decoded whsec key, "{id}.{t}.{raw}")>`. */
export function svixSignature(secret: string, id: string, t: number, raw: string | Buffer): string {
  const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!m) throw new Error('invalid whsec secret');
  const key = Buffer.from(m[1] as string, 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${t}.`).update(raw).digest('base64')}`;
}

/** Finance webhook (platform → finance agent): `t=<unix>,v1=<hex HMAC-SHA256(secret, "{t}.{raw}")>`. */
export function verifyFinanceHeader(secret: string, header: string, raw: string, nowUnix: number): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=', 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(nowUnix - t) > 300 || !parts.v1) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${raw}`, 'utf8').digest('hex');
  return expected === parts.v1;
}
