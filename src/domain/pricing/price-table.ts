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
        })
        .strict(),
    ),
  })
  .passthrough();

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

  const forSku = table.prices.filter((p) => p.productType === productType && p.sku === sku.sku);
  const entry =
    forSku.find((p) => p.operation === operation) ?? forSku.find((p) => p.operation === undefined);
  if (!entry)
    throw new DomainError('price_not_configured', `No price configured for ${productType}/${sku.sku}`);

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
