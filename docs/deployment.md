# Deployment

The service is a single Node.js process (HTTP server + in-process payment-event worker) plus a few
one-off CLI jobs, backed by PostgreSQL with `pgvector`. It runs on any generic container host behind
HTTPS.

## 1. Build the image

The repository's `Dockerfile` is multi-stage (install + `pnpm build` in a builder stage, production
dependencies only in the runtime stage) and runs as a **non-root** user.

```bash
docker build -t oliveratech-platform:0.1.0 .
```

The runtime image must contain `dist/`, `migrations/` and (for development only) `config/` and
`kb/examples/`; paths are resolved relative to `dist/`.

| Purpose       | Command in the image                                                 |
| ------------- | -------------------------------------------------------------------- |
| Service       | `node dist/main.js`                                                  |
| Migrations    | `node dist/cli/migrate.js` (equivalent of `pnpm migrate`)            |
| KB sync       | `node dist/cli/kb-sync.js --dir <path> --source <label> [--dry-run]` |
| Privacy purge | `node dist/cli/privacy-purge.js [--dry-run]`                         |
| Board CLI     | `node dist/cli/board.js <command> …`                                 |

## 2. Environment

`.env.example` documents every variable. Validation happens at boot (`src/config/env.ts`); on error the
process exits naming the variables (never their values).

