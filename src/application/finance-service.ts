import { DomainError, notFound } from '../domain/errors.js';
import { formatMoney } from '../domain/money.js';
import type { AppContext } from './context.js';

/** Read-only finance views for finance_supervisor / ceo, plus code-only ledger corrections (board). */
export class FinanceService {
  constructor(private readonly ctx: AppContext) {}

  /** Totals aggregated by the store (no row cap, no in-memory truncation). */
  async ledgerSummary(q: { from?: Date; to?: Date }) {
    const totals = await this.ctx.repos.ledgerReader.summarize({ from: q.from, to: q.to });
    return {
      from: q.from?.toISOString() ?? null,
      to: q.to?.toISOString() ?? null,
      totals: totals.map((t) => ({
        ...t,
        display: formatMoney({ amountMinor: t.sumMinor, currency: t.currency }),
      })),
      entries: totals.reduce((n, t) => n + t.count, 0),
      // SIAT invoice jobs (counts only): issued, in contingency, waiting for a human.
      invoicing: Object.fromEntries(
        (await this.ctx.repos.invoiceJobs.countByStatus()).map((x) => [x.status, x.count]),
      ),
      notice:
        'payment_received = gross of verified payments; settlement_reported amount = provider-reported net (commission only from settlements).',
    };
  }

  async settlementInfo() {
    let provider: Record<string, unknown>;
    try {
      const s = await this.ctx.payments.getLatestSettlement();
      provider = { ...s, source: 'provider_read_only_backup' };
    } catch {
      provider = { source: 'unavailable' };
    }
    // Newest first, regardless of ledger size.
    const local = (await this.ctx.repos.ledgerReader.listRecentByKind('settlement_reported', 5)).map((e) => ({
      at: e.at.toISOString(),
      refs: e.refs,
      net_minor: e.amountMinor,
      currency: e.currency,
    }));
    return {
      latest_from_provider: provider,
      recorded_settlements: local,
      notice:
        'Binding proof of payout = provider settlement + bank statement. Reconciliation is at batch level only.',
    };
  }

  /**
   * Board-only correction: appends a reversing entry. The original entry is never modified. The
   * reversal keeps the provider reference so reconciliation can exclude the reversed entry.
   */
  async reverseEntry(entryId: string, reason: string, boardActor: string) {
    const { repos, clock } = this.ctx;
    const original = await repos.ledgerReader.get(entryId);
    if (!original) throw notFound('Ledger entry', entryId);
    if (original.kind === 'reversal')
      throw new DomainError('invalid_input', 'Cannot reverse a reversal; append a new entry');
    if (await repos.ledgerReader.findReversalOf(entryId))
      throw new DomainError('conflict', 'Entry already reversed');
    return repos.ledger.append(
      {
        kind: 'reversal',
        orderId: original.orderId,
        amountMinor: -original.amountMinor,
        currency: original.currency,
        refs: {
          reversedKind: original.kind,
          ...(original.refs.paymentProvider ? { paymentProvider: original.refs.paymentProvider } : {}),
        },
        reversesEntryId: original.id,
        memo: reason.slice(0, 200),
        createdBy: boardActor,
      },
      clock.now(),
    );
  }
}
