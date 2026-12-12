import { z } from 'zod';
import {
  assertTimeZone,
  BusinessHoursError,
  parseBusinessHours,
  parseHolidays,
} from '../domain/business-hours.js';
import { parseEmailAddress } from '../domain/inbound-email.js';
import { defaultProductCodes, PRODUCT_CODE_RE } from '../domain/invoice-request.js';
import type { IssuerConfig } from '../domain/invoicing.js';

/**
 * Boot configuration from environment variables, validated with zod. Invalid or missing settings
 * fail fast at startup. There are no default secrets: every secret must be provided explicitly.
 */
const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

/** Same boolean semantics as the schema, for scripts that read a single variable (e.g. migrate). */
export function parseBoolEnv(v: string | undefined): boolean {
  return v === 'true' || v === '1';
}
const csv = z.string().transform((s) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
);
const int = (def: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(def);
const httpsUrl = z
  .string()
  .url()
  .refine((u) => u.startsWith('https://'), 'must be an https URL');
/** Treats an empty variable (e.g. cleared in a hosting dashboard) as unset. */
const unsetIfEmpty = <T extends z.ZodType>(s: T) => z.preprocess((v) => (v === '' ? undefined : v), s);

/** JSON object from an env var; invalid JSON becomes a validation issue (never echoes the value). */
const jsonEnv = <T extends z.ZodType>(inner: T) =>
  unsetIfEmpty(
    z
      .string()
      .max(8192)
      .transform((v, ctx) => {
        try {
          return JSON.parse(v) as unknown;
        } catch {
          ctx.addIssue({ code: 'custom', message: 'must be valid JSON' });
          return z.NEVER;
        }
      })
      .pipe(inner)
      .optional(),
  );
const skuKey = z.string().regex(/^[a-z0-9-]{2,40}$/, 'SKU keys are lowercase letters, digits and -');
const openingHours = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-4]):[0-5]\d$/, 'must look like HH:MM-HH:MM')
  .refine((v) => {
    const [a, b] = v.split('-').map((x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5)));
    return (b as number) > (a as number) && (b as number) <= 24 * 60;
  }, 'must end after it starts');
/** A positive decimal amount with at most 2 decimals (no exponent), e.g. `100` or `1500.50`. */
const decimal2 = z
  .string()
  .trim()
  .regex(/^\d{1,9}(\.\d{1,2})?$/, 'must be a decimal amount with at most 2 decimals');
/** Optional USD amount (no default: see NON_PRODUCTION_DEFAULTS). */
const usdAmount = unsetIfEmpty(decimal2.optional())
  .transform((v) => (v === undefined ? undefined : Number(v)))
  .refine((v) => v === undefined || v > 0, 'must be greater than 0');
/** A positive FX rate with at most 6 decimals, e.g. `10.00`; kept as the exact string. */
const rate6Optional = unsetIfEmpty(
  z
    .string()
    .trim()
    .regex(/^\d{1,6}(\.\d{1,6})?$/, 'must be a decimal rate with at most 6 decimals')
    .optional(),
).refine((v) => v === undefined || Number(v) > 0, 'must be greater than 0');
const rate6 = (def: string) => rate6Optional.transform((v) => v ?? def);
/**
 * Cost table entry: account-currency minor units per seat-month, one number or new/renewal prices, the
 * latter optionally with `monthly` (per seat, 1-month tenure).
 */
const costMinor = z.number().int().min(0).max(100_000_000);
const costEntry = z.union([
  costMinor,
  z.strictObject({ new: costMinor, renewal: costMinor, monthly: costMinor.optional() }),
]);

/** PostHog is used only with key + host + pseudonym key; otherwise analytics is a no-op. */
export function analyticsMode(c: Config): 'posthog' | 'disabled' | 'disabled_missing_pseudonym_key' {
  if (!c.POSTHOG_API_KEY || !c.POSTHOG_HOST) return 'disabled';
  return c.ANALYTICS_PSEUDONYM_KEY ? 'posthog' : 'disabled_missing_pseudonym_key';
}

/** The payment alert webhook is used only with URL + token; one without the other is a warned no-op. */
export function paymentAlertMode(c: Config): 'enabled' | 'disabled' | 'disabled_incomplete' {
  if (c.OT_PAYMENT_ALERT_WEBHOOK_URL && c.OT_PAYMENT_ALERT_WEBHOOK_TOKEN) return 'enabled';
  return c.OT_PAYMENT_ALERT_WEBHOOK_URL || c.OT_PAYMENT_ALERT_WEBHOOK_TOKEN
    ? 'disabled_incomplete'
    : 'disabled';
}

/**
 * Payment alerts are flagged `test` with the fake payment provider or the payment gateway provider's sandbox
 * (a `pbk_test_` key or a `sandbox.` base URL host).
 */
export function paymentAlertIsTest(c: Config): boolean {
  if (c.PAYMENT_PROVIDER === 'fake') return true;
  if (c.KAIA_PAY_API_KEY?.startsWith('pbk_test_')) return true;
  try {
    return !!c.KAIA_PAY_BASE_URL && new URL(c.KAIA_PAY_BASE_URL).hostname.startsWith('sandbox.');
  } catch {
    return false;
  }
}

/** Issuer data for SIAT invoices: runtime configuration only (never committed, never logged). */
const issuerConfigSchema = z.strictObject({
  nit: z.string().regex(/^\d{5,20}$/),
  legalName: z.string().min(1).max(200),
  tradeName: z.string().min(1).max(80).nullable().default(null),
});

/**
 * Parses INVOICE_ISSUER_CONFIG_JSON. Errors name the fields only: values (NIT, legal name …) and JSON
 * parser messages (which can quote the input) are never echoed.
 */
export function issuerConfigFromJson(
  raw: string,
): { ok: true; value: IssuerConfig } | { ok: false; issues: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, issues: ['not valid JSON'] };
  }
  const r = issuerConfigSchema.safeParse(json);
  if (!r.success)
    return {
      ok: false,
      issues: r.error.issues.map((i) => `${i.path.join('.') || '(root)'} is invalid or missing`),
    };
  return { ok: true, value: r.data };
}

/**
 * INVOICE_PRODUCT_CODES_JSON: `{ "<type>/<sku>": "<PROVIDER-CODE>" }` (12-month code) and
 * `{ "<type>/<sku>@1": "<PROVIDER-CODE>" }` (1-month code), merged over the defaults. Errors name keys only.
 */
export function productCodesFromJson(
  raw: string | undefined,
): { ok: true; value: Record<string, string> } | { ok: false; issues: string[] } {
  if (!raw) return { ok: true, value: defaultProductCodes() };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, issues: ['not valid JSON'] };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json))
    return { ok: false, issues: ['must be a JSON object'] };
  const issues: string[] = [];
  const value: Record<string, string> = defaultProductCodes();
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
    if (!/^[a-z0-9-]{2,40}\/[a-z0-9-]{2,40}(@1)?$/.test(k))
      issues.push('a key is not "<productType>/<sku>" (12 months) or "<productType>/<sku>@1" (1 month)');
    else if (typeof v !== 'string' || !PRODUCT_CODE_RE.test(v))
      issues.push(`${k} has an invalid product code`);
    else value[k] = v;
  }
  return issues.length ? { ok: false, issues } : { ok: true, value };
}

