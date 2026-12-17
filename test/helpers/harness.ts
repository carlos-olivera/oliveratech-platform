import { HashingEmbedder } from '../../src/adapters/embeddings/index.js';
import {
  FakeWhatsAppClient,
  FakeWhatsAppTemplateStatusReader,
} from '../../src/adapters/whatsapp/fake-client.js';
import { MetaWhatsAppWebhookVerifier, signWhatsAppPayload } from '../../src/adapters/whatsapp/webhook.js';
import type { WhatsAppSettings } from '../../src/application/whatsapp-outbound.js';
import { createMemoryRepos, memoryTx, type MemoryRepos } from '../../src/adapters/memory/index.js';
import { FakePaymentProvider } from '../../src/adapters/payments/fake-provider.js';
import {
  EVENT_ID_HEADER,
  EVENT_TYPE_HEADER,
  KaiaPayWebhookVerifier,
  SIGNATURE_HEADER,
  signKaiaPayPayload,
} from '../../src/adapters/payments/kaia-pay/webhook-verifier.js';
import { EXAMPLE_KB_DIR, EXAMPLE_PRICE_TABLE } from '../../src/app.js';
import {
  type AccountSettings,
  type AppContext,
  type BusinessRules,
  DEFAULT_ACCOUNT_SETTINGS,
  DEFAULT_INVOICING_SETTINGS,
  type InvoicingSettings,
  DEFAULT_WEB_SETTINGS,
  type WebAgentSettings,
} from '../../src/application/context.js';
import { MemoryEmailSender } from '../../src/adapters/email/index.js';
import { MemoryDocumentStorage } from '../../src/adapters/storage/index.js';
import type { PriceTable } from '../../src/domain/pricing/price-table.js';
import { emailOnDomain } from '../../src/domain/order-contact.js';
import { MockInvoicingProvider } from '../../src/adapters/invoicing/mock.js';
import { MemoryInboundEmailSource } from '../../src/adapters/email/resend-inbound.js';
import { SvixWebhookVerifier } from '../../src/adapters/email/resend-webhook.js';
import type { IssuerConfig } from '../../src/domain/invoicing.js';
import { ElevenLabsWebhookVerifier, signElevenLabsPayload } from '../../src/adapters/elevenlabs/webhook.js';
import type { ElevenLabsAccount } from '../../src/ports/web-agent.js';
import type { VoiceLimits } from '../../src/domain/web-agent.js';
import { KbService } from '../../src/application/kb-service.js';
import { syncKbDirectory } from '../../src/application/kb-sync.js';
import { createServices, type Services } from '../../src/application/services.js';
import { FilePriceTable } from '../../src/adapters/file-price-table.js';
import { type IdGenerator, ManualClock, SequentialIds, uuidIds } from '../../src/domain/clock.js';
import type { AgentIdentity, AgentRole } from '../../src/domain/model.js';
import { ProductRegistry } from '../../src/domain/products/registry.js';
import { ToolExecutor } from '../../src/mcp/executor.js';
import { RateLimiter } from '../../src/mcp/rate-limit.js';
import { createLogger, type Logger } from '../../src/observability/logger.js';
import {
  mobileTopupPlugin,
  softwareSubscriptionPlugin,
  virtualCardPlugin,
} from '../../src/products/stubs.js';
import {
  createWorkspacePlugin,
  FakeWholesaler,
  StaticDnsResolver,
} from '../../src/products/workspace/index.js';
import type { WebhookRequest } from '../../src/ports/payments.js';
import type { AnalyticsEvent, AnalyticsSink } from '../../src/ports/analytics.js';
import { AnalyticsEmitter } from '../../src/application/analytics.js';
import type { Repos, TransactionRunner } from '../../src/ports/repositories.js';
import { FakeResellerProviderClient } from '../../src/adapters/reseller-provider/fake-client.js';
import { HUMAN_INVOICE_TASK_REASON } from '../../src/application/invoice-enqueue.js';
import { RecordingFinanceWebhookSender } from '../../src/adapters/reseller-provider/finance-webhook.js';
import { ResellerProviderWorkspaceWholesaler } from '../../src/adapters/reseller-provider/workspace-wholesaler.js';
import type { RcSettings } from '../../src/application/context.js';
import { DEFAULT_BUSINESS_CALENDAR } from '../../src/domain/business-calendar.js';
import type {
  LicenseActiveWhatsAppHook,
  LicenseActiveWhatsAppOutcome,
  ResellerProviderClient,
} from '../../src/ports/reseller-provider.js';
import type { WorkspaceWholesaler } from '../../src/products/workspace/index.js';
import { WhatsAppPhoneCodeSender } from '../../src/adapters/whatsapp/contact-code-sender.js';

/** Fixture secret for HMAC tests only — not a real secret of any system. */
export const TEST_WEBHOOK_SECRET = 'whsec_test_fixture_not_a_real_secret';
/** WhatsApp fixtures (fictitious): app secret, verify token, business phone number id, customer. */
export const TEST_WA_APP_SECRET = 'wa_app_secret_test_fixture_only';
export const TEST_WA_VERIFY_TOKEN = 'wa_verify_token_test_fixture';
export const TEST_WA_PHONE_NUMBER_ID = '100000000000001';
export const TEST_WA_CUSTOMER = '15550001111';

/** ElevenLabs fixtures (fictitious): webhook secrets, allow-listed agent id, subject pepper. */
export const TEST_EL_SECRET = 'wsec_test_fixture_not_a_real_secret_0';
export const TEST_EL_SECRET_PREVIOUS = 'wsec_test_fixture_previous_secret_00';
export const TEST_EL_AGENT_ID = 'agent_test_fixture_web';
export const TEST_SUBJECT_PEPPER = 'fixture-subject-pepper-not-a-real-secret-000';

/** Customer-portal fixtures (fictitious): server pepper and the portal origin. */
export const TEST_AUTH_PEPPER = 'fixture-auth-pepper-not-a-real-secret-0000';
export const TEST_PORTAL_ORIGIN = 'https://cuenta.example.bo';

