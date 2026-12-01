import { readFile } from 'node:fs/promises';
import { type PriceTable, type PriceTableData, priceTableSchema } from '../domain/pricing/price-table.js';

/** Price table from a JSON file (PRICE_TABLE_FILE), validated with the same schema as the DB table. */
export class FilePriceTable implements PriceTable {
  private cache: PriceTableData | null = null;
  constructor(private readonly path: string) {}
  async load(): Promise<PriceTableData> {
    if (!this.cache) this.cache = priceTableSchema.parse(JSON.parse(await readFile(this.path, 'utf8')));
    return this.cache;
  }
}
