import { describe, expect, it } from 'vitest';
import { financeWebhookBody } from '../../e2e/lib/contracts/finance.js';
import {
  FIXTURE_SEND_RESPONSE,
  inboundTextPayload,
  sendMessageRequest,
  sendMessageResponse,
} from '../../e2e/lib/contracts/graph.js';
import { batchRequest } from '../../e2e/lib/contracts/posthog.js';
import {
  attachmentMeta,
  FIXTURE_SEND_RESPONSE as EMAIL_RESPONSE,
  receivedEmail,
  sendEmailRequest,
  sendEmailResponse,
} from '../../e2e/lib/contracts/resend.js';
import {
  elevenLabsSignatureHeader,
  metaSignature,
  svixSignature,
  verifyFinanceHeader,
} from '../../e2e/lib/signing.js';
import { attachmentResponse, registerInbound, inbound } from '../../e2e/sims/hosts/sinks.js';
import { PostHogAnalyticsSink } from '../../src/adapters/analytics/index.js';
import { ElevenLabsWebhookVerifier } from '../../src/adapters/elevenlabs/webhook.js';
import { ResendEmailSender } from '../../src/adapters/email/index.js';
import { parseReceivedEmail, ResendInboundClient } from '../../src/adapters/email/resend-inbound.js';
import { SvixWebhookVerifier } from '../../src/adapters/email/resend-webhook.js';
import { HttpFinanceWebhookSender } from '../../src/adapters/reseller-provider/finance-webhook.js';
import { GraphWhatsAppClient } from '../../src/adapters/whatsapp/graph-client.js';
import { MetaWhatsAppWebhookVerifier } from '../../src/adapters/whatsapp/webhook.js';
import { headerOf, recordingFetch, silentLogger } from './helpers.js';

describe('e-mail (Resend) contract', () => {
  it('outbound request matches the simulator contract; its response parses', async () => {
    const { f, calls } = recordingFetch(200, EMAIL_RESPONSE);
    const s = new ResendEmailSender({
      apiKey: 're_e2esandboxfixture',
      authFrom: 'Cuenta <c@mail.sandbox.test>',
      noticesFrom: 'Avisos <a@mail.sandbox.test>',
      logger: silentLogger,
      baseUrl: 'https://resend.sandbox.test',
      fetchImpl: f,
    });
    const r = await s.send({
      to: 'cliente@example.com',
      from: 'notices',
      tag: 'rc_license_active',
      subject: 's',
      text: 't',
      attachments: [{ filename: 'f.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') }],
    });
    expect(r).toEqual({ ok: true, providerId: EMAIL_RESPONSE.id });
    expect(sendEmailRequest.safeParse(JSON.parse(String(calls[0]!.init.body))).success).toBe(true);
    expect(sendEmailResponse.safeParse(EMAIL_RESPONSE).success).toBe(true);
  });

  it('a received e-mail registered at the simulator parses with passing DKIM/DMARC and its PDF', () => {
    const id = registerInbound({
      from: 'facturas@proveedor-facturas.sandbox.test',
      to: 'f@mail.sandbox.test',
      subject: 'RE: x',
      text: 'y',
      inReplyTo: '<m@mail.sandbox.test>',
      attachments: [{ filename: 'f.pdf', contentType: 'application/pdf', contentBase64: 'JVBERg==' }],
    });
    const raw = inbound.get(id)!.email;
    expect(receivedEmail.safeParse(raw).success).toBe(true);
    const d = parseReceivedEmail(id, raw);
    expect(d.dkim).toBe('pass');
    expect(d.dmarc).toBe('pass');
    expect(d.inReplyTo).toBe('<m@mail.sandbox.test>');
    expect(d.attachments).toHaveLength(1);
  });

  it('attachment metadata of the simulator matches the contract and the platform client downloads the file', async () => {
    const id = registerInbound({
      from: 'facturas@proveedor-facturas.sandbox.test',
      to: 'f@mail.sandbox.test',
      subject: 'RE: x',
      text: 'y',
      inReplyTo: '<m@mail.sandbox.test>',
      attachments: [{ filename: 'f.pdf', contentType: 'application/pdf', contentBase64: 'JVBERg==' }],
    });
    const [attId, file] = [...inbound.get(id)!.files.entries()][0]!;
    const meta = attachmentResponse(id, attId, file);
    expect(attachmentMeta.safeParse(meta).success).toBe(true);
    const urls: string[] = [];
    const f = (async (url: string | URL) => {
      urls.push(String(url));
      return String(url).startsWith('https://files.sandbox.test/')
        ? new Response(file.body, { status: 200, headers: { 'content-type': file.type } })
        : new Response(JSON.stringify(meta), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
    }) as unknown as typeof fetch;
    const client = new ResendInboundClient({
      apiKey: 're_e2esandboxfixture',
      baseUrl: 'https://resend.sandbox.test',
      downloadHostSuffixes: ['files.sandbox.test'],
      logger: silentLogger,
      fetchImpl: f,
    });
    const body = await client.downloadAttachment(id, attId, 1024);
    expect(body.toString('latin1')).toBe('%PDF');
    expect(urls[0]).toBe(`https://resend.sandbox.test/emails/receiving/${id}/attachments/${attId}`);
  });

  it('Svix signature of the runner verifies with the platform verifier', () => {
    const secret = `whsec_${Buffer.from('e2esandbox:fixture-key-0000000000').toString('base64')}`;
    const raw = Buffer.from('{"type":"email.received","data":{"email_id":"inb_x"}}');
    const t = Math.floor(Date.now() / 1000);
    const sig = svixSignature(secret, 'msg_1', t, raw);
    expect(
      new SvixWebhookVerifier(secret).verify(
        raw,
        { id: 'msg_1', timestamp: String(t), signature: sig },
        new Date(),
      ).ok,
    ).toBe(true);
  });
});

