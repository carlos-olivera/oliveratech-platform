import { buildApp, EXAMPLE_KB_DIR } from './app.js';
import { syncKbDirectory } from './application/kb-sync.js';
import { ConfigError, loadConfig } from './config/env.js';
import { AGENT_ROLES } from './domain/model.js';
import { createAnalyticsRelay } from './http/analytics-relay.js';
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

  const analyticsRelay =
    config.ANALYTICS_RELAY_ENABLED && config.POSTHOG_API_KEY && config.POSTHOG_HOST
      ? createAnalyticsRelay({
          apiKey: config.POSTHOG_API_KEY,
          host: config.POSTHOG_HOST,
          allowedOrigins: config.ANALYTICS_RELAY_ORIGINS,
          ratePerMinute: config.ANALYTICS_RELAY_RATE_PER_MINUTE,
          maxBodyBytes: config.ANALYTICS_RELAY_MAX_BODY_BYTES,
          trustProxy: config.TRUST_PROXY,
          logger,
          clock: services.ctx.clock,
        })
      : null;

  const server = createHttpServer({
    services,
    executor: app.executor,
    authenticator: app.authenticator,
    logger,
    options: {
      mcpMaxBodyBytes: config.MCP_MAX_BODY_BYTES,
      webhookMaxBodyBytes: config.WEBHOOK_MAX_BODY_BYTES,
      webhookPath: config.WEBHOOK_PATH,
      // Route exists only when the channel is enabled (otherwise 404).
      whatsapp: services.whatsapp
        ? { path: config.WHATSAPP_WEBHOOK_PATH, maxBodyBytes: config.WHATSAPP_MAX_BODY_BYTES }
        : null,
      // ElevenLabs post-call webhook and the public widget routes (status, payment status, resume) exist only
      // when enabled.
      elevenlabs: config.ELEVENLABS_ENABLED
        ? { maxBodyBytes: config.ELEVENLABS_WEBHOOK_MAX_BODY_BYTES }
        : null,
      publicStatus: config.ELEVENLABS_ENABLED
        ? {
            allowedOrigins: config.WEB_ALLOWED_ORIGINS,
            originPattern: config.WEB_ALLOWED_ORIGIN_PATTERN
              ? new RegExp(config.WEB_ALLOWED_ORIGIN_PATTERN)
              : null,
            ratePerMinute: config.PUBLIC_STATUS_RATE_LIMIT_PER_MINUTE,
            paymentStatusRatePerMinute: config.PUBLIC_PAYMENT_STATUS_RATE_LIMIT_PER_MINUTE,
            trustProxy: config.TRUST_PROXY,
          }
        : null,
      // Public landing analytics relay: only with PostHog key + host and ANALYTICS_RELAY_ENABLED.
      analyticsRelay,
      // Finance release endpoint: only with OT_RC_ENABLED=true and OT_FINANCE_RELEASE_TOKEN set (else 404).
      rcRelease:
        services.rcRelease && config.OT_FINANCE_RELEASE_TOKEN
          ? {
              token: config.OT_FINANCE_RELEASE_TOKEN,
              ratePerMinute: config.OT_FINANCE_RELEASE_RATE_PER_MINUTE,
              trustProxy: config.TRUST_PROXY,
            }
          : null,
      // Caps / FX admin: only with OT_RC_ENABLED=true and OT_RC_LIMITS_ADMIN_TOKEN set (else 404).
      rcLimits:
        services.rc && config.OT_RC_LIMITS_ADMIN_TOKEN
          ? {
              token: config.OT_RC_LIMITS_ADMIN_TOKEN,
              ratePerMinute: config.OT_RC_LIMITS_RATE_PER_MINUTE,
              trustProxy: config.TRUST_PROXY,
            }
          : null,
      // One-time discount codes admin: only with OT_DISCOUNT_ADMIN_TOKEN set (else 404).
      discountAdmin: config.OT_DISCOUNT_ADMIN_TOKEN
        ? {
            token: config.OT_DISCOUNT_ADMIN_TOKEN,
            ratePerMinute: config.OT_DISCOUNT_ADMIN_RATE_PER_MINUTE,
            trustProxy: config.TRUST_PROXY,
          }
        : null,
      // Resend Inbound (invoice provider replies): only with INVOICE_INBOUND_ENABLED and the secret.
      emailInbound: services.invoiceInbound.enabled
        ? { maxBodyBytes: config.RESEND_WEBHOOK_MAX_BODY_BYTES }
        : null,
    },
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  // Safety net for the async payment-event worker: drain anything left pending (e.g. after a crash).
  // Same for verified WhatsApp events persisted before a crash.
  const drainTimer = setInterval(() => {
    services.paymentEvents.kick();
    services.whatsapp?.gateway.kick();
  }, 30_000);
  services.paymentEvents.kick();
  services.whatsapp?.gateway.kick();

  // Customer accounts: apply paid orders not applied yet (crash-safety net of the post-commit hook) and
  // activate subscriptions of orders that became active. Idempotent.
  // Same timer: paid orders whose post-payment activation step never ran (crash after the payment commit) are
  // advanced again (idempotent; never re-runs an order already in `provisioning`).
  // Same timer: discount codes reserved by quotes that lapsed without a QR (or whose QR expired) go back to active.
  const accountTimer = setInterval(() => {
    services.accounts.sync().catch((err: unknown) => logger.warn('account sync failed', { err }));
    void services.fulfillment.resumeStalled();
    services.discountCodes
      .sweep()
      .catch((err: unknown) => logger.warn('discount code sweep failed', { err }));
  }, 300_000);
  accountTimer.unref();
  services.accounts.sync().catch((err: unknown) => logger.warn('account sync failed', { err }));

  // Wholesaler gate housekeeping: expire reservations of lapsed quotes/QRs, run the activation SLA check
  // (idempotent: once per order), revert expired temporary caps, check the FX rate's age (stale alert
  // ≤ 1 per 12 h) and retry pending licence-active notices. Also exposed as `pnpm rc:sla-check`.
  const rcTimer = services.rcRelease
    ? setInterval(() => {
        const rcRelease = services.rcRelease;
        if (!rcRelease) return;
        services.rc
          ?.sweep()
          .then(() => services.rc?.limits.effective({ fresh: true }))
          .then(() => rcRelease.slaCheck())
          .catch((err: unknown) => logger.warn('rc housekeeping failed', { err }));
        // Licence-active notices left pending (crash after the activation commit, e-mail down). Never throws.
        void services.licenseNotices?.sweep();
        // Workspace admin setup retries and account-created notices (the DNS watch runs in the cron CLI).
        void services.workspaceSetup?.sweep();
      }, 300_000)
    : null;
  rcTimer?.unref();
  // SIAT invoicing worker: due requests, provider SLA escalations, received replies, delivery e-mail retries.
  // Kicked right after each payment commit too; the job table is the durable queue.
  const invoiceTimer = setInterval(() => {
    services.invoicing.kick();
  }, config.INVOICE_WORKER_INTERVAL_SECONDS * 1000);
  invoiceTimer.unref();
  services.invoicing.kick();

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
      whatsapp: config.WHATSAPP_ENABLED,
      elevenlabs: config.ELEVENLABS_ENABLED,
      accountPortal: config.ACCOUNT_PORTAL_ENABLED,
      invoicing: config.INVOICING_ENABLED,
      invoicingEmailProvider: config.INVOICING_PROVIDER === 'email',
      invoiceInbound: services.invoiceInbound.enabled,
      analytics: app.analytics.enabled ? 'posthog' : 'disabled',
      analyticsRelay: analyticsRelay !== null,
      rcGate: config.OT_RC_ENABLED,
      rcReleaseEndpoint: !!(services.rcRelease && config.OT_FINANCE_RELEASE_TOKEN),
      rcLimitsEndpoints: !!(services.rc && config.OT_RC_LIMITS_ADMIN_TOKEN),
      discountAdminEndpoints: !!config.OT_DISCOUNT_ADMIN_TOKEN,
    });
  });

  const shutdown = () => {
    logger.info('shutting down');
    clearInterval(drainTimer);
    clearInterval(accountTimer);
    if (rcTimer) clearInterval(rcTimer);
    clearInterval(invoiceTimer);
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