| Variable                                                                | Default                       | Notes                                                                                      |
| ----------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `NODE_ENV`                                                              | `development`                 | `production` enables the production guards below                                           |
| `HOST` / `PORT`                                                         | `0.0.0.0` / `8080`            |                                                                                            |
| `LOG_LEVEL`                                                             | `info`                        | `debug`, `info`, `warn`, `error`                                                           |
| `STORAGE`                                                               | `memory`                      | `postgres` required in production                                                          |
| `DATABASE_URL`                                                          | —                             | required with `postgres`                                                                   |
| `DATABASE_SSL`                                                          | `false`                       | `true` verifies the server certificate                                                     |
| `AUTH_MODE`                                                             | `token`                       | `token` (hashed per-agent tokens) or `jwt`                                                 |
| `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_JWKS_URL`                            | —                             | required with `jwt`; JWKS must be https; `sub` = agent id                                  |
| `JWT_ROLE_CLAIM`                                                        | `role`                        | claim holding the agent role                                                               |
| `DEV_BOOTSTRAP_AGENTS`                                                  | `false`                       | dev only: one token per role printed to stderr; rejected in production                     |
| `PAYMENT_PROVIDER`                                                      | `fake`                        | `kaia-pay` in production (`fake` rejected)                                                 |
| `KAIA_PAY_BASE_URL`                                                     | —                             | `https://sandbox.pay.kaialatam.com` or `https://api.pay.kaialatam.com`                     |
| `KAIA_PAY_API_KEY`                                                      | —                             | secret, `pbk_live_…` / `pbk_test_…`                                                        |
| `KAIA_PAY_WEBHOOK_SECRET`                                               | —                             | secret, `whsec_…`; without it every webhook is rejected                                    |
| `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`                                      | —                             | secret, accepted during rotation                                                           |
| `KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS`                                    | `300`                         | 30–900                                                                                     |
| `KAIA_PAY_QR_DURATION_MINUTES`                                          | provider default              | 1–999                                                                                      |
| `KAIA_PAY_MERCHANT_DISPLAY_NAME`                                        | —                             | ≤ 20 chars                                                                                 |
| `KAIA_PAY_MCP_URL`                                                      | —                             | documentation only; backend uses REST                                                      |
| `WEBHOOK_PATH`                                                          | `/webhooks/payments/kaia-pay` |                                                                                            |
| `PRICE_SOURCE`                                                          | `file`                        | `db` requires Postgres; production requires `db` or an explicit `PRICE_TABLE_FILE`         |
| `PRICE_TABLE_FILE`                                                      | example table                 | never commit real tables                                                                   |
| `QUOTE_VALIDITY_HOURS`                                                  | `24`                          | 1–720                                                                                      |
| `CAP_MAX_QUANTITY`                                                      | `50`                          | over ⇒ `awaiting_human`                                                                    |
| `CAP_MAX_AMOUNT_MINOR`                                                  | `100000`                      | minor units of the charge currency; over ⇒ `awaiting_human`                                |
| `REPLY_WINDOW_HOURS`                                                    | `24`                          | auto-reply window after the last inbound message                                           |
| `PROVIDER_LIMITS_CACHE_SECONDS`                                         | `30`                          | 0–600                                                                                      |
| `RETENTION_DAYS`                                                        | `365`                         | 30–3650                                                                                    |
| `DEFAULT_LOCALE`                                                        | `es`                          |                                                                                            |
| `RATE_LIMIT_PER_MINUTE`                                                 | `60`                          | per agent, per process                                                                     |
| `MCP_MAX_BODY_BYTES`                                                    | `262144`                      |                                                                                            |
| `WEBHOOK_MAX_BODY_BYTES`                                                | `65536`                       |                                                                                            |
| `KB_MIN_CONFIDENCE`                                                     | `0.30`                        | tuned for the hashing embedder; re-tune for a real model                                   |
| `KB_REQUIRED_POLICY_KEYS`                                               | `refunds,quote-validity`      |                                                                                            |
| `KB_SEED_EXAMPLES`                                                      | `false`                       | rejected in production                                                                     |
| `EMBEDDINGS_PROVIDER`                                                   | `hashing`                     | or `openai-compatible` (+ `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_MODEL`) |
| `EMBEDDINGS_DIM`                                                        | `256`                         | must be 256 with Postgres                                                                  |
| `DNS_RESOLVER`                                                          | `node`                        | `offline` for tests                                                                        |
| `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES`                                 | empty                         | comma-separated                                                                            |
| `WHATSAPP_ENABLED`                                                      | `false`                       | WhatsApp Cloud API channel; see [whatsapp.md](whatsapp.md) for every `WHATSAPP_*` variable |
| `WHATSAPP_WEBHOOK_PATH`                                                 | `/webhooks/whatsapp`          | route exists only when enabled                                                             |
| `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN` | —                             | secrets, required when enabled                                                             |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`                          | —                             | numeric ids, required when enabled                                                         |
| `WHATSAPP_GRAPH_VERSION`                                                | `v27.0`                       | Graph API version                                                                          |
| `WHATSAPP_FREE_SERVICE_MONTHLY` / `_WARN_AT`                            | `1000` / `800`                | monthly free service messages (UTC month) and warning threshold                            |
| `BOARD_TOKEN` / `BOARD_TOKEN_SHA256` / `BOARD_ACTOR`                    | —                             | board CLI only (see §6)                                                                    |
| `POSTHOG_API_KEY` / `POSTHOG_HOST`                                      | —                             | optional analytics; set both or neither; host https (e.g. `https://eu.i.posthog.com`)      |
| `ANALYTICS_PSEUDONYM_KEY`                                               | —                             | secret ≥ 32 chars; without it PostHog stays disabled (warning at boot)                     |
| `ANALYTICS_SWEEP_SECONDS`                                               | `300`                         | abandonment sweep interval, 30–86400 (only while analytics is enabled)                     |
| `ANALYTICS_RELAY_ENABLED`                                               | `true`                        | landing relay (analytics.md §6); needs `POSTHOG_API_KEY` + `POSTHOG_HOST` only             |
| `ANALYTICS_RELAY_ORIGINS`                                               | apex + `www.` oliveratech.com | exact bare https origins (no pattern; not `WEB_ALLOWED_ORIGINS`)                           |
| `ANALYTICS_RELAY_RATE_PER_MINUTE`                                       | `120`                         | per client IP, 1–10000 (uses `TRUST_PROXY`)                                                |
| `ANALYTICS_RELAY_MAX_BODY_BYTES`                                        | `4096`                        | 256–65536                                                                                  |

Production guards (`NODE_ENV=production`): `STORAGE=postgres`, `PAYMENT_PROVIDER≠fake`,
`DEV_BOOTSTRAP_AGENTS=false`, `KB_SEED_EXAMPLES=false`, `DNS_RESOLVER=node`, and `PRICE_SOURCE=db` or `PRICE_TABLE_FILE` set.
Secrets belong in the host's secret store, never in the image.

