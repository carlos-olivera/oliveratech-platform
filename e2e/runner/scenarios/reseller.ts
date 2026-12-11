import type { Json, TestCtx } from '../context.js';
import { API } from '../context.js';
import type { ScenarioDef } from '../framework.js';
import {
  issueCharge,
  pay,
  purchaseToActive,
  rcOrders,
  readyForCharge,
  setupRow,
  waitSetup,
  waitState,
  type Purchase,
} from '../flows.js';

const ADD = 'POST /api/gapps/:region/add.json';
const ADMIN = 'POST /api/gapps/:region/admin/add.json';
const DETAILS = 'GET /api/gapps/:region/details.json';

async function rcCalls(t: TestCtx, route: string, domain?: string) {
  return t.ledger((e) => e.route === route && (!domain || e.keys.domain === domain));
}
/**
 * Licence-active e-mails of THIS order (its domain is in the body), once nothing more can come: its notice row
 * settled, or (new orders with the admin setup: no licence notice row) the setup left admin_pending, or the
 * order is not active.
 */
export async function licenceMails(t: TestCtx, p: Purchase, waitMs = 8000) {
  await t.waitFor(
    'licence notice settled',
    async () => {
      const n = await t.one<Json>('select email_outcome from order_notices where order_id = $1', [p.orderId]);
      if (n) return n.email_outcome ? true : null;
      const o = await t.one<Json>('select state from orders where id = $1', [p.orderId]);
      if (o?.state !== 'active') return true;
      const s = await setupRow(t, p.orderId);
      return s && s.status !== 'admin_pending' ? true : null;
    },
    waitMs,
  );
  return t.ledger(
    (e) =>
      e.route === 'POST /emails' &&
      e.keys.tag === 'rc_license_active' &&
      JSON.stringify(e.body ?? {}).includes(p.domain),
  );
}
/** Account-created e-mails (admin setup notice) of THIS order. */
export async function accountMails(t: TestCtx, p: Purchase) {
  return t.ledger(
    (e) =>
      e.route === 'POST /emails' &&
      e.keys.tag === 'workspace_account_created' &&
      JSON.stringify(e.body ?? {}).includes(p.domain),
  );
}

/**
 * Admin-setup retry without waiting for the back-off (60 s base in production): the row is made due by a
 * recorded privileged mutation, then the real sweeper CLI (`pnpm rc:workspace-setup`, platform image) runs.
 */
async function setupRetry(t: TestCtx, orderId: string) {
  const n = await t.mutate(
    "update workspace_setups set next_attempt_at = now() where order_id = $1 and status = 'admin_pending'",
    [orderId],
    'admin-setup retry due now instead of after the back-off',
  );
  const run = await t.ops('rc-workspace-setup', ['--no-dns']);
  t.check('rc-workspace-setup exit 0 (platform image, deployment environment)', n === 1 && run.code === 0, {
    rows: n,
    stderr: run.stderr.slice(-300),
  });
  return run;
}

/** While the admin is not created: never "active" for the customer (get_order_status and find_my_order). */
async function assertNotActiveYet(t: TestCtx, p: Purchase, expectStatus: 'activating' | 'in_review') {
  const st = await t.must('web', 'get_order_status', { order_id: p.orderId }, { cid: p.cid });
  t.check(
    `get_order_status: active=false, customer_status ${expectStatus}, «en configuración»`,
    st.active === false &&
      st.customer_status === expectStatus &&
      st.workspace_setup?.customer_status_es === 'en configuración' &&
      !/ya está activo/.test(String(st.customer_message)),
    { active: st.active, customer_status: st.customer_status, setup: st.workspace_setup?.status },
  );
  const found = await t.must(
    'web',
    'find_my_order',
    { order_ref: p.orderId.slice(-12), domain: p.domain },
    { cid: t.conversationId() },
  );
  t.check(
    `find_my_order (new chat): ${expectStatus}, not active`,
    found.found === true &&
      found.status === expectStatus &&
      !/ya está activ/.test(String(found.customer_message)),
    found.status,
  );
  const rc = (await rcOrders(t, p.domain))[0];
  t.check(
    'reseller order still InActive / WAITING_FOR_ADMIN_DETAILS',
    rc?.currentstatus === 'InActive' && (rc?.orderstatus ?? []).includes('WAITING_FOR_ADMIN_DETAILS'),
    rc?.orderstatus,
  );
  t.check(
    'no account-created and no licence-active e-mail yet',
    (await accountMails(t, p)).length === 0 && (await licenceMails(t, p, 1500)).length === 0,
  );
}

