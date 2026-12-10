import type { App } from '../app.js';
import type { RcReleaseService } from '../application/rc-release-service.js';
import { ConfigError } from '../config/env.js';
import { bootstrap } from './common.js';

/**
 * Shared setup of the reseller provider CLIs: Postgres app with the balance gate enabled. `run` waits for the
 * detached finance/customer notifications before closing the app.
 */
export async function withRc<T>(fn: (release: RcReleaseService, app: App) => Promise<T>): Promise<T> {
  const app = await bootstrap({ requirePostgres: true });
  try {
    const release = app.services.rcRelease;
    if (!release)
      throw new ConfigError('The reseller provider balance gate is disabled (OT_RC_ENABLED=false).');
    const r = await fn(release, app);
    await app.services.rc?.flush();
    return r;
  } finally {
    await app.close();
  }
}
