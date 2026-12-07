import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { RecordingChannelGateway } from './adapters/channels.js';
import { HashingEmbedder, OpenAICompatibleEmbedder } from './adapters/embeddings/index.js';
import { FilePriceTable } from './adapters/file-price-table.js';
import { createMemoryRepos, memoryTx } from './adapters/memory/index.js';
import { FakePaymentProvider } from './adapters/payments/fake-provider.js';
import { KaiaPayRestProvider } from './adapters/payments/kaia-pay/rest-provider.js';
import { KaiaPayWebhookVerifier } from './adapters/payments/kaia-pay/webhook-verifier.js';
import { createPool } from './adapters/postgres/db.js';
import { PgPriceTable } from './adapters/postgres/price-table.js';
import { createPgRepos, pgTx } from './adapters/postgres/repos.js';
import { GraphWhatsAppClient } from './adapters/whatsapp/graph-client.js';
import { MetaWhatsAppWebhookVerifier } from './adapters/whatsapp/webhook.js';
import { NoopAnalyticsSink, PostHogAnalyticsSink } from './adapters/analytics/index.js';
import { ElevenLabsAccountClient } from './adapters/elevenlabs/account.js';
import { ElevenLabsWebhookVerifier } from './adapters/elevenlabs/webhook.js';
import { ResendEmailSender, UnconfiguredEmailSender } from './adapters/email/index.js';
import { GoogleOidcHttpClient } from './adapters/google/oidc.js';
import { MemoryDocumentStorage } from './adapters/storage/index.js';
import { PgFiscalDocumentStorage } from './adapters/postgres/fiscal-documents.js';
import { NotConfiguredInvoicingProvider } from './adapters/invoicing/not-configured.js';
import { MockInvoicingProvider } from './adapters/invoicing/mock.js';
import { HttpJsonInvoicingProvider } from './adapters/invoicing/http-json.js';
import type { InvoicingProvider } from './ports/invoicing.js';
import { AnalyticsEmitter } from './application/analytics.js';
import type {
  AccountSettings,
  AppContext,
  InvoicingSettings,
  WebAgentSettings,
} from './application/context.js';
import { KbService } from './application/kb-service.js';
import { createServices, type Services } from './application/services.js';
import { analyticsMode, type Config, issuerConfigFromJson } from './config/env.js';
import { systemClock, uuidIds } from './domain/clock.js';
import { ProductRegistry } from './domain/products/registry.js';
import {
  createNodeDnsResolver,
  createWorkspacePlugin,
  OfflineDevDnsResolver,
  UnconfiguredWorkspaceWholesaler,
} from './products/workspace/index.js';
import { mobileTopupPlugin, softwareSubscriptionPlugin, virtualCardPlugin } from './products/stubs.js';
import { AgentTokenAuthenticator, type Authenticator, JwtAuthenticator } from './mcp/auth.js';
import { ToolExecutor } from './mcp/executor.js';
import { RateLimiter } from './mcp/rate-limit.js';
import { createLogger, type Logger } from './observability/logger.js';

export const EXAMPLE_PRICE_TABLE = fileURLToPath(new URL('../config/prices.example.json', import.meta.url));
export const EXAMPLE_KB_DIR = fileURLToPath(new URL('../kb/examples/', import.meta.url));

export interface App {
  config: Config;
  services: Services;
  executor: ToolExecutor;
  authenticator: Authenticator;
  logger: Logger;
  pool: pg.Pool | null;
  analytics: AnalyticsEmitter;
  close(): Promise<void>;
}

