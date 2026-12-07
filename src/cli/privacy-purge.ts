import { parseArgs } from 'node:util';
import { bootstrap, print, runCli } from './common.js';

/**
 * pnpm privacy:purge [--dry-run]
 * Erases leads inactive beyond RETENTION_DAYS that have no marketing consent and no open orders, and
 * applies the same window to conversation insights and KB-gap questions (analytics_emitted: 90 days).
 * Customer accounts: OTP challenges older than 24 h and sessions ended more than 7 days ago are deleted.
 * Intended to run as a scheduled job (e.g. daily).
 */
runCli(async () => {
  const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false } } });
  const app = await bootstrap({ requirePostgres: true });
  try {
    const r = await app.services.privacy.purge({ dryRun: values['dry-run'] ?? false });
    print({
      cutoff: r.cutoff,
      dryRun: r.dryRun,
      count: r.count,
      analytics: r.analytics,
      accounts: r.accounts,
    });
  } finally {
    await app.close();
  }
});
