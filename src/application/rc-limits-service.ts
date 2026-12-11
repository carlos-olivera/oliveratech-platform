import { createHash } from 'node:crypto';
import { DomainError } from '../domain/errors.js';
import { type AccountCaps, dec, type FinanceWebhookLimits, RATE_SCALE } from '../domain/rc-balance.js';
import {
  bpsToPct,
  changeBasisPoints,
  convertCaps,
  exceedsChange,
  parsePositiveUsdMinor,
  parseRateMicros6,
  RATE_DATE_RE,
  type RcAdminActor,
  type RcAdminAuditEntry,
  RcAdminError,
  type RcFxRateRow,
  type RcLimitsRow,
  rateToString,
  REQUEST_ID_RE,
} from '../domain/rc-limits.js';
import { addBoliviaDays, boliviaDay } from '../domain/time.js';
import type { Repos } from '../ports/repositories.js';
import type { AppContext, RcSettings } from './context.js';
import type { RcAlerts } from './rc-alerts.js';

const HOUR_MS = 3_600_000;
const MAX_TEMPORARY_MS = 30 * 24 * HOUR_MS;
const MAX_RATE_AGE_DAYS = 7;
const FORCE_REASON_MIN = 20;
const AUDIT_VIEW_LIMIT = 10;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** The FX rate in force (USD → account currency). */
export interface EffectiveFx {
  /** `USD/<account>`; null when the account currency is USD (identity rate). */
  pair: string | null;
  rateMicros: bigint;
  source: 'db' | 'env_fallback' | 'identity';
  sourceUrl: string | null;
  rateDate: string | null;
  updatedAt: Date | null;
  ageHours: number | null;
  /** Stored rate older than 72 h: still applied, alert raised (≤ 1 per 12 h). */
  stale: boolean;
}

/** Caps in force: USD policy, the rate used and the converted account-currency caps. */
export interface EffectiveLimits {
  currency: string;
  source: 'env_default' | 'db';
  maxOrderUsdMinor: number;
  maxDayUsdMinor: number;
  effectiveUntil: Date | null;
  /** Permanent values restored when a temporary raise expires. */
  revertsTo: { maxOrderUsdMinor: number; maxDayUsdMinor: number } | null;
  /** A stored value was above the env ceiling and was clamped (logged). */
  clamped: boolean;
  fx: EffectiveFx;
  caps: AccountCaps;
}

export interface SetLimitsInput {
  orderUsd?: string | number;
  dayUsd?: string | number;
  /** ISO 8601 instant: temporary change, auto-reverted afterwards (≤ 30 days ahead). */
  effectiveUntil?: string;
  reason: string;
  requestedBy: string;
  requestId?: string;
  dryRun?: boolean;
  actor: Extract<RcAdminActor, 'admin_endpoint' | 'cli'>;
}

export interface SetFxInput {
  currencyPair: string;
  rate: string | number;
  sourceUrl: string;
  rateDate: string;
  reason: string;
  requestedBy: string;
  requestId?: string;
  dryRun?: boolean;
  force?: boolean;
  actor: Extract<RcAdminActor, 'admin_endpoint' | 'cli'>;
}

interface UsdLimits {
  max_order_usd: string;
  max_day_usd: string;
  effective_until: string | null;
}

export interface EffectiveCapsView {
  currency: string;
  fx_rate: string;
  order_cap: string;
  day_cap: string;
}

export interface SetLimitsResult {
  status: 'ok' | 'dry_run';
  replayed: boolean;
  request_id: string;
  audit_id: string | null;
  currency: 'USD';
  old: UsdLimits & { source: string };
  new: UsdLimits;
  effective_caps: EffectiveCapsView;
}

export interface SetFxResult {
  status: 'ok' | 'dry_run';
  replayed: boolean;
  request_id: string;
  audit_id: string | null;
  pair: string;
  old: { rate: string; source: string; source_url: string | null; rate_date: string | null };
  new: { rate: string; source_url: string; rate_date: string };
  change_pct: string;
  forced: boolean;
  effective_caps: EffectiveCapsView;
}

const bad = (code: string, message: string) => new RcAdminError(code, 400, message);
const sha256 = (v: unknown) => createHash('sha256').update(JSON.stringify(v), 'utf8').digest('hex');

function boundedText(v: unknown, max: number, code: string, what: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
  // No control characters: the value ends up in e-mails, logs-free audit rows and the webhook.
  if (
    s.length < 1 ||
    s.length > max ||
    [...s].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  )
    throw bad(code, `${what} is required (1–${max} characters, no control characters)`);
  return s;
}