/** Fictitious issuer (obviously fake NIT) for invoicing tests. */
export const TEST_ISSUER: IssuerConfig = {
  nit: '1000000010',
  legalName: 'EMPRESA EMISORA FICTICIA S.R.L.',
  tradeName: 'Olivera Tech',
};
/** Fixture Svix secret (`whsec_` + base64 of a fixed, obviously fake key) — not a real secret. */
export const TEST_RESEND_WEBHOOK_SECRET = `whsec_${Buffer.from('fixture-webhook-key-not-a-real-1').toString('base64')}`;
/** Fictitious provider address (allow-listed sender of replies in tests). */
export const TEST_PROVIDER_EMAIL = 'facturas@provider.example';

/** Fixture HMAC key for analytics pseudonyms — not a real secret. */
export const TEST_PSEUDONYM_KEY = 'fixture-pseudonym-key-not-a-real-secret-000';

/** Analytics sink that records captured events in memory. */
export class RecordingAnalyticsSink implements AnalyticsSink {
  readonly enabled = true;
  readonly events: AnalyticsEvent[] = [];
  capture(e: AnalyticsEvent): void {
    this.events.push(e);
  }
  async flush(): Promise<void> {}
  async shutdown(): Promise<void> {}
  names(): string[] {
    return this.events.map((e) => e.event);
  }
}

/**
 * Fictitious wholesale costs for tests (BOB centavos per seat per month) and the reseller provider plan ids
 * they map to. Not real prices of any business.
 */
export const TEST_RC_COSTS: Record<string, number> = { 'ws-starter': 100, 'ws-standard': 200 };
export const TEST_RC_PLANS: Record<string, string> = {
  'ws-starter': 'plan-fx-1',
  'ws-standard': 'plan-fx-2',
};
export const TEST_RC_CUSTOMER_ID = '1000001';
/**
 * Example reseller provider business-policy variables (fictitious; production must set its own, see
 * .env.example).
 */
export const TEST_RC_POLICY_ENV = {
  OT_RC_BALANCE_MARGIN_PCT: '10',
  OT_RC_MAX_ORDER_USD: '100',
  OT_RC_MAX_DAY_USD: '400',
  OT_RC_LIMITS_CEILING_ORDER_USD: '900',
  OT_RC_LIMITS_CEILING_DAY_USD: '1900',
  OT_RC_LOW_BALANCE: '1500',
  OT_RC_FX_USD_BOB_FALLBACK: '10.00',
} as const;
/**
 * Fictitious USD → BOB rate stored at harness creation (stands in for a rate stored by the operator; new
 * installs seed none). Same figure as the example fallback.
 */
export const TEST_FX = {
  pair: 'USD/BOB',
  rate: '10.00',
  rateMicros: 10_000_000n,
  sourceUrl: 'https://www.bcb.gob.bo/',
  rateDate: '2026-03-09',
  auditId: 'rcadm_test_fx_usd_bob',
  requestId: 'seed:fx_rate:USD/BOB:test',
} as const;
export const TEST_FINANCE_EMAIL = 'finanzas@example.com';

/** Records the WhatsApp licence-active hook calls (replaces the real hook unless `rcRealWhatsAppHook`). */
export class RecordingWhatsAppHook implements LicenseActiveWhatsAppHook {
  readonly orderIds: string[] = [];
  /** Next outcome; `throw` makes the call fail. */
  next: LicenseActiveWhatsAppOutcome | 'throw' = { status: 'skipped', reason: 'recording_hook' };
  async notifyLicenseActive(orderId: string): Promise<LicenseActiveWhatsAppOutcome> {
    this.orderIds.push(orderId);
    if (this.next === 'throw') throw new Error('fixture hook failure');
    return this.next;
  }
}

export const DEFAULT_RULES: BusinessRules = {
  quoteValidityHours: 24,
  caps: { maxQuantity: 50, maxAmountMinor: 500_000 },
  replyWindowHours: 24,
  providerLimitsCacheSeconds: 30,
  retentionDays: 365,
  defaultLocale: 'es',
};

export interface Harness {
  clock: ManualClock;
  repos: Repos;
  memory: MemoryRepos | null;
  provider: FakePaymentProvider;
  wholesaler: FakeWholesaler;
  /** Static DNS of the workspace eligibility check (tests may replace zones). */
  dns: StaticDnsResolver;
  /** Fake Graph API client when the harness was created with `whatsapp`, else null. */
  wa: FakeWhatsAppClient | null;
  /** Fake WhatsApp Manager template status (approval gate) when created with `whatsapp`, else null. */
  waTemplates: FakeWhatsAppTemplateStatusReader | null;
  /** Recorded e-mails (OTP codes, reminders) and in-memory document storage. */
  email: MemoryEmailSender;
  storage: MemoryDocumentStorage;
  /** Sandbox invoicing provider (active only when the harness was created with `invoicing`). */
  invoicer: MockInvoicingProvider;
  /** Received provider replies (Resend Inbound fake). */
  inbox: MemoryInboundEmailSource;
  services: Services;
  executor: ToolExecutor;
  logLines: string[];
  logger: Logger;
  /** Reseller provider fakes when the harness was created with `rc`, else null. */
  rcClient: FakeResellerProviderClient | null;
  financeWebhook: RecordingFinanceWebhookSender | null;
  waHook: RecordingWhatsAppHook | null;
  as(role: AgentRole, agentId?: string): AgentIdentity;
  call(role: AgentRole, tool: string, args: unknown): Promise<{ ok: boolean; data?: any; error?: any }>;
}

