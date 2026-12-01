import { parseArgs } from 'node:util';
import { syncKbDirectory } from '../application/kb-sync.js';
import { bootstrap, print, runCli } from './common.js';

/**
 * pnpm kb:sync --dir <path> [--source <label>] [--dry-run]
 *
 * Ingests a markdown corpus (e.g. a private volume mounted at deploy time). Idempotent by content
 * hash; documents of the same --source missing from the directory are retired. Exit code 2 if any
 * document was rejected (nothing is retired in that case).
 */
runCli(async () => {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      source: { type: 'string', default: 'private' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  if (!values.dir) throw new Error('Usage: pnpm kb:sync --dir <path> [--source <label>] [--dry-run]');
  const app = await bootstrap({ requirePostgres: !values['dry-run'] });
  try {
    const report = await syncKbDirectory(app.services.kb, values.dir, {
      source: values.source ?? 'private',
      publishedBy: `kb-sync:${values.source ?? 'private'}`,
      dryRun: values['dry-run'],
    });
    print(report);
    if (report.rejected.length > 0) process.exitCode = 2;
  } finally {
    await app.close();
  }
  if (process.exitCode === 2) process.exit(2);
});
