import type { Clock, IdGenerator } from '../domain/clock.js';
import type { BoardTask, BoardTaskKind } from '../domain/model.js';
import { DEFAULT_VOICE_LIMITS, type VoiceLimits } from '../domain/web-agent.js';
import type { PriceTable } from '../domain/pricing/price-table.js';
import type { ProductRegistry } from '../domain/products/registry.js';
import type { Logger } from '../observability/logger.js';
import type { DocumentStorage, EmailSender, GoogleOidcClient } from '../ports/accounts.js';
import type { BusinessSchedule } from '../domain/business-hours.js';
import { DEFAULT_ADD_USERS_PRODUCT_CODE, defaultProductCodes } from '../domain/invoice-request.js';
import type { IssuerConfig } from '../domain/invoicing.js';
import type { EmailWebhookVerifier, InboundEmailSource, InvoicingProvider } from '../ports/invoicing.js';
import type { DnsResolver } from '../ports/misc.js';
import type { PaymentProvider } from '../ports/payments.js';
import type {
  FinanceWebhookSender,
  LicenseActiveWhatsAppHook,
  ResellerProviderClient,
} from '../ports/reseller-provider.js';
import type { BusinessCalendar } from '../domain/business-calendar.js';
import type { RcCostTable } from '../domain/rc-balance.js';
import type { Repos, TransactionRunner } from '../ports/repositories.js';
import type { ElevenLabsAccount, PostCallWebhookVerifier } from '../ports/web-agent.js';
import { NOT_CONFIGURED_PHONE_CODES, type PhoneCodeSender } from '../ports/contact-verification.js';
import { type AnalyticsEmitter, disabledAnalytics } from './analytics.js';
import type { KbService } from './kb-service.js';
import type { WhatsAppChannel } from './whatsapp-outbound.js';

export interface BusinessRules {
  quoteValidityHours: number;
  caps: { maxQuantity: number; maxAmountMinor: number };
  replyWindowHours: number;
  providerLimitsCacheSeconds: number;
  retentionDays: number;
  defaultLocale: string;
  /**
   * OT_WA_REQUIRE_CONTACT_EMAIL (default true): a WhatsApp purchase also needs a confirmed contact e-mail before
   * the QR (the payment/licence confirmation goes by e-mail while the licence-active WhatsApp template is not
   * approved). Absent = true.
   */
  waRequireContactEmail?: boolean;
}

/** OT_WA_REQUIRE_CONTACT_EMAIL, default true. */
export function waRequireContactEmail(ctx: Pick<AppContext, 'rules'>): boolean {
  return ctx.rules.waRequireContactEmail ?? true;
}

/** Web agent (ElevenLabs chat + voice), WhatsApp → web handoff and voice limits. */
export interface WebAgentSettings {
  /** https origin of the public website, no trailing slash; handoff URLs are `${base}/?h=<token>`. */
  publicWebBaseUrl: string;
  handoffTtlHours: number;
  /** Failed `resume_handoff` attempts allowed per agent and minute (token-guessing brake). */
  resumeFailuresPerMinute: number;
  voice: VoiceLimits;
  /** HMAC key for subject keys of the opaque browser id; null → no subject keys (limits per subject off). */
  subjectKey: string | null;
  elevenlabs: {
    enabled: boolean;
    /** Allow-listed ElevenLabs agent ids; events of other agents are ignored. */
    agentIds: readonly string[];
    verifier: PostCallWebhookVerifier | null;
    /** Optional read-only account port (credits alarm); null = status unknown. */
    account: ElevenLabsAccount | null;
  };
}

export const DEFAULT_WEB_SETTINGS: WebAgentSettings = {
  publicWebBaseUrl: 'https://www.example.com',
  handoffTtlHours: 24,
  resumeFailuresPerMinute: 10,
  voice: DEFAULT_VOICE_LIMITS,
  subjectKey: null,
  elevenlabs: { enabled: false, agentIds: [], verifier: null, account: null },
};