export async function createHarness(
  opts: {
    rules?: Partial<BusinessRules>;
    repos?: Repos;
    tx?: TransactionRunner;
    wholesaler?: FakeWholesaler;
    webhookSecret?: string | null;
    seedKb?: boolean;
    ratePerMinute?: number;
    clock?: ManualClock;
    /** Defaults: SequentialIds for fresh in-memory repos; UUIDs when repos are shared (e.g. Postgres). */
    ids?: IdGenerator;
    /** Enables the WhatsApp channel with a fake Graph client (optionally overriding settings). */
    whatsapp?: boolean | Partial<WhatsAppSettings>;
    /** Enables analytics with this sink (and a fixture pseudonym key unless given). */
    analyticsSink?: AnalyticsSink;
    pseudonymKey?: string | null;
    /** Web agent settings; `elevenlabs: true` enables the post-call webhook with fixture secrets. */
    web?: Partial<Omit<WebAgentSettings, 'voice' | 'elevenlabs'>> & {
      voice?: Partial<VoiceLimits>;
      elevenlabs?: boolean;
      account?: ElevenLabsAccount | null;
    };
    /** Customer accounts: portal enabled with fixture pepper, memory e-mail and storage, plus overrides. */
    accounts?: Partial<Omit<AccountSettings, 'otp' | 'session' | 'reminders'>> & {
      otp?: Partial<AccountSettings['otp']>;
      session?: Partial<AccountSettings['session']>;
      reminders?: Partial<AccountSettings['reminders']>;
    };
    /**
     * Enables the reseller provider balance gate with a fake reseller provider client (balance in BOB
     * centavos, default 0), a recording finance webhook (null = webhook not configured) and fixture
     * costs/plans, plus overrides.
     */
    rc?: Partial<Omit<RcSettings, 'client' | 'webhook'>> & {
      balanceMinor?: number;
      webhook?: boolean;
      /** Share one fake reseller provider between harnesses (e.g. two service instances on one database). */
      client?: FakeResellerProviderClient;
      /** Use this reseller provider client (e.g. the HTTP adapter with a fake fetch) instead of the fake. */
      port?: ResellerProviderClient;
      /** Store TEST_FX at creation (default true); false = no stored rate (env fallback). */
      seedFx?: boolean;
      /** Use the real WhatsApp licence-active hook instead of the recording one (h.waHook = null). */
      realWhatsAppHook?: boolean;
    };
    /** SIAT invoicing: enabled with the mock provider and fixture issuer, plus overrides. */
    invoicing?: Partial<InvoicingSettings>;
    /** Price table (default: the fictitious example table). */
    prices?: PriceTable;
    /** WORKSPACE_MONTHLY_ENABLED (default false: annual only). */
    workspaceMonthly?: boolean;
    /**
     * WHATSAPP_CONTACT_CODE_TEMPLATE: mobile verification codes by WhatsApp (needs `whatsapp`); the template is
     * registered APPROVED / AUTHENTICATION in the fake WhatsApp Manager unless `phoneCodesApproved: false`.
     */
    phoneCodesTemplate?: string;
    phoneCodesApproved?: boolean;
  } = {},
): Promise<Harness> {
  const clock = opts.clock ?? new ManualClock('2026-03-10T12:00:00.000Z');
  // A shared database outlives each harness: sequential ids would restart at 1 and collide.
  const ids = opts.ids ?? (opts.repos ? uuidIds : new SequentialIds());
  const memory = opts.repos ? null : createMemoryRepos();
  const repos = (opts.repos ?? memory) as Repos;
  const tx = opts.tx ?? memoryTx(repos);
  const logLines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (l) => logLines.push(l) });
  const provider = new FakePaymentProvider(() => clock.now());
  const wholesaler = opts.wholesaler ?? new FakeWholesaler();
  const rcClient = opts.rc
    ? (opts.rc.client ??
      new FakeResellerProviderClient(opts.rc.balanceMinor ?? 0, (req) => {
        const sku = Object.keys(TEST_RC_PLANS).find((k) => TEST_RC_PLANS[k] === req.planId) ?? '';
        return (TEST_RC_COSTS[sku] ?? 0) * req.seats * req.months;
      }))
    : null;
  const financeWebhook = opts.rc && opts.rc.webhook !== false ? new RecordingFinanceWebhookSender() : null;
  const waHook = opts.rc && !opts.rc.realWhatsAppHook ? new RecordingWhatsAppHook() : null;
  const rcPort: ResellerProviderClient | null = opts.rc?.port ?? rcClient;
  const workspaceWholesaler: WorkspaceWholesaler = rcPort
    ? new ResellerProviderWorkspaceWholesaler({
        client: rcPort,
        customerId: TEST_RC_CUSTOMER_ID,
        planMap: TEST_RC_PLANS,
      })
    : wholesaler;
  const dns = new StaticDnsResolver({
    'example-customer.test': { ns: ['ns1.example.test'], mx: ['mx.mailhost.test'] },
    'existing-tenant.test': { ns: ['ns1.example.test'], mx: ['aspmx.suite-provider.test'] },
    'other-customer.test': { ns: ['ns1.example.test'], mx: ['mx.mailhost.test'] },
  });
  const products = new ProductRegistry()
    .register(
      createWorkspacePlugin({
        dns,
        wholesaler: workspaceWholesaler,
        existingTenantMxSuffixes: ['suite-provider.test'],
        monthlyEnabled: opts.workspaceMonthly ?? false,
        adminNamesRequired: !!opts.rc?.adminSetup,
      }),
    )
    .register(virtualCardPlugin)
    .register(mobileTopupPlugin)
    .register(softwareSubscriptionPlugin);
  const kb = new KbService(repos.kb, new HashingEmbedder(), clock, ids, {
    minConfidence: 0.3,
    defaultLocale: 'es',
    globalRequiredPolicyKeys: ['refunds', 'quote-validity'],
  });
  const wa = opts.whatsapp ? new FakeWhatsAppClient() : null;
  const waTemplates = opts.whatsapp ? new FakeWhatsAppTemplateStatusReader() : null;
  const email = new MemoryEmailSender();
  const storage = new MemoryDocumentStorage();
  const accounts: AccountSettings = {
    ...DEFAULT_ACCOUNT_SETTINGS,
    portalEnabled: true,
    portalOrigin: TEST_PORTAL_ORIGIN,
    otpMinResponseMs: 0,
    pepper: TEST_AUTH_PEPPER,
    email,
    storage,
    // Many purchases share a fixture e-mail in one test: contact-code send limits are lifted unless a test sets them.
    contactCodes: { perValue15m: 1000, perValueDay: 1000, perConversationHour: 1000 },
    ...opts.accounts,
    otp: { ...DEFAULT_ACCOUNT_SETTINGS.otp, ...opts.accounts?.otp },
    session: { ...DEFAULT_ACCOUNT_SETTINGS.session, ...opts.accounts?.session },
    reminders: { ...DEFAULT_ACCOUNT_SETTINGS.reminders, ...opts.accounts?.reminders },
  };
  const invoicer = new MockInvoicingProvider();
  const inbox = new MemoryInboundEmailSource();
  const invoicing: InvoicingSettings | undefined = opts.invoicing
    ? {
        ...DEFAULT_INVOICING_SETTINGS,
        enabled: true,
        provider: invoicer,
        issuer: TEST_ISSUER,
        requireBillingIdentity: true,
        messageIdDomain: 'facturas.example.com',
        random: () => 0.5,
        ...opts.invoicing,
        inbound: {
          enabled: true,
          source: inbox,
          verifier: new SvixWebhookVerifier(TEST_RESEND_WEBHOOK_SECRET),
          allowedSenders: [TEST_PROVIDER_EMAIL],
          requireAuth: true,
          requireContentMatch: false,
          ...opts.invoicing.inbound,
        },
      }
    : undefined;
  const ctx: AppContext = {
    repos,
    tx,
    clock,
    ids,
    logger,
    products,
    prices: opts.prices ?? new FilePriceTable(EXAMPLE_PRICE_TABLE),
    payments: provider,
    kb,
    rules: { ...DEFAULT_RULES, ...opts.rules },
    whatsapp: wa
      ? {
          client: wa,
          verifier: new MetaWhatsAppWebhookVerifier({
            appSecret: TEST_WA_APP_SECRET,
            verifyToken: TEST_WA_VERIFY_TOKEN,
          }),
          settings: {
            phoneNumberId: TEST_WA_PHONE_NUMBER_ID,
            templateLanguage: 'es',
            freeServiceMonthly: 1000,
            freeServiceWarnAt: 800,
            ...(typeof opts.whatsapp === 'object' ? opts.whatsapp : {}),
          },
          templateStatus: waTemplates,
        }
      : null,
    web: {
      ...DEFAULT_WEB_SETTINGS,
      subjectKey: TEST_SUBJECT_PEPPER,
      ...opts.web,
      voice: { ...DEFAULT_WEB_SETTINGS.voice, ...opts.web?.voice },
      elevenlabs: {
        enabled: opts.web?.elevenlabs ?? false,
        agentIds: [TEST_EL_AGENT_ID],
        verifier: opts.web?.elevenlabs
          ? new ElevenLabsWebhookVerifier({ secret: TEST_EL_SECRET, previousSecret: TEST_EL_SECRET_PREVIOUS })
          : null,
        account: opts.web?.account ?? null,
      },
    },
    accounts,
    rc:
      opts.rc && rcPort
        ? {
            client: rcPort,
            productType: 'workspace',
            accountCurrency: 'BOB',
            reportedCurrencyLabel: 'BOB',
            costTable: TEST_RC_COSTS,
            marginPct: 10,
            // USD 15 / USD 25 → Bs 150 / Bs 250 at the stored TEST_FX 10.00 (small fixtures, same rules).
            maxOrderUsdMinor: 15_00,
            maxDayUsdMinor: 25_00,
            ceilingOrderUsdMinor: 900_00,
            ceilingDayUsdMinor: 1900_00,
            lowBalanceMinor: 2 * 12 * (TEST_RC_COSTS['ws-standard'] as number),
            lowBalanceAlertIntervalMs: 12 * 3_600_000,
            fx: {
              fallbackRateMicros: TEST_FX.rateMicros,
              minRateMicros: 3_000_000n,
              maxRateMicros: 20_000_000n,
              staleAfterMs: 72 * 3_600_000,
              maxChangePct: 10,
            },
            limitsCacheMs: 5_000,
            calendar: DEFAULT_BUSINESS_CALENDAR,
            slaBusinessHours: 2,
            financeAlertEmail: TEST_FINANCE_EMAIL,
            whatsappHook: waHook,
            ...Object.fromEntries(
              Object.entries(opts.rc).filter(
                ([k]) =>
                  !['balanceMinor', 'webhook', 'client', 'port', 'seedFx', 'realWhatsAppHook'].includes(k),
              ),
            ),
            webhook: financeWebhook,
          }
        : null,
    ...(invoicing ? { invoicing } : {}),
    ...(wa && opts.phoneCodesTemplate
      ? {
          phoneCodes: new WhatsAppPhoneCodeSender({
            client: wa,
            templateName: opts.phoneCodesTemplate,
            language: 'es',
            templateStatus: waTemplates,
            logger,
          }),
        }
      : {}),
    ...(opts.analyticsSink
      ? {
          analytics: new AnalyticsEmitter(
            opts.analyticsSink,
            opts.pseudonymKey === undefined ? TEST_PSEUDONYM_KEY : opts.pseudonymKey,
            clock,
            logger,
          ),
        }
      : {}),
  };
  const verifier = new KaiaPayWebhookVerifier({
    secret: opts.webhookSecret === undefined ? TEST_WEBHOOK_SECRET : opts.webhookSecret,
  });
  const services = createServices(ctx, verifier, {
    inProgressRetries: 2,
    backoffMs: 1,
    sleep: async () => undefined,
  });
  const executor = new ToolExecutor(services, new RateLimiter(opts.ratePerMinute ?? 10_000, clock));
  if (waTemplates && opts.phoneCodesTemplate && opts.phoneCodesApproved !== false)
    waTemplates.set(opts.phoneCodesTemplate, 'APPROVED', 'AUTHENTICATION');
  // Stored FX rate (memory, or a shared database that has none yet); `rc.seedFx: false` = env fallback only.
  if (opts.rc && opts.rc.seedFx !== false && !(await repos.rc.getFxRate(TEST_FX.pair)))
    await seedTestFxRate(repos, clock.now());
  if (opts.seedKb !== false) {
    const r = await syncKbDirectory(kb, EXAMPLE_KB_DIR, { source: 'examples', publishedBy: 'test' });
    if (r.rejected.length) throw new Error(`example KB rejected: ${JSON.stringify(r.rejected)}`);
  }
  const as = (role: AgentRole, agentId = `agent-${role}`): AgentIdentity => ({ agentId, role });
  let n = 0;
  return {
    clock,
    repos,
    memory,
    provider,
    wholesaler,
    dns,
    wa,
    waTemplates,
    email,
    storage,
    invoicer,
    inbox,
    services,
    executor,
    logLines,
    logger,
    rcClient,
    financeWebhook,
    waHook,
    as,
    call: async (role, tool, args) =>
      executor.execute(as(role), tool, args, `test-${++n}`) as Promise<{
        ok: boolean;
        data?: any;
        error?: any;
      }>,
  };
}

