import { createHash, timingSafeEqual } from 'node:crypto';
import { buildApp, type App } from '../app.js';
import { ConfigError, loadConfig } from '../config/env.js';
import { createLogger, redactString } from '../observability/logger.js';

export async function bootstrap(opts: { requirePostgres?: boolean } = {}): Promise<App> {
  const config = loadConfig();
  if (opts.requirePostgres && config.STORAGE !== 'postgres') {
    throw new ConfigError(
      'This command needs STORAGE=postgres and DATABASE_URL (in-memory state does not persist across processes).',
    );
  }
  // CLIs log only warnings to stderr; command output goes to stdout.
  const logger = createLogger({ level: 'warn', sink: (l) => process.stderr.write(`${l}\n`) });
  return buildApp(config, { logger });
}

/**
 * Board credential check: BOARD_TOKEN (provided by the operator at run time) must hash to
 * BOARD_TOKEN_SHA256 (deployment config). Constant-time comparison. Returns the actor label.
 */
export function requireBoardCredential(env: NodeJS.ProcessEnv = process.env): string {
  const expected = env.BOARD_TOKEN_SHA256 ?? '';
  const token = env.BOARD_TOKEN ?? '';
  if (!/^[0-9a-f]{64}$/.test(expected) || token.length < 24) {
    throw new ConfigError(
      'Board credential missing: set BOARD_TOKEN (operator secret) and BOARD_TOKEN_SHA256 (deployment config).',
    );
  }
  const got = createHash('sha256').update(token).digest();
  if (!timingSafeEqual(got, Buffer.from(expected, 'hex'))) throw new ConfigError('Invalid board credential.');
  const actor = (env.BOARD_ACTOR ?? 'board').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 40) || 'board';
  return `board:${actor}`;
}

export function runCli(fn: () => Promise<void>): void {
  fn().then(
    () => process.exit(0),
    (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(redactString(msg));
      process.exit(1);
    },
  );
}

export const print = (v: unknown) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