/** Customer accounts: "Mi cuenta" portal, passwordless auth and renewal reminders. */
export interface AccountSettings {
  /** Routes under /cuenta exist only when true. */
  portalEnabled: boolean;
  /** https origin that serves /cuenta (Origin checks, links in reminders), no trailing slash. */
  portalOrigin: string;
  /** AUTH_CODE_PEPPER: HMAC key for OTP codes, e-mail/IP pseudonyms, CSRF and OIDC state cookies. */
  pepper: string | null;
  otp: {
    /** AUTH_OTP_DIRECT_SEND: the single documented exception to "outbound needs approval". false = login off. */
    directSend: boolean;
    ttlMinutes: number;
    maxAttempts: number;
    perEmail15m: number;
    perEmailDay: number;
    perIp15m: number;
    perIpDay: number;
  };
  session: { absoluteHours: number; idleMinutes: number };
  google: { enabled: boolean; client: GoogleOidcClient | null; redirectUrl: string | null };
  /** Customer-scoped web-agent links: validity, and how long a redeemed link binds the conversation. */
  handoffTtlMinutes: number;
  agentBindingHours: number;
  reminders: {
    /** RENEWAL_REMINDERS_REQUIRE_APPROVAL (default true): every reminder waits for board approval. */
    requireApproval: boolean;
    /** Approved WhatsApp utility template name for the 1-day reminder; null = WhatsApp skipped. */
    whatsappTemplate: string | null;
  };
  email: EmailSender;
  storage: DocumentStorage;
  /** Client IP from the last X-Forwarded-For entry (set by our trusted proxy). */
  trustProxy: boolean;
  /** Minimum response time of "send me a code" (hides whether the e-mail has an account). */
  otpMinResponseMs: number;
  /**
   * Send limits of contact verification codes (send_contact_code). Absent = the portal's: AUTH_OTP_PER_EMAIL_15MIN /
   * _DAY per address and CONTACT_CODES_PER_CONVERSATION_HOUR per conversation (tests override them).
   */
  contactCodes?: { perValue15m: number; perValueDay: number; perConversationHour: number };
}

export const DEFAULT_ACCOUNT_SETTINGS: AccountSettings = {
  portalEnabled: false,
  portalOrigin: 'https://www.example.com',
  pepper: null,
  otp: {
    directSend: true,
    ttlMinutes: 10,
    maxAttempts: 5,
    perEmail15m: 3,
    perEmailDay: 10,
    perIp15m: 10,
    perIpDay: 50,
  },
  session: { absoluteHours: 12, idleMinutes: 30 },
  google: { enabled: false, client: null, redirectUrl: null },
  handoffTtlMinutes: 15,
  agentBindingHours: 2,
  reminders: { requireApproval: true, whatsappTemplate: null },
  // Not configured: sends fail and documents are unavailable (adapters are wired in app.ts).
  email: { configured: false, send: async () => ({ ok: false, reason: 'email_not_configured' }) },
  storage: { configured: false, get: async () => null },
  trustProxy: false,
  otpMinResponseMs: 400,
};

/**
 * Wholesaler (reseller provider) balance gate (docs/reseller-provider-balance.md). Present only when
 * OT_RC_ENABLED=true; absent/null keeps the previous behaviour exactly.
 */
export interface RcSettings {
  client: ResellerProviderClient;
  /** Product type whose orders are gated (the product fulfilled by the reseller provider). */
  productType: string;
  /**
   * Reseller provider account currency (OT_RC_ACCOUNT_CURRENCY, default BOB): every provider-side amount
   * (balance, reservations, ledger, cost, required, converted caps, thresholds) is in its minor units.
   */
  accountCurrency: string;
  /**
   * Currency code the reseller provider reports with the balance that is accepted as `accountCurrency`
   * (OT_RC_REPORTED_CURRENCY_LABEL, default = accountCurrency). Any other code fails closed.
   */
  reportedCurrencyLabel: string;
  /** SKU → account-currency minor per seat per month, one number or `{ new, renewal }` (OT_RC_COST_TABLE_JSON). */
  costTable: RcCostTable;
  marginPct: number;
  /** Env DEFAULT caps in USD minor (OT_RC_MAX_ORDER_USD / _DAY_USD), used while no `rc_limits` row exists. */
  maxOrderUsdMinor: number;
  maxDayUsdMinor: number;
  /** Hard ceilings (USD minor) for DB caps: changes above are refused, stored values above are clamped. */
  ceilingOrderUsdMinor: number;
  ceilingDayUsdMinor: number;
  /** OT_RC_LOW_BALANCE in account-currency minor; null = derived (defaultLowBalanceMinor). */
  lowBalanceMinor: number | null;
  /** Minimum time between two throttled alerts of one kind (12 h): low balance, proxy missing, stale FX. */
  lowBalanceAlertIntervalMs: number;
  /** USD → account-currency FX rate (micros). Ignored when the account currency is USD (rate 1). */
  fx: {
    /**
     * OT_RC_FX_USD_BOB_FALLBACK: used until a stored rate exists, and as the first ±10 % reference. Always set
     * when the account currency is not USD; null only with a USD account in production when not configured.
     */
    fallbackRateMicros: bigint | null;
    /** OT_RC_FX_MIN / OT_RC_FX_MAX: absolute bounds, applied even with `force`. */
    minRateMicros: bigint;
    maxRateMicros: bigint;
    /** A stored rate older than this still applies but raises `rc.fx_rate.stale` (72 h). */
    staleAfterMs: number;
    /** Largest change accepted without `force` (10 %). */
    maxChangePct: number;
  };
  /** Cache of the effective caps/FX (≤ 5 s; invalidated by every change in this process). */
  limitsCacheMs: number;
  calendar: BusinessCalendar;
  /** Activation SLA after payment, in business hours (2). */
  slaBusinessHours: number;
  /** OT_FINANCE_ALERT_EMAIL; null → alert e-mails skipped (warn log). */
  financeAlertEmail: string | null;
  /** Signed finance webhook; null → skipped. */
  webhook: FinanceWebhookSender | null;
  /**
   * Override of the WhatsApp licence-active notice (tests). Absent/null: the real hook
   * (`WhatsAppLicenseActiveHook`), itself a no-op while `LICENSE_ACTIVE_WA_TEMPLATE` is unset or not approved.
   */
  whatsappHook?: LicenseActiveWhatsAppHook | null;
  /**
   * Google Workspace admin setup after the reseller provider order (OT_RC_ADMIN_SETUP_ENABLED,
   * docs/workspace-admin-setup.md). Absent/null: off — behaviour exactly as before.
   */
  adminSetup?: WorkspaceAdminSetupSettings | null;
}