/**
 * After the admin add succeeded but before the domain records are published: «cuenta creada, faltan pasos de
 * DNS» for the customer (get_order_status names the admin, find_my_order in a new chat does not), never «ya está
 * activo», active=false.
 */
async function assertDnsPending(t: TestCtx, p: Purchase) {
  const st = await t.must('web', 'get_order_status', { order_id: p.orderId }, { cid: p.cid });
  const msg = String(st.customer_message);
  t.check(
    'get_order_status: dns_pending, active=false, «ya creamos tu cuenta … faltan estos pasos de DNS», never «ya está activo»',
    st.active === false &&
      st.customer_status === 'dns_pending' &&
      st.workspace_setup?.status === 'awaiting_domain_verification' &&
      msg.includes(`ya creamos tu cuenta de Google Workspace para ${p.domain}`) &&
      msg.includes('faltan estos pasos de DNS') &&
      msg.includes(`admin.google.com con ${p.adminEmail}`) &&
      msg.includes('smtp.google.com, prioridad 1') &&
      !/ya está activ/.test(msg),
    { active: st.active, customer_status: st.customer_status, setup: st.workspace_setup?.status, msg },
  );
  const found = await t.must(
    'web',
    'find_my_order',
    { order_ref: p.orderId.slice(-12), domain: p.domain },
    { cid: t.conversationId() },
  );
  const fmsg = String(found.customer_message);
  t.check(
    'find_my_order (new chat): dns_pending, DNS steps without the admin address, never «ya está activo»',
    found.found === true &&
      found.status === 'dns_pending' &&
      fmsg.includes('faltan estos pasos de DNS') &&
      !fmsg.includes(p.adminEmail) &&
      !/ya está activ/.test(fmsg),
    { status: found.status, msg: fmsg },
  );
}

async function financeEvents(t: TestCtx, event: string) {
  return t.ledger((e) => e.host === 'finance' && e.keys.event === event);
}

