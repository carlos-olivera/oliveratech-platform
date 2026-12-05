import { RecordingChannelGateway } from '../../src/adapters/channels.js';
import { HashingEmbedder } from '../../src/adapters/embeddings/index.js';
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
import type { AppContext, BusinessRules } from '../../src/application/context.js';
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

/** Fixture secret for HMAC tests only — not a real secret of any system. */
export const TEST_WEBHOOK_SECRET = 'whsec_test_fixture_not_a_real_secret';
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
  channels: RecordingChannelGateway;
  services: Services;
  executor: ToolExecutor;
  logLines: string[];
  logger: Logger;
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
    /** Enables analytics with this sink (and a fixture pseudonym key unless given). */
    analyticsSink?: AnalyticsSink;
    pseudonymKey?: string | null;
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
  const dns = new StaticDnsResolver({
    'example-customer.test': { ns: ['ns1.example.test'], mx: ['mx.mailhost.test'] },
    'existing-tenant.test': { ns: ['ns1.example.test'], mx: ['aspmx.suite-provider.test'] },
  });
  const products = new ProductRegistry()
    .register(createWorkspacePlugin({ dns, wholesaler, existingTenantMxSuffixes: ['suite-provider.test'] }))
    .register(virtualCardPlugin)
    .register(mobileTopupPlugin)
    .register(softwareSubscriptionPlugin);
  const kb = new KbService(repos.kb, new HashingEmbedder(), clock, ids, {
    minConfidence: 0.3,
    defaultLocale: 'es',
    globalRequiredPolicyKeys: ['refunds', 'quote-validity'],
  });
  const channels = new RecordingChannelGateway();
  const ctx: AppContext = {
    repos,
    tx,
    clock,
    ids,
    logger,
    products,
    prices: new FilePriceTable(EXAMPLE_PRICE_TABLE),
    payments: provider,
    channels,
    kb,
    rules: { ...DEFAULT_RULES, ...opts.rules },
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
    channels,
    services,
    executor,
    logLines,
    logger,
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

/** Creates a lead and an accepted, charged workspace order (happy path up to charge_issued). */
export async function quoteAndCharge(
  h: Harness,
  o: { quantity?: number; productType?: string; sku?: string; facts?: Record<string, unknown> } = {},
) {
  const lead = await h.call('sales', 'upsert_lead', {
    channel: 'whatsapp',
    handle: '+59100000000',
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
  const quote = await h.call('sales', 'create_quote', {
    lead_id: leadId,
    product_type: o.productType ?? 'workspace',
    sku: o.sku ?? 'ws-starter',
    quantity: o.quantity ?? 2,
    term_months: o.productType && o.productType !== 'workspace' ? undefined : 1,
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
  const charge = await h.call('sales', 'issue_charge', { quote_id: quoteId });
  return { leadId, orderId, quoteId, quote, charge };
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
