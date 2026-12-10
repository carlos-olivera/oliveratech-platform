import { print, runCli } from './common.js';
import { withRc } from './rc-common.js';

/**
 * Read-only reconciliation: live reseller provider figures vs active reservations, paid orders awaiting the
 * balance and reseller provider ledger totals (USD). Same view as the finance MCP tool
 * get_wholesaler_reconciliation.
 *
 *   pnpm rc:reconcile
 */
runCli(async () => {
  print(await withRc((release) => release.reconcile()));
});
