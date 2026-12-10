import { print, runCli } from './common.js';
import { withRc } from './rc-common.js';

/**
 * Scheduled check (the server also runs it every 5 minutes): expires lapsed reservations and, once per
 * order, handles awaiting_balance orders past their activation SLA (finance alert + webhook, customer
 * delay notice with the refund option, `refund_option` board task). Idempotent.
 *
 *   pnpm rc:sla-check
 */
runCli(async () => {
  print(
    await withRc(async (release, app) => {
      await app.services.rc?.sweep();
      await app.services.rc?.limits.effective({ fresh: true });
      return release.slaCheck();
    }),
  );
});
