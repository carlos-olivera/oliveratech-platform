import { z } from 'zod';
import { DomainError } from '../errors.js';
import { convertMinor, parseRateMicros, toSafeNumber } from '../money.js';
import type { FxApplied } from '../model.js';
import type { SkuDefinition } from '../products/plugin.js';

/**
 * The price table is configuration loaded by code (a JSON file or the `price_table` DB table). It is
 * the ONLY source of prices. MCP tools never accept amounts, prices, FX rates or buffers as input.
 */
export const priceTableSchema = z
  .object({
    version: z.string().min(1).max(64),
    chargeCurrency: z.string().regex(/^[A-Z]{3}$/),
    fx: z
      .array(
        z
          .object({
            from: z.string().regex(/^[A-Z]{3}$/),
            to: z.string().regex(/^[A-Z]{3}$/),
            rate: z.string().regex(/^\d{1,9}(\.\d{1,6})?$/),
            bufferBps: z.number().int().min(0).max(5000),
          })
          .strict(),
      )
      .default([]),
    prices: z.array(
      z
        .object({
          productType: z.string().min(1),
          sku: z.string().min(1),
          currency: z.string().regex(/^[A-Z]{3}$/),
          unitPriceMinor: z.number().int().positive(),
          /**
           * Optional. An entry without `operation` applies to both new sales and renewals. When both an
           * operation-specific entry and a generic one exist, the operation-specific one wins.
           */
          operation: z.enum(['new', 'renewal']).optional(),
          /**
           * Optional term in months this unit price is for (e.g. `1` for the monthly workspace plan). An entry
           * without `termMonths` applies ONLY to the SKU's default term (its first allowed term), so a
           * non-default term is quotable only with an explicit entry — never with the default term's
           * per-month price.
           */
          termMonths: z.number().int().positive().max(120).optional(),
        })
        .strict(),
    ),
  })
  .passthrough()
  .superRefine((t, ctx) => {
    // Term-specific entries are new: an ambiguous pair (same product, SKU, operation and term) is rejected.
    const seen = new Set<string>();
    t.prices.forEach((p, i) => {
      if (p.termMonths === undefined) return;
      const key = `${p.productType}/${p.sku}/${p.operation ?? '*'}/${p.termMonths}`;
      if (seen.has(key))
        ctx.addIssue({
          code: 'custom',
          path: ['prices', i],
          message: `duplicate price entry for ${p.productType}/${p.sku} (${p.operation ?? 'any operation'}, ${p.termMonths} months)`,
        });
      seen.add(key);
    });
  });

export type PriceTableData = z.infer<typeof priceTableSchema>;

export interface PriceTable {
  load(): Promise<PriceTableData>;
}

export class StaticPriceTable implements PriceTable {
  private readonly data: PriceTableData;
  constructor(data: unknown) {
    this.data = priceTableSchema.parse(data);
  }
  async load(): Promise<PriceTableData> {
    return this.data;
  }
}

export interface PriceComputation {
  productType: string;
  sku: string;
  quantity: number;
  termMonths: number | null;
  billableUnits: number;
  listUnitPriceMinor: number;
  listCurrency: string;
  fx: FxApplied | null;
  amountMinor: number;
  currency: string;
  priceTableVersion: string;
}

type PriceEntry = PriceTableData['prices'][number];

/** Default term of a SKU: its first allowed term (per_unit_month), null for SKUs without terms. */
export function defaultTermMonths(sku: SkuDefinition): number | null {
  return sku.pricingUnit === 'per_unit_month' ? (sku.termsMonths?.[0] ?? 1) : null;
}

/**
 * The price entry for a (SKU, term, operation): an entry for exactly that term wins (operation-specific
 * first, then generic); entries without `termMonths` apply only to the SKU's default term (and to SKUs
 * without terms), operation-specific first. Null = not configured (never derived from another term).
 */