/**
 * DB-backed, audited reseller provider purchase caps (USD) and the USD→account-currency FX rate that converts
 * them (docs/reseller-provider-balance.md §13). Reads are cached ≤ 5 s and invalidated by every change in
 * this process; changes run under the balance-state lock in one transaction with their append-only audit row,
 * are idempotent by request id, and notify finance (e-mail + webhook) detached, after commit.
 */
export class RcLimitsService {
  private cache: { at: number; value: EffectiveLimits } | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly s: RcSettings,
    private readonly alerts: RcAlerts,
    private readonly serialize: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {}

  /** False when the account currency is USD: rate 1, FX endpoints 404. */
  get fxApplies(): boolean {
    return this.s.accountCurrency !== 'USD';
  }

  get pair(): string {
    return `USD/${this.s.accountCurrency}`;
  }

  /** OT_RC_FX_USD_BOB_FALLBACK; config validation guarantees it whenever FX applies. */
  private get fallbackRateMicros(): bigint {
    if (this.s.fx.fallbackRateMicros === null) throw new Error('OT_RC_FX_USD_BOB_FALLBACK is not configured');
    return this.s.fx.fallbackRateMicros;
  }

  /** Last known rate (synchronous: e-mail equivalents, thresholds); the fallback before the first read. */
  lastRateMicros(): bigint {
    if (!this.fxApplies) return RATE_SCALE;
    return this.cache?.value.fx.rateMicros ?? this.fallbackRateMicros;
  }

  /**
   * USD → `currency` rate used to convert a USD account's fallback cost of a quote charged in `currency`
   * without FX in the quote: the stored `USD/<currency>` rate (set through the FX admin endpoint / CLI while
   * the account currency was that currency), else OT_RC_FX_USD_BOB_FALLBACK for BOB when configured. Null
   * otherwise, and always null when the account currency is not USD (the caps rate already converts).
   */
  async quoteRateMicros(currency: string): Promise<bigint | null> {
    if (this.fxApplies || currency === 'USD') return null;
    const row = await this.ctx.repos.rc.getFxRate(`USD/${currency}`);
    if (row) return row.rateMicros;
    return currency === 'BOB' ? this.s.fx.fallbackRateMicros : null;
  }

  invalidate(): void {
    this.cache = null;
  }

  /**
   * Caps in force (USD × effective FX → account currency). Cached ≤ `limitsCacheMs`; `fresh` bypasses the
   * cache (GET endpoints, the periodic timer). Reverts an expired temporary raise and raises the stale-FX
   * alert as side effects. Must be called OUTSIDE any transaction holding the balance-state lock.
   */
  async effective(opts: { fresh?: boolean } = {}): Promise<EffectiveLimits> {
    const nowMs = this.ctx.clock.now().getTime();
    if (!opts.fresh && this.cache && nowMs - this.cache.at < this.s.limitsCacheMs) return this.cache.value;
    await this.revertIfExpired();
    const value = await this.compute(this.ctx.repos);
    this.cache = { at: nowMs, value };
    if (value.fx.stale) this.raiseFxStale(value.fx);
    return value;
  }

  private async fxFrom(repos: Repos): Promise<EffectiveFx> {
    if (!this.fxApplies)
      return {
        pair: null,
        rateMicros: RATE_SCALE,
        source: 'identity',
        sourceUrl: null,
        rateDate: null,
        updatedAt: null,
        ageHours: null,
        stale: false,
      };
    const row = await repos.rc.getFxRate(this.pair);
    if (!row)
      return {
        pair: this.pair,
        rateMicros: this.fallbackRateMicros,
        source: 'env_fallback',
        sourceUrl: null,
        rateDate: null,
        updatedAt: null,
        ageHours: null,
        stale: false,
      };
    const ageMs = Math.max(0, this.ctx.clock.now().getTime() - row.updatedAt.getTime());
    return {
      pair: row.pair,
      rateMicros: row.rateMicros,
      source: 'db',
      sourceUrl: row.sourceUrl,
      rateDate: row.rateDate,
      updatedAt: row.updatedAt,
      ageHours: Math.floor(ageMs / HOUR_MS),
      stale: ageMs > this.s.fx.staleAfterMs,
    };
  }

