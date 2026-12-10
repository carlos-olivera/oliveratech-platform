import { print, runCli } from './common.js';
import { withRc } from './rc-common.js';

/**
 * Scheduled check (the server also runs it every 5 minutes): expires lapsed reservations and, once per
 * order, handles awaiting_balance orders past their activation SLA (finance alert + webhook, customer
 * delay notice with the refund option, `refund_option` board task), then retries pending licence-active
 * notices (exactly once per order). Idempotent.
 *
 *   pnpm rc:sla-check
 */
runCli(async () => {
  print(
    await withRc(async (release, app) => {
      await app.services.rc?.sweep();
      await app.services.rc?.limits.effective({ fresh: true });
      const sla = await release.slaCheck();
      const notices = (await app.services.licenseNotices?.sweep()) ?? { processed: 0 };
      return { ...sla, license_notices: notices };
    }),
  );
});
