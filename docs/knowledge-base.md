# Knowledge base

[English](knowledge-base.md) · [Español](knowledge-base.es.md)

The knowledge base (KB) holds the business's **explanations**: policies, FAQs, scripts, product sheets
and contract summaries. Agents query it with `search_knowledge` and `get_policy`; quotes attach the exact
policy versions the customer must accept.

> **HARD RULE.** Prices, FX rates, buffers, quote amounts and expiry, payment or activation status,
> balances and ledger figures **never** live in the KB. Policy text may explain _how_ quoting works, never
> the amount. Agents get figures and states only from `get_prices`, `get_quote` and `get_order_status`.

## Document format

One markdown file per document: YAML front-matter, then a markdown body (at least 20 characters).
Schema: `src/domain/kb/document.ts` (unknown keys are rejected).

```markdown
---
doc_id: policy.quote-validity.en
kind: policy
title: Quote and charge validity
locale: en
product_type: null
policy_key: quote-validity
source: Contract template v1
valid_from: 2026-12-01T00:00:00Z
facts:
  expired_qr_never_reopened: true
---

## How a quote works

Every quote has a limited validity computed by the system and shown in the quote itself…
```

| Field          | Required | Rules                                                                                                                                                 |
| -------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doc_id`       | yes      | `^[a-z0-9][a-z0-9._-]{2,120}$`; stable across versions; unique within a corpus                                                                        |
| `kind`         | yes      | `policy`, `faq`, `script`, `product_sheet`, `contract_summary`                                                                                        |
| `title`        | yes      | 3–200 chars                                                                                                                                           |
| `locale`       | yes      | `es`, `en`, `es-BO`, …                                                                                                                                |
| `product_type` | no       | product type id, or `null` for global documents                                                                                                       |
| `policy_key`   | no       | `^[a-z0-9-]{2,80}$`; **only for `kind: policy`**; key used by `get_policy` and quote disclosure (e.g. `refunds`, `quote-validity`, `workspace-terms`) |
| `source`       | yes      | provenance label (contract, version), 1–300 chars                                                                                                     |
| `valid_from`   | no       | ISO date/time; defaults to publish time                                                                                                               |
| `facts`        | no       | map of `snake_case` keys to scalar values (string ≤ 200, number, boolean); normative facts versioned with the document                                |

Files starting with `_` and `README.md` are ignored. Examples (fictitious): `kb/examples/`.

## Example order sequence

The examples in `kb/examples/` are fictitious templates ("Example Reseller"); figures and states always
come from the tools, never from the KB. They describe the same order sequence for web chat and WhatsApp:

1. Eligibility (product, quantity, domain).
2. Quote (total and validity from the system).
3. Explicit acceptance of the terms.
4. Administrator e-mail on the customer's domain, asked on its own, before payment.
5. Invoice details (tax ID and business name); left blank means no invoice and never blocks the purchase.
6. Contact (web: e-mail required, mobile optional; WhatsApp: the number is the contact, e-mail optional),
   read back and confirmed. Over voice, details are typed in the chat, not dictated.
7. QR. If it fails: no charge, one retry with the same quote, then a person or later.
8. E-mail notices of confirmed payment and active licence (no WhatsApp notices are promised until enabled).
9. Administrator account creation, domain verification (TXT) and MX records in the customer's DNS.

The QR is never issued without a confirmed contact.

## Versioning and validity

- Publishing is **idempotent by content hash**: sha256 over the normalized content and every
  meaning-bearing field (`doc_id`, kind, title, locale, product type, policy key, source, sorted facts).
  An unchanged document is reported as `unchanged`.
- A changed document becomes a new **version** (n+1) with status `active`; the previous version is retired
  with `valid_to` = new `valid_from` (if the new `valid_from` is not after the old one, publish time is
  used). Only one active version per `doc_id` exists.
- `as_of` (on `search_knowledge` and `get_policy`) selects the versions that were in force at that instant,
  so you can answer "what did the policy say when the customer bought?".
- Quotes store `{doc_id, version, content_hash}` of each disclosed policy; `accept_quote_terms` must echo
  them exactly.

## Retrieval

1. Documents are split into chunks (~900 chars, on headings/paragraphs), each prefixed with the title and
   nearest heading.
2. Each chunk is embedded (`vector(256)`, pgvector HNSW cosine index) and indexed as a `tsvector` (GIN).
3. A query retrieves candidates by vector similarity and full-text rank among documents valid at `as_of`,
   filtered by product type and locale (falls back to any locale if nothing matches).
4. Rankings are fused with **reciprocal rank fusion** (k = 60).
5. Confidence per fragment = 0.6 × vector similarity + 0.4 × query-term coverage.
6. If the top confidence is below `KB_MIN_CONFIDENCE`, the response is `confirmed: false` with no fragments
   and guidance to not answer and offer a human handoff / `escalate_to_human`. Otherwise up to 4
   fragments are returned with citations (`doc_id`, `version`, `chunk_id`, `title`, `kind`,
   `product_type`, `valid_from`, `valid_to`, `content_hash`).
7. Every response includes `as_of`, `structured_data_notice` and `use_tools_for` (e.g. `["get_prices"]`
   when the query asks for a price, `["get_order_status"]` when it asks for payment/order status).

`get_policy` returns the policy in force for a key (product-specific first, then global; preferring the
requested locale), or `confirmed: false` if none exists.

`KB_MIN_CONFIDENCE` defaults to **0.30**, tuned for the local hashing embedder. **Re-tune it when switching
to a real embedding model** (score a set of known questions and unrelated questions and pick a threshold
that separates them).

## Linter (no figures)

`src/domain/kb/lint.ts` rejects a document if its title, content or facts match any rule:

| Rule                                                | Catches                                                                                |
| --------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `currency_before_number` / `number_before_currency` | currency words or symbols next to numbers (Bs, BOB, USD, $, €, dólares, bolivianos, …) |
| `price_keyword_with_number`                         | price/cost/amount words followed by a number                                           |
| `fx_rate`                                           | exchange-rate words followed by a number                                               |
| `percentage_markup`                                 | buffer/margin/commission/fee/discount followed by a percentage                         |
| `percentage_before_markup`                          | a percentage followed by buffer/margin/commission/fee/discount                         |
| `balance_or_ledger_figure`                          | balance/ledger words followed by a number                                              |
| `money_fact`                                        | a numeric value in `facts` under a money-like key (price, fee, buffer, rate, balance…) |

Write durations and counts in words or keep them out of the KB when they look like figures; if a rule
fires on legitimate text, rephrase.

## Commands

```bash
pnpm kb:lint [--dir kb/examples]
```

Parses front-matter and applies the linter in memory (no database). Prints `{ ok, documents, rejected }`;
exit code 2 if anything is rejected.

```bash
pnpm kb:sync --dir <path> [--source <label>] [--dry-run]
```

- Publishes new or changed documents (idempotent by content hash); unchanged ones are reported.
- `--source` (default `private`) labels the corpus; documents of **the same source** that are no longer in
  the directory are **retired**. Documents from other sources are untouched.
- If **any** file is invalid or rejected by the linter, **nothing is retired** (a broken corpus must not
  silently remove policies) and the exit code is **2**.
- `--dry-run` parses and lints only (works without a database). Otherwise `STORAGE=postgres` is required.
- Prints a report: `published`, `unchanged`, `retired`, `rejected`.

## Running sync as a job

The real corpus is private and lives outside git (`kb/private/` is git-ignored). Mount it read-only into a
one-off container that uses the same image and environment as the service:

```bash
# run inside the application image, with the corpus mounted at /app/kb/private
node dist/cli/kb-sync.js --dir /app/kb/private --source private --dry-run   # validate
node dist/cli/kb-sync.js --dir /app/kb/private --source private             # publish
```

Treat exit code 2 as a failed job. Only operators (the board) run sync; agents have no KB write path.
`KB_SEED_EXAMPLES=true` loads `kb/examples/` at startup for development and is rejected in production.

## Embeddings

| `EMBEDDINGS_PROVIDER` | Behaviour                                                                                                                                                                                |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hashing` (default)   | Deterministic local feature hashing (unigrams, bigrams, char trigrams). No network; lexical rather than semantic quality. Model label `local-hashing-v1`.                                |
| `openai-compatible`   | `POST {EMBEDDINGS_BASE_URL}/embeddings` with `EMBEDDINGS_API_KEY` and `EMBEDDINGS_MODEL`, requesting `dimensions = EMBEDDINGS_DIM`. Document text and queries are sent to that provider. |

With `STORAGE=postgres`, `EMBEDDINGS_DIM` must be **256** (the column is `vector(256)`; changing it needs a
migration). Each document version records the `embedding_model` that produced its vectors: after
switching provider or model, simply run `pnpm kb:sync` again — unchanged documents embedded with a
different model are re-embedded as a new version (idempotency is by content hash **and** model). Then
re-tune `KB_MIN_CONFIDENCE`.

## Required policies

`KB_REQUIRED_POLICY_KEYS` (default `refunds,quote-validity`) plus each product plugin's
`requiredPolicyKeys` must be published for quoting to work; otherwise `create_quote` fails with
`policy_not_available`.