  /** USD caps from the row (an expired raise reads as its permanent values), clamped to the ceilings. */
  private usdFrom(row: RcLimitsRow | null) {
    const now = this.ctx.clock.now().getTime();
    let order = this.s.maxOrderUsdMinor;
    let day = this.s.maxDayUsdMinor;
    let until: Date | null = null;
    let revertsTo: EffectiveLimits['revertsTo'] = null;
    if (row) {
      const expired = row.effectiveUntil !== null && row.effectiveUntil.getTime() <= now;
      if (expired && row.previousOrderUsdMinor !== null && row.previousDayUsdMinor !== null) {
        order = row.previousOrderUsdMinor;
        day = row.previousDayUsdMinor;
      } else {
        order = row.maxOrderUsdMinor;
        day = row.maxDayUsdMinor;
        until = row.effectiveUntil;
        if (until && row.previousOrderUsdMinor !== null && row.previousDayUsdMinor !== null)
          revertsTo = {
            maxOrderUsdMinor: row.previousOrderUsdMinor,
            maxDayUsdMinor: row.previousDayUsdMinor,
          };
      }
    }
    const clamped = order > this.s.ceilingOrderUsdMinor || day > this.s.ceilingDayUsdMinor;
    if (clamped) {
      this.ctx.logger.warn('rc caps above the configured ceilings; clamped', {
        errorCode: 'rc_limits_clamped_to_ceiling',
      });
      order = Math.min(order, this.s.ceilingOrderUsdMinor);
      day = Math.min(day, this.s.ceilingDayUsdMinor);
    }
    return {
      source: row ? ('db' as const) : ('env_default' as const),
      order,
      day,
      until,
      revertsTo,
      clamped,
    };
  }

  private async compute(repos: Repos): Promise<EffectiveLimits> {
    const usd = this.usdFrom(await repos.rc.getLimits());
    const fx = await this.fxFrom(repos);
    const caps = convertCaps({ maxOrderUsdMinor: usd.order, maxDayUsdMinor: usd.day }, fx.rateMicros);
    return {
      currency: this.s.accountCurrency,
      source: usd.source,
      maxOrderUsdMinor: usd.order,
      maxDayUsdMinor: usd.day,
      effectiveUntil: usd.until,
      revertsTo: usd.revertsTo,
      clamped: usd.clamped,
      fx,
      caps: { maxOrderMinor: caps.maxOrderMinor, maxDayMinor: caps.maxDayMinor },
    };
  }

  private capsView(e: EffectiveLimits): EffectiveCapsView {
    return {
      currency: e.currency,
      fx_rate: rateToString(e.fx.rateMicros),
      order_cap: dec(e.caps.maxOrderMinor),
      day_cap: dec(e.caps.maxDayMinor),
    };
  }

  // ---------------------------------------------------------------- automatic revert, staleness

  /** Expired temporary raise → permanent values again: one idempotent audit row + notification. */
  private async revertIfExpired(): Promise<void> {
    const now = this.ctx.clock.now();
    const row = await this.ctx.repos.rc.getLimits();
    if (!row?.effectiveUntil || row.effectiveUntil.getTime() > now.getTime()) return;
    const requestId = `revert:${row.auditId}`.slice(0, 100);
    const auditId = this.ctx.ids.next('rcadm');
    const done = await this.ctx.tx
      .run(async (tx) => {
        await tx.rc.lockState();
        const current = await tx.rc.getLimits();
        if (!current?.effectiveUntil || current.auditId !== row.auditId) return null;
        if (current.previousOrderUsdMinor === null || current.previousDayUsdMinor === null) return null;
        const old: UsdLimits = {
          max_order_usd: dec(current.maxOrderUsdMinor),
          max_day_usd: dec(current.maxDayUsdMinor),
          effective_until: current.effectiveUntil.toISOString(),
        };
        const next: UsdLimits = {
          max_order_usd: dec(current.previousOrderUsdMinor),
          max_day_usd: dec(current.previousDayUsdMinor),
          effective_until: null,
        };
        // The unique request id makes the revert happen once even with concurrent readers.
        await tx.rc.insertAdminAudit({
          id: auditId,
          requestId,
          kind: 'limits_revert_expired',
          oldValue: { currency: 'USD', ...old },
          newValue: { currency: 'USD', ...next },
          forced: false,
          effectiveUntil: null,
          requestedBy: 'system',
          reason: 'temporary caps expired',
          actor: 'system',
          requestHash: null,
          createdAt: now,
        });
        if (!(await tx.rc.revertExpiredLimits(now, auditId)))
          throw new DomainError('conflict', 'caps already reverted');
        return { old, next };
      })
      .catch((e: unknown) => {
        if (e instanceof DomainError && e.code === 'conflict') return null;
        throw e;
      });
    if (!done) return;
    this.invalidate();
    this.ctx.logger.info('rc temporary caps expired; reverted', { outcome: 'limits_revert_expired' });
    const after = await this.compute(this.ctx.repos);
    this.notifyLimits({
      kind: 'limits_revert_expired',
      old: done.old,
      new: done.next,
      order_cap: dec(after.caps.maxOrderMinor),
      day_cap: dec(after.caps.maxDayMinor),
      fx_rate: rateToString(after.fx.rateMicros),
      requested_by: 'system',
      reason: 'temporary caps expired',
      request_id: requestId,
      actor: 'system',
    });
  }