export function selectPriceEntry(
  table: PriceTableData,
  sku: SkuDefinition,
  productType: string,
  term: number | null,
  operation: 'new' | 'renewal',
): PriceEntry | null {
  const forSku = table.prices.filter((p) => p.productType === productType && p.sku === sku.sku);
  const pick = (list: PriceEntry[]) =>
    list.find((p) => p.operation === operation) ?? list.find((p) => p.operation === undefined) ?? null;
  const termSpecific = term === null ? null : pick(forSku.filter((p) => p.termMonths === term));
  if (termSpecific) return termSpecific;
  if (term !== defaultTermMonths(sku)) return null;
  return pick(forSku.filter((p) => p.termMonths === undefined));
}

/**
 * Board `load-prices` check (warnings, the table still loads): entries whose product/SKU is unknown or whose
 * `termMonths` is not offered by the SKU right now (e.g. `termMonths: 1` while WORKSPACE_MONTHLY_ENABLED is
 * off) — such entries are inert until the term is offered.
 */
export function priceTableTermWarnings(
  table: PriceTableData,
  skuOf: (productType: string, sku: string) => SkuDefinition | null,
): string[] {
  const out: string[] = [];
  for (const p of table.prices) {
    const sku = skuOf(p.productType, p.sku);
    if (!sku) out.push(`${p.productType}/${p.sku}: unknown product or SKU`);
    else if (
      p.termMonths !== undefined &&
      !(sku.pricingUnit === 'per_unit_month' && (sku.termsMonths ?? [1]).includes(p.termMonths))
    )
      out.push(`${p.productType}/${p.sku}: term of ${p.termMonths} months is not offered (entry inert)`);
  }
  return out;
}

export function computePrice(
  table: PriceTableData,
  sku: SkuDefinition,
  productType: string,
  quantity: number,
  termMonths: number | null,
  operation: 'new' | 'renewal' = 'new',
): PriceComputation {
  if (!Number.isInteger(quantity) || quantity < sku.minQuantity || quantity > sku.maxQuantity) {
    throw new DomainError(
      'invalid_input',
      `Quantity must be an integer between ${sku.minQuantity} and ${sku.maxQuantity}`,
    );
  }
  let term: number | null = null;
  if (sku.pricingUnit === 'per_unit_month') {
    const allowed = sku.termsMonths ?? [1];
    term = termMonths ?? allowed[0] ?? 1;
    if (!allowed.includes(term)) {
      throw new DomainError('invalid_input', `Term must be one of: ${allowed.join(', ')} months`);
    }
  } else if (termMonths !== null && termMonths !== undefined) {
    throw new DomainError('invalid_input', 'This SKU does not take a term');
  }

  const entry = selectPriceEntry(table, sku, productType, term, operation);
  if (!entry)
    throw new DomainError(
      'price_not_configured',
      `No price configured for ${productType}/${sku.sku}${term !== null ? ` (${term} months)` : ''}`,
    );

  const billableUnits = quantity * (term ?? 1);
  const listTotal = BigInt(entry.unitPriceMinor) * BigInt(billableUnits);

  let amount = listTotal;
  let fx: FxApplied | null = null;
  if (entry.currency !== table.chargeCurrency) {
    const rate = table.fx.find((f) => f.from === entry.currency && f.to === table.chargeCurrency);
    if (!rate) {
      throw new DomainError(
        'price_not_configured',
        `No FX rate configured ${entry.currency}→${table.chargeCurrency}`,
      );
    }
    const micros = parseRateMicros(rate.rate);
    amount = convertMinor(listTotal, micros, BigInt(rate.bufferBps));
    fx = { from: rate.from, to: rate.to, rateMicros: micros.toString(), bufferBps: rate.bufferBps };
  }

  return {
    productType,
    sku: sku.sku,
    quantity,
    termMonths: term,
    billableUnits,
    listUnitPriceMinor: entry.unitPriceMinor,
    listCurrency: entry.currency,
    fx,
    amountMinor: toSafeNumber(amount),
    currency: table.chargeCurrency,
    priceTableVersion: table.version,
  };
}
