import { parseArgs } from 'node:util';
import { HashingEmbedder } from '../adapters/embeddings/index.js';
import { MemoryKbStore } from '../adapters/memory/index.js';
import { KbService } from '../application/kb-service.js';
import { syncKbDirectory } from '../application/kb-sync.js';
import { systemClock, uuidIds } from '../domain/clock.js';
import { print, runCli } from './common.js';

/** pnpm kb:lint --dir <path> — validates front-matter and the no-prices rule without a database. */
runCli(async () => {
  const { values } = parseArgs({ options: { dir: { type: 'string', default: 'kb/examples' } } });
  const kb = new KbService(new MemoryKbStore(), new HashingEmbedder(), systemClock, uuidIds, {
    minConfidence: 0.3,
    defaultLocale: 'es',
    globalRequiredPolicyKeys: [],
  });
  const report = await syncKbDirectory(kb, values.dir as string, { source: 'lint', publishedBy: 'kb-lint' });
  print({ ok: report.rejected.length === 0, documents: report.published.length, rejected: report.rejected });
  if (report.rejected.length > 0) process.exit(2);
});
