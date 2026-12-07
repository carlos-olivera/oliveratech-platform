import type { Clock, IdGenerator } from '../domain/clock.js';
import type { BoardTask, BoardTaskKind } from '../domain/model.js';
import { DEFAULT_VOICE_LIMITS, type VoiceLimits } from '../domain/web-agent.js';
import type { PriceTable } from '../domain/pricing/price-table.js';
import type { ProductRegistry } from '../domain/products/registry.js';
import type { Logger } from '../observability/logger.js';
import type { DocumentStorage, EmailSender, GoogleOidcClient } from '../ports/accounts.js';
import type { IssuerConfig, InvoiceTaxModel } from '../domain/invoicing.js';
import type { InvoicingProvider } from '../ports/invoicing.js';
import type { ChannelGateway } from '../ports/misc.js';
import type { PaymentProvider } from '../ports/payments.js';
import type { Repos, TransactionRunner } from '../ports/repositories.js';
import type { ElevenLabsAccount, PostCallWebhookVerifier } from '../ports/web-agent.js';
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
  publicWebBaseUrl: 'https://www.oliveratech.com',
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
}

export const DEFAULT_ACCOUNT_SETTINGS: AccountSettings = {
  portalEnabled: false,
  portalOrigin: 'https://www.oliveratech.com',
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

/** Automatic SIAT invoicing (docs/siat-invoicing.md). */
export interface InvoicingSettings {
  /** INVOICING_ENABLED and a configured provider: payments create invoice jobs instead of a human task. */
  enabled: boolean;
  provider: InvoicingProvider;
  taxModel: InvoiceTaxModel;
  /** Issuer data (runtime configuration); required when enabled. */
  issuer: IssuerConfig | null;
  /** INVOICE_REQUIRE_BILLING_IDENTITY: issue_charge refuses without NIT/CI + razón social (or anonymous ≤ Bs 1.000). */
  requireBillingIdentity: boolean;
  /** INVOICE_EMAIL_DIRECT_SEND: false = delivery e-mail waits for board approval like other outbound. */
  emailDirectSend: boolean;
  slaMinutes: number;
  /** La Paz hour (0–23) by which a payment's invoice must be validated or handed to a human. */
  cutoffHour: number;
  maxAttempts: number;
  /** Worker lease on a claimed job. */
  leaseSeconds: number;
  /** Status polls of contingency documents, and the SIN package window after which a human is alerted. */
  contingencyPollMinutes: number;
  contingencyMaxHours: number;
  /** Jitter source for backoff (tests pass a constant). */
  random?: () => number;
}

const notConfiguredProvider: InvoicingProvider = {
  name: 'none',
  configured: false,
  issue: async () => ({ status: 'rejected', reasonCode: 'invoicing_not_configured' }),
  getStatus: async () => ({ status: 'rejected', reasonCode: 'invoicing_not_configured' }),
  void: async () => ({ status: 'rejected', reasonCode: 'invoicing_not_configured' }),
  health: async () => ({ ok: false, detail: 'not_configured' }),
};

/** Absent settings (older wiring, most tests): invoicing off, billing identity not required. */
export const DEFAULT_INVOICING_SETTINGS: InvoicingSettings = {
  enabled: false,
  provider: notConfiguredProvider,
  taxModel: 'v2_included',
  issuer: null,
  requireBillingIdentity: false,
  emailDirectSend: false,
  slaMinutes: 60,
  cutoffHour: 20,
  maxAttempts: 8,
  leaseSeconds: 120,
  contingencyPollMinutes: 15,
  contingencyMaxHours: 72,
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
  channels: ChannelGateway;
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
  /** SIAT invoicing; absent = defaults (off: invoice_due tasks for humans, as before). */
  invoicing?: InvoicingSettings;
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
