import type { Clock, IdGenerator } from '../domain/clock.js';
import type { BoardTask, BoardTaskKind } from '../domain/model.js';
import type { PriceTable } from '../domain/pricing/price-table.js';
import type { ProductRegistry } from '../domain/products/registry.js';
import type { Logger } from '../observability/logger.js';
import type { ChannelGateway } from '../ports/misc.js';
import type { PaymentProvider } from '../ports/payments.js';
import type { Repos, TransactionRunner } from '../ports/repositories.js';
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