/** Validates the provider schedule variables; messages never echo values beyond the offending token. */
export function providerScheduleIssues(c: {
  INVOICE_PROVIDER_BUSINESS_HOURS: string;
  INVOICE_PROVIDER_TIMEZONE: string;
  INVOICE_PROVIDER_HOLIDAYS?: string | undefined;
}): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const check = (key: string, f: () => unknown) => {
    try {
      f();
    } catch (e) {
      out.push([key, e instanceof BusinessHoursError ? e.message : 'invalid']);
    }
  };
  check('INVOICE_PROVIDER_BUSINESS_HOURS', () => parseBusinessHours(c.INVOICE_PROVIDER_BUSINESS_HOURS));
  check('INVOICE_PROVIDER_TIMEZONE', () => assertTimeZone(c.INVOICE_PROVIDER_TIMEZONE));
  check('INVOICE_PROVIDER_HOLIDAYS', () => parseHolidays(c.INVOICE_PROVIDER_HOLIDAYS));
  return out;
}

/** `Name <address>` or a bare address. */
const mailbox = z
  .string()
  .max(300)
  .refine((v) => parseEmailAddress(v) !== null, 'must be an e-mail address (optionally "Name <address>")');

/**
 * Fictitious defaults for development and tests (example hosts, made-up figures). Production has NO default
 * for these: each one is required there when the feature that uses it is enabled (see the production check
 * in the schema), so real hosts and business figures live only in the deployment's environment.
 */
export const NON_PRODUCTION_DEFAULTS = {
  ANALYTICS_RELAY_ORIGINS: ['https://example.com', 'https://www.example.com'],
  PUBLIC_WEB_BASE_URL: 'https://www.example.com',
  WEB_ALLOWED_ORIGINS: ['https://www.example.com', 'https://example.com'],
  WEB_ALLOWED_ORIGIN_PATTERN: '^https://[a-z0-9-]+\\.example\\.pages\\.dev$',
  VOICE_MONTHLY_CAP_MINUTES: 120,
  OT_RC_BALANCE_MARGIN_PCT: 10,
  OT_RC_MAX_ORDER_USD: 100,
  OT_RC_MAX_DAY_USD: 400,
  OT_RC_LIMITS_CEILING_ORDER_USD: 900,
  OT_RC_LIMITS_CEILING_DAY_USD: 1900,
  OT_RC_LOW_BALANCE: '1500',
  OT_RC_FX_USD_BOB_FALLBACK: '10.00',
} as const;
type NonProductionDefaulted = keyof typeof NON_PRODUCTION_DEFAULTS;

/** Fills the unset NON_PRODUCTION_DEFAULTS keys (production has already failed if a required one is unset). */
function withNonProductionDefaults<
  T extends { NODE_ENV: string; OT_RC_ACCOUNT_CURRENCY: string } & {
    [K in NonProductionDefaulted]?: unknown;
  },