  /** Stale-rate alert, at most once per alert interval (persisted claim). Never blocks a sale. */
  private raiseFxStale(fx: EffectiveFx): void {
    this.ctx.logger.warn('rc fx rate is stale; still applied', { errorCode: 'rc_fx_rate_stale' });
    this.alerts.track('rc.fx_rate.stale', async () => {
      const now = this.ctx.clock.now();
      if (!(await this.ctx.repos.rc.claimAlert('fx_stale', now, this.s.lowBalanceAlertIntervalMs))) return;
      await this.alerts.fxStale(
        {
          pair: fx.pair ?? this.pair,
          old_rate: null,
          rate: rateToString(fx.rateMicros),
          change_pct: null,
          source_url: fx.sourceUrl,
          rate_date: fx.rateDate,
          updated_at: fx.updatedAt?.toISOString() ?? null,
          age_hours: fx.ageHours,
          forced: false,
          requested_by: null,
          reason: null,
          request_id: null,
          actor: null,
        },
        await this.ctx.repos.rc.sumActiveReservations(now, this.s.accountCurrency),
      );
    });
  }

  private notifyLimits(limits: FinanceWebhookLimits): void {
    this.alerts.track(limits.kind === 'limits' ? 'rc.limits.changed' : 'rc.limits.reverted', async () =>
      this.alerts.limitsChanged(
        limits,
        await this.ctx.repos.rc.sumActiveReservations(this.ctx.clock.now(), this.s.accountCurrency),
      ),
    );
  }

  // ---------------------------------------------------------------- read views (GET endpoints, CLIs)

  private auditView(e: RcAdminAuditEntry) {
    return {
      id: e.id,
      request_id: e.requestId,
      kind: e.kind,
      old_value: e.oldValue,
      new_value: e.newValue,
      forced: e.forced,
      effective_until: e.effectiveUntil?.toISOString() ?? null,
      requested_by: e.requestedBy,
      reason: e.reason,
      actor: e.actor,
      created_at: e.createdAt.toISOString(),
    };
  }

  private fxView(fx: EffectiveFx) {
    return {
      pair: fx.pair,
      rate: rateToString(fx.rateMicros),
      source: fx.source,
      source_url: fx.sourceUrl,
      rate_date: fx.rateDate,
      updated_at: fx.updatedAt?.toISOString() ?? null,
      age_hours: fx.ageHours,
      stale: fx.stale,
    };
  }

  /** GET /admin/rc/limits. */
  async limitsView() {
    const e = await this.effective({ fresh: true });
    const audit = await this.ctx.repos.rc.listAdminAudit(
      ['limits', 'limits_revert_expired'],
      AUDIT_VIEW_LIMIT,
    );
    return {
      currency: e.currency,
      limits: {
        currency: 'USD',
        max_order_usd: dec(e.maxOrderUsdMinor),
        max_day_usd: dec(e.maxDayUsdMinor),
        source: e.source,
        effective_until: e.effectiveUntil?.toISOString() ?? null,
        reverts_to: e.revertsTo
          ? { max_order_usd: dec(e.revertsTo.maxOrderUsdMinor), max_day_usd: dec(e.revertsTo.maxDayUsdMinor) }
          : null,
        clamped_to_ceiling: e.clamped,
      },
      fx: this.fxView(e.fx),
      caps: {
        currency: e.currency,
        order_cap_account_currency: dec(e.caps.maxOrderMinor),
        day_cap_account_currency: dec(e.caps.maxDayMinor),
      },
      ceilings: {
        currency: 'USD',
        max_order_usd: dec(this.s.ceilingOrderUsdMinor),
        max_day_usd: dec(this.s.ceilingDayUsdMinor),
      },
      audit: audit.map((x) => this.auditView(x)),
    };
  }