export interface WorkspaceAdminSetupSettings {
  /** Public DNS reads of the domain-verification check (TXT, MX). */
  dns: DnsResolver;
  /** Admin-add attempts before the setup is `failed` (5). */
  maxAttempts: number;
  /** First retry delay; doubles per attempt, at most one hour (60 s). */
  backoffBaseMs: number;
  /** Notice e-mail attempts before a human is told (5). */
  noticeMaxAttempts: number;
}

/** Replies of the invoicing provider through Resend Inbound (docs/siat-invoicing.md §5). */
export interface InvoiceInboundSettings {
  /** INVOICE_INBOUND_ENABLED and a webhook secret: the route exists and replies are processed. */
  enabled: boolean;
  source: InboundEmailSource | null;
  verifier: EmailWebhookVerifier | null;
  /** Lowercase From addresses accepted as provider replies (default: INVOICE_PROVIDER_EMAIL). */
  allowedSenders: readonly string[];
  /** INVOICE_INBOUND_REQUIRE_AUTH: DMARC pass, or DKIM pass aligned with the From domain. */
  requireAuth: boolean;
  /** INVOICE_PDF_REQUIRE_CONTENT_MATCH: a PDF whose content check is not `verified` goes to a human. */
  requireContentMatch: boolean;
}

/** Automatic SIAT invoicing through an e-mail provider (docs/siat-invoicing.md). */
export interface InvoicingSettings {
  /** INVOICING_ENABLED and a configured provider: payments create invoice jobs instead of a human task. */
  enabled: boolean;
  provider: InvoicingProvider;
  /** Issuer data (runtime configuration); required when enabled. */
  issuer: IssuerConfig | null;
  /** INVOICE_REQUIRE_BILLING_IDENTITY: issue_charge refuses until NIT/CI + razón social or "sin factura" is recorded. */
  requireBillingIdentity: boolean;
  /** INVOICE_EMAIL_DIRECT_SEND: false = delivery e-mail waits for board approval like other outbound. */
  emailDirectSend: boolean;
  /** `<catalogue type>/<sku>` → provider product code of a one-year licence; `…@1` → of a one-month licence. */
  productCodes: Readonly<Record<string, string>>;
  addUsersProductCode: string;
  /** Domain of our Message-IDs (the domain of INVOICE_PROVIDER_FROM). */
  messageIdDomain: string;
  /** Provider business hours and the SLA (open minutes) for a reply. */
  schedule: BusinessSchedule;
  slaMinutes: number;
  /** Send attempts (transient failures) before a human task. */
  maxAttempts: number;
  /** Worker lease on a claimed job / inbound e-mail. */
  leaseSeconds: number;
  inbound: InvoiceInboundSettings;
  /** Jitter source for backoff (tests pass a constant). */
  random?: () => number;
}

const notConfiguredProvider: InvoicingProvider = {
  name: 'none',
  configured: false,
  submit: async () => ({ status: 'rejected', reasonCode: 'invoicing_not_configured' }),
  requestVoid: async () => ({ status: 'rejected', reasonCode: 'invoicing_not_configured' }),
  health: async () => ({ ok: false, detail: 'not_configured' }),
};

/** mon-fri 08:00-18:00; sat 08:00-16:00 in America/La_Paz (the documented default). */
export const DEFAULT_PROVIDER_SCHEDULE: BusinessSchedule = {
  timeZone: 'America/La_Paz',
  week: [null, [480, 1080], [480, 1080], [480, 1080], [480, 1080], [480, 1080], [480, 960]],
  holidays: new Set(),
};

