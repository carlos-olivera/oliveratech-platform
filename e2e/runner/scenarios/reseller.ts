import type { Json, TestCtx } from '../context.js';
import { API } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import {
  issueCharge,
  orderRow,
  pay,
  purchaseToActive,
  readyForCharge,
  waitState,
  type Purchase,
} from '../flows.js';

const ADD = 'POST /api/gapps/:region/add.json';
const ADMIN = 'POST /api/gapps/:region/admin/add.json';
const BALANCE = 'GET /api/billing/reseller-balance.json';

async function rcCalls(t: TestCtx, route: string, domain?: string) {
  return t.ledger((e) => e.route === route && (!domain || e.keys.domain === domain));
}
/** Licence-active e-mails of THIS order (its domain is in the body), after its notice row settled. */
export async function licenceMails(t: TestCtx, p: Purchase) {
  await t.waitFor(
    'licence notice settled',
    async () => {
      const n = await t.one<Json>('select email_outcome from order_notices where order_id = $1', [p.orderId]);
      return n?.email_outcome ? true : null;
    },
    8000,
  );
  return t.ledger(
    (e) =>
      e.route === 'POST /emails' &&
      e.keys.tag === 'rc_license_active' &&
      JSON.stringify(e.body ?? {}).includes(p.domain),
  );
}
async function financeEvents(t: TestCtx, event: string) {
  return t.ledger((e) => e.host === 'finance' && e.keys.event === event);
}

/** D2 scenarios: the platform adds the admin right after the reseller order (expected behaviour). */
function adminSetup(
  id: string,
  title: string,
  expected: string,
  setup: (t: TestCtx, domain: string) => Promise<void>,
  assert: (t: TestCtx, p: Purchase) => Promise<void>,
): ScenarioDef {
  return {
    id,
    ref: 'D2 (B7)',
    tier: 'T2',
    title,
    expected,
    knownBug: 'D2/B7: main never calls the reseller admin add (manual step today)',
    timeoutMs: 90_000,
    run: async (t) => {
      const domain = t.domain();
      await setup(t, domain);
      const { p } = await purchaseToActive(t, { domain });
      await t.waitFor(
        'admin add',
        async () => ((await rcCalls(t, ADMIN, domain)).length ? true : null),
        8000,
      );
      await assert(t, p);
      t.check(
        'exactly one reseller add.json (never re-bought)',
        (await rcCalls(t, ADD, domain)).length === 1,
      );
    },
  };
}

