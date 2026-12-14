import { fileURLToPath } from 'node:url';
import type pg from 'pg';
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
import { GraphWhatsAppTemplateStatusReader } from './adapters/whatsapp/template-status.js';
import { WhatsAppPhoneCodeSender } from './adapters/whatsapp/contact-code-sender.js';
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
import { EmailInvoicingProvider } from './adapters/invoicing/email.js';
import { ResendInboundClient } from './adapters/email/resend-inbound.js';
import { SvixWebhookVerifier } from './adapters/email/resend-webhook.js';
import type { InvoicingProvider } from './ports/invoicing.js';
import { parseBusinessHours, parseHolidays } from './domain/business-hours.js';
import { parseEmailAddress } from './domain/inbound-email.js';
import { AnalyticsEmitter } from './application/analytics.js';
import type {
  AccountSettings,
  AppContext,
  InvoicingSettings,
  RcSettings,
  WebAgentSettings,
} from './application/context.js';
import { FakeResellerProviderClient } from './adapters/reseller-provider/fake-client.js';
import { HttpFinanceWebhookSender } from './adapters/reseller-provider/finance-webhook.js';
import { HttpResellerProviderClient } from './adapters/reseller-provider/http-client.js';
import { ResellerProviderWorkspaceWholesaler } from './adapters/reseller-provider/workspace-wholesaler.js';
import { parseOpeningWindow, weeklyCalendar } from './domain/business-calendar.js';
import { amountToMinor } from './domain/rc-balance.js';
import { parseRateMicros6 } from './domain/rc-limits.js';
import type { ResellerProviderClient } from './ports/reseller-provider.js';
import { KbService } from './application/kb-service.js';
import { createServices, type Services } from './application/services.js';
import { analyticsMode, type Config, issuerConfigFromJson, productCodesFromJson } from './config/env.js';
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

/**
 * Reseller provider settings from validated config. Without credentials (non-production only — production
 * config requires them) the in-memory fake client is used, with a warning: nothing is ever bought.
 */
