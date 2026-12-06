import type { Clock, IdGenerator } from '../domain/clock.js';
import type { BoardTask, BoardTaskKind } from '../domain/model.js';
import { DEFAULT_VOICE_LIMITS, type VoiceLimits } from '../domain/web-agent.js';
import type { PriceTable } from '../domain/pricing/price-table.js';
import type { ProductRegistry } from '../domain/products/registry.js';
import type { Logger } from '../observability/logger.js';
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