  /** GET /admin/rc/fx-rate (404 when the account currency is USD). */
  async fxRateView() {
    if (!this.fxApplies)
      throw new RcAdminError('fx_not_applicable', 404, 'The reseller provider account currency is USD');
    const e = await this.effective({ fresh: true });
    const audit = await this.ctx.repos.rc.listAdminAudit(['fx_rate'], AUDIT_VIEW_LIMIT);
    return {
      ...this.fxView(e.fx),
      stale_after_hours: Math.round(this.s.fx.staleAfterMs / HOUR_MS),
      max_change_pct: this.s.fx.maxChangePct,
      bounds: { min: rateToString(this.s.fx.minRateMicros), max: rateToString(this.s.fx.maxRateMicros) },
      fallback_rate: rateToString(this.fallbackRateMicros),
      effective_caps: this.capsView(e),
      audit: audit.map((x) => this.auditView(x)),
    };
  }

  // ---------------------------------------------------------------- idempotency

  private requestIdOf(v: string | undefined): { id: string; given: boolean } {
    if (v === undefined) return { id: this.ctx.ids.next('rcreq'), given: false };
    if (!REQUEST_ID_RE.test(v))
      throw bad('invalid_request_id', 'request_id must match [A-Za-z0-9._:-]{1,100}');
    return { id: v, given: true };
  }

  /** Same request id: same payload → the original result; anything else → 409. */
  private async replay(requestId: string, hash: string, kind: 'limits' | 'fx_rate') {
    const prior = await this.ctx.repos.rc.getAdminAuditByRequestId(requestId);
    if (!prior) return null;
    if (prior.kind !== kind || prior.requestHash !== hash)
      throw new RcAdminError(
        'request_id_conflict',
        409,
        'This request_id was already used with a different payload',
      );
    return prior;
  }

  // ---------------------------------------------------------------- caps