export function buildRcSettings(config: Config, logger: Logger, now: () => Date): RcSettings {
  let client: ResellerProviderClient;
  if (config.OT_RC_AUTH_USERID && config.OT_RC_API_KEY) {
    // Reseller provider calls (and only those) go through the forward proxy with the fixed egress IP.
    // Production without it boots, but every reseller provider call fails closed (rc_proxy_not_configured)
    // and raises an alert.
    const requireProxy = config.NODE_ENV === 'production';
    client = new HttpResellerProviderClient({
      baseUrl: config.OT_RC_API_BASE_URL,
      authUserId: config.OT_RC_AUTH_USERID,
      apiKey: config.OT_RC_API_KEY,
      resellerId: config.OT_RC_RESELLER_ID ?? config.OT_RC_AUTH_USERID,
      region: config.OT_RC_REGION,
      proxyUrl: config.OT_RC_PROXY_URL ?? null,
      requireProxy,
      logger,
    });
    if (!config.OT_RC_PROXY_URL)
      logger[requireProxy ? 'error' : 'warn'](
        requireProxy
          ? 'OT_RC_PROXY_URL not set: reseller provider calls are refused (rc_proxy_not_configured)'
          : 'OT_RC_PROXY_URL not set: reseller provider calls go direct (non-production only)',
        { errorCode: 'rc_proxy_not_configured' },
      );
  } else {
    logger.warn(
      'OT_RC_ENABLED without reseller provider credentials: using the fake client (development only)',
    );
    client = new FakeResellerProviderClient(0);
  }
  const costTable = config.OT_RC_COST_TABLE_JSON ?? {};
  const rate = (v: string) => {
    const micros = parseRateMicros6(v);
    if (micros === null) throw new RangeError('invalid FX rate in configuration');
    return micros;
  };
  const reportedCurrencyLabel = config.OT_RC_REPORTED_CURRENCY_LABEL ?? config.OT_RC_ACCOUNT_CURRENCY;
  if (reportedCurrencyLabel !== config.OT_RC_ACCOUNT_CURRENCY)
    logger.info('rc balance currency label differs from the account currency; read as the account currency', {
      reportedCurrencyLabel,
      accountCurrency: config.OT_RC_ACCOUNT_CURRENCY,
    });
  return {
    client,
    productType: 'workspace',
    accountCurrency: config.OT_RC_ACCOUNT_CURRENCY,
    reportedCurrencyLabel,
    costTable,
    marginPct: config.OT_RC_BALANCE_MARGIN_PCT,
    maxOrderUsdMinor: amountToMinor(config.OT_RC_MAX_ORDER_USD),
    maxDayUsdMinor: amountToMinor(config.OT_RC_MAX_DAY_USD),
    ceilingOrderUsdMinor: amountToMinor(config.OT_RC_LIMITS_CEILING_ORDER_USD),
    ceilingDayUsdMinor: amountToMinor(config.OT_RC_LIMITS_CEILING_DAY_USD),
    lowBalanceMinor: amountToMinor(Number(config.OT_RC_LOW_BALANCE)),
    lowBalanceAlertIntervalMs: 12 * 3_600_000,
    fx: {
      fallbackRateMicros:
        config.OT_RC_FX_USD_BOB_FALLBACK === undefined ? null : rate(config.OT_RC_FX_USD_BOB_FALLBACK),
      minRateMicros: rate(config.OT_RC_FX_MIN),
      maxRateMicros: rate(config.OT_RC_FX_MAX),
      staleAfterMs: 72 * 3_600_000,
      maxChangePct: 10,
    },
    limitsCacheMs: 5_000,
    calendar: weeklyCalendar(
      parseOpeningWindow(config.OT_BUSINESS_HOURS_WEEKDAY),
      config.OT_BUSINESS_HOURS_SATURDAY === 'closed'
        ? null
        : parseOpeningWindow(config.OT_BUSINESS_HOURS_SATURDAY),
    ),
    slaBusinessHours: 2,
    financeAlertEmail: config.OT_FINANCE_ALERT_EMAIL ?? null,
    webhook:
      config.OT_GROKBOT_FINANCE_WEBHOOK_URL && config.OT_GROKBOT_FINANCE_WEBHOOK_SECRET
        ? new HttpFinanceWebhookSender({
            url: config.OT_GROKBOT_FINANCE_WEBHOOK_URL,
            secret: config.OT_GROKBOT_FINANCE_WEBHOOK_SECRET,
            logger,
            now,
          })
        : null,
  };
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

  // Wholesaler (reseller provider) balance gate: wired only with OT_RC_ENABLED=true (inert otherwise).
  const rc = config.OT_RC_ENABLED ? buildRcSettings(config, logger, () => clock.now()) : null;

  const dns = config.DNS_RESOLVER === 'offline' ? new OfflineDevDnsResolver() : await createNodeDnsResolver();
  // Workspace admin setup (docs/workspace-admin-setup.md): only with the reseller provider gate on.
  if (rc && config.OT_RC_ADMIN_SETUP_ENABLED)
    rc.adminSetup = { dns, maxAttempts: 5, backoffBaseMs: 60_000, noticeMaxAttempts: 5 };
  else if (config.OT_RC_ADMIN_SETUP_ENABLED)
    logger.warn('OT_RC_ADMIN_SETUP_ENABLED is ignored while OT_RC_ENABLED=false');
  const products = new ProductRegistry()
    .register(
      createWorkspacePlugin({
        dns,
        wholesaler: rc
          ? new ResellerProviderWorkspaceWholesaler({
              client: rc.client,
              customerId: config.OT_RC_CUSTOMER_ID ?? '',
              planMap: config.OT_RC_PLAN_MAP_JSON ?? {},
            })
          : new UnconfiguredWorkspaceWholesaler(),
        existingTenantMxSuffixes: config.WORKSPACE_EXISTING_TENANT_MX_SUFFIXES,
        monthlyEnabled: config.WORKSPACE_MONTHLY_ENABLED,
        adminNamesRequired: !!rc?.adminSetup,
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
          baseUrl: config.WHATSAPP_GRAPH_BASE_URL,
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
          licenseActiveTemplate: config.LICENSE_ACTIVE_WA_TEMPLATE ?? null,
        },
        // Approval gate of code-sent templates (read-only Graph call, cached 10 min); only when one is configured.
        templateStatus:
          config.LICENSE_ACTIVE_WA_TEMPLATE || config.WHATSAPP_CONTACT_CODE_TEMPLATE
            ? new GraphWhatsAppTemplateStatusReader({
                baseUrl: config.WHATSAPP_GRAPH_BASE_URL,
                accessToken: config.WHATSAPP_ACCESS_TOKEN as string,
                wabaId: config.WHATSAPP_WABA_ID as string,
                graphVersion: config.WHATSAPP_GRAPH_VERSION,
                timeoutMs: config.WHATSAPP_GRAPH_TIMEOUT_MS,
                logger,
              })
            : null,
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

  const email =
    config.RESEND_API_KEY && config.AUTH_EMAIL_FROM
      ? new ResendEmailSender({
          apiKey: config.RESEND_API_KEY,
          authFrom: config.AUTH_EMAIL_FROM,
          noticesFrom: config.NOTICES_EMAIL_FROM ?? config.AUTH_EMAIL_FROM,
          baseUrl: config.RESEND_API_BASE_URL.replace(/\/+$/, ''),
          logger,
        })
      : new UnconfiguredEmailSender();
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
    email,
    // Fiscal documents (invoice PDFs) in the platform database (`fiscal_documents`); in-memory in dev.
    storage: pool ? new PgFiscalDocumentStorage(pool, () => clock.now()) : new MemoryDocumentStorage(),
    trustProxy: config.TRUST_PROXY,
    otpMinResponseMs: 400,
  };

  // SIAT invoicing through an e-mail provider (validated by loadConfig; addresses and issuer data never logged).
  const providerEmail = config.INVOICE_PROVIDER_EMAIL
    ? parseEmailAddress(config.INVOICE_PROVIDER_EMAIL)
    : null;
  const fromAddress = config.INVOICE_PROVIDER_FROM ? parseEmailAddress(config.INVOICE_PROVIDER_FROM) : null;
  const provider: InvoicingProvider =
    config.INVOICING_PROVIDER === 'mock'
      ? new MockInvoicingProvider()
      : config.INVOICING_PROVIDER === 'email' &&
          providerEmail &&
          config.INVOICE_PROVIDER_FROM &&
          email.configured
        ? new EmailInvoicingProvider({
            sender: email,
            from: config.INVOICE_PROVIDER_FROM,
            to: providerEmail,
            logger,
          })
        : new NotConfiguredInvoicingProvider();
  if (config.INVOICING_PROVIDER === 'mock')
    logger.warn('INVOICING_PROVIDER=mock: requests are recorded in memory, nothing reaches a provider');
  const issuer = config.INVOICE_ISSUER_CONFIG_JSON
    ? issuerConfigFromJson(config.INVOICE_ISSUER_CONFIG_JSON)
    : null;
  const codes = productCodesFromJson(config.INVOICE_PRODUCT_CODES_JSON);
  const inboundOn =
    config.INVOICE_INBOUND_ENABLED && !!config.RESEND_WEBHOOK_SECRET && !!config.RESEND_API_KEY;
  const invoicing: InvoicingSettings = {
    enabled: config.INVOICING_ENABLED,
    provider,
    issuer: issuer?.ok ? issuer.value : null,
    requireBillingIdentity: config.INVOICE_REQUIRE_BILLING_IDENTITY,
    emailDirectSend: config.INVOICE_EMAIL_DIRECT_SEND,
    productCodes: codes.ok ? codes.value : {},
    addUsersProductCode: config.INVOICE_ADD_USERS_PRODUCT_CODE,
    messageIdDomain: fromAddress?.split('@')[1] ?? 'localhost',
    schedule: {
      timeZone: config.INVOICE_PROVIDER_TIMEZONE,
      week: parseBusinessHours(config.INVOICE_PROVIDER_BUSINESS_HOURS),
      holidays: parseHolidays(config.INVOICE_PROVIDER_HOLIDAYS),
    },
    slaMinutes: config.INVOICE_PROVIDER_SLA_MINUTES,
    maxAttempts: config.INVOICE_MAX_ATTEMPTS,
    leaseSeconds: 120,
    inbound: {
      enabled: inboundOn,
      source:
        inboundOn && config.RESEND_API_KEY
          ? new ResendInboundClient({
              apiKey: config.RESEND_API_KEY,
              baseUrl: config.RESEND_API_BASE_URL,
              downloadHostSuffixes: config.RESEND_DOWNLOAD_HOST_SUFFIXES,
              logger,
            })
          : null,
      verifier: inboundOn ? new SvixWebhookVerifier(config.RESEND_WEBHOOK_SECRET ?? null) : null,
      allowedSenders: (config.INVOICE_INBOUND_ALLOWED_SENDERS ?? (providerEmail ? [providerEmail] : []))
        .map((a) => parseEmailAddress(a))
        .filter((a): a is string => a !== null),
      requireAuth: config.INVOICE_INBOUND_REQUIRE_AUTH,
      requireContentMatch: config.INVOICE_PDF_REQUIRE_CONTENT_MATCH,
    },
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
    kb,
    rules: {
      quoteValidityHours: config.QUOTE_VALIDITY_HOURS,
      caps: { maxQuantity: config.CAP_MAX_QUANTITY, maxAmountMinor: config.CAP_MAX_AMOUNT_MINOR },
      replyWindowHours: config.REPLY_WINDOW_HOURS,
      providerLimitsCacheSeconds: config.PROVIDER_LIMITS_CACHE_SECONDS,
      retentionDays: config.RETENTION_DAYS,
      defaultLocale: config.DEFAULT_LOCALE,
      waRequireContactEmail: config.OT_WA_REQUIRE_CONTACT_EMAIL,
    },
    whatsapp,
    analytics,
    web,
    accounts,
    rc,
    invoicing,
    orderLookupCodeKey: config.ORDER_LOOKUP_CODE_KEY ?? null,
    // Mobile verification codes (contact verification): WhatsApp AUTHENTICATION template, only when configured.
    phoneCodes:
      whatsapp && config.WHATSAPP_CONTACT_CODE_TEMPLATE
        ? new WhatsAppPhoneCodeSender({
            client: whatsapp.client,
            templateName: config.WHATSAPP_CONTACT_CODE_TEMPLATE,
            language: config.WHATSAPP_TEMPLATE_LANGUAGE,
            templateStatus: whatsapp.templateStatus ?? null,
            logger,
          })
        : null,
  };
  const services = createServices(ctx, verifier);
  // Contact verification (owner rule, 14 Dec 2026): without e-mail codes no quote can be created.
  if (!services.contactVerification.emailAvailable)
    logger.warn(
      'contact verification unavailable (AUTH_CODE_PEPPER and an e-mail sender are required): quotes are refused',
    );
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
