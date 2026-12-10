import { RcAdminError } from '../domain/rc-limits.js';
import { print, requireBoardCredential, runCli } from './common.js';
import { CliUsageError, FX_USAGE, fxSetInput } from './rc-admin-args.js';
import { withRc } from './rc-common.js';

/**
 * USD → reseller provider account-currency FX rate (official BCB rate for USD/BOB). Same service and
 * validation as GET/POST /admin/rc/fx-rate: ±10 % guard (force + reason ≥ 20 chars), OT_RC_FX_MIN/MAX bounds,
 * audited (actor `cli`), finance notified on a new rate. Requires the board credential.
 *
 *   pnpm rc:fx get
 *   pnpm rc:fx set --rate 10.00 --source-url https://… --rate-date YYYY-MM-DD --reason "…" --requested-by "…" [--force] [--dry-run] [--request-id X]
 */
runCli(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== 'get' && cmd !== 'set') throw new CliUsageError(`Usage: ${FX_USAGE}`);
  if (cmd === 'get' && rest.length > 0) throw new CliUsageError(`Usage: ${FX_USAGE}`);
  requireBoardCredential();
  print(
    await withRc(async (_release, app) => {
      const rc = app.services.rc;
      if (!rc)
        throw new CliUsageError('The reseller provider balance gate is disabled (OT_RC_ENABLED=false).');
      try {
        return cmd === 'set'
          ? await rc.limits.setFx(fxSetInput(rest, rc.limits.pair))
          : await rc.limits.fxRateView();
      } catch (e) {
        if (e instanceof RcAdminError) throw new Error(`${e.code}: ${e.message}`, { cause: e });
        throw e;
      }
    }),
  );
});
