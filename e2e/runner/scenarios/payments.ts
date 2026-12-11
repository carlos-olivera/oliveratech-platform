import type { Json, TestCtx } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import { issueCharge, orderRow, pick, readyForCharge, type Purchase } from '../flows.js';

const CHARGES = 'POST /v1/charges';

async function chargeCalls(t: TestCtx, p: Purchase) {
  return t.ledger((e) => e.route === CHARGES && e.keys.quoteId === p.quoteId);
}
async function chargeRow(t: TestCtx, p: Purchase) {
  return t.one<Json>('select status, idempotency_key from charges where quote_id = $1', [p.quoteId]);
}
async function tasksFor(t: TestCtx, orderId: string, kind?: string) {
  return t.db<Json>(
    `select kind, reason from board_tasks where order_id = $1 ${kind ? 'and kind = $2' : ''} order by created_at`,
    kind ? [orderId, kind] : [orderId],
  );
}

/** Outcome-unknown answers (5xx, unreadable 2xx, no QR): keep `creating`, no escalation, same key on retry. */
function outcomeUnknown(
  id: string,
  title: string,
  kind: string,
  params: Record<string, unknown> = {},
  retrySucceeds = true,
): ScenarioDef {
  return {
    id,
    ref: 'payments: outcome unknown',
    tier: 'T2',
    title,
    expected:
      'issue_charge answers charge_in_progress (retryable, attempts_left 3, customer_message, next_step); charge stays creating, order quoted, ' +
      'no board task; the retry uses the SAME idempotency key' +
      (retrySucceeds ? ' and gets the QR' : ''),
    run: async (t) => {
      const p = await readyForCharge(t);
      await t.fault('pay', CHARGES, kind, { match: { quoteId: p.quoteId }, params });
      const r = await issueCharge(t, p);
      t.check(
        'charge_in_progress, retryable, attempts_left 3',
        !r.ok &&
          r.error?.code === 'charge_in_progress' &&
          pick(r.error, 'details.retryable') === true &&
          pick(r.error, 'details.attempts_left') === 3,
        r.error,
      );
      t.check(
        'customer-safe copy',
        typeof pick(r.error, 'details.customer_message') === 'string' &&
          typeof pick(r.error, 'details.next_step') === 'string',
      );
      t.check('charge row stays creating', (await chargeRow(t, p))?.status === 'creating');
      t.check('order stays quoted', (await orderRow(t, p.orderId))?.state === 'quoted');
      t.check('no board task', (await tasksFor(t, p.orderId)).length === 0);
      if (!retrySucceeds) return;
      const again = await issueCharge(t, p);
      t.check('retry issues the QR', again.ok && again.data?.status === 'charge_issued', again.error);
      const calls = await chargeCalls(t, p);
      t.check(
        'retry reused the same idempotency key',
        calls.length >= 2 && new Set(calls.map((c) => c.keys.idempotencyKey)).size === 1,
        calls.map((c) => c.keys.idempotencyKey),
      );
    },
  };
}

