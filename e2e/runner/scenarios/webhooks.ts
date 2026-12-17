import type { Json } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import {
  declineDiscount,
  issueCharge,
  orderRow,
  pay,
  purchaseToActive,
  readyForCharge,
  startPurchase,
  waitState,
  acceptTerms,
  confirmAdmin,
  setBilling,
  setContact,
} from '../flows.js';

async function chargeIssued(
  t: Parameters<ScenarioDef['run']>[0],
  o: Parameters<typeof readyForCharge>[1] = {},
) {
  const p = await readyForCharge(t, o);
  const c = await issueCharge(t, p);
  if (!c.ok) throw new Error(`issue_charge failed: ${c.error?.code}`);
  return p;
}

export const WEBHOOKS: ScenarioDef[] = [
  {
    id: 'S-WH-01',
    ref: 'webhooks: duplicate delivery',
    tier: 'T2',
    title: 'The same signed event delivered twice is processed once',
    expected: 'second delivery 200 {duplicate:true}; one payment_events row; one payment ledger entry',
    run: async (t) => {
      const p = await chargeIssued(t);
      const r = (await pay(t, p, { deliveries: 2 })) as Json;
      t.check(
        'both deliveries 200',
        r.results?.every((x: Json) => x.status === 200),
        r.results?.map((x: Json) => x.status),
      );
      t.check('second flagged duplicate', r.results?.[1]?.body?.duplicate === true, r.results?.[1]?.body);
      const ev = await t.one<Json>('select count(*)::int as n from payment_events where event_id = $1', [
        r.results?.[0]?.eventId,
      ]);
      t.check('one payment_events row', ev?.n === 1, ev);
      await waitState(t, p.orderId, ['active', 'failed', 'awaiting_human']);
      const l = await t.one<Json>(
        "select count(*)::int as n from ledger_entries where order_id = $1 and kind = 'payment_received'",
        [p.orderId],
      );
      t.check('one payment ledger entry', l?.n === 1, l);
    },
  },
  {
    id: 'S-WH-02A',
    ref: 'webhooks: late payment inside the quote validity',
    tier: 'T2',
    title: 'paid_late while the order still waits for it (quote valid) is a normal payment',
    expected: 'event processed as paid_late; order proceeds (paid → active); ledger marks late',
    run: async (t) => {
      const p = await chargeIssued(t);
      await pay(t, p, { late: true, status: 'paid_late' });
      const o = await waitState(t, p.orderId, ['active', 'failed', 'awaiting_human']);
      t.check('order proceeds to active', o?.state === 'active', o?.state);
      const l = await t.one<Json>(
        "select refs from ledger_entries where order_id = $1 and kind = 'payment_received'",
        [p.orderId],
      );
      t.check('ledger entry marked late', l?.refs?.late === true, l?.refs?.status);
    },
  },
  {
    id: 'S-WH-02B',
    ref: 'webhooks: payment after the QR expired',
    tier: 'T2',
    title: 'charge.expired, then a late charge.paid: recorded and held for a person, never provisioned',
    expected:
      'order expired after charge.expired; the late payment is recorded (ledger) and the order goes awaiting_human with a payment_review task; no reseller order',
    run: async (t) => {
      const p = await chargeIssued(t);
      await pay(t, p, { type: 'charge.expired', status: 'expired' });
      const exp = await waitState(t, p.orderId, ['expired']);
      t.check('order expired', exp?.state === 'expired', exp?.state);
      await pay(t, p, { late: true, status: 'paid_late' });
      const o = await waitState(t, p.orderId, ['awaiting_human', 'active', 'paid']);
      t.check('held for a person', o?.state === 'awaiting_human', o?.state);
      const task = await t.one<Json>(
        "select reason from board_tasks where order_id = $1 and kind = 'payment_review'",
        [p.orderId],
      );
      t.check('payment_review task', !!task, task);
      const l = await t.one<Json>(
        "select count(*)::int as n from ledger_entries where order_id = $1 and kind = 'payment_received'",
        [p.orderId],
      );
      t.check('payment recorded in the ledger', l?.n === 1);
      const add = await t.ledger(
        (e) => e.route === 'POST /api/gapps/:region/add.json' && e.keys.domain === p.domain,
      );
      t.check('no reseller order', add.length === 0);
    },
  },
  {
    id: 'S-WH-03',
    ref: 'webhooks: out of order / early',
    tier: 'T2',
    title: 'charge.paid before charge.created; payment visible on the first status poll',
    expected: 'charge.created after paid is ignored; the order is paid/active; get_order_status reports paid',
    run: async (t) => {
      const p = await chargeIssued(t);
      await pay(t, p);
      const created = (await pay(t, p, { type: 'charge.created', status: 'qr_issued' })) as Json;
      t.check('late charge.created accepted (200)', created.results?.[0]?.status === 200);
      const o = await waitState(t, p.orderId, ['active', 'failed', 'awaiting_human']);
      t.check('order active', o?.state === 'active', o?.state);
      const ev = await t.one<Json>(
        "select status, outcome from payment_events where event_type = 'charge.created' and event_id = $1",
        [created.results?.[0]?.eventId],
      );
      t.check('charge.created ignored', ev?.status === 'ignored', ev);
      const st = await t.must('web', 'get_order_status', { order_id: p.orderId });
      t.check('get_order_status: paid', st.paid === true, st);
    },
  },
  {
    id: 'S-WH-05',
    ref: 'webhooks: signature',
    tier: 'T2',
    title: 'Bad signature, stale timestamp or missing signature are rejected',
    expected: 'each delivery 401; no payment_events row; order not paid',
    run: async (t) => {
      const p = await chargeIssued(t);
      for (const signature of ['bad', 'stale', 'missing'] as const) {
        const r = (await pay(t, p, { signature })) as Json;
        t.check(`${signature} signature → 401`, r.results?.[0]?.status === 401, r.results?.[0]?.status);
        const ev = await t.one<Json>('select count(*)::int as n from payment_events where event_id = $1', [
          r.results?.[0]?.eventId,
        ]);
        t.check(`${signature}: nothing stored`, ev?.n === 0);
      }
      t.check('order still charge_issued', (await orderRow(t, p.orderId))?.state === 'charge_issued');
    },
  },
  {
    id: 'S-WH-07',
    ref: 'webhooks: amount mismatch',
    tier: 'T2',
    title: 'A paid event whose amount differs from the charge is rejected for review',
    expected:
      'payment_events rejected (amount_mismatch); payment_review task; order not paid; no ledger entry',
    run: async (t) => {
      const p = await chargeIssued(t);
      const r = (await pay(t, p, { amountCents: p.amountMinor + 100 })) as Json;
      const ev = await t.waitFor('event processed', async () => {
        const row = await t.one<Json>('select status, outcome from payment_events where event_id = $1', [
          r.results?.[0]?.eventId,
        ]);
        return row && row.status !== 'pending' ? row : null;
      });
      t.check(
        'event rejected as amount_mismatch',
        ev?.status === 'rejected' && ev?.outcome === 'amount_mismatch',
        ev,
      );
      const task = await t.one<Json>(
        "select reason from board_tasks where order_id = $1 and kind = 'payment_review'",
        [p.orderId],
      );
      t.check('payment_review task', !!task);
      t.check('order not paid', (await orderRow(t, p.orderId))?.state === 'charge_issued');
      const l = await t.one<Json>('select count(*)::int as n from ledger_entries where order_id = $1', [
        p.orderId,
      ]);
      t.check('no ledger entry', l?.n === 0);
    },
  },
  {
    id: 'S-WH-06A',
    ref: 'F6',
    tier: 'T2',
    title:
      'A second payment of the same QR opens a refund case and notifies the customer (never silently ignored)',
    expected:
      'extra_payment_received ledger entry (refund due); refund_request case + board task case_refund_request; one e-mail to the contact ' +
      'e-mail promising the refund within 48 h (never the admin mailbox); a redelivery adds nothing; no second reseller order, no second invoice job',
    timeoutMs: 90_000,
    run: async (t) => {
      const { p } = await purchaseToActive(t);
      // The extra payment's event is delivered twice: the redelivery must add nothing.
      const second = (await pay(t, p, { secondPayment: true, deliveries: 2 })) as Json;
      t.check(
        'second payment deliveries accepted (twice, same event id)',
        second.results?.length === 2 && second.results.every((r: Json) => r.status === 200),
      );
      const ev = await t.waitFor('second event processed', async () => {
        const row = await t.one<Json>('select status, outcome from payment_events where event_id = $1', [
          second.results?.[0]?.eventId,
        ]);
        return row && row.status !== 'pending' ? row : null;
      });
      t.check(
        'processed as an extra payment (refund due)',
        /^extra_payment_refund_due/.test(String(ev?.outcome)),
        ev,
      );
      const entry = await t.db<Json>(
        "select id from ledger_entries where order_id = $1 and kind = 'extra_payment_received'",
        [p.orderId],
      );
      t.check('one extra_payment_received ledger entry', entry.length === 1, entry.length);
      const refundCase = await t.db<Json>(
        "select status from cases where order_id = $1 and category = 'refund_request'",
        [p.orderId],
      );
      t.check('one refund_request case (the redelivery added none)', refundCase.length === 1, refundCase);
      const task = await t.db<Json>(
        "select id from board_tasks where order_id = $1 and reason = 'case_refund_request'",
        [p.orderId],
      );
      t.check('board task for a person', task.length === 1, task.length);
      const notice = await t.waitFor(
        'refund notice',
        async () => {
          const l = await t.ledger(
            (e) => e.route === 'POST /emails' && e.keys.tag === 'extra_payment_refund',
          );
          return l.length ? l : null;
        },
        8000,
      );
      t.check(
        'one 48 h refund notice to the contact e-mail',
        notice?.length === 1 &&
          notice[0]?.keys.to === p.contactEmail &&
          JSON.stringify(notice[0]?.body ?? '').includes('48 horas'),
        notice?.map((e) =>
          e.keys.to === p.adminEmail ? 'admin' : e.keys.to === p.contactEmail ? 'contact' : 'other',
        ),
      );
      const add = await t.ledger(
        (e) => e.route === 'POST /api/gapps/:region/add.json' && e.keys.domain === p.domain,
      );
      t.check('no second reseller order', add.length === 1, add.length);
      const jobs = await t.one<Json>('select count(*)::int as n from invoice_jobs where order_id = $1', [
        p.orderId,
      ]);
      t.check('no second invoice job', jobs?.n === 1, jobs);
    },
  },
  {
    id: 'S-WH-06B',
    ref: 'F6',
    tier: 'T2',
    title: 'A second paid order for a domain that already has an active licence is not provisioned again',
    expected:
      'no second reseller add.json for the same domain; the second quote is held/refused up front (or its payment opens a refund case)',
    knownBug:
      'F6 (residual): the own-domain check of main (holdsDomainWithUs) only runs when the existing-tenant detection fires; a second order ' +
      'for a domain we already hold is quoted, charged and bought again at the reseller provider',
    timeoutMs: 120_000,
    run: async (t) => {
      const first = await purchaseToActive(t);
      t.check('first order active', first.final?.state === 'active', first.final?.state);
      // An up-front refusal (eligibility or quote) is the expected fix: it must record an xpass, not throw.
      let p2: Awaited<ReturnType<typeof startPurchase>> | null = null;
      let refusedUpFront: string | null = null;
      try {
        p2 = await startPurchase(t, { domain: first.p.domain, contactEmail: first.p.contactEmail });
      } catch (e) {
        const msg = (e as Error).message;
        if (!/^(domain not eligible|check_eligibility failed|create_quote failed)/.test(msg)) throw e;
        refusedUpFront = msg.slice(0, 200);
      }
      let chargeOk = false;
      let refundCase: Json | null = null;
      if (p2) {
        await acceptTerms(t, p2);
        await confirmAdmin(t, p2);
        await setBilling(t, p2);
        await setContact(t, p2);
        await declineDiscount(t, p2);
        const c = await issueCharge(t, p2);
        chargeOk = c.ok;
        if (c.ok) await pay(t, p2);
        await waitState(t, p2.orderId, ['active', 'failed', 'awaiting_human', 'awaiting_balance'], 20_000);
        refundCase = await t.one<Json>(
          "select id from cases where order_id = $1 and category = 'refund_request'",
          [p2.orderId],
        );
      }
      const add = await t.ledger(
        (e) => e.route === 'POST /api/gapps/:region/add.json' && e.keys.domain === first.p.domain,
      );
      t.knownBug(
        'exactly one reseller order for the domain',
        add.length === 1,
        'F6: the same domain is bought twice at the reseller provider',
        add.length,
      );
      t.knownBug(
        'second quote held or refused (or its payment → refund case)',
        !!refusedUpFront || !!refundCase || (!!p2 && !chargeOk),
        'F6: no refund path for a duplicate purchase of a held domain',
        refusedUpFront ?? undefined,
      );
    },
  },
];
