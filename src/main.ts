import { buildApp, EXAMPLE_KB_DIR } from './app.js';
import { syncKbDirectory } from './application/kb-sync.js';
import { ConfigError, loadConfig } from './config/env.js';
import { AGENT_ROLES } from './domain/model.js';
import { createHttpServer } from './http/server.js';
import { redactString } from './observability/logger.js';

async function main() {
  const config = loadConfig();
  const app = await buildApp(config);
  const { logger, services } = app;

  if (config.KB_SEED_EXAMPLES) {
    const r = await syncKbDirectory(services.kb, EXAMPLE_KB_DIR, {
      source: 'examples',
      publishedBy: 'system:seed',
    });
    logger.info('example KB seeded', { published: r.published.length, rejected: r.rejected.length });
  }
  if (config.DEV_BOOTSTRAP_AGENTS) {
    // Development only (rejected in production): one token per role, printed once to stderr.
    for (const role of AGENT_ROLES) {
      const a = await services.board.createAgent(`dev-${role}`, role);
      process.stderr.write(`[dev] agent ${a.agentId} role=${role} token=${a.token}\n`);
    }
  }

  const server = createHttpServer({
    services,
    executor: app.executor,
    authenticator: app.authenticator,
    logger,
    options: {
      mcpMaxBodyBytes: config.MCP_MAX_BODY_BYTES,
      webhookMaxBodyBytes: config.WEBHOOK_MAX_BODY_BYTES,
      webhookPath: config.WEBHOOK_PATH,
    },
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  // Safety net for the async payment-event worker: drain anything left pending (e.g. after a crash).
  const drainTimer = setInterval(() => services.paymentEvents.kick(), 30_000);
  services.paymentEvents.kick();

  // Server-side abandonment events (read + dedupe-insert only), only when analytics is enabled.
  const sweepTimer = app.analytics.enabled
    ? setInterval(() => {
        services.abandonmentSweep
          .run()
          .catch((err: unknown) => logger.warn('abandonment sweep failed', { err }));
      }, config.ANALYTICS_SWEEP_SECONDS * 1000)
    : null;
  sweepTimer?.unref();

  server.listen(config.PORT, config.HOST, () => {
    logger.info('listening', {
      port: config.PORT,
      storage: config.STORAGE,
      paymentProvider: config.PAYMENT_PROVIDER,
      analytics: app.analytics.enabled ? 'posthog' : 'disabled',
    });
  });

  const shutdown = () => {
    logger.info('shutting down');
    clearInterval(drainTimer);
    if (sweepTimer) clearInterval(sweepTimer);
    server.close(() => {
      void app.close().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e: unknown) => {
  // Never print raw errors: they may carry connection strings or provider details.
  const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  console.error(e instanceof ConfigError ? e.message : `Fatal startup error: ${redactString(detail)}`);
  process.exit(1);
});