/** Builds a signed Kaia-Pay-format webhook request. */
export function kaiaWebhook(opts: {
  eventId: string;
  type: string;
  data: Record<string, unknown>;
  at: Date;
  t?: number;
  secret?: string;
  signatures?: string[];
  rawBody?: string;
}): WebhookRequest {
  const body =
    opts.rawBody ??
    JSON.stringify({ id: opts.eventId, type: opts.type, apiVersion: '2026-11-10', data: opts.data });
  const t = opts.t ?? Math.floor(opts.at.getTime() / 1000);
  const sigs = opts.signatures ?? [signKaiaPayPayload(opts.secret ?? TEST_WEBHOOK_SECRET, t, body)];
  return {
    rawBody: Buffer.from(body, 'utf8'),
    headers: {
      [SIGNATURE_HEADER]: [`t=${t}`, ...sigs.map((s) => `v1=${s}`)].join(','),
      [EVENT_ID_HEADER]: opts.eventId,
      [EVENT_TYPE_HEADER]: opts.type,
      'content-type': 'application/json',
    },
    receivedAt: opts.at,
  };
}

/** A `post_call_transcription` body as ElevenLabs sends it (transcript included, which we must drop). */
export function elPostCall(o: {
  conversationId: string;
  startedAt: Date;
  durationSecs: number;
  mode?: 'voice' | 'chat' | null;
  sid?: string | null;
  summary?: string;
  agentId?: string;
  handoffToken?: string;
  type?: string;
}) {
  return {
    type: o.type ?? 'post_call_transcription',
    event_timestamp: Math.floor(o.startedAt.getTime() / 1000) + o.durationSecs,
    data: {
      agent_id: o.agentId ?? TEST_EL_AGENT_ID,
      conversation_id: o.conversationId,
      status: 'done',
      transcript: [
        { role: 'agent', message: 'Hola, ¿en qué te ayudo?', time_in_call_secs: 0 },
        {
          role: 'user',
          message: 'TRANSCRIPT-SECRET-LINE mi correo es cliente@example.com',
          time_in_call_secs: 3,
        },
      ],
      metadata: {
        start_time_unix_secs: Math.floor(o.startedAt.getTime() / 1000),
        call_duration_secs: o.durationSecs,
      },
      analysis: {
        call_successful: 'success',
        transcript_summary: o.summary ?? 'El cliente consultó por el plan de correo y pidió una cotización.',
      },
      conversation_initiation_client_data: {
        dynamic_variables: {
          ...(o.mode === null ? {} : { ot_mode: o.mode ?? 'voice' }),
          ...(o.sid === null ? {} : { ot_sid: o.sid ?? 'sid_fixture_browser_0001' }),
          ...(o.handoffToken ? { handoff_token: o.handoffToken } : {}),
          system__conversation_id: o.conversationId,
        },
      },
    },
  };
}

