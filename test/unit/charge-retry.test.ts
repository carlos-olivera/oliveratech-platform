/**
 * QR issuance failures: an unreadable 2xx is outcome-unknown (never a rejection), definitive provider
 * rejections are offered to the customer as a retry first, and the issue_charge error carries the exact
 * customer text (error.details) so the agent cannot improvise an escalation.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import {
  chargeAttemptOf,
  chargeIdempotencyKey,
  MAX_CHARGE_ATTEMPTS,
} from '../../src/application/charge-service.js';
import { formatBoliviaNumericDateTime } from '../../src/domain/time.js';
import { createMcpServerForAgent } from '../../src/mcp/server.js';
import { ProviderError } from '../../src/ports/payments.js';
import { createHarness, type Harness, quoteAndCharge } from '../helpers/harness.js';

const firstMessage = (until: string) =>
  'No pude generar el QR por un problema momentáneo con la pasarela de pagos. No se hizo ningún cobro y tu ' +
  `cotización sigue vigente hasta ${until} hora de Bolivia. ¿Quieres que lo intente de nuevo ahora?`;
const secondMessage = (until: string) =>
  'Volvió a fallar, disculpa. No se hizo ningún cobro. Puedo pasar tu caso a una persona del equipo para que lo ' +
  `revise, o puedes intentarlo más tarde con la misma cotización (vigente hasta ${until} hora de Bolivia). ` +
  '¿Qué prefieres?';
const finalMessage =
  'No pude generar el QR y no se hizo ningún cobro. Una persona del equipo revisará tu pedido y te escribirá.';

const rejection = () => new ProviderError('VALIDATION_ERROR', 'merchant inactive', 422);

async function validUntilBo(h: Harness, quoteId: string) {
  const q = await h.repos.quotes.get(quoteId);
  if (!q) throw new Error('no quote');
  return { bo: formatBoliviaNumericDateTime(q.validUntil), iso: q.validUntil.toISOString() };
}

const paymentReviews = async (h: Harness, orderId: string) =>
  (await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'payment_review' && t.orderId === orderId);

describe('charge idempotency keys per attempt', () => {
  it('attempt 1 keeps the original derivation; later attempts get distinct keys', () => {
    expect(chargeIdempotencyKey('quo_1', 1)).toBe(chargeIdempotencyKey('quo_1'));
    const keys = new Set([1, 2, 3].map((n) => chargeIdempotencyKey('quo_1', n)));
    expect(keys.size).toBe(3);
    for (const n of [1, 2, 3])
      expect(chargeAttemptOf({ quoteId: 'quo_1', idempotencyKey: chargeIdempotencyKey('quo_1', n) })).toBe(n);
    // An unrecognised key counts as the last attempt (fail closed).
    expect(chargeAttemptOf({ quoteId: 'quo_1', idempotencyKey: 'oat-q-unknown' })).toBe(MAX_CHARGE_ATTEMPTS);
  });

  it('formats the quote validity as DD/MM/AAAA HH:mm in Bolivia time', () => {
    expect(formatBoliviaNumericDateTime(new Date('2026-12-11T14:33:13.967Z'))).toBe('11/12/2026 10:33');
    expect(formatBoliviaNumericDateTime(new Date('2027-01-01T02:05:00Z'))).toBe('31/12/2026 22:05');
  });
});

describe('issue_charge: unreadable 2xx is outcome-unknown, never a rejection', () => {
  it('malformed 2xx → charge stays creating, order quoted, no task; retry (same key) returns the QR', async () => {
    const h = await createHarness();
    h.provider.nextErrors.push(
      new ProviderError('INVALID_RESPONSE', 'Unexpected charge payload', 201, {
        issues: [{ path: 'qr.payload', code: 'invalid_type' }],
      }),
    );
    const { charge, quoteId, orderId } = await quoteAndCharge(h);
    expect(charge.ok).toBe(false);
    expect(charge.error.code).toBe('charge_in_progress');
    expect(charge.error.details.retryable).toBe(true);
    expect(charge.error.details.charged).toBe(false);
    expect(charge.error.details.attempts_left).toBe(3);
    const until = await validUntilBo(h, quoteId);
    expect(charge.error.details.quote_valid_until).toBe(until.iso);
    expect(charge.error.details.quote_valid_until_bo).toBe(until.bo);
    expect(charge.error.details.customer_message).toBe(firstMessage(until.bo));
    expect((await h.repos.charges.getByQuote(quoteId))?.status).toBe('creating');
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
    expect(await paymentReviews(h, orderId)).toHaveLength(0);
    // The warn log names the failing field only.
    const warn = h.logLines.find((l) => l.includes('2xx payload unreadable'));
    expect(warn).toContain('qr.payload');

    const retry = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(retry.ok).toBe(true);
    expect(retry.data.status).toBe('charge_issued');
    expect(retry.data.charge.qr_page_url).toBeTruthy();
    expect(h.provider.calls.map((c) => c.idempotencyKey)).toEqual([
      chargeIdempotencyKey(quoteId),
      chargeIdempotencyKey(quoteId),
    ]);
  });

  it('qr_issued without any usable QR → outcome-unknown, never an empty QR', async () => {
    const h = await createHarness();
    h.provider.chargeOverride = {
      qr: { payload: null, imagePngBase64: null, imageUrl: null, pageUrl: null },
    };
    const { charge, quoteId, orderId } = await quoteAndCharge(h);
    expect(charge.error.code).toBe('charge_in_progress');
    expect(charge.error.details.retryable).toBe(true);
    expect((await h.repos.charges.getByQuote(quoteId))?.status).toBe('creating');
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
    h.provider.chargeOverride = null;
    const retry = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(retry.data.status).toBe('charge_issued');
  });

  it('limits unreadable → provider_error, retryable, nothing created', async () => {
    const h = await createHarness();
    h.provider.limits = new Error('limits: could not determine');
    const { charge, quoteId } = await quoteAndCharge(h);
    expect(charge.error.code).toBe('provider_error');
    expect(charge.error.details.retryable).toBe(true);
    expect(charge.error.details.customer_message).toBe(firstMessage((await validUntilBo(h, quoteId)).bo));
    expect(h.provider.calls).toHaveLength(0);
    h.provider.limits = { perChargeMaxMinor: 1_000_000, windowRemainingMinor: 5_000_000, source: 'fake' };
    const retry = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(retry.data.status).toBe('charge_issued');
  });
});

describe('issue_charge: definitive rejections are retried first', () => {
  it('attempt 1 rejected → order quoted, no task, first message; attempt 2 uses a new key and succeeds', async () => {
    const h = await createHarness();
    h.provider.nextErrors.push(rejection());
    const { charge, quoteId, orderId } = await quoteAndCharge(h);
    expect(charge.error.code).toBe('provider_error');
    expect(charge.error.details).toMatchObject({ retryable: true, attempts_left: 2, charged: false });
    expect(charge.error.details.customer_message).toBe(firstMessage((await validUntilBo(h, quoteId)).bo));
    expect(charge.error.details.next_step).toContain('Do NOT open a case or escalate');
    expect((await h.repos.charges.getByQuote(quoteId))?.status).toBe('failed');
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
    expect(await paymentReviews(h, orderId)).toHaveLength(0);

    const retry = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(retry.ok).toBe(true);
    expect(retry.data.status).toBe('charge_issued');
    expect(h.provider.calls.map((c) => c.idempotencyKey)).toEqual([
      chargeIdempotencyKey(quoteId, 1),
      chargeIdempotencyKey(quoteId, 2),
    ]);
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
    // Still one charge row per quote.
    expect((await h.repos.charges.getByQuote(quoteId))?.idempotencyKey).toBe(
      chargeIdempotencyKey(quoteId, 2),
    );
  });

  it('two rejections → second message + one payment_review task, order quoted; third → awaiting_human', async () => {
    const h = await createHarness();
    for (let i = 0; i < 3; i++) h.provider.nextErrors.push(rejection());
    const { quoteId, orderId } = await quoteAndCharge(h);
    const second = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    const until = (await validUntilBo(h, quoteId)).bo;
    expect(second.error.code).toBe('provider_error');
    expect(second.error.details).toMatchObject({ retryable: true, attempts_left: 1, charged: false });
    expect(second.error.details.customer_message).toBe(secondMessage(until));
    expect((await h.repos.orders.get(orderId))?.state).toBe('quoted');
    expect(await paymentReviews(h, orderId)).toHaveLength(1);

    const third = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(third.error.code).toBe('provider_error');
    expect(third.error.details).toMatchObject({ retryable: false, attempts_left: 0, charged: false });
    expect(third.error.details.customer_message).toBe(finalMessage);
    const order = await h.repos.orders.get(orderId);
    expect(order?.state).toBe('awaiting_human');
    expect(order?.holdReason).toBe('provider_error:VALIDATION_ERROR');
    expect(await paymentReviews(h, orderId)).toHaveLength(2);
    expect(new Set(h.provider.calls.map((c) => c.idempotencyKey)).size).toBe(3);

    // No fourth provider attempt.
    const fourth = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(fourth.error.code).toBe('quote_not_chargeable');
    expect(h.provider.calls).toHaveLength(3);
  });

  it('an expired or cancelled charge is never reopened', async () => {
    for (const status of ['expired', 'cancelled', 'rejected_mismatch'] as const) {
      const h = await createHarness();
      h.provider.nextErrors.push(rejection());
      const { quoteId } = await quoteAndCharge(h);
      const c = await h.repos.charges.getByQuote(quoteId);
      await h.repos.charges.update(c!.id, { status });
      const r = await h.call('sales', 'issue_charge', { quote_id: quoteId });
      expect(r.error.code).toBe('quote_not_chargeable');
      expect(h.provider.calls).toHaveLength(1);
    }
  });

  it('an expired quote is not retried after a rejection', async () => {
    const h = await createHarness();
    h.provider.nextErrors.push(rejection());
    const { quoteId } = await quoteAndCharge(h);
    const q = await h.repos.quotes.get(quoteId);
    h.clock.advanceMs(q!.validUntil.getTime() - h.clock.now().getTime() + 1000);
    const r = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(r.error.code).toBe('quote_expired');
    expect(h.provider.calls).toHaveLength(1);
  });

  it('MCP tool result of a failed issue_charge carries error.details.customer_message', async () => {
    const h = await createHarness();
    for (let i = 0; i < 2; i++) h.provider.nextErrors.push(rejection());
    const { quoteId } = await quoteAndCharge(h);
    const server = createMcpServerForAgent(
      { agentId: 'mcp-sales', role: 'sales' },
      h.executor,
      () => 'cid-test',
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = await client.callTool({ name: 'issue_charge', arguments: { quote_id: quoteId } });
    expect(res.isError).toBe(true);
    const out = res.structuredContent as {
      ok: boolean;
      error: { code: string; details: Record<string, unknown> };
    };
    expect(out.error.code).toBe('provider_error');
    expect(out.error.details.retryable).toBe(true);
    expect(out.error.details.customer_message).toBe(secondMessage((await validUntilBo(h, quoteId)).bo));
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(text).toContain('customer_message');
  });
});
