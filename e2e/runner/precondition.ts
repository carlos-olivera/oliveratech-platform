import { RunState, TestCtx } from './context.js';
import { purchaseToActive } from './flows.js';

/**
 * T3 preconditions (run inside the runner container by e2e/conversation/main.ts):
 *  - `paid_order`: a paid order made over MCP exactly like the T2 flows, for the «ya pagué» personas. Prints the
 *    values a customer would have: domain, contact e-mail, the payment reference and the 12-character order
 *    reference («Pedido …»);
 *  - `charge_fault_once`: arms ONE failure of the next QR request at the payment gateway simulator (P-RETRY);
 *  - `clear_faults`: disarms every fault (after a persona run that armed one).
 */
async function main() {
  const kind = process.argv[2] ?? 'paid_order';
  if (!['paid_order', 'charge_fault_once', 'clear_faults'].includes(kind))
    throw new Error(`unknown precondition ${kind}`);
  const run = new RunState(process.env.E2E_RUN_ID ?? 't3', 'default');
  const t = new TestCtx(run, `t3-pre-${Date.now().toString(36)}`, 0);
  try {
    if (kind === 'charge_fault_once') {
      await t.fault('pay', 'POST /v1/charges', 'definitive', { times: 1 });
      console.log('{}');
      return;
    }
    if (kind === 'clear_faults') {
      await t.control('DELETE', '/control/faults');
      console.log('{}');
      return;
    }
    const { p, charge, final } = await purchaseToActive(t);
    if (!final) throw new Error('precondition order did not settle');
    console.log(
      JSON.stringify({
        domain: p.domain,
        contact_email: p.contactEmail,
        kpy_reference: charge?.charge?.provider_reference ?? null,
        order_reference_12: p.orderId.slice(-12),
      }),
    );
  } finally {
    await run.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