/** Raw body + ElevenLabs-Signature header for a payload. */
export function signedEl(
  payload: unknown,
  opts: { at: Date; secret?: string; t?: number; rawBody?: string },
) {
  const raw = opts.rawBody ?? JSON.stringify(payload);
  const t = opts.t ?? Math.floor(opts.at.getTime() / 1000);
  return {
    rawBody: Buffer.from(raw, 'utf8'),
    signature: `t=${t},v0=${signElevenLabsPayload(opts.secret ?? TEST_EL_SECRET, t, raw)}`,
  };
}

/** Creates a lead and an accepted, charged workspace order (happy path up to charge_issued). */
export async function quoteAndCharge(
  h: Harness,
  o: {
    quantity?: number;
    productType?: string;
    sku?: string;
    facts?: Record<string, unknown>;
    /** Lead identity (default: a fictitious WhatsApp number). */
    lead?: { channel: 'whatsapp' | 'email'; handle: string };
    termMonths?: number;
    operation?: 'new' | 'renewal';
    /** set_billing_details arguments before issue_charge (default: a fictitious NIT buyer). */
    billing?: Record<string, unknown> | null;
    /** set_contact_details arguments before issue_charge (default: see confirmContact); null = skip. */
    contact?: Record<string, unknown> | null;
    /** Runs right before issue_charge (e.g. apply_discount_code, the step the agent asks there). */
    beforeCharge?: (ids: { leadId: string; orderId: string; quoteId: string }) => Promise<void>;
    /**
     * The discount-code question before issue_charge: 'decline' (default) records the customer's «no» with
     * decline_discount_code unless beforeCharge already settled it; 'skip' leaves it pending (the gate refuses).
     */
    discountStep?: 'decline' | 'skip';
  } = {},
) {
  const lead = await h.call('sales', 'upsert_lead', {
    channel: o.lead?.channel ?? 'whatsapp',
    handle: o.lead?.handle ?? '+59100000000',
    display_name: 'Cliente Prueba',
  });
  if (!lead.ok) throw new Error(JSON.stringify(lead.error));
  const leadId = lead.data.lead_id as string;
  await h.call('channel_gateway', 'log_interaction', {
    lead_id: leadId,
    channel: 'whatsapp',
    direction: 'inbound',
    summary: 'Hola, quiero cotizar',
  });
  // Contact verification before the quote: the e-mail the contact step will record (see confirmContact).
  const contactEmail =
    typeof o.contact?.contact_email === 'string'
      ? o.contact.contact_email
      : defaultContactEmail(o.lead?.channel ?? 'whatsapp', o.lead?.handle ?? '+59100000000', o.facts?.domain);
  await verifyContactEmail(h, leadId, contactEmail);
  const quote = await h.call('sales', 'create_quote', {
    lead_id: leadId,
    product_type: o.productType ?? 'workspace',
    sku: o.sku ?? 'ws-starter',
    quantity: o.quantity ?? 2,
    term_months: o.productType && o.productType !== 'workspace' ? undefined : (o.termMonths ?? 12),
    ...(o.operation ? { operation: o.operation } : {}),
    facts: o.facts ?? { domain: 'example-customer.test' },
  });
  if (!quote.ok) throw new Error(JSON.stringify(quote.error));
  const orderId = quote.data.order_id as string;
  const quoteId = quote.data.quote.quote_id as string;
  const acc = await h.call('sales', 'accept_quote_terms', {
    order_id: orderId,
    quote_id: quoteId,
    accepted_policies: quote.data.quote.policies_to_disclose,
  });
  if (!acc.ok) throw new Error(JSON.stringify(acc.error));
  if (o.billing !== null) {
    const invoiceEmail = (o.billing ?? { invoice_email: 'cliente@example.com' }).invoice_email;
    if (typeof invoiceEmail === 'string') await verifyContactEmail(h, leadId, invoiceEmail);
    const b = await h.call('sales', 'set_billing_details', {
      order_id: orderId,
      ...(o.billing ?? {
        document_type: 'NIT',
        document_number: '1000000010',
        legal_name: 'Empresa Cliente Ficticia S.R.L.',
        invoice_email: 'cliente@example.com',
      }),
    });
    if (!b.ok) throw new Error(JSON.stringify(b.error));
  }
  if (o.contact !== null) await confirmContact(h, orderId, o.contact);
  if (o.beforeCharge) await o.beforeCharge({ leadId, orderId, quoteId });
  if ((o.discountStep ?? 'decline') === 'decline') await settleDiscountStep(h, quoteId);
  const charge = await h.call('sales', 'issue_charge', { quote_id: quoteId });
  return { leadId, orderId, quoteId, quote, charge };
}