export const RESELLER: ScenarioDef[] = [
  {
    id: 'S-RC-01',
    ref: 'reseller: order rejected',
    tier: 'T2',
    title:
      'Reseller rejects the order: provisioning failure recorded, a person notified, customer never told "active"',
    expected:
      'order failed; provisioning_failure task; no licence-active e-mail; get_order_status active=false',
    run: async (t) => {
      const domain = t.domain();
      await t.fault('rc', ADD, 'rejected', { match: { domain } });
      const { p, final } = await purchaseToActive(t, { domain });
      t.check('order failed', final?.state === 'failed', final?.state);
      const task = await t.one<Json>(
        "select reason from board_tasks where order_id = $1 and kind = 'provisioning_failure'",
        [p.orderId],
      );
      t.check('provisioning_failure task', !!task, task);
      t.check('no licence-active e-mail', (await licenceMails(t, p)).length === 0);
      t.check(
        'not reported active',
        (await t.must('web', 'get_order_status', { order_id: p.orderId })).active === false,
      );
    },
  },
  {
    id: 'S-RC-02',
    ref: 'reseller: unavailable',
    tier: 'T2',
    title: 'Reseller unavailable (503) at activation: fail closed, no automatic re-buy',
    expected: 'order not active; a task for a person; exactly one add.json (no retry that could buy twice)',
    run: async (t) => {
      const domain = t.domain();
      await t.fault('rc', ADD, '5xx', { match: { domain } });
      const { p, final } = await purchaseToActive(t, { domain });
      t.check('order not active', final?.state !== 'active', final?.state);
      const tasks = await t.db<Json>('select kind, reason from board_tasks where order_id = $1', [p.orderId]);
      t.check('a task for a person', tasks.length >= 1, tasks);
      await new Promise((r) => setTimeout(r, 3000));
      t.check('exactly one add.json', (await rcCalls(t, ADD, domain)).length === 1);
    },
  },
  {
    id: 'S-RC-04',
    ref: 'reseller: proxy down',
    tier: 'T2',
    title:
      'Fixed-IP proxy down: no direct call, the gate fails closed to pending balance; after payment finance is alerted',
    expected:
      'quote in pending_balance mode with zero reseller requests; after payment the order is awaiting_balance and the signed finance webhook rc.order.awaiting_balance is delivered',
    timeoutMs: 60_000,
    run: async (t) => {
      await t.control('POST', '/control/proxy', { down: true });
      let p: Purchase;
      try {
        p = await readyForCharge(t);
        t.check(
          'quote fell back to pending_balance (balance unreadable)',
          p.fulfillmentMode === 'pending_balance',
          p.fulfillmentMode,
        );
        t.check('no reseller request reached the provider', (await rcCalls(t, BALANCE)).length === 0);
        const c = await issueCharge(t, p);
        t.check('QR issued after the activation notice was accepted', c.ok, c.error);
        await pay(t, p);
        const o = await waitState(t, p.orderId, ['awaiting_balance', 'active', 'failed']);
        t.check(
          'order awaiting_balance (paid, not activated)',
          o?.state === 'awaiting_balance' || o?.state === 'paid',
          o?.state,
        );
      } finally {
        await t.control('POST', '/control/proxy', { down: false });
      }
      const hook = await t.waitFor(
        'finance webhook',
        async () => {
          const l = await financeEvents(t, 'rc.order.awaiting_balance');
          return l.length ? l : null;
        },
        10_000,
      );
      t.check(
        'signed finance webhook rc.order.awaiting_balance delivered',
        !!hook && hook.every((e) => e.reqOk),
        hook?.map((e) => e.issues),
      );
    },
  },
  {
    id: 'S-RC-10',
    ref: 'reseller: activation SLA (F3 for the delay notice)',
    tier: 'T2',
    title:
      'Paid order still waiting for balance past its SLA: finance alerted, refund option for a person, customer told',
    expected:
      'after the SLA (backdated by a recorded privileged mutation) the real rc-sla-check CLI raises the signed rc.order.sla_breached webhook, ' +
      'a refund_option task, and an activation-delay e-mail to the CONTACT e-mail (F3: never the admin mailbox)',
    knownBug: 'F3: the activation-delay notice goes to the admin mailbox, not the contact e-mail',
    timeoutMs: 90_000,
    run: async (t) => {
      await t.control('POST', '/control/proxy', { down: true });
      let p: Purchase;
      try {
        p = await readyForCharge(t);
        const c = await issueCharge(t, p);
        if (!c.ok) throw new Error(`issue_charge failed: ${c.error?.code}`);
        await pay(t, p);
        const o = await waitState(t, p.orderId, ['awaiting_balance', 'active', 'failed']);
        t.check('order awaiting_balance', o?.state === 'awaiting_balance', o?.state);
      } finally {
        await t.control('POST', '/control/proxy', { down: false });
      }
      // Time travel, the only kind the suite uses: explicit, privileged, recorded in report.json (mutations).
      const n = await t.mutate(
        "update rc_order_gates set sla_due_at = now() - interval '1 minute' where order_id = $1 and sla_due_at is not null",
        [p.orderId],
        'activation SLA reached without waiting 2 business hours',
      );
      t.check('SLA due date backdated (one gate)', n === 1, n);
      const run = await t.ops('rc-sla-check', []);
      t.check(
        'rc-sla-check exit 0 (platform image, deployment environment)',
        run.code === 0,
        run.stderr.slice(-300),
      );
      t.check('order reported by the SLA check', run.stdout.includes(p.orderId));
      const task = await t.one<Json>(
        "select reason from board_tasks where order_id = $1 and kind = 'refund_option'",
        [p.orderId],
      );
      t.check('refund_option task for a person', task?.reason === 'rc_activation_sla_breached', task);
      const hook = await t.waitFor(
        'sla webhook',
        async () => {
          const l = await financeEvents(t, 'rc.order.sla_breached');
          return l.length ? l : null;
        },
        10_000,
      );
      t.check('signed finance webhook rc.order.sla_breached', !!hook && hook.every((e) => e.reqOk));
      const delay = await t.waitFor(
        'delay notice',
        async () => {
          const l = await t.ledger((e) => e.route === 'POST /emails' && e.keys.tag === 'rc_activation_delay');
          return l.length ? l : null;
        },
        10_000,
      );
      t.check('activation-delay e-mail sent', !!delay);
      t.knownBug(
        'delay notice to the contact e-mail',
        !!delay && delay.every((e) => e.keys.to === p.contactEmail),
        'F3: delay notice sent to the admin mailbox',
        delay?.map((e) => (e.keys.to === p.adminEmail ? 'admin' : 'other')),
      );
    },
  },
  {
    id: 'S-RC-05',
    ref: 'reseller: low balance + finance release',
    tier: 'T2',
    title:
      'Balance below the requirement: pending balance, finance alerted, released by the finance endpoint after a top-up',
    expected:
      'quote pending_balance; after payment awaiting_balance + signed finance webhook + finance alert e-mail; POST /admin/rc/release-pending (finance token) activates it after the top-up; the release endpoint refuses other tokens',
    timeoutMs: 90_000,
    run: async (t) => {
      await t.control('POST', '/control/rc/balance', { balance: 100 });
      let p: Purchase;
      try {
        p = await readyForCharge(t);
        t.check('quote pending_balance', p.fulfillmentMode === 'pending_balance', p.fulfillmentMode);
        const c = await issueCharge(t, p);
        t.check('QR issued after accept_activation_notice', c.ok, c.error);
        await pay(t, p);
        const o = await waitState(t, p.orderId, ['awaiting_balance', 'active', 'failed']);
        t.check('order awaiting_balance', o?.state === 'awaiting_balance', o?.state);
      } finally {
        await t.control('POST', '/control/rc/balance', { balance: 50_000 });
      }
      const hook = await t.waitFor(
        'finance webhook',
        async () => {
          const l = await financeEvents(t, 'rc.order.awaiting_balance');
          return l.length ? l : null;
        },
        10_000,
      );
      t.check(
        'finance webhook rc.order.awaiting_balance (signature valid)',
        !!hook && hook.every((e) => e.reqOk),
      );
      const mail = await t.waitFor(
        'finance e-mail',
        async () => {
          const l = await t.ledger(
            (e) => e.route === 'POST /emails' && e.keys.to === 'finanzas@mail.sandbox.test',
          );
          return l.length ? l : null;
        },
        10_000,
      );
      t.check('finance alert e-mail to OT_FINANCE_ALERT_EMAIL', !!mail);
      const bad = await t.http('POST', `${API}/admin/rc/release-pending`, {
        headers: {
          authorization: `Bearer ${t.secret('OT_RC_LIMITS_ADMIN_TOKEN')}`,
          'content-type': 'application/json',
        },
        body: '{}',
        clientIp: '198.51.100.51',
      });
      t.check(
        'release endpoint refuses the limits token (separate credentials)',
        bad.status === 401,
        bad.status,
      );
      const rel = await t.http('POST', `${API}/admin/rc/release-pending`, {
        headers: {
          authorization: `Bearer ${t.secret('OT_FINANCE_RELEASE_TOKEN')}`,
          'content-type': 'application/json',
        },
        body: '{}',
        clientIp: '198.51.100.52',
      });
      t.check('release-pending 200', rel.status === 200, rel.json);
      const active = await waitState(t, p.orderId, ['active', 'failed'], 20_000);
      t.check(
        'released order activated (one add.json)',
        active?.state === 'active' && (await rcCalls(t, ADD, p.domain)).length === 1,
        active?.state,
      );
    },
  },
  {
    id: 'S-RC-06',
    ref: 'reseller: proxy refuses authentication',
    tier: 'T2',
    title: 'Proxy answers 407: fail closed (pending balance), nothing reaches the reseller provider',
    expected:
      'quote in pending_balance mode; zero reseller requests (proxy credentials never logged: see S-LOG-01)',
    run: async (t) => {
      await t.fault('rc-proxy', 'CONNECT', 'bad_auth', { times: 5 });
      // New tunnels only: the platform's pooled tunnel would otherwise be reused.
      await t.control('POST', '/control/proxy', { dropTunnels: true });
      const p = await readyForCharge(t);
      t.check(
        'quote fell back to pending_balance',
        p.fulfillmentMode === 'pending_balance',
        p.fulfillmentMode,
      );
      t.check('no reseller request reached the provider', (await rcCalls(t, BALANCE)).length === 0);
    },
  },
  adminSetup(
    'S-RC-07',
    'Admin added automatically after the reseller order; licence active only once the reseller order is Active',
    'admin/add.json called once via the proxy with the confirmed admin e-mail; reseller order Active; then (and only then) the order is active and the licence notice is sent',
    async () => undefined,
    async (t, p) => {
      const admin = await rcCalls(t, ADMIN, p.domain);
      t.knownBug(
        'admin/add.json called with the confirmed admin e-mail (via the tunnel)',
        admin.length === 1 &&
          admin[0]?.viaTunnel === true &&
          admin[0]?.body?.['email-address'] === p.adminEmail,
        'D2/B7: no admin add call',
        admin.length,
      );
      const rc = (await t.control('GET', `/control/rc/orders?domain=${p.domain}`)) as Json;
      t.knownBug(
        'reseller order Active',
        rc.orders?.[0]?.currentstatus === 'Active',
        'D2/B7: reseller order stays InActive / WAITING_FOR_ADMIN_DETAILS',
        rc.orders?.[0]?.orderstatus,
      );
    },
  ),
  adminSetup(
    'S-RC-03',
    'Admin add rejected: order stays waiting for the admin, a person is notified, customer never told "active"',
    'admin/add attempted; order not active and reported as setup pending; a board task; no licence-active notice; add.json never repeated',
    async (t, domain) => {
      await t.fault('rc', ADMIN, 'rejected', { match: { domain }, times: 10 });
    },
    async (t, p) => {
      t.knownBug(
        'admin/add attempted',
        (await rcCalls(t, ADMIN, p.domain)).length >= 1,
        'D2/B7: no admin add call',
      );
      const st = await t.must('web', 'get_order_status', { order_id: p.orderId });
      t.knownBug(
        'order not reported active',
        st.active === false,
        'F2/D2: reported active although the admin was never added',
        st.state,
      );
      const task = await t.db<Json>(
        "select kind, reason from board_tasks where order_id = $1 and reason ilike '%admin%'",
        [p.orderId],
      );
      t.knownBug(
        'a board task for the admin failure',
        task.length >= 1,
        'D2: no task (the admin step does not exist)',
      );
      t.knownBug(
        'no licence-active notice',
        (await licenceMails(t, p)).length === 0,
        'F2: the licence-active notice is sent right after add.json',
      );
    },
  ),
  adminSetup(
    'S-RC-09',
    'Admin add fails transiently once, the retry succeeds',
    'admin/add called twice (retry after the transient error), reseller order Active, then active',
    async (t, domain) => {
      await t.fault('rc', ADMIN, 'transient', { match: { domain }, times: 1 });
    },
    async (t, p) => {
      const ok = await t.waitFor(
        'admin retry',
        async () => ((await rcCalls(t, ADMIN, p.domain)).length >= 2 ? true : null),
        10_000,
      );
      t.knownBug(
        'admin/add retried after the transient error',
        !!ok,
        'D2/B7: no admin add call (so no retry)',
      );
      const rc = (await t.control('GET', `/control/rc/orders?domain=${p.domain}`)) as Json;
      t.knownBug(
        'reseller order Active after the retry',
        rc.orders?.[0]?.currentstatus === 'Active',
        'D2/B7: reseller order stays waiting for its admin',
      );
    },
  ),
  {
    id: 'S-RC-08',
    ref: 'F2',
    tier: 'T2',
    title: 'Licence never reported active while the reseller order waits for its admin',
    expected:
      'while the reseller details say InActive / WAITING_FOR_ADMIN_DETAILS: get_order_status active=false (setup pending), no licence-active notice',
    knownBug: 'F2: the order is marked active (and the notice sent) right after add.json',
    timeoutMs: 60_000,
    run: async (t) => {
      const domain = t.domain();
      // Keep the reseller order waiting for its admin regardless of what the platform does.
      await t.fault('rc', ADMIN, 'rejected', { match: { domain }, times: 10 });
      const { p } = await purchaseToActive(t, { domain });
      const rc = (await t.control('GET', `/control/rc/orders?domain=${domain}`)) as Json;
      t.check(
        'reseller order is waiting for its admin',
        rc.orders?.[0]?.orderstatus?.includes('WAITING_FOR_ADMIN_DETAILS'),
        rc.orders?.[0],
      );
      const st = await t.must('web', 'get_order_status', { order_id: p.orderId });
      t.knownBug('not reported active', st.active === false, 'F2: get_order_status says active', st.state);
      await new Promise((r) => setTimeout(r, 1500));
      t.knownBug(
        'no licence-active notice while waiting',
        (await licenceMails(t, p)).length === 0,
        'F2: licence-active e-mail sent while WAITING_FOR_ADMIN_DETAILS',
      );
      t.check('order row', !!(await orderRow(t, p.orderId)));
    },
  },
];
