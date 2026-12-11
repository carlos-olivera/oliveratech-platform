import { ConfigError } from '../config/env.js';
import { print, runCli } from './common.js';
import { withRc } from './rc-common.js';

/**
 * Workspace admin setup sweeper (OT_RC_ADMIN_SETUP_ENABLED, docs/workspace-admin-setup.md), meant as a
 * scheduled job (e.g. every 15 minutes): resumes due admin-add retries (the order details are read back
 * before each retry) and pending account-created notices, then checks the public DNS of domains awaiting
 * verification (TXT google-site-verification= and Google MX → active; reminders after 24 h and 72 h, a board
 * task after 7 days — each at most once). Idempotent; prints ids and counts only.
 *
 *   pnpm rc:workspace-setup [--no-dns]
 */
runCli(async () => {
  const dnsCheck = !process.argv.slice(2).includes('--no-dns');
  print(
    await withRc(async (_release, app) => {
      const setup = app.services.workspaceSetup;
      if (!setup)
        throw new ConfigError('The Workspace admin setup is disabled (OT_RC_ADMIN_SETUP_ENABLED=false).');
      const due = await setup.sweep();
      const domains = dnsCheck ? await setup.checkDomains() : null;
      return { setup: due, domains };
    }),
  );
});
