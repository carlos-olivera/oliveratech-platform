# Contributing

[English](CONTRIBUTING.md) · [Español](CONTRIBUTING.es.md)

Thanks for your interest. This project handles real money flows driven by AI agents, so the bar for
changes in the money path is deliberately high.

## Setup

```bash
pnpm install            # Node.js >= 20.19, pnpm as pinned in package.json
cp .env.example .env    # never commit .env
KB_SEED_EXAMPLES=true DEV_BOOTSTRAP_AGENTS=true DNS_RESOLVER=offline pnpm dev
```

For integration tests, start PostgreSQL with pgvector and point `DATABASE_URL` at it:

```bash
docker run --rm -d -p 5432:5432 -e POSTGRES_PASSWORD=dev pgvector/pgvector:pg17
export DATABASE_URL=postgres://postgres:dev@localhost:5432/postgres
```

## Checks (must pass before a PR is merged)

```bash
pnpm lint          # eslint (type-aware) + prettier --check
pnpm check:links   # check tracked Markdown destinations and headings offline
pnpm typecheck
pnpm test          # unit; integration too when DATABASE_URL is set
pnpm kb:lint       # if you touched kb/
```

`pnpm format` applies Prettier.

## Conventions

- **Money is integer minor units** plus an ISO-4217 code. Never use floats for amounts; FX rates are
  fixed-point micros, buffers are basis points. Convert to provider decimals only with
  `minorToDecimalString` / `decimalToMinor`.
- **No MCP tool may accept amounts, prices, FX, currency, payment status or order state** as input, and no
  tool may carry a forbidden capability (`src/mcp/capabilities.ts`). New tools need: a strict zod schema,
  capability tags, an explicit role grant in `src/mcp/roles.ts`, and tests.
- **Order states change only through the state machine** (`src/domain/order/state-machine.ts`); `paid`
  only from the verified webhook path.
- **Any money-path change needs tests**: quoting, charging, webhook verification, payment events,
  settlement, ledger, fulfillment. Include the failure paths (fail closed, escalation).
- **No figures in the KB.** Prices, FX, balances or statuses in `kb/` fail the linter.
- **Migrations are append-only.** `migrations/001_init.sql` is frozen from the first public release: every
  schema change is a new `migrations/NNN_description.sql` (next number, idempotent where possible, e.g.
  `ADD COLUMN IF NOT EXISTS`) plus a new entry in `migrations/checksums.json`. Never edit an existing
  migration or its checksum — the unit test and `migrate()` both reject that (see docs/deployment.md).
  Remember the in-memory adapter and the Postgres adapter must change together, with an integration test.
- **No real data in fixtures, examples or docs**: no real prices, names, phone numbers, e-mails,
  addresses, merchant/account ids, API keys or webhook secrets. Use obvious placeholders
  (`pbk_test_REPLACE_ME`, `whsec_REPLACE_ME`, `example-customer.test`).
- Keep provider-contract assumptions marked `TODO-sync-with-kaia-pay` until verified.
- Logs: pass identifiers, never personal data or secrets; the logger redacts, but do not rely on it.
- TypeScript strict, ES modules, `import type` for types.

## Pull requests

Simple flow, no CLA and no DCO sign-off required:

1. Fork, create a branch, make focused commits.
2. Open a PR describing the change, its risk to the money path (if any) and how it was tested.
3. A maintainer reviews; CI must be green.

By contributing you agree that your contribution is licensed under the MIT License of this repository.

Security issues: do not open a PR or issue — see [SECURITY.md](SECURITY.md).
Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