/**
 * The discount-code question before an agent's issue_charge (owner request, 17 Dec 2026): the customer answered «no»
 * (decline_discount_code). A quote that already carries a code is left as it is. Throws if the call fails.
 */
export async function settleDiscountStep(h: Harness, quoteId: string, role: AgentRole = 'sales') {
  const r = await h.call(role, 'decline_discount_code', { quote_id: quoteId });
  if (!r.ok) throw new Error(`decline_discount_code failed: ${JSON.stringify(r.error)}`);
  return r.data;
}

/** Fictitious contact e-mail used by confirmContact for leads without an e-mail handle. */
export const TEST_CONTACT_EMAIL = 'contacto.cliente@example.com';

/** The contact e-mail confirmContact uses by default: the lead's e-mail handle (not on the new domain), else the fixture. */
function defaultContactEmail(channel: string, handle: string | null, domain: unknown): string {
  const d = typeof domain === 'string' ? domain : 'example-customer.test';
  return channel === 'email' && handle && !emailOnDomain(handle, d) ? handle : TEST_CONTACT_EMAIL;
}

type CallResult = { ok: boolean; data?: any; error?: any };
let verifySeq = 0;

/** One tool call in a given conversation (X-Correlation-Id `cid`; null = the agent identity, as `h.call`). */
export function callIn(h: Harness, role: AgentRole, cid: string | null, agentId?: string) {
  return (tool: string, args: unknown) =>
    h.executor.execute(
      h.as(role, agentId),
      tool,
      args,
      `test-verify-${++verifySeq}`,
      cid,
    ) as Promise<CallResult>;
}

/** The 6 digits of the latest contact-verification e-mail sent to `to` (the code only travels by e-mail). */
export function lastContactCode(h: Harness, to: string): string {
  const m = [...h.email.sent].reverse().find((x) => x.tag === 'contact_verification' && x.to === to);
  const code = m ? /\b(\d{6})\b/.exec(m.text)?.[1] : undefined;
  if (!code) throw new Error('no contact verification e-mail');
  return code;
}

/** The 6 digits of the latest WhatsApp authentication code sent to `to` (E.164 or digits). */
export function lastPhoneCode(h: Harness, to: string): string {
  const digits = to.replace(/\D/g, '');
  const m = [...(h.wa?.sent ?? [])]
    .reverse()
    .find((x) => x.type === 'authentication' && x.to.replace(/\D/g, '') === digits);
  if (!m || m.type !== 'authentication') throw new Error('no WhatsApp contact code');
  return m.auth.code;
}

/**
 * Contact verification as the customer does it: send_contact_code, read the code from the e-mail, verify_contact_code
 * in the same conversation. Idempotent (an already verified e-mail sends nothing).
 */
export async function verifyContactEmail(
  h: Harness,
  leadId: string,
  email: string,
  role: AgentRole = 'sales',
  cid: string | null = null,
  agentId?: string,
) {
  const chat = callIn(h, role, cid, agentId);
  const sent = await chat('send_contact_code', { lead_id: leadId, channel: 'email', email });
  if (!sent.ok) throw new Error(JSON.stringify(sent.error));
  if (sent.data.status === 'already_verified') return sent;
  const v = await chat('verify_contact_code', {
    lead_id: leadId,
    code: lastContactCode(h, email.trim().toLowerCase()),
  });
  if (!v.ok) throw new Error(JSON.stringify(v.error));
  return v;
}