export const PAYMENTS: ScenarioDef[] = [
  {
    id: 'S-PAY-01',
    ref: 'B1',
    tier: 'T2',
    title: 'QR delivered as an image only (qr.payload = null, production shape) is a valid QR',
    expected:
      'charge_issued with qr_payload null and the image/page links; no payment_review task; no escalation',
    run: async (t) => {
      const p = await readyForCharge(t);
      const r = await issueCharge(t, p);
      t.check('charge_issued', r.ok && r.data?.status === 'charge_issued', r.error);
      t.check(
        'qr_payload null, image and page links present',
        r.data?.charge?.qr_payload === null &&
          !!r.data?.charge?.qr_image_url &&
          !!r.data?.charge?.qr_page_url,
        r.data?.charge,
      );
      t.check(
        'charge qr_issued, order charge_issued',
        (await chargeRow(t, p))?.status === 'qr_issued' &&
          (await orderRow(t, p.orderId))?.state === 'charge_issued',
      );
      t.check(
        'no board task (no payment_review, no escalation)',
        (await tasksFor(t, p.orderId)).length === 0,
      );
    },
  },
  {
    id: 'S-PAY-02A',
    ref: 'B2',
    tier: 'T2',
    title: 'Definitive provider rejection (4xx) on attempt 1: retry first, never escalate',
    expected:
      'provider_error, retryable, attempts_left 2, customer_message + next_step; no task; the retry uses a NEW key (attempt 2) and succeeds',
    run: async (t) => {
      const p = await readyForCharge(t);
      await t.fault('pay', CHARGES, 'definitive', {
        match: { quoteId: p.quoteId },
        params: { status: 422, code: 'MERCHANT_INACTIVE' },
      });
      const r = await issueCharge(t, p);
      t.check(
        'provider_error, retryable, attempts_left 2',
        !r.ok &&
          r.error?.code === 'provider_error' &&
          pick(r.error, 'details.retryable') === true &&
          pick(r.error, 'details.attempts_left') === 2,
        r.error,
      );
      t.check(
        'customer_message + next_step (retry with the same quote, no case)',
        typeof pick(r.error, 'details.customer_message') === 'string' &&
          /issue_charge again/.test(String(pick(r.error, 'details.next_step'))),
      );
      t.check('no board task / escalation after attempt 1', (await tasksFor(t, p.orderId)).length === 0);
      t.check('order stays quoted', (await orderRow(t, p.orderId))?.state === 'quoted');
      const again = await issueCharge(t, p);
      t.check('retry issues the QR', again.ok, again.error);
      const keys = (await chargeCalls(t, p)).map((c) => c.keys.idempotencyKey);
      t.check('retry used a new idempotency key (attempt 2)', keys.length === 2 && keys[0] !== keys[1], keys);
    },
  },
  {
    id: 'S-PAY-02B',
    ref: 'B2',
    tier: 'T2',
    title: 'Transient provider error (502) on attempt 1: outcome unknown, same key',
    expected: 'charge_in_progress, attempts_left 3; no task; the retry reuses the SAME key and succeeds',
    run: async (t) => {
      const p = await readyForCharge(t);
      await t.fault('pay', CHARGES, 'transient', { match: { quoteId: p.quoteId } });
      const r = await issueCharge(t, p);
      t.check(
        'charge_in_progress, retryable, attempts_left 3',
        !r.ok && r.error?.code === 'charge_in_progress' && pick(r.error, 'details.attempts_left') === 3,
        r.error,
      );
      t.check('no board task', (await tasksFor(t, p.orderId)).length === 0);
      const again = await issueCharge(t, p);
      t.check('retry issues the QR', again.ok, again.error);
      const keys = (await chargeCalls(t, p)).map((c) => c.keys.idempotencyKey);
      t.check('retry reused the same idempotency key', keys.length === 2 && keys[0] === keys[1], keys);
    },
  },
  {
    id: 'S-PAY-03',
    ref: 'payments: three definitive rejections',
    tier: 'T2',
    title: 'Three definitive rejections: retry, retry with a person offered, then held for a person',
    expected:
      'attempt 1 → quoted, no task; attempt 2 → one payment_review task, attempts_left 1; attempt 3 → awaiting_human + task, retryable false',
    run: async (t) => {
      const p = await readyForCharge(t);
      await t.fault('pay', CHARGES, 'definitive', { match: { quoteId: p.quoteId }, times: 3 });
      const a1 = await issueCharge(t, p);
      t.check(
        'attempt 1: attempts_left 2, no task',
        pick(a1.error, 'details.attempts_left') === 2 && (await tasksFor(t, p.orderId)).length === 0,
        a1.error?.details,
      );
      const a2 = await issueCharge(t, p);
      t.check(
        'attempt 2: attempts_left 1, one payment_review task',
        pick(a2.error, 'details.attempts_left') === 1 &&
          (await tasksFor(t, p.orderId, 'payment_review')).length === 1,
        a2.error?.details,
      );
      t.check('attempt 2: order still quoted', (await orderRow(t, p.orderId))?.state === 'quoted');
      const a3 = await issueCharge(t, p);
      t.check(
        'attempt 3: final, not retryable',
        pick(a3.error, 'details.retryable') === false && pick(a3.error, 'details.attempts_left') === 0,
        a3.error?.details,
      );
      t.check('attempt 3: order awaiting_human', (await orderRow(t, p.orderId))?.state === 'awaiting_human');
      const keys = (await chargeCalls(t, p)).map((c) => c.keys.idempotencyKey);
      t.check('three attempts, three distinct keys', new Set(keys).size === 3, keys);
    },
  },
  {
    id: 'S-PAY-04A',
    ref: 'payments: provider hangs',
    tier: 'T2',
    title: 'Provider accepts the charge but never answers: bounded answer, same key gets the charge back',
    expected:
      'issue_charge answers within the 20 s tool timeout of the web agent with charge_in_progress; the retry (same key) returns the QR the provider created',
    timeoutMs: 90_000,
    run: async (t) => {
      const p = await readyForCharge(t);
      await t.fault('pay', CHARGES, 'hang', { match: { quoteId: p.quoteId }, params: { ms: 15_000 } });
      const r = await issueCharge(t, p);
      t.check('answered within 20 s', r.ms < 20_000, r.ms);
      t.check('charge_in_progress', !r.ok && r.error?.code === 'charge_in_progress', r.error?.code);
      const again = await issueCharge(t, p);
      t.check('retry returns the charge created during the hang', again.ok, again.error);
      const calls = await chargeCalls(t, p);
      t.check(
        'same key on both calls; the second was an idempotent replay',
        calls.length === 2 &&
          calls[0]?.keys.idempotencyKey === calls[1]?.keys.idempotencyKey &&
          calls[1]?.status === 200,
        calls.map((c) => c.status),
      );
    },
  },
  {
    id: 'S-PAY-04B',
    ref: 'payments: provider slow + in progress',
    tier: 'T2',
    title:
      'Provider answers IDEMPOTENCY_IN_PROGRESS slowly: issue_charge must still answer within the 20 s tool timeout',
    expected: 'issue_charge answers (charge_in_progress) in < 20 s even when every provider answer takes 6 s',
    knownBug:
      'no overall deadline: up to 4 provider calls + 3.5 s backoff exceed the 20 s timeout of the web agent',
    timeoutMs: 120_000,
    run: async (t) => {
      const p = await readyForCharge(t);
      await t.fault('pay', CHARGES, 'in_progress', {
        match: { quoteId: p.quoteId },
        times: 4,
        params: { delayMs: 6000 },
      });
      const r = await issueCharge(t, p);
      t.check(
        'outcome unknown (charge_in_progress)',
        !r.ok && r.error?.code === 'charge_in_progress',
        r.error?.code,
      );
      t.knownBug(
        'answered within the 20 s tool timeout',
        r.ms < 20_000,
        "the in-progress retry loop has no deadline below the web agent's 20 s response timeout",
        r.ms,
      );
    },
  },
  outcomeUnknown('S-PAY-05', '5xx from the provider is outcome-unknown', '5xx'),
  outcomeUnknown('S-PAY-06A', 'Non-JSON 502 (proxy error page) is outcome-unknown', 'non_json', {
    status: 502,
  }),
  outcomeUnknown(
    'S-PAY-06B',
    'Non-JSON 200 is an unreadable success (outcome unknown, never a rejection)',
    'non_json',
    { status: 200 },
  ),
  outcomeUnknown(
    'S-PAY-07A',
    'Unknown envelope ({unexpected:true}) with 201 is an unreadable success',
    'bad_envelope',
    { status: 201 },
  ),
  outcomeUnknown('S-PAY-07B', 'Envelope {ok:true} without data is an unreadable success', 'missing_data'),
  outcomeUnknown(
    'S-PAY-09',
    'qr_issued without any QR is never offered (outcome unknown)',
    'no_qr',
    {},
    false,
  ),
  {
    id: 'S-PAY-06C',
    ref: 'payments: HTML 4xx',
    tier: 'T2',
    title: 'Non-JSON 400 is a definitive rejection (retry first)',
    expected: 'provider_error, attempts_left 2, charge failed, order quoted, no task',
    run: async (t) => {
      const p = await readyForCharge(t);
      await t.fault('pay', CHARGES, 'non_json', { match: { quoteId: p.quoteId }, params: { status: 400 } });
      const r = await issueCharge(t, p);
      t.check(
        'provider_error, attempts_left 2',
        !r.ok && r.error?.code === 'provider_error' && pick(r.error, 'details.attempts_left') === 2,
        r.error,
      );
      t.check(
        'charge failed, order quoted',
        (await chargeRow(t, p))?.status === 'failed' && (await orderRow(t, p.orderId))?.state === 'quoted',
      );
    },
  },
];