/** Absent settings (older wiring, most tests): invoicing off, billing identity not required. */
export const DEFAULT_INVOICING_SETTINGS: InvoicingSettings = {
  enabled: false,
  provider: notConfiguredProvider,
  issuer: null,
  requireBillingIdentity: false,
  emailDirectSend: false,
  productCodes: defaultProductCodes(),
  addUsersProductCode: DEFAULT_ADD_USERS_PRODUCT_CODE,
  messageIdDomain: 'localhost',
  schedule: DEFAULT_PROVIDER_SCHEDULE,
  slaMinutes: 120,
  maxAttempts: 8,
  leaseSeconds: 120,
  inbound: {
    enabled: false,
    source: null,
    verifier: null,
    allowedSenders: [],
    requireAuth: true,
    requireContentMatch: false,
  },
};

/** Everything application services need. Built once by the composition root (src/app.ts). */
export interface AppContext {
  repos: Repos;
  tx: TransactionRunner;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  products: ProductRegistry;
  prices: PriceTable;
  payments: PaymentProvider;
  kb: KbService;
  rules: BusinessRules;
  /** WhatsApp Cloud API channel; null/absent when WHATSAPP_ENABLED=false. */
  whatsapp?: WhatsAppChannel | null;
  /** Product analytics (PostHog). Optional: absent = disabled no-op. Emits only after commits. */
  analytics?: AnalyticsEmitter;
  /** Web agent settings; absent = defaults (ElevenLabs webhook disabled). */
  web?: WebAgentSettings;
  /** Customer accounts; absent = defaults (portal disabled, e-mail and storage not configured). */
  accounts?: AccountSettings;
  /** Wholesaler balance gate; absent/null = disabled (OT_RC_ENABLED=false). */
  rc?: RcSettings | null;
  /** SIAT invoicing; absent = defaults (off: invoice_due tasks for humans, as before). */
  invoicing?: InvoicingSettings;
  /**
   * ORDER_LOOKUP_CODE_KEY: HMAC key of find_my_order one-time codes. Absent/null → derived from the account
   * pepper (AUTH_CODE_PEPPER); neither → code recovery disabled.
   */
  orderLookupCodeKey?: string | null;
  /**
   * Delivery of mobile verification codes (WhatsApp authentication template, WHATSAPP_CONTACT_CODE_TEMPLATE).
   * Absent/null = not configured: a mobile typed in the web chat cannot be verified (phone_verification_unavailable).
   */
  phoneCodes?: PhoneCodeSender | null;
}

export function phoneCodesOf(ctx: AppContext): PhoneCodeSender {
  return ctx.phoneCodes ?? NOT_CONFIGURED_PHONE_CODES;
}

/** A typed mobile can be verified: a phone-code adapter is configured and the code pepper exists. */
export function phoneVerificationAvailable(ctx: AppContext): boolean {
  return phoneCodesOf(ctx).configured && !!accountsOf(ctx).pepper;
}

export function invoicingOf(ctx: AppContext): InvoicingSettings {
  return ctx.invoicing ?? DEFAULT_INVOICING_SETTINGS;
}

/** Jobs are created only when invoicing is enabled with a configured provider and issuer data. */
export function invoicingActive(ctx: AppContext): boolean {
  const s = invoicingOf(ctx);
  return s.enabled && s.provider.configured && s.issuer !== null;
}

export function accountsOf(ctx: AppContext): AccountSettings {
  return ctx.accounts ?? DEFAULT_ACCOUNT_SETTINGS;
}

export function webSettingsOf(ctx: AppContext): WebAgentSettings {
  return ctx.web ?? DEFAULT_WEB_SETTINGS;
}

/** The context's analytics emitter, or a disabled one (keeps older wiring/tests valid). */
export function analyticsOf(ctx: AppContext): AnalyticsEmitter {
  return ctx.analytics ?? disabledAnalytics(ctx.clock, ctx.logger);
}

export async function createBoardTask(
  repos: Repos,
  ctx: Pick<AppContext, 'ids' | 'clock'>,
  t: {
    kind: BoardTaskKind;
    reason: string;
    orderId?: string | null;
    leadId?: string | null;
    refs?: Record<string, string>;
    createdBy: string;
  },
): Promise<BoardTask> {
  const task: BoardTask = {
    id: ctx.ids.next('tsk'),
    kind: t.kind,
    reason: t.reason,
    orderId: t.orderId ?? null,
    leadId: t.leadId ?? null,
    refs: t.refs ?? {},
    status: 'open',
    createdBy: t.createdBy,
    createdAt: ctx.clock.now(),
    resolvedAt: null,
    resolvedBy: null,
  };
  await repos.boardTasks.insert(task);
  return task;
}