/** Composition root: wires adapters to ports according to validated configuration. */
export async function buildApp(config: Config, opts: { logger?: Logger } = {}): Promise<App> {
  const logger =
    opts.logger ?? createLogger({ level: config.LOG_LEVEL, base: { service: 'oliveratech-platform' } });
  const clock = systemClock;
  const ids = uuidIds;

  let pool: pg.Pool | null = null;
  let repos;
  let tx;
  if (config.STORAGE === 'postgres') {
    pool = createPool({ connectionString: config.DATABASE_URL as string, ssl: config.DATABASE_SSL });
    repos = createPgRepos(pool, { pool, inTx: false });
    tx = pgTx(pool);
  } else {
    repos = createMemoryRepos();
    tx = memoryTx(repos);
  }

  const prices =
    config.PRICE_SOURCE === 'db' && pool
      ? new PgPriceTable(pool)
      : new FilePriceTable(config.PRICE_TABLE_FILE ?? EXAMPLE_PRICE_TABLE);

  const embedder =
    config.EMBEDDINGS_PROVIDER === 'openai-compatible'
      ? new OpenAICompatibleEmbedder({
          baseUrl: config.EMBEDDINGS_BASE_URL as string,
          apiKey: config.EMBEDDINGS_API_KEY as string,
          model: config.EMBEDDINGS_MODEL as string,
          dimensions: config.EMBEDDINGS_DIM,
        })
      : new HashingEmbedder(config.EMBEDDINGS_DIM);

  const payments =
    config.PAYMENT_PROVIDER === 'kaia-pay'
      ? new KaiaPayRestProvider({
          baseUrl: config.KAIA_PAY_BASE_URL as string,
          apiKey: config.KAIA_PAY_API_KEY as string,
          qrDurationMinutes: config.KAIA_PAY_QR_DURATION_MINUTES ?? null,
          merchantDisplayName: config.KAIA_PAY_MERCHANT_DISPLAY_NAME ?? null,
        })
      : new FakePaymentProvider(() => clock.now());
  if (config.PAYMENT_PROVIDER === 'fake')
    logger.warn('PAYMENT_PROVIDER=fake: no real charges will be created');

  // Missing secret → the verifier rejects every webhook (fail closed).
  const verifier = new KaiaPayWebhookVerifier({
    secret: config.KAIA_PAY_WEBHOOK_SECRET ?? null,
    previousSecret: config.KAIA_PAY_WEBHOOK_SECRET_PREVIOUS ?? null,
    toleranceSeconds: config.KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS,
  });

  const dns = config.DNS_RESOLVER === 'offline' ? new OfflineDevDnsResolver() : await createNodeDnsResolver();
  const products = new ProductRegistry()
    .register(
      createWorkspacePlugin({
        dns,
        wholesaler: new UnconfiguredWorkspaceWholesaler(),
        existingTenantMxSuffixes: config.WORKSPACE_EXISTING_TENANT_MX_SUFFIXES,
      }),
    )
    .register(virtualCardPlugin)
    .register(mobileTopupPlugin)
    .register(softwareSubscriptionPlugin);

  const kb = new KbService(repos.kb, embedder, clock, ids, {
    minConfidence: config.KB_MIN_CONFIDENCE,
    defaultLocale: config.DEFAULT_LOCALE,
    globalRequiredPolicyKeys: config.KB_REQUIRED_POLICY_KEYS,
  });

  // WhatsApp Cloud API: wired only when enabled (config validation guarantees every secret is set).
  const whatsapp = config.WHATSAPP_ENABLED
    ? {
        client: new GraphWhatsAppClient({
          accessToken: config.WHATSAPP_ACCESS_TOKEN as string,
          phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID as string,
          graphVersion: config.WHATSAPP_GRAPH_VERSION,
          timeoutMs: config.WHATSAPP_GRAPH_TIMEOUT_MS,
          logger,
        }),
        verifier: new MetaWhatsAppWebhookVerifier({
          appSecret: config.WHATSAPP_APP_SECRET as string,
          verifyToken: config.WHATSAPP_VERIFY_TOKEN as string,
        }),
        settings: {
          phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID as string,
          templateLanguage: config.WHATSAPP_TEMPLATE_LANGUAGE,
          freeServiceMonthly: config.WHATSAPP_FREE_SERVICE_MONTHLY,
          freeServiceWarnAt: config.WHATSAPP_FREE_SERVICE_WARN_AT,
        },
      }
    : null;
  // Analytics: PostHog only with key + host + pseudonym key (fail closed on privacy, never crash).
  const mode = analyticsMode(config);
  if (mode === 'disabled_missing_pseudonym_key') {
    logger.warn('PostHog configured but ANALYTICS_PSEUDONYM_KEY is missing: analytics disabled');
  }
  const sink =
    mode === 'posthog'
      ? new PostHogAnalyticsSink({
          apiKey: config.POSTHOG_API_KEY as string,
          host: config.POSTHOG_HOST as string,
          logger,
        })
      : new NoopAnalyticsSink();
  const analytics = new AnalyticsEmitter(
    sink,
    mode === 'posthog' ? (config.ANALYTICS_PSEUDONYM_KEY ?? null) : null,
    clock,
    logger,
  );

  const web: WebAgentSettings = {
    publicWebBaseUrl: config.PUBLIC_WEB_BASE_URL,
    handoffTtlHours: config.HANDOFF_TTL_HOURS,
    resumeFailuresPerMinute: config.HANDOFF_RESUME_FAILURES_PER_MINUTE,
    voice: {
      monthlyCapMinutes: config.VOICE_MONTHLY_CAP_MINUTES,
      maxCallSeconds: config.VOICE_MAX_CALL_SECONDS,
      warnAtSeconds: config.VOICE_WARN_AT_SECONDS,
      chatMaxSessionSeconds: config.CHAT_MAX_SESSION_SECONDS,
      voiceInactivitySeconds: config.VOICE_INACTIVITY_SECONDS,
      chatInactivitySeconds: config.CHAT_INACTIVITY_SECONDS,
      callsPerSubjectPerDay: config.VOICE_CALLS_PER_SUBJECT_PER_DAY,
      forceOff: config.VOICE_FORCE_OFF,
    },
    subjectKey: config.WEB_SUBJECT_PEPPER ?? config.ANALYTICS_PSEUDONYM_KEY ?? null,
    elevenlabs: {
      enabled: config.ELEVENLABS_ENABLED,
      agentIds: config.ELEVENLABS_AGENT_IDS,
      // Missing secret → every webhook is rejected (fail closed); config validation requires it anyway.
      verifier: config.ELEVENLABS_ENABLED
        ? new ElevenLabsWebhookVerifier({
            secret: config.ELEVENLABS_WEBHOOK_SECRET ?? null,
            previousSecret: config.ELEVENLABS_WEBHOOK_SECRET_PREVIOUS ?? null,
          })
        : null,
      account: config.ELEVENLABS_API_KEY
        ? new ElevenLabsAccountClient({ apiKey: config.ELEVENLABS_API_KEY, logger })
        : null,
    },
  };

  const accounts: AccountSettings = {
    portalEnabled: config.ACCOUNT_PORTAL_ENABLED,
    portalOrigin: config.ACCOUNT_PORTAL_ORIGIN ?? config.PUBLIC_WEB_BASE_URL,
    pepper: config.AUTH_CODE_PEPPER ?? null,
    otp: {
      directSend: config.AUTH_OTP_DIRECT_SEND,
      ttlMinutes: config.AUTH_OTP_TTL_MINUTES,
      maxAttempts: config.AUTH_OTP_MAX_ATTEMPTS,
      perEmail15m: config.AUTH_OTP_PER_EMAIL_15MIN,
      perEmailDay: config.AUTH_OTP_PER_EMAIL_DAY,
      perIp15m: config.AUTH_OTP_PER_IP_15MIN,
      perIpDay: config.AUTH_OTP_PER_IP_DAY,
    },
    session: { absoluteHours: config.SESSION_ABSOLUTE_HOURS, idleMinutes: config.SESSION_IDLE_MINUTES },
    google: {
      enabled: config.AUTH_GOOGLE_ENABLED,
      client:
        config.AUTH_GOOGLE_ENABLED && config.GOOGLE_OAUTH_CLIENT_ID && config.GOOGLE_OAUTH_CLIENT_SECRET
          ? new GoogleOidcHttpClient({
              clientId: config.GOOGLE_OAUTH_CLIENT_ID,
              clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET,
              logger,
            })
          : null,
      redirectUrl: config.AUTH_GOOGLE_REDIRECT_URL ?? null,
    },
    handoffTtlMinutes: config.ACCOUNT_HANDOFF_TTL_MINUTES,
    agentBindingHours: config.ACCOUNT_AGENT_BINDING_HOURS,
    reminders: {
      requireApproval: config.RENEWAL_REMINDERS_REQUIRE_APPROVAL,
      whatsappTemplate: config.RENEWAL_REMINDER_WA_TEMPLATE ?? null,
    },
    email:
      config.RESEND_API_KEY && config.AUTH_EMAIL_FROM
        ? new ResendEmailSender({
            apiKey: config.RESEND_API_KEY,
            authFrom: config.AUTH_EMAIL_FROM,
            noticesFrom: config.NOTICES_EMAIL_FROM ?? config.AUTH_EMAIL_FROM,
            logger,
          })
        : new UnconfiguredEmailSender(),
    // Fiscal documents (invoice PDF/XML) in the platform database (`fiscal_documents`); in-memory in dev.
    storage: pool ? new PgFiscalDocumentStorage(pool, () => clock.now()) : new MemoryDocumentStorage(),
    trustProxy: config.TRUST_PROXY,
    otpMinResponseMs: 400,
  };

  // SIAT invoicing: provider adapter + issuer data (validated by loadConfig; never logged).
  const provider: InvoicingProvider =
    config.INVOICING_PROVIDER === 'mock'
      ? new MockInvoicingProvider()
      : config.INVOICING_PROVIDER === 'http'
        ? new HttpJsonInvoicingProvider({
            baseUrl: config.INVOICING_API_BASE_URL as string,
            apiKey: config.INVOICING_API_KEY as string,
            logger,
          })
        : new NotConfiguredInvoicingProvider();
  if (config.INVOICING_PROVIDER === 'mock')
    logger.warn('INVOICING_PROVIDER=mock: sandbox documents WITHOUT fiscal validity');
  const issuer = config.INVOICE_ISSUER_CONFIG_JSON
    ? issuerConfigFromJson(config.INVOICE_ISSUER_CONFIG_JSON)
    : null;
  const invoicing: InvoicingSettings = {
    enabled: config.INVOICING_ENABLED,
    provider,
    taxModel: config.INVOICE_TAX_MODEL,
    issuer: issuer?.ok ? issuer.value : null,
    requireBillingIdentity: config.INVOICE_REQUIRE_BILLING_IDENTITY,
    emailDirectSend: config.INVOICE_EMAIL_DIRECT_SEND,
    slaMinutes: config.INVOICE_SLA_MINUTES,
    cutoffHour: config.INVOICE_SAME_DAY_CUTOFF_HOUR,
    maxAttempts: config.INVOICE_MAX_ATTEMPTS,
    leaseSeconds: 120,
    contingencyPollMinutes: 15,
    contingencyMaxHours: 72,
  };

  const ctx: AppContext = {
    repos,
    tx,
    clock,
    ids,
    logger,
    products,
    prices,
    payments,
    channels: new RecordingChannelGateway(logger),
    kb,
    rules: {
      quoteValidityHours: config.QUOTE_VALIDITY_HOURS,
      caps: { maxQuantity: config.CAP_MAX_QUANTITY, maxAmountMinor: config.CAP_MAX_AMOUNT_MINOR },
      replyWindowHours: config.REPLY_WINDOW_HOURS,
      providerLimitsCacheSeconds: config.PROVIDER_LIMITS_CACHE_SECONDS,
      retentionDays: config.RETENTION_DAYS,
      defaultLocale: config.DEFAULT_LOCALE,
    },
    whatsapp,
    analytics,
    web,
    accounts,
    invoicing,
  };
  const services = createServices(ctx, verifier);
  const executor = new ToolExecutor(services, new RateLimiter(config.RATE_LIMIT_PER_MINUTE, clock));
  const authenticator: Authenticator =
    config.AUTH_MODE === 'jwt'
      ? new JwtAuthenticator({
          issuer: config.JWT_ISSUER as string,
          audience: config.JWT_AUDIENCE as string,
          jwksUrl: config.JWT_JWKS_URL as string,
          roleClaim: config.JWT_ROLE_CLAIM,
        })
      : new AgentTokenAuthenticator(repos.agents);

  return {
    config,
    services,
    executor,
    authenticator,
    logger,
    pool,
    analytics,
    async close() {
      // Final bounded flush of queued analytics events before the pool goes away.
      await analytics.shutdown();
      await pool?.end();
    },
  };
}