/** D2 scenarios: the platform adds the admin right after the reseller order (OT_RC_ADMIN_SETUP_ENABLED). */
function adminSetup(
  id: string,
  ref: string,
  title: string,
  expected: string,
  setup: (t: TestCtx, domain: string) => Promise<void>,
  assert: (t: TestCtx, p: Purchase) => Promise<void>,
): ScenarioDef {
  return {
    id,
    ref,
    tier: 'T2',
    title,
    expected,
    timeoutMs: 120_000,
    run: async (t) => {
      const domain = t.domain();
      await setup(t, domain);
      const { p, final } = await purchaseToActive(t, { domain });
      t.check(
        'order active internally (paid and placed at the reseller provider)',
        final?.state === 'active',
        final?.state,
      );
      // The first admin attempt runs post-commit; wait until it settled (created, failed or scheduled retry).
      await t.waitFor(
        'first admin attempt',
        async () => {
          const s2 = await setupRow(t, p.orderId);
          return s2 && (s2.status !== 'admin_pending' || s2.last_error_code) ? true : null;
        },
        15_000,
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
      t.check('order settled and not active', !!final && final.state !== 'active', final?.state);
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
        t.check(
          'no reseller request reached the provider',
          (await t.ledger((e) => e.host === 'rc')).length === 0,
        );
        const c = await issueCharge(t, p);
        t.check('QR issued after the activation notice was accepted', c.ok, c.error);
        await pay(t, p);
        const o = await waitState(t, p.orderId, ['awaiting_balance', 'active', 'failed']);
        t.check('order awaiting_balance (paid, not activated)', o?.state === 'awaiting_balance', o?.state);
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
      t.check(
        'F3: delay notice to the contact e-mail',
        !!delay && delay.every((e) => e.keys.to === p.contactEmail?.toLowerCase()),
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
      t.check(
        'no reseller request reached the provider',
        (await t.ledger((e) => e.host === 'rc')).length === 0,
      );
    },
  },
  adminSetup(
    'S-RC-07',
    'D2 (B7): admin add success',
    'Admin added automatically right after the reseller order; reseller order Active; account notice to the contact e-mail',
    'one admin/add.json via the tunnel (confirmed admin e-mail and names, alternate e-mail = contact e-mail) right after add.json; the details ' +
      'read back Active; setup awaiting_domain_verification; one account-created e-mail to the contact e-mail; no licence-active e-mail; ' +
      'customer told «cuenta creada, faltan pasos de DNS» (dns_pending, active=false), never «ya está activo»',
    async () => undefined,
    async (t, p) => {
      const admin = await rcCalls(t, ADMIN, p.domain);
      t.check(
        'one admin/add.json via the tunnel with the confirmed admin e-mail and the contact e-mail as alternate',
        admin.length === 1 &&
          admin[0]?.viaTunnel === true &&
          admin[0]?.reqOk === true &&
          admin[0]?.body?.['email-address'] === p.adminEmail &&
          admin[0]?.body?.['alternate-email-address'] === p.contactEmail?.toLowerCase(),
        admin.map((e) => e.issues),
      );
      const details = await rcCalls(t, DETAILS, p.domain);
      t.check(
        'order details read back after the admin add',
        details.some((d) => d.seq > (admin[0]?.seq ?? 0)),
      );
      const s2 = await waitSetup(t, p.orderId, ['awaiting_domain_verification', 'failed']);
      t.check(
        'setup awaiting_domain_verification (provider status Active)',
        s2?.status === 'awaiting_domain_verification' && s2?.provider_currentstatus === 'Active',
        s2 && { status: s2.status, provider: s2.provider_currentstatus },
      );
      t.check('reseller order Active', (await rcOrders(t, p.domain))[0]?.currentstatus === 'Active');
      const mails = await accountMails(t, p);
      t.check(
        'one account-created e-mail to the contact e-mail',
        mails.length === 1 && mails[0]?.keys.to === p.contactEmail?.toLowerCase(),
        mails.length,
      );
      t.check(
        'no licence-active e-mail (replaced by the account notice)',
        (await licenceMails(t, p)).length === 0,
      );
      await assertDnsPending(t, p);
    },
  ),
  adminSetup(
    'S-RC-03',
    'D2 (B7): admin add rejected',
    'Admin add rejected: order stays waiting for the admin, a person is notified, customer never told "active"',
    'one admin/add.json (a permanent refusal is not retried); setup failed + provisioning_failure task (workspace_admin_setup_failed); ' +
      'reseller order still WAITING_FOR_ADMIN_DETAILS; customer status in_review («en configuración»); no account-created or licence-active e-mail',
    async (t, domain) => {
      await t.fault('rc', ADMIN, 'rejected', { match: { domain }, times: 10 });
    },
    async (t, p) => {
      t.check('one admin/add.json, not retried', (await rcCalls(t, ADMIN, p.domain)).length === 1);
      const s2 = await setupRow(t, p.orderId);
      t.check(
        'setup failed (rc_admin_rejected)',
        s2?.status === 'failed' && s2?.last_error_code === 'rc_admin_rejected',
        s2 && { status: s2.status, code: s2.last_error_code },
      );
      const task = await t.db<Json>(
        "select kind, reason from board_tasks where order_id = $1 and reason = 'workspace_admin_setup_failed'",
        [p.orderId],
      );
      t.check(
        'a provisioning_failure task for a person',
        task.length === 1 && task[0]?.kind === 'provisioning_failure',
        task,
      );
      await assertNotActiveYet(t, p, 'in_review');
    },
  ),
  adminSetup(
    'S-RC-09',
    'D2 (B7): transient error, then retry success',
    'Admin add fails transiently once; until the retry the order stays waiting; the retry reads the details first and succeeds',
    'first admin/add.json → 503: setup admin_pending with a scheduled retry, nothing says active; the sweeper reads the details (still ' +
      'WAITING_FOR_ADMIN_DETAILS) BEFORE the second admin/add.json, which succeeds → Active, account notice to the contact e-mail; ' +
      'then «cuenta creada, faltan pasos de DNS» (dns_pending), never «ya está activo»',
    async (t, domain) => {
      await t.fault('rc', ADMIN, 'transient', { match: { domain }, times: 1 });
    },
    async (t, p) => {
      const s1 = await setupRow(t, p.orderId);
      t.check(
        'retry scheduled (admin_pending, http_503, next attempt in the future)',
        s1?.status === 'admin_pending' &&
          s1?.last_error_code === 'http_503' &&
          new Date(s1?.next_attempt_at).getTime() > Date.now(),
        s1 && { status: s1.status, code: s1.last_error_code },
      );
      await assertNotActiveYet(t, p, 'activating');
      const before = (await t.control('GET', '/control/seq')) as { seq: number };
      await setupRetry(t, p.orderId);
      const admin = await rcCalls(t, ADMIN, p.domain);
      const firstDetails = (await rcCalls(t, DETAILS, p.domain)).find((d) => d.seq > before.seq);
      t.check('admin/add.json called twice in total', admin.length === 2, admin.length);
      t.check(
        'details read before the retry',
        !!firstDetails && !!admin[1] && firstDetails.seq < admin[1].seq,
      );
      const s2 = await waitSetup(t, p.orderId, ['awaiting_domain_verification', 'failed']);
      t.check(
        'setup awaiting_domain_verification after the retry',
        s2?.status === 'awaiting_domain_verification',
        s2?.status,
      );
      t.check('reseller order Active', (await rcOrders(t, p.domain))[0]?.currentstatus === 'Active');
      t.check(
        'account-created e-mail to the contact e-mail',
        (await accountMails(t, p)).some((e) => e.keys.to === p.contactEmail?.toLowerCase()),
      );
      await assertDnsPending(t, p);
    },
  ),
  adminSetup(
    'S-RC-11',
    'D2: answer lost after the admin was created',
    'Admin created but the answer is lost: the retry detects it from the details and never adds a second admin',
    'first admin/add.json creates the admin but the connection drops (transient rc_unavailable); the sweeper reads the details (Active) ' +
      'and marks the admin created without a second admin/add.json; account notice to the contact e-mail',
    async (t, domain) => {
      await t.fault('rc', ADMIN, 'created_then_drop', { match: { domain }, times: 1 });
    },
    async (t, p) => {
      const s1 = await setupRow(t, p.orderId);
      t.check(
        'first attempt recorded as transient (rc_unavailable)',
        s1?.status === 'admin_pending' && s1?.last_error_code === 'rc_unavailable',
        s1 && { status: s1.status, code: s1.last_error_code },
      );
      await setupRetry(t, p.orderId);
      const admin = await rcCalls(t, ADMIN, p.domain);
      t.check(
        'no second admin/add.json',
        admin.length === 1,
        admin.map((e) => e.issues ?? e.fault),
      );
      const s2 = await waitSetup(t, p.orderId, ['awaiting_domain_verification', 'failed']);
      t.check(
        'setup awaiting_domain_verification (admin detected)',
        s2?.status === 'awaiting_domain_verification',
        s2?.status,
      );
      t.check(
        'account-created e-mail to the contact e-mail',
        (await accountMails(t, p)).some((e) => e.keys.to === p.contactEmail?.toLowerCase()),
      );
    },
  ),
  adminSetup(
    'S-RC-12',
    'D2: order details unavailable before a retry',
    'Order details unavailable before the retry: no blind admin add; the next run succeeds',
    'transient admin error, then the details read fails (503) on the first retry run: no admin/add.json (retry rescheduled, details_http_503); ' +
      'the next run reads the details (waiting) and the admin add succeeds',
    async (t, domain) => {
      await t.fault('rc', ADMIN, 'temporary', { match: { domain }, times: 1 });
      await t.fault('rc', DETAILS, '5xx', { match: { domain }, times: 1 });
    },
    async (t, p) => {
      const s1 = await setupRow(t, p.orderId);
      t.check(
        'a 200 "try again later" refusal is transient',
        s1?.status === 'admin_pending' && s1?.last_error_code === 'rc_admin_temporary_error',
        s1?.last_error_code,
      );
      await setupRetry(t, p.orderId);
      const s2 = await setupRow(t, p.orderId);
      t.check(
        'details unavailable → no admin/add.json, retry rescheduled',
        (await rcCalls(t, ADMIN, p.domain)).length === 1 &&
          s2?.status === 'admin_pending' &&
          s2?.last_error_code === 'details_http_503',
        s2 && { status: s2.status, code: s2.last_error_code },
      );
      await assertNotActiveYet(t, p, 'activating');
      await setupRetry(t, p.orderId);
      t.check(
        'second admin/add.json after a good details read',
        (await rcCalls(t, ADMIN, p.domain)).length === 2,
      );
      const s3 = await waitSetup(t, p.orderId, ['awaiting_domain_verification', 'failed']);
      t.check(
        'setup awaiting_domain_verification',
        s3?.status === 'awaiting_domain_verification',
        s3?.status,
      );
    },
  ),
  adminSetup(
    'S-RC-08',
    'F2 / D2: never active while WAITING_FOR_ADMIN_DETAILS',
    'Licence never reported active while the reseller order waits for its admin',
    'while every admin attempt fails transiently: setup admin_pending, get_order_status active=false (activating, «en configuración»), ' +
      'find_my_order activating, reseller order WAITING_FOR_ADMIN_DETAILS, no licence-active or account notice',
    async (t, domain) => {
      await t.fault('rc', ADMIN, 'transient', { match: { domain }, times: 10 });
    },
    async (t, p) => {
      await assertNotActiveYet(t, p, 'activating');
      const portal = await t.db<Json>(
        "select id from outbox where order_id = $1 and template_id = 'license_active'",
        [p.orderId],
      );
      t.check('no licence-active WhatsApp/outbox message', portal.length === 0, portal.length);
    },
  ),
];