## 3. Database

PostgreSQL with the `vector` extension (e.g. the `pgvector/pgvector` images, or a managed Postgres that
offers pgvector). Run migrations before starting a new version:

```bash
node dist/cli/migrate.js        # or: pnpm migrate
```

Each `migrations/NNN_*.sql` file is applied once, in order, in its own transaction, and recorded in
`schema_migrations` together with its sha256. `CREATE EXTENSION vector` may need an administrator; if the
migration role cannot create it, create it once as an admin beforehand.

**Migration policy (append-only).** `001_init.sql` is the baseline schema of the never-deployed initial
version and was finalized before the first public release. From the first public release on,
**001 is frozen and every schema change must be a new migration file** (`002_…sql`, `003_…sql`, …) —
never edit a migration that may have been applied anywhere. Two guards enforce this:

- `migrate()` stores each file's sha256 and **refuses to run** if an already-applied file has changed
  (`Migration NNN_… was modified after being applied`), instead of silently skipping it.
- `migrations/checksums.json` pins the checksum of every migration; `test/unit/migrations.test.ts` fails if
  a file is edited, missing from the manifest, or numbered out of sequence. Append new entries; never
  change existing ones.

### Migration 003 (analytics) — rollout notes

`003_analytics.sql` is **additive only**: it creates `conversation_insights`, `unanswered_questions` and
`analytics_emitted` plus new indexes (`quotes.created_at`, `quotes.valid_until`, `charges.expires_at`
partial, `leads.created_at`). No existing column or row is changed, and the SQL is re-runnable
(`IF NOT EXISTS`). The index builds take a short write lock on those tables (small at this scale); run
`pnpm migrate` in a quiet moment, then deploy the new version. Re-check grants afterwards (the runtime
role needs `SELECT, INSERT, UPDATE, DELETE` on the three new tables).

Rollout on Railway:

1. Run the migration (one-off `node dist/cli/migrate.js`), deploy. With no PostHog variables the release
   behaves exactly as before plus the new DB-backed tools.
2. Only once the PostHog **EU** project exists (project setting "Discard client IP data" on, session
   recording off), set `POSTHOG_API_KEY`, `POSTHOG_HOST=https://eu.i.posthog.com` and
   `ANALYTICS_PSEUDONYM_KEY` together, and redeploy. Check the boot log line `listening … analytics:
"posthog"`.
3. To turn it off again, remove `POSTHOG_API_KEY` and `POSTHOG_HOST`.

### Suggested roles

Separate the migration owner from the runtime role, and deny the runtime role any mutation of the ledger:

```sql
-- run as an administrator; replace the placeholders
CREATE ROLE oat_migrator LOGIN PASSWORD '<strong-password>';
CREATE ROLE oat_app      LOGIN PASSWORD '<strong-password>';
GRANT CREATE, USAGE ON SCHEMA public TO oat_migrator;
GRANT USAGE ON SCHEMA public TO oat_app;

-- after running migrations as oat_migrator:
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO oat_app;
REVOKE UPDATE, DELETE, TRUNCATE ON ledger_entries FROM oat_app;   -- ledger: SELECT, INSERT only
REVOKE ALL ON schema_migrations FROM oat_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO oat_app;
```

Re-check grants after every migration that adds tables (avoid blanket `ALTER DEFAULT PRIVILEGES` that
would re-grant mutations on new ledger-like tables). The ledger triggers additionally reject `UPDATE`,
`DELETE` and `TRUNCATE` for any role. The service and all CLIs use `oat_app`; only `migrate` uses
`oat_migrator`.

### Prices

With `PRICE_SOURCE=db`, load and activate a validated price table (one active version at a time):

```bash
pnpm board load-prices /secure/path/prices.json     # or node dist/cli/board.js load-prices …
```

The active table is cached for 60 s per process.

## 4. Knowledge base sync job

Mount the private corpus (never baked into the image; `kb/private/` is git-ignored) and run:

