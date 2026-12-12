/**
 * HARD RULE: prices, FX rates, buffers, computed quote amounts/expiries, payment or activation status,
 * balances and ledger figures never live in the knowledge base. The ingestion pipeline rejects any
 * document containing price-like content. Policy text may explain HOW quoting works, never the amount.
 */
export interface LintFinding {
  rule: string;
  excerpt: string;
}

const CURRENCY_WORDS =
  '(?:bs\\.?|bob|usd|us\\$|usdt|eur|€|\\$|d[oó]lares?|bolivianos?|euros?|pesos?|soles?|reales?)';
const NUMBER = '\\d[\\d.,\\s]*';
/**
 * A number followed by a time/validity unit is a duration, not an amount: «el enlace vale 24 horas»,
 * «el precio se mantiene 7 días». Used as a negative lookahead right after the digit a keyword rule
 * matched, so the rule keeps scanning for a later figure in the same window («precio por 12 meses: 139»).
 */
const DURATION_AFTER_DIGIT =
  '(?!(?:[.,]?\\d)*\\s?(?:horas?|hrs?|hs|h|d[ií]as?|minutos?|mins?|semanas?|mes(?:es)?|a[ñn]os?|hours?|days?|minutes?|weeks?|months?|years?)(?![\\p{L}\\d]))';

const RULES: Array<{ rule: string; re: RegExp }> = [
  { rule: 'currency_before_number', re: new RegExp(`(?<![\\p{L}])${CURRENCY_WORDS}\\s?${NUMBER}`, 'giu') },
  { rule: 'number_before_currency', re: new RegExp(`\\d[\\d.,]*\\s?${CURRENCY_WORDS}(?![\\p{L}])`, 'giu') },
  {
    rule: 'price_keyword_with_number',
    re: new RegExp(
      `\\b(?:precio|price|cost[oe]?|tarifa|monto|amount|importe|cuesta|costs?|vale)\\b[^.\\n]{0,25}?\\d${DURATION_AFTER_DIGIT}`,
      'giu',
    ),
  },
  {
    rule: 'fx_rate',
    // Not "cotización": in Spanish it also means "quote", which policies legitimately discuss.
    re: /\b(?:tipo de cambio|exchange rate|fx rate|cotizaci[oó]n del d[oó]lar)\b[^.\n]{0,25}?\d/giu,
  },
  {
    rule: 'percentage_markup',
    re: /\b(?:buffer|margen|margin|recargo|markup|surcharge|comisi[oó]n|commission|fee|descuento|discount)\b[^.\n]{0,25}?\d+(?:[.,]\d+)?\s?%/giu,
  },
  {
    // Reversed phrasing: "3% de margen", "2.5 % commission", "10% discount".
    rule: 'percentage_before_markup',
    re: /\d+(?:[.,]\d+)?\s?%\s?(?:de\s+|of\s+|en\s+)?(?:buffer|margen|margin|recargo|markup|surcharge|comisi[oó]n|commission|fee|descuento|discount)\b/giu,
  },
  { rule: 'balance_or_ledger_figure', re: /\b(?:saldo|balance|ledger)\b[^.\n]{0,20}?\d/giu },
];

/** Fact keys that denote money figures; a numeric value under such a key is a price leak. */
const MONEY_FACT_KEY_RE =
  /(?:price|precio|amount|monto|importe|cost|costo|tarifa|fee|commission|comision|buffer|markup|margin|margen|surcharge|recargo|discount|descuento|fx|exchange|cambio|rate|tasa|bps|pct|percent|porcentaje|balance|saldo)/i;

/**
 * Normative facts may hold booleans and references, never figures: a numeric (or numeric-looking)
 * value under a money-like key (e.g. `buffer_bps: 250`, `commission_pct: 2.5`) is rejected.
 */
export function findPriceLikeFacts(facts: Record<string, string | number | boolean>): LintFinding[] {
  const out: LintFinding[] = [];
  for (const [k, v] of Object.entries(facts)) {
    const numeric = typeof v === 'number' || (typeof v === 'string' && /\d/.test(v));
    if (numeric && MONEY_FACT_KEY_RE.test(k))
      out.push({ rule: 'money_fact', excerpt: `${k}: ${String(v)}`.slice(0, 60) });
  }
  return out;
}

export function findPriceLikeContent(text: string): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const { rule, re } of RULES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      findings.push({ rule, excerpt: m[0].trim().slice(0, 60) });
      if (findings.length > 20) return findings;
    }
  }
  return findings;
}

/** Queries that ask for figures that only tools can answer. */
export function detectStructuredIntent(query: string): Array<'get_prices' | 'get_order_status'> {
  const q = query.toLowerCase();
  const out: Array<'get_prices' | 'get_order_status'> = [];
  if (/(precio|price|cu[aá]nto|how much|cost|tarifa|tipo de cambio|exchange|cotiza|monto|amount)/u.test(q)) {
    out.push('get_prices');
  }
  if (/(pagad|paid|pago|payment|estado|status|activ|saldo|balance|mi pedido|my order|orden)/u.test(q)) {
    out.push('get_order_status');
  }
  return out;
}
