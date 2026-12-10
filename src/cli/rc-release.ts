import { print, requireBoardCredential, runCli } from './common.js';
import { withRc } from './rc-common.js';

/**
 * Releases paid orders waiting for the reseller provider balance (same service as POST /admin/rc/release-pending):
 * re-reads the real reseller provider balance, activates awaiting_balance orders FIFO while they fit and the
 * caps allow, notifies the customers and emits `rc.release.completed`. Requires the board credential.
 *
 *   pnpm rc:release [--dry-run] [--max-orders N]
 */
runCli(async () => {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const i = args.indexOf('--max-orders');
  const maxOrders = i >= 0 ? Number(args[i + 1]) : undefined;
  if (maxOrders !== undefined && (!Number.isInteger(maxOrders) || maxOrders < 1 || maxOrders > 200))
    throw new Error('--max-orders must be an integer between 1 and 200');
  requireBoardCredential();
  print(await withRc((release) => release.releasePending({ dryRun, maxOrders })));
});
