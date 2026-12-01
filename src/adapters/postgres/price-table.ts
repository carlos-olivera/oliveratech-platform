import type pg from 'pg';
import { DomainError } from '../../domain/errors.js';
import { type PriceTable, type PriceTableData, priceTableSchema } from '../../domain/pricing/price-table.js';

/** Active price table from the `price_tables` table, cached briefly. Written only by the board CLI. */
export class PgPriceTable implements PriceTable {
  private cache: { data: PriceTableData; at: number } | null = null;
  constructor(
    private readonly pool: pg.Pool,
    private readonly ttlMs = 60_000,
  ) {}

  async load(): Promise<PriceTableData> {
    if (this.cache && Date.now() - this.cache.at < this.ttlMs) return this.cache.data;
    const r = await this.pool.query('SELECT data FROM price_tables WHERE active LIMIT 1');
    if (!r.rows[0]) throw new DomainError('price_not_configured', 'No active price table');
    const data = priceTableSchema.parse(r.rows[0].data);
    this.cache = { data, at: Date.now() };
    return data;
  }

  /** Board CLI: inserts a validated version and activates it atomically. */
  static async activate(pool: pg.Pool, raw: unknown, by: string): Promise<string> {
    const data = priceTableSchema.parse(raw);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE price_tables SET active = false WHERE active');
      await client.query(
        'INSERT INTO price_tables (version, data, active, created_by, created_at) VALUES ($1, $2, true, $3, now())',
        [data.version, JSON.stringify(data), by],
      );
      await client.query('COMMIT');
      return data.version;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
}