describe('WhatsApp (Graph) contract', () => {
  it('outbound text request matches the contract; the response yields the wamid', async () => {
    const { f, calls } = recordingFetch(200, FIXTURE_SEND_RESPONSE);
    const c = new GraphWhatsAppClient({
      accessToken: 'e2esandbox-access-token-0000000000000',
      phoneNumberId: '100000000000001',
      graphVersion: 'v27.0',
      timeoutMs: 5000,
      baseUrl: 'https://graph.sandbox.test',
      fetch: f,
    });
    const r = await c.sendText('+591 70000001', 'hola');
    expect(r).toEqual({ ok: true, wamid: FIXTURE_SEND_RESPONSE.messages[0].id });
    expect(calls[0]!.url).toBe('https://graph.sandbox.test/v27.0/100000000000001/messages');
    expect(sendMessageRequest.safeParse(JSON.parse(String(calls[0]!.init.body))).success).toBe(true);
    expect(sendMessageResponse.safeParse(FIXTURE_SEND_RESPONSE).success).toBe(true);
  });

  it('a signed inbound payload of the runner verifies and parses', () => {
    const v = new MetaWhatsAppWebhookVerifier({
      appSecret: 'e2esandbox-app-secret-01',
      verifyToken: 'e2esandbox-verify-01',
    });
    const raw = Buffer.from(
      JSON.stringify(
        inboundTextPayload({
          phoneNumberId: '100000000000001',
          wabaId: '100000000000002',
          from: '59170000001',
          wamid: 'wamid.E2EIN0000000001',
          text: 'hola',
          at: new Date(),
        }),
      ),
    );
    expect(v.verifySignature(raw, metaSignature('e2esandbox-app-secret-01', raw)).ok).toBe(true);
    const batch = v.parse(JSON.parse(raw.toString('utf8')));
    expect(batch[0]?.messages[0]?.text).toBe('hola');
  });
});

describe('analytics, finance webhook and web agent webhook contracts', () => {
  it('PostHog batch request matches the contract', async () => {
    const { f, calls } = recordingFetch(200, { status: 1 });
    const sink = new PostHogAnalyticsSink({
      apiKey: 'phc_e2esandboxfixture',
      host: 'https://posthog.sandbox.test',
      logger: silentLogger,
      fetchImpl: f,
    });
    sink.capture({
      event: 'quote_created',
      distinctId: 'p_x',
      properties: { product_type: 'workspace' },
      timestamp: new Date(),
    });
    await sink.shutdown();
    expect(calls[0]!.url).toBe('https://posthog.sandbox.test/batch/');
    expect(batchRequest.safeParse(JSON.parse(String(calls[0]!.init.body))).success).toBe(true);
  });

  it('finance webhook: body matches the contract and the simulator verifies the platform signature', async () => {
    const { f, calls } = recordingFetch(200, { ok: true });
    const secret = 'e2esandbox-finance-secret-0000000000000000';
    const s = new HttpFinanceWebhookSender({
      url: 'https://finance-hook.sandbox.test/hook',
      secret,
      logger: silentLogger,
      fetchImpl: f,
    });
    const payload = {
      event: 'rc.balance.low' as const,
      delivery_id: 'dlv_1',
      occurred_at: new Date().toISOString(),
      currency: 'BOB',
      order: null,
      balance: {
        rc_balance: '1.00',
        reserved: '0.00',
        available: '1.00',
        shortfall: null,
        low_threshold: '1500.00',
      },
      billing_name: null,
    };
    await s.send('rc.balance.low', payload);
    const raw = String(calls[0]!.init.body);
    expect(financeWebhookBody.safeParse(JSON.parse(raw)).success).toBe(true);
    expect(
      verifyFinanceHeader(
        secret,
        headerOf(calls[0]!.init, 'x-ot-signature') ?? '',
        raw,
        Math.floor(Date.now() / 1000),
      ),
    ).toBe(true);
  });

  it('ElevenLabs post-call: the runner signature verifies with the platform verifier', () => {
    const secret = 'e2esandbox-elevenlabs-0000000000';
    const raw = Buffer.from('{"type":"post_call_transcription"}');
    const header = elevenLabsSignatureHeader(secret, Math.floor(Date.now() / 1000), raw);
    expect(new ElevenLabsWebhookVerifier({ secret }).verify(raw, header, new Date()).ok).toBe(true);
  });
});
