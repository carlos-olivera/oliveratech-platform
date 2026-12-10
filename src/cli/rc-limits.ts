import { RcAdminError } from '../domain/rc-limits.js';
import { print, requireBoardCredential, runCli } from './common.js';
import { CliUsageError, LIMITS_USAGE, limitsSetInput } from './rc-admin-args.js';
import { withRc } from './rc-common.js';

/**
 * reseller provider purchase caps (USD; converted to the reseller provider account currency with the stored
 * FX rate). Same service and validation as GET/POST /admin/rc/limits; every change is audited (actor `cli`)
 * and notifies finance. Requires the board credential.
 *
 *   pnpm rc:limits get
 *   pnpm rc:limits set --order 100 --day 400 --reason "…" --requested-by "…" [--until ISO] [--dry-run] [--request-id X]
 */
runCli(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== 'get' && cmd !== 'set') throw new CliUsageError(`Usage: ${LIMITS_USAGE}`);
  const input = cmd === 'set' ? limitsSetInput(rest) : null;
  if (cmd === 'get' && rest.length > 0) throw new CliUsageError(`Usage: ${LIMITS_USAGE}`);
  requireBoardCredential();
  print(
    await withRc(async (_release, app) => {
      const rc = app.services.rc;
      if (!rc)
        throw new CliUsageError('The reseller provider balance gate is disabled (OT_RC_ENABLED=false).');
      try {
        return input ? await rc.limits.setLimits(input) : await rc.limits.limitsView();
      } catch (e) {
        if (e instanceof RcAdminError) throw new Error(`${e.code}: ${e.message}`, { cause: e });
        throw e;
      }
    }),
  );
});