  async setLimits(input: SetLimitsInput): Promise<SetLimitsResult> {
    const order = input.orderUsd === undefined ? null : parsePositiveUsdMinor(input.orderUsd);
    const day = input.dayUsd === undefined ? null : parsePositiveUsdMinor(input.dayUsd);
    if (input.orderUsd !== undefined && order === null)
      throw bad('invalid_amount', 'max_order_usd must be a positive USD amount with at most 2 decimals');
    if (input.dayUsd !== undefined && day === null)
      throw bad('invalid_amount', 'max_day_usd must be a positive USD amount with at most 2 decimals');
    if (order === null && day === null) throw bad('amount_required', 'Give max_order_usd and/or max_day_usd');
    const reason = boundedText(input.reason, 500, 'invalid_reason', 'reason');
    const requestedBy = boundedText(input.requestedBy, 120, 'invalid_requested_by', 'requested_by');
    let until: Date | null = null;
    if (input.effectiveUntil !== undefined) {
      const t = ISO_INSTANT_RE.test(input.effectiveUntil) ? Date.parse(input.effectiveUntil) : Number.NaN;
      if (!Number.isFinite(t))
        throw bad('invalid_effective_until', 'effective_until must be an ISO 8601 instant with a time zone');
      until = new Date(t);
    }
    const req = this.requestIdOf(input.requestId);
    const hash = sha256({
      kind: 'limits',
      order,
      day,
      until: until?.toISOString() ?? null,
      reason,
      requestedBy,
    });
    if (req.given && !input.dryRun) {
      const prior = await this.replay(req.id, hash, 'limits');
      if (prior) return this.limitsResultFromAudit(prior);
    }
    const now = this.ctx.clock.now();
    if (until && (until.getTime() <= now.getTime() || until.getTime() > now.getTime() + MAX_TEMPORARY_MS))
      throw bad('invalid_effective_until', 'effective_until must be in the future and at most 30 days ahead');
    await this.revertIfExpired();

    const plan = async (repos: Repos) => {
      const cur = this.usdFrom(await repos.rc.getLimits());
      const next = { order: order ?? cur.order, day: day ?? cur.day };
      if (next.order > next.day)
        throw bad('order_exceeds_day', 'The per-order cap cannot exceed the daily cap');
      if (next.order > this.s.ceilingOrderUsdMinor || next.day > this.s.ceilingDayUsdMinor)
        throw bad(
          'above_ceiling',
          `Caps above the ceilings (USD ${dec(this.s.ceilingOrderUsdMinor)} per order, USD ${dec(this.s.ceilingDayUsdMinor)} per day) are refused; ceilings are changed in the deployment configuration`,
        );
      if (
        next.order === cur.order &&
        next.day === cur.day &&
        (until?.getTime() ?? null) === (cur.until?.getTime() ?? null)
      )
        throw bad('no_change', 'These are already the caps in force');
      // A temporary raise remembers the permanent values (those of an active raise stay the permanent ones).
      const permanent = cur.revertsTo
        ? { order: cur.revertsTo.maxOrderUsdMinor, day: cur.revertsTo.maxDayUsdMinor }
        : { order: cur.order, day: cur.day };
      const fx = await this.fxFrom(repos);
      const caps = convertCaps({ maxOrderUsdMinor: next.order, maxDayUsdMinor: next.day }, fx.rateMicros);
      const old = {
        max_order_usd: dec(cur.order),
        max_day_usd: dec(cur.day),
        effective_until: cur.until?.toISOString() ?? null,
        source: cur.source,
      };
      const neu: UsdLimits = {
        max_order_usd: dec(next.order),
        max_day_usd: dec(next.day),
        effective_until: until?.toISOString() ?? null,
      };
      const effectiveCaps: EffectiveCapsView = {
        currency: this.s.accountCurrency,
        fx_rate: rateToString(fx.rateMicros),
        order_cap: dec(caps.maxOrderMinor),
        day_cap: dec(caps.maxDayMinor),
      };
      return { next, permanent, old, neu, effectiveCaps };
    };

    if (input.dryRun) {
      const p = await plan(this.ctx.repos);
      return {
        status: 'dry_run',
        replayed: false,
        request_id: req.id,
        audit_id: null,
        currency: 'USD',
        old: p.old,
        new: p.neu,
        effective_caps: p.effectiveCaps,
      };
    }

    const auditId = this.ctx.ids.next('rcadm');
    const outcome = await this.serialize(() =>
      this.ctx.tx.run(async (tx) => {
        await tx.rc.lockState();
        // A concurrent twin may have committed while we waited for the lock.
        if (req.given) {
          const prior = await tx.rc.getAdminAuditByRequestId(req.id);
          if (prior) {
            if (prior.kind !== 'limits' || prior.requestHash !== hash)
              throw new RcAdminError(
                'request_id_conflict',
                409,
                'This request_id was already used with a different payload',
              );
            return { kind: 'replay' as const, audit: prior };
          }
        }
        const p = await plan(tx);
        await tx.rc.insertAdminAudit({
          id: auditId,
          requestId: req.id,
          kind: 'limits',
          oldValue: { currency: 'USD', ...p.old },
          newValue: {
            currency: 'USD',
            ...p.neu,
            reverts_to: until
              ? { max_order_usd: dec(p.permanent.order), max_day_usd: dec(p.permanent.day) }
              : null,
            effective_caps: p.effectiveCaps,
          },
          forced: false,
          effectiveUntil: until,
          requestedBy,
          reason,
          actor: input.actor,
          requestHash: hash,
          createdAt: now,
        });
        await tx.rc.upsertLimits({
          maxOrderUsdMinor: p.next.order,
          maxDayUsdMinor: p.next.day,
          effectiveUntil: until,
          previousOrderUsdMinor: until ? p.permanent.order : null,
          previousDayUsdMinor: until ? p.permanent.day : null,
          updatedAt: now,
          auditId,
        });
        return { kind: 'done' as const, plan: p };
      }),
    );
    if (outcome.kind === 'replay') return this.limitsResultFromAudit(outcome.audit);
    const p = outcome.plan;
    this.invalidate();
    this.ctx.logger.info('rc caps changed', { outcome: 'limits', auditId, actor: input.actor });
    this.notifyLimits({
      kind: 'limits',
      old: {
        max_order_usd: p.old.max_order_usd,
        max_day_usd: p.old.max_day_usd,
        effective_until: p.old.effective_until,
      },
      new: p.neu,
      order_cap: p.effectiveCaps.order_cap,
      day_cap: p.effectiveCaps.day_cap,
      fx_rate: p.effectiveCaps.fx_rate,
      requested_by: requestedBy,
      reason,
      request_id: req.id,
      actor: input.actor,
    });
    return {
      status: 'ok',
      replayed: false,
      request_id: req.id,
      audit_id: auditId,
      currency: 'USD',
      old: p.old,
      new: p.neu,
      effective_caps: p.effectiveCaps,
    };
  }