```bash
node dist/cli/kb-sync.js --dir /app/kb/private --source private --dry-run
node dist/cli/kb-sync.js --dir /app/kb/private --source private
```

Exit code 2 = some document rejected; nothing was retired. See [knowledge-base.md](knowledge-base.md).
Quoting fails closed until the required policies are published.

## 5. Privacy purge (scheduled)

Run daily with the host's scheduler:

```bash
node dist/cli/privacy-purge.js            # add --dry-run to preview the count
```

The purge also applies `RETENTION_DAYS` to `conversation_insights` and `unanswered_questions` and keeps
`analytics_emitted` 90 days (see [analytics.md](analytics.md)).

## 6. Board CLI

Generate the board credential once; keep the token with the operator(s) and put only its hash in the
deployment config:

```bash
TOKEN="$(openssl rand -base64 32)"
printf %s "$TOKEN" | sha256sum            # → BOARD_TOKEN_SHA256 (64 hex chars)
```

Run commands in a one-off container with the deployment environment plus the operator's token:

```bash
BOARD_TOKEN="$TOKEN" BOARD_ACTOR=<operator-label> node dist/cli/board.js list-tasks
BOARD_TOKEN="$TOKEN" node dist/cli/board.js create-agent elevenlabs-web web_attention --token-env ELEVENLABS_MCP_TOKEN
```

`create-agent` prints the agent token once; store it in the agent runtime's secret store immediately.

To avoid showing the token at all, generate it where the agent runtime keeps its secrets and register it by
reference: `BOARD_TOKEN="$TOKEN" OT_MCP_TOKEN_QA=<token from the secret store> node dist/cli/board.js create-agent web-qa qa --token-env OT_MCP_TOKEN_QA`.
Only the hash is stored, the command is idempotent for the same token and role, and the token is never printed.

## 7. Network exposure

| Path                                  | Exposure                                                                                                                                                                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /mcp`                           | to agent runtimes / channel clients (HTTPS, bearer token)                                                                                                                   |
| `POST <WEBHOOK_PATH>`                 | public HTTPS, for the payment provider (signature-verified)                                                                                                                 |
| `GET /healthz`                        | to the host's health checker; returns `{"ok":true}` (liveness only, no DB check)                                                                                            |
| `GET+POST <WHATSAPP_WEBHOOK_PATH>`    | public HTTPS for Meta, only with `WHATSAPP_ENABLED=true` (signature-verified)                                                                                               |
| `POST /webhooks/elevenlabs/post-call` | public HTTPS for ElevenLabs, only with `ELEVENLABS_ENABLED=true` (HMAC-verified)                                                                                            |
| `GET /public/web-agent/status`        | public, for the website widget, only with `ELEVENLABS_ENABLED=true` (CORS allow-list, per-IP rate limit; set `TRUST_PROXY=true` behind a proxy that sets `X-Forwarded-For`) |

Everything else returns 404. Terminate TLS at the host or a reverse proxy; register the webhook URL as
`https://<your-public-host>/webhooks/payments/kaia-pay` (see `pnpm board kaia-pay-webhook-help` and
[payments-kaia-pay.md](payments-kaia-pay.md)). The process handles `SIGTERM` gracefully (10 s).

## 8. Scaling notes

- The MCP endpoint is stateless; any replica can serve any request.
- The **rate limiter is in-process**: with N replicas the effective per-agent limit is N ×
  `RATE_LIMIT_PER_MINUTE` (same for `HANDOFF_RESUME_FAILURES_PER_MINUTE` and
  `PUBLIC_STATUS_RATE_LIMIT_PER_MINUTE`). Put a shared limiter in front if that matters.
- The **payment-event worker is in-process**. The `payment_events` table is the durable queue: events are
  persisted before `200` is returned and drained on arrival and every 30 s, so nothing is lost on restart.
  Each event is claimed inside its processing transaction with `SELECT … FOR UPDATE SKIP LOCKED`, so
  several replicas can drain concurrently without processing the same event twice; unique ledger
  indexes additionally prevent double booking.
- Provider-limit and price-table caches are per process.