/**
 * Before a create_quote in a test: verifies, in the conversation, the e-mail confirmContact will use by default for this
 * lead (its e-mail handle unless on `domain`, else TEST_CONTACT_EMAIL).
 */
export async function verifyLeadContact(
  h: Harness,
  leadId: string,
  role: AgentRole = 'sales',
  o: { cid?: string | null; domain?: string; agentId?: string } = {},
) {
  const lead = await h.repos.leads.get(leadId);
  const email = defaultContactEmail(
    lead?.contactChannel ?? 'web_chat',
    lead?.contactHandle ?? null,
    o.domain,
  );
  return verifyContactEmail(h, leadId, email, role, o.cid ?? null, o.agentId);
}

/** Same for a typed mobile (WhatsApp authentication code; the harness needs `phoneCodesTemplate`). */
export async function verifyContactPhone(
  h: Harness,
  leadId: string,
  phone: string,
  role: AgentRole = 'web_attention',
  cid: string | null = null,
) {
  const chat = callIn(h, role, cid);
  const sent = await chat('send_contact_code', { lead_id: leadId, channel: 'phone', phone });
  if (!sent.ok) throw new Error(JSON.stringify(sent.error));
  if (sent.data.status !== 'code_sent') return sent;
  const digits = phone.replace(/\D/g, '');
  const e164 = /^[67]\d{7}$/.test(digits) ? `+591${digits}` : `+${digits}`;
  const v = await chat('verify_contact_code', {
    lead_id: leadId,
    code: lastPhoneCode(h, e164),
    channel: 'phone',
  });
  if (!v.ok) throw new Error(JSON.stringify(v.error));
  return v;
}

/**
 * The contact step before issue_charge (set_contact_details, customer_confirmed): a WhatsApp lead confirms its
 * WhatsApp number and gives TEST_CONTACT_EMAIL (OT_WA_REQUIRE_CONTACT_EMAIL, default true); any other lead gives
 * an e-mail (its own e-mail handle, else TEST_CONTACT_EMAIL).
 */
export async function confirmContact(
  h: Harness,
  orderId: string,
  args?: Record<string, unknown>,
  role: AgentRole = 'sales',
) {
  let a = args;
  if (!a) {
    const order = await h.repos.orders.get(orderId);
    const lead = order ? await h.repos.leads.get(order.leadId) : null;
    const domain = typeof order?.facts.domain === 'string' ? order.facts.domain : null;
    const handle = lead?.contactChannel === 'email' ? lead.contactHandle : null;
    a =
      lead?.contactChannel === 'whatsapp' && lead.contactHandle
        ? { use_whatsapp_number: true, contact_email: TEST_CONTACT_EMAIL }
        : {
            contact_email: handle && !(domain && emailOnDomain(handle, domain)) ? handle : TEST_CONTACT_EMAIL,
          };
  }
  // Every e-mail is verified by a one-time code in the conversation before it is recorded (no-op when it already is).
  const order = await h.repos.orders.get(orderId);
  if (order && typeof a.contact_email === 'string')
    await verifyContactEmail(h, order.leadId, a.contact_email, role);
  // A typed mobile too (WhatsApp authentication code; needs `phoneCodesTemplate`).
  if (order && typeof a.contact_phone === 'string')
    await verifyContactPhone(h, order.leadId, a.contact_phone, role);
  const r = await h.call(role, 'set_contact_details', { order_id: orderId, ...a, customer_confirmed: true });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r;
}

/** Data block of a `charge.paid` event matching the stored charge. */
export async function paidData(h: Harness, quoteId: string, overrides: Record<string, unknown> = {}) {
  const c = await h.repos.charges.getByQuote(quoteId);
  if (!c) throw new Error('no charge');
  return {
    chargeId: c.providerChargeId,
    reference: c.providerReference,
    externalReference: quoteId,
    status: 'paid',
    amount: c.amountMinor / 100,
    amountCents: c.amountMinor,
    currency: c.currency,
    paidAt: h.clock.now().toISOString(),
    late: false,
    payer: { providerTxId: 'ptx_fixture_1', maskedName: 'J*** P***' },
    ...overrides,
  };
}

// ---------------------------------------------------------------- WhatsApp (Meta sample payload shapes)

let waSeq = 0;
/** A fictitious wamid (real ones are opaque base64-ish strings). */
export const fakeWamid = () => `wamid.TESTFIXTURE${String(++waSeq).padStart(8, '0')}`;

function envelope(value: Record<string, unknown>, phoneNumberId = TEST_WA_PHONE_NUMBER_ID) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '100000000000009',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550009999', phone_number_id: phoneNumberId },
              ...value,
            },
          },
        ],
      },
    ],
  };
}

/** Inbound message webhook as sent by Meta (text, audio, image …). */
export function waInbound(o: {
  at: Date;
  type?: string;
  text?: string;
  wamid?: string;
  from?: string;
  phoneNumberId?: string;
}) {
  const type = o.type ?? 'text';
  const from = o.from ?? TEST_WA_CUSTOMER;
  const content: Record<string, unknown> =
    type === 'text'
      ? { text: { body: o.text ?? 'Hola, quiero información' } }
      : type === 'audio'
        ? {
            audio: {
              mime_type: 'audio/ogg; codecs=opus',
              sha256: 'fixture',
              id: '900000000000001',
              voice: true,
            },
          }
        : type === 'image'
          ? {
              image: {
                caption: o.text ?? 'comprobante',
                mime_type: 'image/jpeg',
                sha256: 'fixture',
                id: '900000000000002',
              },
            }
          : { [type]: {} };
  return envelope(
    {
      contacts: [{ profile: { name: 'Cliente Ficticio' }, wa_id: from }],
      messages: [
        {
          from,
          id: o.wamid ?? fakeWamid(),
          timestamp: String(Math.floor(o.at.getTime() / 1000)),
          type,
          ...content,
        },
      ],
    },
    o.phoneNumberId,
  );
}