  private limitsResultFromAudit(a: RcAdminAuditEntry): SetLimitsResult {
    const o = (a.oldValue ?? {}) as Record<string, unknown>;
    const n = a.newValue as Record<string, unknown>;
    return {
      status: 'ok',
      replayed: true,
      request_id: a.requestId,
      audit_id: a.id,
      currency: 'USD',
      old: {
        max_order_usd: String(o.max_order_usd),
        max_day_usd: String(o.max_day_usd),
        effective_until: (o.effective_until as string | null) ?? null,
        source: String(o.source),
      },
      new: {
        max_order_usd: String(n.max_order_usd),
        max_day_usd: String(n.max_day_usd),
        effective_until: (n.effective_until as string | null) ?? null,
      },
      effective_caps: n.effective_caps as EffectiveCapsView,
    };
  }

  // ---------------------------------------------------------------- FX rate

  async setFx(input: SetFxInput): Promise<SetFxResult> {
    if (!this.fxApplies)
      throw new RcAdminError('fx_not_applicable', 404, 'The reseller provider account currency is USD');
    if (input.currencyPair !== this.pair)
      throw bad('invalid_pair', `Only ${this.pair} is supported (the reseller provider account currency)`);
    const rate = parseRateMicros6(input.rate);
    if (rate === null) throw bad('invalid_rate', 'rate must be a positive decimal with at most 6 decimals');
    const sourceUrl = typeof input.sourceUrl === 'string' ? input.sourceUrl.trim() : '';
    let urlOk = sourceUrl.length <= 300 && URL.canParse(sourceUrl);
    if (urlOk) {
      const u = new URL(sourceUrl);
      urlOk = u.protocol === 'https:' && !u.username && !u.password && !!u.hostname;
    }
    if (!urlOk) throw bad('invalid_source_url', 'source_url must be an https URL of at most 300 characters');
    const rateDate = typeof input.rateDate === 'string' ? input.rateDate : '';
    if (
      !RATE_DATE_RE.test(rateDate) ||
      new Date(`${rateDate}T00:00:00Z`).toISOString().slice(0, 10) !== rateDate
    )
      throw bad('invalid_rate_date', 'rate_date must be a calendar date YYYY-MM-DD');
    const reason = boundedText(input.reason, 500, 'invalid_reason', 'reason');
    const requestedBy = boundedText(input.requestedBy, 120, 'invalid_requested_by', 'requested_by');
    const force = input.force === true;
    const req = this.requestIdOf(input.requestId);
    const hash = sha256({
      kind: 'fx_rate',
      pair: this.pair,
      rate: String(rate),
      sourceUrl,
      rateDate,
      reason,
      requestedBy,
      force,
    });
    if (req.given && !input.dryRun) {
      const prior = await this.replay(req.id, hash, 'fx_rate');
      if (prior) return this.fxResultFromAudit(prior);
    }
    const now = this.ctx.clock.now();
    const today = boliviaDay(now);
    if (rateDate > today || rateDate < addBoliviaDays(today, -MAX_RATE_AGE_DAYS))
      throw bad(
        'invalid_rate_date',
        `rate_date must not be in the future nor older than ${MAX_RATE_AGE_DAYS} days`,
      );
    if (rate < this.s.fx.minRateMicros || rate > this.s.fx.maxRateMicros)
      throw bad(
        'rate_out_of_bounds',
        `rate must be between ${rateToString(this.s.fx.minRateMicros)} and ${rateToString(this.s.fx.maxRateMicros)} (OT_RC_FX_MIN/OT_RC_FX_MAX)`,
      );

    const plan = async (repos: Repos) => {
      const fx = await this.fxFrom(repos);
      const exceeded = exceedsChange(fx.rateMicros, rate, this.s.fx.maxChangePct);
      if (exceeded && !force)
        throw new RcAdminError(
          'fx_change_too_large',
          409,
          `The rate changes more than ±${this.s.fx.maxChangePct} % vs ${rateToString(fx.rateMicros)}; needs force with a reason of at least ${FORCE_REASON_MIN} characters`,
        );
      if (exceeded && reason.length < FORCE_REASON_MIN)
        throw bad(
          'force_reason_too_short',
          `A forced change needs a reason of at least ${FORCE_REASON_MIN} characters`,
        );
      const usd = this.usdFrom(await repos.rc.getLimits());
      const caps = convertCaps({ maxOrderUsdMinor: usd.order, maxDayUsdMinor: usd.day }, rate);
      return {
        previous: fx,
        forced: exceeded,
        changePct: bpsToPct(changeBasisPoints(fx.rateMicros, rate)),
        old: {
          rate: rateToString(fx.rateMicros),
          source: fx.source,
          source_url: fx.sourceUrl,
          rate_date: fx.rateDate,
        },
        neu: { rate: rateToString(rate), source_url: sourceUrl, rate_date: rateDate },
        effectiveCaps: {
          currency: this.s.accountCurrency,
          fx_rate: rateToString(rate),
          order_cap: dec(caps.maxOrderMinor),
          day_cap: dec(caps.maxDayMinor),
        } satisfies EffectiveCapsView,
      };
    };

    const result = (p: Awaited<ReturnType<typeof plan>>, status: 'ok' | 'dry_run', auditId: string | null) =>
      ({
        status,
        replayed: false,
        request_id: req.id,
        audit_id: auditId,
        pair: this.pair,
        old: p.old,
        new: p.neu,
        change_pct: p.changePct,
        forced: p.forced,
        effective_caps: p.effectiveCaps,
      }) satisfies SetFxResult;

    if (input.dryRun) return result(await plan(this.ctx.repos), 'dry_run', null);

    const auditId = this.ctx.ids.next('rcadm');
    const outcome = await this.serialize(() =>
      this.ctx.tx.run(async (tx) => {
        await tx.rc.lockState();
        if (req.given) {
          const prior = await tx.rc.getAdminAuditByRequestId(req.id);
          if (prior) {
            if (prior.kind !== 'fx_rate' || prior.requestHash !== hash)
              throw new RcAdminError(
                'request_id_conflict',
                409,
                'This request_id was already used with a different payload',
              );
            return { kind: 'replay' as const, audit: prior };
          }
        }
        const p = await plan(tx);
        await tx.rc.insertAdminAudit({
          id: auditId,
          requestId: req.id,
          kind: 'fx_rate',
          oldValue: { pair: this.pair, ...p.old },
          newValue: { pair: this.pair, ...p.neu, change_pct: p.changePct, effective_caps: p.effectiveCaps },
          forced: p.forced,
          effectiveUntil: null,
          requestedBy,
          reason,
          actor: input.actor,
          requestHash: hash,
          createdAt: now,
        });
        const row: RcFxRateRow = {
          pair: this.pair,
          rateMicros: rate,
          sourceUrl,
          rateDate,
          updatedAt: now,
          auditId,
        };
        await tx.rc.upsertFxRate(row);
        return { kind: 'done' as const, plan: p };
      }),
    );
    if (outcome.kind === 'replay') return this.fxResultFromAudit(outcome.audit);
    const p = outcome.plan;
    this.invalidate();
    const changed = p.previous.rateMicros !== rate;
    this.ctx.logger.info('rc fx rate recorded', {
      outcome: changed ? 'changed' : 'confirmed',
      auditId,
      actor: input.actor,
      forced: p.forced,
    });
    // A confirmation of the same rate is audited and refreshes the age; only a new rate notifies finance.
    if (changed)
      this.alerts.track('rc.fx_rate.changed', async () =>
        this.alerts.fxChanged(
          {
            pair: this.pair,
            old_rate: p.old.rate,
            rate: p.neu.rate,
            change_pct: p.changePct,
            source_url: sourceUrl,
            rate_date: rateDate,
            updated_at: now.toISOString(),
            age_hours: 0,
            forced: p.forced,
            requested_by: requestedBy,
            reason,
            request_id: req.id,
            actor: input.actor,
          },
          await this.ctx.repos.rc.sumActiveReservations(this.ctx.clock.now(), this.s.accountCurrency),
        ),
      );
    return result(p, 'ok', auditId);
  }

  private fxResultFromAudit(a: RcAdminAuditEntry): SetFxResult {
    const o = (a.oldValue ?? {}) as Record<string, unknown>;
    const n = a.newValue as Record<string, unknown>;
    return {
      status: 'ok',
      replayed: true,
      request_id: a.requestId,
      audit_id: a.id,
      pair: String(n.pair),
      old: {
        rate: String(o.rate),
        source: String(o.source),
        source_url: (o.source_url as string | null) ?? null,
        rate_date: (o.rate_date as string | null) ?? null,
      },
      new: { rate: String(n.rate), source_url: String(n.source_url), rate_date: String(n.rate_date) },
      change_pct: String(n.change_pct),
      forced: a.forced,
      effective_caps: n.effective_caps as EffectiveCapsView,
    };
  }
}