>(c: T) {
  const d = NON_PRODUCTION_DEFAULTS;
  return {
    ...c,
    ANALYTICS_RELAY_ORIGINS: (c.ANALYTICS_RELAY_ORIGINS as string[] | undefined) ?? [
      ...d.ANALYTICS_RELAY_ORIGINS,
    ],
    PUBLIC_WEB_BASE_URL: (c.PUBLIC_WEB_BASE_URL as string | undefined) ?? d.PUBLIC_WEB_BASE_URL,
    WEB_ALLOWED_ORIGINS: (c.WEB_ALLOWED_ORIGINS as string[] | undefined) ?? [...d.WEB_ALLOWED_ORIGINS],
    WEB_ALLOWED_ORIGIN_PATTERN:
      (c.WEB_ALLOWED_ORIGIN_PATTERN as string | undefined) ?? d.WEB_ALLOWED_ORIGIN_PATTERN,
    VOICE_MONTHLY_CAP_MINUTES:
      (c.VOICE_MONTHLY_CAP_MINUTES as number | undefined) ?? d.VOICE_MONTHLY_CAP_MINUTES,
    OT_RC_BALANCE_MARGIN_PCT:
      (c.OT_RC_BALANCE_MARGIN_PCT as number | undefined) ?? d.OT_RC_BALANCE_MARGIN_PCT,
    OT_RC_MAX_ORDER_USD: (c.OT_RC_MAX_ORDER_USD as number | undefined) ?? d.OT_RC_MAX_ORDER_USD,
    OT_RC_MAX_DAY_USD: (c.OT_RC_MAX_DAY_USD as number | undefined) ?? d.OT_RC_MAX_DAY_USD,
    OT_RC_LIMITS_CEILING_ORDER_USD:
      (c.OT_RC_LIMITS_CEILING_ORDER_USD as number | undefined) ?? d.OT_RC_LIMITS_CEILING_ORDER_USD,
    OT_RC_LIMITS_CEILING_DAY_USD:
      (c.OT_RC_LIMITS_CEILING_DAY_USD as number | undefined) ?? d.OT_RC_LIMITS_CEILING_DAY_USD,
    OT_RC_LOW_BALANCE: (c.OT_RC_LOW_BALANCE as string | undefined) ?? d.OT_RC_LOW_BALANCE,
    // Production with a USD account does not require it: left unset there (never the fictitious figure),
    // so a BOB quote converted for the fallback cost uses only a rate the operator set.
    OT_RC_FX_USD_BOB_FALLBACK:
      (c.OT_RC_FX_USD_BOB_FALLBACK as string | undefined) ??
      (c.NODE_ENV === 'production' && c.OT_RC_ACCOUNT_CURRENCY === 'USD'
        ? undefined
        : d.OT_RC_FX_USD_BOB_FALLBACK),
  };
}

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: int(8080, 1, 65535),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

    STORAGE: z.enum(['memory', 'postgres']).default('memory'),
    DATABASE_URL: z.string().url().optional(),
    DATABASE_SSL: bool.default(false),

    AUTH_MODE: z.enum(['token', 'jwt']).default('token'),
    JWT_ISSUER: z.string().optional(),
    JWT_AUDIENCE: z.string().optional(),
    JWT_JWKS_URL: httpsUrl.optional(),
    JWT_ROLE_CLAIM: z.string().default('role'),
    DEV_BOOTSTRAP_AGENTS: bool.default(false),

    PAYMENT_PROVIDER: z.enum(['fake', 'kaia-pay']).default('fake'),
    KAIA_PAY_BASE_URL: httpsUrl.optional(),
    KAIA_PAY_API_KEY: z
      .string()
      .regex(/^pbk_(live|test)_[A-Za-z0-9_-]{8,}$/, 'must look like pbk_live_… or pbk_test_…')
      .optional(),
    KAIA_PAY_WEBHOOK_SECRET: z.string().min(16).optional(),
    KAIA_PAY_WEBHOOK_SECRET_PREVIOUS: z.string().min(16).optional(),
    KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS: int(300, 30, 900),
    KAIA_PAY_QR_DURATION_MINUTES: z.coerce.number().int().min(1).max(999).optional(),
    KAIA_PAY_MERCHANT_DISPLAY_NAME: z.string().max(20).optional(),
    /** Optional OAuth MCP endpoint (documentation only; the backend uses REST). */
    KAIA_PAY_MCP_URL: httpsUrl.optional(),
    WEBHOOK_PATH: z
      .string()
      .regex(/^\/[a-z0-9/_-]+$/)
      .default('/webhooks/payments/kaia-pay'),

    PRICE_SOURCE: z.enum(['file', 'db']).default('file'),
    PRICE_TABLE_FILE: z.string().optional(),

    QUOTE_VALIDITY_HOURS: int(24, 1, 720),
    CAP_MAX_QUANTITY: int(50, 1, 100_000),
    CAP_MAX_AMOUNT_MINOR: int(100_000, 1, Number.MAX_SAFE_INTEGER),
    REPLY_WINDOW_HOURS: int(24, 1, 168),
    PROVIDER_LIMITS_CACHE_SECONDS: int(30, 0, 600),
    RETENTION_DAYS: int(365, 30, 3650),
    DEFAULT_LOCALE: z
      .string()
      .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
      .default('es'),

    RATE_LIMIT_PER_MINUTE: int(60, 1, 10_000),
    MCP_MAX_BODY_BYTES: int(256 * 1024, 1024, 4 * 1024 * 1024),
    WEBHOOK_MAX_BODY_BYTES: int(64 * 1024, 1024, 1024 * 1024),

    KB_MIN_CONFIDENCE: z.coerce.number().gt(0).max(1).default(0.3),
    KB_REQUIRED_POLICY_KEYS: csv.default(['refunds', 'quote-validity']),
    KB_SEED_EXAMPLES: bool.default(false),
    EMBEDDINGS_PROVIDER: z.enum(['hashing', 'openai-compatible']).default('hashing'),
    EMBEDDINGS_BASE_URL: httpsUrl.optional(),
    EMBEDDINGS_API_KEY: z.string().min(8).optional(),
    EMBEDDINGS_MODEL: z.string().optional(),
    EMBEDDINGS_DIM: int(256, 8, 4096),

    DNS_RESOLVER: z.enum(['node', 'offline']).default('node'),

    // WhatsApp Cloud API (Meta, direct). Disabled by default; when enabled every secret is required.
    WHATSAPP_ENABLED: bool.default(false),
    // WhatsApp purchases also need a confirmed contact e-mail before the QR (the payment/licence confirmation
    // goes by e-mail while the licence-active WhatsApp template is not approved). Default true.
    OT_WA_REQUIRE_CONTACT_EMAIL: bool.default(true),
    WHATSAPP_WEBHOOK_PATH: z
      .string()
      .regex(/^\/[a-z0-9/_-]+$/)
      .default('/webhooks/whatsapp'),
    WHATSAPP_VERIFY_TOKEN: z.string().min(16).max(256).optional(),
    WHATSAPP_APP_SECRET: z.string().min(16).max(256).optional(),
    WHATSAPP_ACCESS_TOKEN: z.string().min(32).max(1024).optional(),
    WHATSAPP_PHONE_NUMBER_ID: z
      .string()
      .regex(/^\d{5,30}$/, 'must be the numeric phone number id from WhatsApp Manager')
      .optional(),
    WHATSAPP_WABA_ID: z
      .string()
      .regex(/^\d{5,30}$/, 'must be the numeric WhatsApp Business Account id')
      .optional(),
    WHATSAPP_GRAPH_VERSION: z
      .string()
      .regex(/^v\d{1,3}\.0$/, 'must look like v27.0')
      .default('v27.0'),
    /** Graph API origin (tests and the e2e sandbox point it at a simulator); no trailing slash. */
    WHATSAPP_GRAPH_BASE_URL: httpsUrl
      .refine((u) => !u.endsWith('/'), 'must not end with a slash')
      .default('https://graph.facebook.com'),
    WHATSAPP_GRAPH_TIMEOUT_MS: int(10_000, 1000, 30_000),
    WHATSAPP_TEMPLATE_LANGUAGE: z
      .string()
      .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/)
      .default('es'),
    WHATSAPP_MAX_BODY_BYTES: int(256 * 1024, 1024, 3 * 1024 * 1024),
    WHATSAPP_FREE_SERVICE_MONTHLY: int(1000, 0, 10_000_000),
    WHATSAPP_FREE_SERVICE_WARN_AT: int(800, 0, 10_000_000),
    WORKSPACE_EXISTING_TENANT_MX_SUFFIXES: csv.default([]),
    /**
     * Monthly (1-month term) workspace plan, stage 1 (docs/products.md): adds the 1-month term to every
     * workspace SKU (12 months stays the default). Off = annual only.
     */
    WORKSPACE_MONTHLY_ENABLED: bool.default(false),

    // Product analytics (PostHog). Enabled only when BOTH key and host are set; empty = unset.
    POSTHOG_API_KEY: unsetIfEmpty(
      z
        .string()
        .regex(/^phc_[A-Za-z0-9]+$/, 'must look like phc_… (PostHog project API key)')
        .optional(),
    ),
    POSTHOG_HOST: unsetIfEmpty(httpsUrl.optional()),
    /** Secret HMAC key for pseudonymous distinct ids; PostHog stays disabled without it. */
    ANALYTICS_PSEUDONYM_KEY: unsetIfEmpty(z.string().min(32, 'must be at least 32 characters').optional()),
    ANALYTICS_SWEEP_SECONDS: int(300, 30, 86_400),
    /** Public landing relay (POST /public/analytics/event); active only when PostHog key + host are set. */
    ANALYTICS_RELAY_ENABLED: bool.default(true),
    /**
     * Exact origins only (deliberately no pages.dev pattern, independent of WEB_ALLOWED_ORIGINS). Required in
     * production while the relay is active.
     */
    ANALYTICS_RELAY_ORIGINS: csv
      .pipe(
        z.array(
          httpsUrl.refine((u) => URL.canParse(u) && new URL(u).origin === u, 'must be a bare https origin'),
        ),
      )
      .optional(),
    ANALYTICS_RELAY_RATE_PER_MINUTE: int(120, 1, 10_000),
    ANALYTICS_RELAY_MAX_BODY_BYTES: int(4096, 256, 65_536),

    // Web agent (ElevenLabs chat + voice), WhatsApp → web handoff and voice limits.
    /** Public website (handoff links, portal CSP). Required in production with WhatsApp, ElevenLabs or the portal. */
    PUBLIC_WEB_BASE_URL: httpsUrl.refine((u) => !u.endsWith('/'), 'must not end with a slash').optional(),
    HANDOFF_TTL_HOURS: int(24, 1, 72),
    HANDOFF_RESUME_FAILURES_PER_MINUTE: int(10, 1, 1000),
    ELEVENLABS_ENABLED: bool.default(false),
    ELEVENLABS_WEBHOOK_SECRET: unsetIfEmpty(z.string().min(16).max(256).optional()),
    ELEVENLABS_WEBHOOK_SECRET_PREVIOUS: unsetIfEmpty(z.string().min(16).max(256).optional()),
    ELEVENLABS_AGENT_IDS: csv
      .pipe(z.array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, 'agent ids are [A-Za-z0-9_-]')))
      .default([]),
    ELEVENLABS_WEBHOOK_MAX_BODY_BYTES: int(1024 * 1024, 1024, 8 * 1024 * 1024),
    /** Optional, read-only use: subscription credits for the low-credits alarm. */
    ELEVENLABS_API_KEY: unsetIfEmpty(z.string().min(16).max(256).optional()),
    /** HMAC key for the web visitor subject key; falls back to ANALYTICS_PSEUDONYM_KEY. */
    WEB_SUBJECT_PEPPER: unsetIfEmpty(z.string().min(32, 'must be at least 32 characters').optional()),
    /** Web widget origins (and the preview pattern below); required in production with ElevenLabs. */
    WEB_ALLOWED_ORIGINS: csv
      .pipe(z.array(httpsUrl.refine((u) => new URL(u).origin === u, 'must be a bare https origin')))
      .optional(),
    WEB_ALLOWED_ORIGIN_PATTERN: unsetIfEmpty(
      z
        .string()
        .max(300)
        .refine((p) => {
          try {
            new RegExp(p);
            // No alternation: `^a|b$` would leave each branch anchored on one side only.
            return p.startsWith('^') && p.endsWith('$') && !p.includes('|');
          } catch {
            return false;
          }
        }, 'must be a valid anchored regular expression (^…$) without |')
        .optional(),
    ),
    PUBLIC_STATUS_RATE_LIMIT_PER_MINUTE: int(30, 1, 10_000),
    /** Per-IP limit of /public/web-agent/payment-status and /public/web-agent/resume (each its own bucket). */
    PUBLIC_PAYMENT_STATUS_RATE_LIMIT_PER_MINUTE: int(60, 1, 10_000),
    /** Use the last X-Forwarded-For address (appended by our proxy) for the public IP rate limit. */
    TRUST_PROXY: bool.default(false),
    /** Business policy; required in production with ElevenLabs. */
    VOICE_MONTHLY_CAP_MINUTES: z.coerce.number().int().min(0).max(1_000_000).optional(),
    VOICE_MAX_CALL_SECONDS: int(480, 30, 7200),
    VOICE_WARN_AT_SECONDS: int(420, 10, 7200),
    CHAT_MAX_SESSION_SECONDS: int(1200, 60, 14_400),
    VOICE_INACTIVITY_SECONDS: int(45, 5, 3600),
    CHAT_INACTIVITY_SECONDS: int(900, 10, 7200),
    VOICE_CALLS_PER_SUBJECT_PER_DAY: int(3, 0, 1000),
    /** Manual kill switch for web voice (chat continues). */
    VOICE_FORCE_OFF: bool.default(false),

    // Customer accounts: "Mi cuenta" portal (/cuenta), passwordless auth, renewal reminders.
    ACCOUNT_PORTAL_ENABLED: bool.default(false),
    /** https origin that serves /cuenta (Origin/CSRF checks, links in reminder e-mails). */
    ACCOUNT_PORTAL_ORIGIN: unsetIfEmpty(
      httpsUrl.refine((u) => new URL(u).origin === u, 'must be a bare https origin').optional(),
    ),
    /** HMAC key for OTP codes, e-mail/IP pseudonyms, CSRF tokens and the Google state cookie. */
    AUTH_CODE_PEPPER: unsetIfEmpty(z.string().min(32, 'must be at least 32 characters').max(512).optional()),
    // HMAC key of find_my_order one-time codes (send_order_lookup_code). Optional: unset → derived from
    // AUTH_CODE_PEPPER; neither set → the code recovery is disabled (the agent asks for the domain instead).
    ORDER_LOOKUP_CODE_KEY: unsetIfEmpty(
      z.string().min(32, 'must be at least 32 characters').max(512).optional(),
    ),
    /** OTP e-mails are sent directly (no board approval). false = e-mail sign-in disabled. */
    AUTH_OTP_DIRECT_SEND: bool.default(true),
    AUTH_OTP_TTL_MINUTES: int(10, 2, 30),
    AUTH_OTP_MAX_ATTEMPTS: int(5, 1, 10),
    AUTH_OTP_PER_EMAIL_15MIN: int(3, 1, 20),
    AUTH_OTP_PER_EMAIL_DAY: int(10, 1, 100),
    AUTH_OTP_PER_IP_15MIN: int(10, 1, 1000),
    AUTH_OTP_PER_IP_DAY: int(50, 1, 10_000),
    SESSION_ABSOLUTE_HOURS: int(12, 1, 72),
    SESSION_IDLE_MINUTES: int(30, 5, 720),
    /** Resend (transactional e-mail): OTP codes and renewal reminders. */
    RESEND_API_KEY: unsetIfEmpty(
      z
        .string()
        .regex(/^re_[A-Za-z0-9_]{8,}$/, 'must look like re_…')
        .optional(),
    ),
    AUTH_EMAIL_FROM: unsetIfEmpty(z.string().min(3).max(200).optional()),
    /** Sender for reminders; falls back to AUTH_EMAIL_FROM. */
    NOTICES_EMAIL_FROM: unsetIfEmpty(z.string().min(3).max(200).optional()),
    AUTH_GOOGLE_ENABLED: bool.default(false),
    GOOGLE_OAUTH_CLIENT_ID: unsetIfEmpty(z.string().min(10).max(200).optional()),
    GOOGLE_OAUTH_CLIENT_SECRET: unsetIfEmpty(z.string().min(10).max(200).optional()),
    AUTH_GOOGLE_REDIRECT_URL: unsetIfEmpty(httpsUrl.optional()),
    /** Customer-scoped web-agent link ("Hablar con el asistente"): validity, and binding of the conversation. */
    ACCOUNT_HANDOFF_TTL_MINUTES: int(15, 1, 60),
    ACCOUNT_AGENT_BINDING_HOURS: int(2, 1, 24),
    /** Every renewal reminder waits for board approval (default). */
    RENEWAL_REMINDERS_REQUIRE_APPROVAL: bool.default(true),
    /** Approved WhatsApp utility template for the 1-day reminder; unset = WhatsApp reminders skipped. */
    // SIAT invoicing at payment through an e-mail provider (docs/siat-invoicing.md). Off by default:
    // humans issue from invoice_due tasks.
    INVOICING_ENABLED: bool.default(false),
    INVOICING_PROVIDER: z.enum(['none', 'mock', 'email']).default('none'),
    /** The provider's invoicing address (requests go there; replies are accepted from it). */
    INVOICE_PROVIDER_EMAIL: unsetIfEmpty(mailbox.optional()),
    /** Our sending identity for provider requests, e.g. `Facturación <facturacion@facturas.example.com>`. */
    INVOICE_PROVIDER_FROM: unsetIfEmpty(mailbox.optional()),
    /** Issuer NIT and legal name (+ optional trade name); required only with INVOICING_ENABLED=true. */
    INVOICE_ISSUER_CONFIG_JSON: unsetIfEmpty(z.string().max(20_000).optional()),
    /** Optional overrides of the provider product codes (`{"workspace/ws-starter":"…"}`). */
    INVOICE_PRODUCT_CODES_JSON: unsetIfEmpty(z.string().max(20_000).optional()),
    INVOICE_ADD_USERS_PRODUCT_CODE: z.string().regex(PRODUCT_CODE_RE).default('GWS-ADD-USR'),
    /** issue_charge refuses until the invoice choice is recorded (NIT/CI + razón social, or "sin factura"). */
    INVOICE_REQUIRE_BILLING_IDENTITY: bool.default(true),
    /** Delivery e-mail sent without board approval (documented exception). Default: waits for approval. */
    INVOICE_EMAIL_DIRECT_SEND: bool.default(false),
    INVOICE_PROVIDER_BUSINESS_HOURS: z.string().max(300).default('mon-fri 08:00-18:00; sat 08:00-16:00'),
    INVOICE_PROVIDER_TIMEZONE: z.string().max(60).default('America/La_Paz'),
    INVOICE_PROVIDER_HOLIDAYS: unsetIfEmpty(z.string().max(5000).optional()),
    /** Open business minutes the provider has to reply before a human task. */
    INVOICE_PROVIDER_SLA_MINUTES: int(120, 5, 10_080),
    INVOICE_MAX_ATTEMPTS: int(8, 1, 50),
    INVOICE_WORKER_INTERVAL_SECONDS: int(60, 10, 3600),
    /** Resend Inbound webhook (POST /webhooks/email/resend); 404 unless true and the secret is set. */
    INVOICE_INBOUND_ENABLED: bool.default(false),
    /** Svix signing secret of the Resend webhook (`whsec_…`). */
    RESEND_WEBHOOK_SECRET: unsetIfEmpty(
      z
        .string()
        .regex(/^whsec_[A-Za-z0-9+/]{16,}={0,2}$/, 'must look like whsec_…')
        .optional(),
    ),
    RESEND_WEBHOOK_MAX_BODY_BYTES: int(256 * 1024, 1024, 4 * 1024 * 1024),
    /** Comma list of sender addresses accepted as provider replies; default INVOICE_PROVIDER_EMAIL. */
    INVOICE_INBOUND_ALLOWED_SENDERS: unsetIfEmpty(csv.pipe(z.array(mailbox)).optional()),
    INVOICE_INBOUND_REQUIRE_AUTH: bool.default(true),
    INVOICE_PDF_REQUIRE_CONTENT_MATCH: bool.default(false),
    /** Resend API base (tests point it elsewhere) and allowed host suffixes of attachment downloads. */
    RESEND_API_BASE_URL: httpsUrl.default('https://api.resend.com'),
    RESEND_DOWNLOAD_HOST_SUFFIXES: csv
      .pipe(z.array(z.string().regex(/^[a-z0-9.-]{3,253}$/, 'host suffixes are lowercase DNS names')))
      .default(['resend.app', 'resend.com']),
    RENEWAL_REMINDER_WA_TEMPLATE: unsetIfEmpty(
      z
        .string()
        .regex(/^[a-z0-9_]{1,512}$/, 'WhatsApp template names are lowercase letters, digits and _')
        .optional(),
    ),
    /**
     * Approved WhatsApp UTILITY template of the licence-active notice (e.g. `service_activated`); empty = no
     * WhatsApp notice. Sent only while WhatsApp Manager reports it APPROVED (docs/whatsapp.md).
     */
    LICENSE_ACTIVE_WA_TEMPLATE: unsetIfEmpty(
      z
        .string()
        .regex(/^[a-z0-9_]{1,512}$/, 'WhatsApp template names are lowercase letters, digits and _')
        .optional(),
    ),

    // Wholesaler (reseller provider) balance gate — docs/reseller-provider-balance.md. Inert unless OT_RC_ENABLED=true.
    OT_RC_ENABLED: bool.default(false),
    /**
     * Google Workspace admin setup after the reseller provider order (docs/workspace-admin-setup.md): admin
     * names + contact e-mail checked before the QR, admin-add call right after the order, account-created
     * notice, DNS watch (`pnpm rc:workspace-setup`). Needs OT_RC_ENABLED=true; false = previous behaviour.
     */
    OT_RC_ADMIN_SETUP_ENABLED: bool.default(false),
    /**
     * Must be overridable: calls must leave from the IP allow-listed at the reseller provider (e.g. via a
     * proxy).
     */
    OT_RC_API_BASE_URL: unsetIfEmpty(httpsUrl.optional()).default('https://httpapi.com'),
    /**
     * Forward proxy for reseller provider calls only (fixed egress IP), `http://user:pass@host:3128`. Secret.
     * Unset in production with OT_RC_ENABLED=true: the app boots, but every reseller provider call fails
     * closed (`rc_proxy_not_configured`) and an alert is raised.
     */
    OT_RC_PROXY_URL: unsetIfEmpty(
      z
        .string()
        .max(2048)
        .refine((v) => {
          if (!URL.canParse(v)) return false;
          const u = new URL(v);
          return (
            (u.protocol === 'http:' || u.protocol === 'https:') &&
            !!u.hostname &&
            u.pathname === '/' &&
            !u.search
          );
        }, 'must be an http(s)://[user:password@]host:port URL')
        .optional(),
    ),
    OT_RC_AUTH_USERID: unsetIfEmpty(
      z
        .string()
        .regex(/^\d{1,20}$/, 'must be the numeric reseller id')
        .optional(),
    ),
    /** `reseller-id` of the balance read (required by the reseller provider); unset = OT_RC_AUTH_USERID. */
    OT_RC_RESELLER_ID: unsetIfEmpty(
      z
        .string()
        .regex(/^\d{1,20}$/, 'must be the numeric reseller id')
        .optional(),
    ),
    /**
     * Currency the reseller provider bills the wallet in (account/selling currency). Every provider-side
     * amount uses it.
     */
    OT_RC_ACCOUNT_CURRENCY: unsetIfEmpty(
      z
        .string()
        .regex(/^[A-Z]{3}$/, 'must be an ISO 4217 code such as BOB')
        .optional(),
    ).default('BOB'),
    /**
     * Currency code the reseller provider writes next to the balance (`sellingcurrencysymbol`) when it differs
     * from the currency the wallet is actually held in (e.g. the label says BOB while the panel shows USD).
     * A balance with this label is read as OT_RC_ACCOUNT_CURRENCY; any other label fails closed. Unset = the
     * account currency.
     */
    OT_RC_REPORTED_CURRENCY_LABEL: unsetIfEmpty(
      z
        .string()
        .regex(/^[A-Z]{3}$/, 'must be a 3-letter ISO 4217-style code such as BOB')
        .optional(),
    ),
    OT_RC_API_KEY: unsetIfEmpty(z.string().min(16).max(256).optional()),
    OT_RC_REGION: unsetIfEmpty(
      z
        .string()
        .regex(/^[a-z]{2,8}$/, 'reseller provider region path segment (e.g. gbl)')
        .optional(),
    ).default('gbl'),
    OT_RC_CUSTOMER_ID: unsetIfEmpty(
      z
        .string()
        .regex(/^\d{1,20}$/, 'must be the numeric customer id at the reseller provider')
        .optional(),
    ),
    /** SKU → reseller provider plan id, e.g. {"ws-starter":"1234"}. */
    OT_RC_PLAN_MAP_JSON: jsonEnv(z.record(skuKey, z.string().regex(/^[A-Za-z0-9_-]{1,40}$/))),
    /**
     * SKU → wholesale cost in ACCOUNT-currency minor units (e.g. BOB centavos) per seat per month, from the
     * reseller provider's reseller-price.json: a number for every operation or `{"new":n,"renewal":n}`, the
     * latter optionally with `"monthly":n` (per seat, 1-month tenure; without it a 1-month order uses the
     * quote amount, never the annual per-month cost).
     * Deployment config; never committed.
     */
    OT_RC_COST_TABLE_JSON: jsonEnv(z.record(skuKey, costEntry)),
    // Business policy figures below: required in production with OT_RC_ENABLED=true (set by the operator).
    /** Safety margin over the wholesale cost, in percent. */
    OT_RC_BALANCE_MARGIN_PCT: z.coerce.number().min(0).max(100).multipleOf(0.01).optional(),
    /** Default caps in USD (business policy), used while no DB row exists; converted with the FX rate. */
    OT_RC_MAX_ORDER_USD: usdAmount,
    OT_RC_MAX_DAY_USD: usdAmount,
    /** Hard ceilings (USD) for caps changed through the admin endpoint / CLI. */
    OT_RC_LIMITS_CEILING_ORDER_USD: usdAmount,
    OT_RC_LIMITS_CEILING_DAY_USD: usdAmount,
    /** Low-balance alert threshold in the ACCOUNT currency. */
    OT_RC_LOW_BALANCE: unsetIfEmpty(decimal2.optional()),
    /**
     * USD → account-currency rate (official BCB rate, set by the operator) used until a stored rate exists,
     * and as the first ±10 % reference. Required in production when the account currency is not USD; with a
     * USD account it is optional and only converts BOB quotes for the fallback cost when no USD/BOB rate is
     * stored.
     */
    OT_RC_FX_USD_BOB_FALLBACK: rate6Optional,
    /** Absolute bounds of any stored/fallback rate (applied even with force). */
    OT_RC_FX_MIN: rate6('3'),
    OT_RC_FX_MAX: rate6('20'),
    /** Bearer token of GET/POST /admin/rc/limits and /admin/rc/fx-rate; unset = endpoints disabled (404). */
    OT_RC_LIMITS_ADMIN_TOKEN: unsetIfEmpty(
      z.string().min(32, 'must be at least 32 characters').max(512).optional(),
    ),
    OT_RC_LIMITS_RATE_PER_MINUTE: int(10, 1, 600),
    OT_BUSINESS_HOURS_WEEKDAY: unsetIfEmpty(openingHours.optional()).default('08:00-18:00'),
    /** Saturday opening hours; `closed` = Saturday closed. Sunday is always closed. */
    OT_BUSINESS_HOURS_SATURDAY: unsetIfEmpty(z.union([openingHours, z.literal('closed')]).optional()).default(
      '08:00-16:00',
    ),
    /** Finance alerts (e-mail via the Resend notices sender). Unset → alert e-mails skipped (warn log). */
    OT_FINANCE_ALERT_EMAIL: unsetIfEmpty(z.string().email().max(254).optional()),
    OT_GROKBOT_FINANCE_WEBHOOK_URL: unsetIfEmpty(httpsUrl.optional()),
    OT_GROKBOT_FINANCE_WEBHOOK_SECRET: unsetIfEmpty(
      z.string().min(32, 'must be at least 32 characters').max(512).optional(),
    ),
    /** Bearer token of POST /admin/rc/release-pending; unset = endpoint disabled (404). */
    OT_FINANCE_RELEASE_TOKEN: unsetIfEmpty(
      z.string().min(32, 'must be at least 32 characters').max(512).optional(),
    ),
    OT_FINANCE_RELEASE_RATE_PER_MINUTE: int(6, 1, 600),
    /**
     * Owner alert when a customer reaches the payment step (new QR issued). Both set = on; both unset = off;
     * only one set = off with a boot warning (see paymentAlertMode).
     */
    OT_PAYMENT_ALERT_WEBHOOK_URL: unsetIfEmpty(httpsUrl.optional()),
    /** Sent as `Authorization: Bearer <token>`: printable ASCII without spaces. */
    OT_PAYMENT_ALERT_WEBHOOK_TOKEN: unsetIfEmpty(
      z
        .string()
        .min(16, 'must be at least 16 characters')
        .max(512)
        .regex(/^[\x21-\x7e]+$/, 'must be printable ASCII without spaces')
        .optional(),
    ),
  })
  .superRefine((c, ctx) => {
    const req = (cond: boolean, path: string, message: string) => {
      if (!cond) ctx.addIssue({ code: 'custom', path: [path], message });
    };
    const prod = c.NODE_ENV === 'production';
    // No production defaults (real hosts and business figures stay out of the repo): required when used.
    if (prod) {
      const need = (on: boolean, keys: readonly NonProductionDefaulted[], when: string) => {
        if (on) for (const k of keys) req(c[k] !== undefined, k, `required in production when ${when}`);
      };
      need(
        c.WHATSAPP_ENABLED || c.ELEVENLABS_ENABLED || c.ACCOUNT_PORTAL_ENABLED,
        ['PUBLIC_WEB_BASE_URL'],
        'WHATSAPP_ENABLED, ELEVENLABS_ENABLED or ACCOUNT_PORTAL_ENABLED is true',
      );
      need(
        c.ELEVENLABS_ENABLED,
        ['WEB_ALLOWED_ORIGINS', 'WEB_ALLOWED_ORIGIN_PATTERN', 'VOICE_MONTHLY_CAP_MINUTES'],
        'ELEVENLABS_ENABLED=true',
      );
      need(
        c.ANALYTICS_RELAY_ENABLED && !!c.POSTHOG_API_KEY && !!c.POSTHOG_HOST,
        ['ANALYTICS_RELAY_ORIGINS'],
        'the analytics relay is active (ANALYTICS_RELAY_ENABLED with POSTHOG_API_KEY and POSTHOG_HOST)',
      );
      need(
        c.OT_RC_ENABLED,
        [
          'OT_RC_BALANCE_MARGIN_PCT',
          'OT_RC_MAX_ORDER_USD',
          'OT_RC_MAX_DAY_USD',
          'OT_RC_LIMITS_CEILING_ORDER_USD',
          'OT_RC_LIMITS_CEILING_DAY_USD',
          'OT_RC_LOW_BALANCE',
        ],
        'OT_RC_ENABLED=true',
      );
      need(
        c.OT_RC_ENABLED && c.OT_RC_ACCOUNT_CURRENCY !== 'USD',
        ['OT_RC_FX_USD_BOB_FALLBACK'],
        'OT_RC_ENABLED=true and OT_RC_ACCOUNT_CURRENCY is not USD',
      );
    }
    const d = withNonProductionDefaults(c);
    if (c.STORAGE === 'postgres') req(!!c.DATABASE_URL, 'DATABASE_URL', 'required when STORAGE=postgres');
    if (prod) {
      req(c.STORAGE === 'postgres', 'STORAGE', 'production requires STORAGE=postgres');
      req(
        c.PAYMENT_PROVIDER !== 'fake',
        'PAYMENT_PROVIDER',
        'the fake payment provider is not allowed in production',
      );
      req(!c.DEV_BOOTSTRAP_AGENTS, 'DEV_BOOTSTRAP_AGENTS', 'not allowed in production');
      req(!c.KB_SEED_EXAMPLES, 'KB_SEED_EXAMPLES', 'example corpus must not be seeded in production');
      req(c.DNS_RESOLVER === 'node', 'DNS_RESOLVER', 'the offline dev resolver is not allowed in production');
      req(
        c.PRICE_SOURCE === 'db' || !!c.PRICE_TABLE_FILE,
        'PRICE_TABLE_FILE',
        'production requires PRICE_SOURCE=db or an explicit PRICE_TABLE_FILE',
      );
    }
    // The sandbox invoicing adapter issues documents without fiscal validity: never in production.
    if (prod)
      req(
        c.INVOICING_PROVIDER !== 'mock',
        'INVOICING_PROVIDER',
        'the mock invoicing provider is not allowed in production',
      );
    // The issuer data is needed only to invoice for real. The e-mail provider and the inbound webhook work
    // without it (board smoke test before go-live, docs/siat-invoicing.md §16).
    const issuerRequired = c.INVOICING_ENABLED;
    if (c.INVOICING_ENABLED)
      req(
        c.INVOICING_PROVIDER !== 'none',
        'INVOICING_PROVIDER',
        'required when INVOICING_ENABLED=true (email or mock)',
      );
    if (c.INVOICE_ISSUER_CONFIG_JSON) {
      const r = issuerConfigFromJson(c.INVOICE_ISSUER_CONFIG_JSON);
      if (!r.ok) for (const i of r.issues) req(false, 'INVOICE_ISSUER_CONFIG_JSON', i);
    } else if (issuerRequired)
      req(false, 'INVOICE_ISSUER_CONFIG_JSON', 'required when INVOICING_ENABLED=true');
    const codes = productCodesFromJson(c.INVOICE_PRODUCT_CODES_JSON);
    if (!codes.ok) for (const i of codes.issues) req(false, 'INVOICE_PRODUCT_CODES_JSON', i);
    for (const [k, m] of providerScheduleIssues(c)) req(false, k, m);
    if (c.INVOICING_PROVIDER === 'email') {
      for (const k of [
        'RESEND_API_KEY',
        'INVOICE_PROVIDER_EMAIL',
        'INVOICE_PROVIDER_FROM',
        'RESEND_WEBHOOK_SECRET',
      ] as const)
        req(!!c[k], k, 'required when INVOICING_PROVIDER=email');
    }
    if (c.INVOICE_INBOUND_ENABLED) {
      for (const k of ['RESEND_API_KEY', 'RESEND_WEBHOOK_SECRET', 'INVOICE_PROVIDER_EMAIL'] as const)
        req(!!c[k], k, 'required when INVOICE_INBOUND_ENABLED=true');
      req(
        c.INVOICING_PROVIDER !== 'none',
        'INVOICE_INBOUND_ENABLED',
        'requires INVOICING_PROVIDER=email (or mock)',
      );
    }
    if (c.PAYMENT_PROVIDER === 'kaia-pay') {
      req(!!c.KAIA_PAY_BASE_URL, 'KAIA_PAY_BASE_URL', 'required when PAYMENT_PROVIDER=kaia-pay');
      req(!!c.KAIA_PAY_API_KEY, 'KAIA_PAY_API_KEY', 'required when PAYMENT_PROVIDER=kaia-pay');
      req(!!c.KAIA_PAY_WEBHOOK_SECRET, 'KAIA_PAY_WEBHOOK_SECRET', 'required when PAYMENT_PROVIDER=kaia-pay');
    }
    if (c.PRICE_SOURCE === 'db')
      req(c.STORAGE === 'postgres', 'PRICE_SOURCE', 'PRICE_SOURCE=db requires STORAGE=postgres');
    if (c.AUTH_MODE === 'jwt') {
      req(!!c.JWT_ISSUER, 'JWT_ISSUER', 'required when AUTH_MODE=jwt');
      req(!!c.JWT_AUDIENCE, 'JWT_AUDIENCE', 'required when AUTH_MODE=jwt');
      req(!!c.JWT_JWKS_URL, 'JWT_JWKS_URL', 'required when AUTH_MODE=jwt');
    }
    if (c.EMBEDDINGS_PROVIDER === 'openai-compatible') {
      req(!!c.EMBEDDINGS_BASE_URL, 'EMBEDDINGS_BASE_URL', 'required for openai-compatible embeddings');
      req(!!c.EMBEDDINGS_API_KEY, 'EMBEDDINGS_API_KEY', 'required for openai-compatible embeddings');
      req(!!c.EMBEDDINGS_MODEL, 'EMBEDDINGS_MODEL', 'required for openai-compatible embeddings');
    }
    if (c.WHATSAPP_ENABLED) {
      for (const k of [
        'WHATSAPP_VERIFY_TOKEN',
        'WHATSAPP_APP_SECRET',
        'WHATSAPP_ACCESS_TOKEN',
        'WHATSAPP_PHONE_NUMBER_ID',
        'WHATSAPP_WABA_ID',
      ] as const)
        req(!!c[k], k, 'required when WHATSAPP_ENABLED=true');
      req(
        c.WHATSAPP_FREE_SERVICE_WARN_AT <= c.WHATSAPP_FREE_SERVICE_MONTHLY,
        'WHATSAPP_FREE_SERVICE_WARN_AT',
        'must not exceed WHATSAPP_FREE_SERVICE_MONTHLY',
      );
    }
    req(
      !['/mcp', '/healthz', c.WEBHOOK_PATH].includes(c.WHATSAPP_WEBHOOK_PATH),
      'WHATSAPP_WEBHOOK_PATH',
      'must differ from /mcp, /healthz and WEBHOOK_PATH',
    );
    if (!!c.POSTHOG_API_KEY !== !!c.POSTHOG_HOST) {
      req(
        false,
        c.POSTHOG_API_KEY ? 'POSTHOG_HOST' : 'POSTHOG_API_KEY',
        'POSTHOG_API_KEY and POSTHOG_HOST must be set together (or both left unset to disable analytics)',
      );
    }
    if (c.ELEVENLABS_ENABLED) {
      req(
        !!c.ELEVENLABS_WEBHOOK_SECRET,
        'ELEVENLABS_WEBHOOK_SECRET',
        'required when ELEVENLABS_ENABLED=true',
      );
      req(c.ELEVENLABS_AGENT_IDS.length > 0, 'ELEVENLABS_AGENT_IDS', 'required when ELEVENLABS_ENABLED=true');
      req(
        !!(c.WEB_SUBJECT_PEPPER ?? c.ANALYTICS_PSEUDONYM_KEY),
        'WEB_SUBJECT_PEPPER',
        'required when ELEVENLABS_ENABLED=true (or set ANALYTICS_PSEUDONYM_KEY)',
      );
    }
    if (c.ACCOUNT_PORTAL_ENABLED) {
      req(!!c.ACCOUNT_PORTAL_ORIGIN, 'ACCOUNT_PORTAL_ORIGIN', 'required when ACCOUNT_PORTAL_ENABLED=true');
      req(!!c.AUTH_CODE_PEPPER, 'AUTH_CODE_PEPPER', 'required when ACCOUNT_PORTAL_ENABLED=true');
      // Own origin: scripts of the public website (widgets, analytics, any XSS) must not reach /cuenta.
      if (c.ACCOUNT_PORTAL_ORIGIN) {
        const portal = c.ACCOUNT_PORTAL_ORIGIN;
        const pattern = d.WEB_ALLOWED_ORIGIN_PATTERN ? new RegExp(d.WEB_ALLOWED_ORIGIN_PATTERN) : null;
        req(
          portal !== new URL(d.PUBLIC_WEB_BASE_URL).origin &&
            !d.WEB_ALLOWED_ORIGINS.includes(portal) &&
            !(pattern?.test(portal) ?? false),
          'ACCOUNT_PORTAL_ORIGIN',
          'must be its own origin (not the public website or a widget origin)',
        );
      }
      if (c.AUTH_OTP_DIRECT_SEND) {
        req(
          !!c.RESEND_API_KEY,
          'RESEND_API_KEY',
          'required for e-mail sign-in (or set AUTH_OTP_DIRECT_SEND=false)',
        );
        req(
          !!c.AUTH_EMAIL_FROM,
          'AUTH_EMAIL_FROM',
          'required for e-mail sign-in (or set AUTH_OTP_DIRECT_SEND=false)',
        );
      }
    }
    if (c.RESEND_API_KEY) req(!!c.AUTH_EMAIL_FROM, 'AUTH_EMAIL_FROM', 'required when RESEND_API_KEY is set');
    if (c.AUTH_GOOGLE_ENABLED) {
      req(c.ACCOUNT_PORTAL_ENABLED, 'AUTH_GOOGLE_ENABLED', 'requires ACCOUNT_PORTAL_ENABLED=true');
      for (const k of [
        'GOOGLE_OAUTH_CLIENT_ID',
        'GOOGLE_OAUTH_CLIENT_SECRET',
        'AUTH_GOOGLE_REDIRECT_URL',
      ] as const)
        req(!!c[k], k, 'required when AUTH_GOOGLE_ENABLED=true');
      if (c.AUTH_GOOGLE_REDIRECT_URL && c.ACCOUNT_PORTAL_ORIGIN)
        req(
          c.AUTH_GOOGLE_REDIRECT_URL === `${c.ACCOUNT_PORTAL_ORIGIN}/cuenta/google/callback`,
          'AUTH_GOOGLE_REDIRECT_URL',
          'must be <ACCOUNT_PORTAL_ORIGIN>/cuenta/google/callback',
        );
    }
    req(
      c.AUTH_OTP_PER_EMAIL_15MIN <= c.AUTH_OTP_PER_EMAIL_DAY,
      'AUTH_OTP_PER_EMAIL_15MIN',
      'must not exceed AUTH_OTP_PER_EMAIL_DAY',
    );
    req(
      c.VOICE_WARN_AT_SECONDS < c.VOICE_MAX_CALL_SECONDS,
      'VOICE_WARN_AT_SECONDS',
      'must be lower than VOICE_MAX_CALL_SECONDS',
    );
    if (c.OT_RC_ENABLED && prod) {
      for (const k of [
        'OT_RC_AUTH_USERID',
        'OT_RC_API_KEY',
        'OT_RC_CUSTOMER_ID',
        'OT_RC_PLAN_MAP_JSON',
      ] as const)
        req(c[k] !== undefined, k, 'required when OT_RC_ENABLED=true in production');
    }
    req(
      d.OT_RC_MAX_ORDER_USD <= d.OT_RC_MAX_DAY_USD,
      'OT_RC_MAX_ORDER_USD',
      'must not exceed OT_RC_MAX_DAY_USD',
    );
    req(
      d.OT_RC_MAX_ORDER_USD <= d.OT_RC_LIMITS_CEILING_ORDER_USD,
      'OT_RC_MAX_ORDER_USD',
      'must not exceed OT_RC_LIMITS_CEILING_ORDER_USD',
    );
    req(
      d.OT_RC_MAX_DAY_USD <= d.OT_RC_LIMITS_CEILING_DAY_USD,
      'OT_RC_MAX_DAY_USD',
      'must not exceed OT_RC_LIMITS_CEILING_DAY_USD',
    );
    const rateNum = (v: string) => Number(v);
    req(rateNum(c.OT_RC_FX_MIN) < rateNum(c.OT_RC_FX_MAX), 'OT_RC_FX_MIN', 'must be lower than OT_RC_FX_MAX');
    req(
      d.OT_RC_FX_USD_BOB_FALLBACK === undefined ||
        (rateNum(d.OT_RC_FX_USD_BOB_FALLBACK) >= rateNum(c.OT_RC_FX_MIN) &&
          rateNum(d.OT_RC_FX_USD_BOB_FALLBACK) <= rateNum(c.OT_RC_FX_MAX)),
      'OT_RC_FX_USD_BOB_FALLBACK',
      'must be within OT_RC_FX_MIN..OT_RC_FX_MAX',
    );
    // Separate credentials: the release token never opens the caps/FX endpoints and vice versa.
    if (c.OT_RC_LIMITS_ADMIN_TOKEN && c.OT_RC_LIMITS_ADMIN_TOKEN === c.OT_FINANCE_RELEASE_TOKEN)
      req(false, 'OT_RC_LIMITS_ADMIN_TOKEN', 'must differ from OT_FINANCE_RELEASE_TOKEN');
    if (!!c.OT_GROKBOT_FINANCE_WEBHOOK_URL !== !!c.OT_GROKBOT_FINANCE_WEBHOOK_SECRET) {
      req(
        false,
        c.OT_GROKBOT_FINANCE_WEBHOOK_URL
          ? 'OT_GROKBOT_FINANCE_WEBHOOK_SECRET'
          : 'OT_GROKBOT_FINANCE_WEBHOOK_URL',
        'OT_GROKBOT_FINANCE_WEBHOOK_URL and OT_GROKBOT_FINANCE_WEBHOOK_SECRET must be set together',
      );
    }
    if (c.STORAGE === 'postgres')
      req(
        c.EMBEDDINGS_DIM === 256,
        'EMBEDDINGS_DIM',
        'the pgvector column is vector(256); add a migration to change it',
      );
  })
  .transform(withNonProductionDefaults);

export type Config = z.infer<typeof schema>;

export class ConfigError extends Error {}

/** Parses configuration; error messages name the variables but never echo their values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = schema.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`);
  }
  return r.data;
}