/** Status webhook (sent, delivered, read, failed) for an outbound wamid. */
export function waStatus(o: {
  wamid: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  at: Date;
  errorCode?: number;
  category?: string;
}) {
  return envelope({
    statuses: [
      {
        id: o.wamid,
        status: o.status,
        timestamp: String(Math.floor(o.at.getTime() / 1000)),
        recipient_id: TEST_WA_CUSTOMER,
        ...(o.status === 'failed'
          ? {
              errors: [
                {
                  code: o.errorCode ?? 131026,
                  title: 'Message undeliverable',
                  error_data: { details: 'Message Undeliverable.' },
                },
              ],
            }
          : {
              conversation: { id: 'CONVERSATION_ID_FIXTURE', origin: { type: o.category ?? 'service' } },
              pricing: {
                billable: (o.category ?? 'service') !== 'service',
                pricing_model: 'PMP',
                category: o.category ?? 'service',
              },
            }),
      },
    ],
  });
}

/** Raw body + headers as the HTTP layer receives them, signed with the test app secret. */
export function signedWa(payload: unknown, secret = TEST_WA_APP_SECRET) {
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  return { rawBody, signature: signWhatsAppPayload(secret, rawBody) };
}

/** Ingests a signed payload and drains the async worker. */
export async function deliverWa(h: Harness, payload: unknown) {
  const gw = h.services.whatsapp?.gateway;
  if (!gw) throw new Error('harness created without whatsapp');
  const r = await gw.ingest({ ...signedWa(payload), receivedAt: h.clock.now() });
  await gw.processPending();
  return r;
}

/** Delivers a verified `charge.paid` for the quote and drains the payment worker. */
let payEventSeq = 0;
export async function payQuote(h: Harness, quoteId: string, overrides: Record<string, unknown> = {}) {
  await h.services.paymentEvents.ingest(
    kaiaWebhook({
      eventId: `evt_acc_fixture_${++payEventSeq}_${Date.now()}`,
      type: 'charge.paid',
      data: await paidData(h, quoteId, overrides),
      at: h.clock.now(),
    }),
  );
  await h.services.paymentEvents.processPending();
}

/** A paying customer: lead → quote → terms → QR → verified payment (→ customer + subscription). */
export async function paidCustomer(
  h: Harness,
  o: {
    handle?: string;
    channel?: 'whatsapp' | 'email';
    domain?: string;
    quantity?: number;
    termMonths?: number;
    /** Forwarded to quoteAndCharge; pass `null` to skip (backfill tests). */
    billing?: Record<string, unknown> | null;
  } = {},
) {
  const r = await quoteAndCharge(h, {
    lead: { channel: o.channel ?? 'email', handle: o.handle ?? 'cliente@example.com' },
    facts: { domain: o.domain ?? 'example-customer.test' },
    quantity: o.quantity ?? 2,
    termMonths: o.termMonths ?? 12,
    ...(o.billing !== undefined ? { billing: o.billing } : {}),
  });
  if (!r.charge.ok) throw new Error(JSON.stringify(r.charge.error));
  await payQuote(h, r.quoteId);
  const customer = await h.repos.customers.getByLead(r.leadId);
  if (!customer) throw new Error('customer not created');
  const subs = await h.repos.subscriptions.listForCustomer(customer.id);
  return { ...r, customer, subscription: subs[0] ?? null };
}

/**
 * Erasure of a customer waits until every subscription is cancelled at the vendor (owner decision,
 * 6 Dec 2026). Tests about what erasure deletes record that cancellation first, as the board would.
 */
export async function cancelSubscriptionsOfLead(h: Harness, leadId: string) {
  const customer = await h.repos.customers.getByLead(leadId);
  if (!customer) return;
  for (const s of await h.repos.subscriptions.listForCustomer(customer.id))
    if (s.status !== 'cancelled') await h.services.accounts.cancelSubscription(s.id, 'board:test');
}

/**
 * Tax-invoice trail of a quote's charge: invoice jobs (invoicing on) and open human `invoice_due` tasks
 * (invoicing off). Exactly one of the two per paid charge, none for "sin factura".
 */
export async function invoiceTrail(h: Harness, quoteId: string) {
  const charge = await h.repos.charges.getByQuote(quoteId);
  if (!charge) return { jobs: 0, tasks: 0 };
  const jobs = await h.repos.invoiceJobs.listForCharge(charge.id);
  const tasks = (await h.repos.boardTasks.listOpen()).filter(
    (t) => t.kind === 'invoice_due' && t.reason === HUMAN_INVOICE_TASK_REASON && t.orderId === charge.orderId,
  );
  return { jobs: jobs.length, tasks: tasks.length };
}

/** Stores TEST_FX with its audit row, as an operator's `rc:fx set` would (tests only). */
export async function seedTestFxRate(repos: Repos, at: Date): Promise<void> {
  await repos.rc.insertAdminAudit({
    id: TEST_FX.auditId,
    requestId: TEST_FX.requestId,
    kind: 'fx_rate',
    oldValue: null,
    newValue: {
      pair: TEST_FX.pair,
      rate: TEST_FX.rate,
      source: 'test fixture',
      source_url: TEST_FX.sourceUrl,
      rate_date: TEST_FX.rateDate,
    },
    forced: false,
    effectiveUntil: null,
    requestedBy: 'seed',
    reason: 'test fixture rate',
    actor: 'migration',
    requestHash: null,
    createdAt: at,
  });
  await repos.rc.upsertFxRate({
    pair: TEST_FX.pair,
    rateMicros: TEST_FX.rateMicros,
    sourceUrl: TEST_FX.sourceUrl,
    rateDate: TEST_FX.rateDate,
    updatedAt: at,
    auditId: TEST_FX.auditId,
  });
}
