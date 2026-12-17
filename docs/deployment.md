# Deployment

[English](deployment.md) · [Español](deployment.es.md)

The service is a single Node.js process (HTTP server + in-process payment-event worker) plus a few
one-off CLI jobs, backed by PostgreSQL with `pgvector`. It runs on any generic container host behind
HTTPS.

## 1. Build the image

The repository's `Dockerfile` is multi-stage (install + `pnpm build` in a builder stage, production
dependencies only in the runtime stage) and runs as a **non-root** user.

```bash
docker build -t oliveratech-platform:0.1.0 .
```

The runtime image contains `dist/` and `migrations/`; `config/` (example price table) and `kb/examples/`
are needed only in development and are not copied. Paths are resolved relative to `dist/`.

| Purpose                | Command in the image                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| Service                | `node dist/main.js`                                                                             |
| Migrations             | `node dist/cli/migrate.js` (equivalent of `pnpm migrate`)                                       |
| KB sync                | `node dist/cli/kb-sync.js --dir <path> --source <label> [--dry-run]`                            |
| Privacy purge          | `node dist/cli/privacy-purge.js [--dry-run]`                                                    |
| Board CLI              | `node dist/cli/board.js <command> …`                                                            |
| Reseller provider CLIs | `node dist/cli/rc-release.js`, `rc-sla-check.js`, `rc-reconcile.js`, `rc-limits.js`, `rc-fx.js` |

## 2. Environment

`.env.example` documents every variable. Validation happens at boot (`src/config/env.ts`); on error the
process exits naming the variables (never their values).

| Variable                                                                | Default                       | Notes                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                              | `development`                 | `production` enables the production guards below                                                                                                                                        |
| `HOST` / `PORT`                                                         | `0.0.0.0` / `8080`            |                                                                                                                                                                                         |
| `LOG_LEVEL`                                                             | `info`                        | `debug`, `info`, `warn`, `error`                                                                                                                                                        |
| `STORAGE`                                                               | `memory`                      | `postgres` required in production                                                                                                                                                       |
| `DATABASE_URL`                                                          | —                             | required with `postgres`                                                                                                                                                                |
| `DATABASE_SSL`                                                          | `false`                       | `true` verifies the server certificate                                                                                                                                                  |
| `AUTH_MODE`                                                             | `token`                       | `token` (hashed per-agent tokens) or `jwt`                                                                                                                                              |
| `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_JWKS_URL`                            | —                             | required with `jwt`; JWKS must be https; `sub` = agent id                                                                                                                               |
| `JWT_ROLE_CLAIM`                                                        | `role`                        | claim holding the agent role                                                                                                                                                            |
| `DEV_BOOTSTRAP_AGENTS`                                                  | `false`                       | dev only: one token per role printed to stderr; rejected in production                                                                                                                  |
| `PAYMENT_PROVIDER`                                                      | `fake`                        | `kaia-pay` in production (`fake` rejected)                                                                                                                                              |
| `KAIA_PAY_BASE_URL`                                                     | —                             | `https://sandbox.pay.kaialatam.com` or `https://api.pay.kaialatam.com`                                                                                                                  |
| `KAIA_PAY_API_KEY`                                                      | —                             | secret, `pbk_live_…` / `pbk_test_…`                                                                                                                                                     |
| `KAIA_PAY_WEBHOOK_SECRET`                                               | —                             | secret, `whsec_…`; without it every webhook is rejected                                                                                                                                 |
| `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`                                      | —                             | secret, accepted during rotation                                                                                                                                                        |
| `KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS`                                    | `300`                         | 30–900                                                                                                                                                                                  |
| `KAIA_PAY_QR_DURATION_MINUTES`                                          | provider default              | 1–999                                                                                                                                                                                   |
| `KAIA_PAY_MERCHANT_DISPLAY_NAME`                                        | —                             | ≤ 20 chars                                                                                                                                                                              |
| `KAIA_PAY_MCP_URL`                                                      | —                             | documentation only; backend uses REST                                                                                                                                                   |
| `WEBHOOK_PATH`                                                          | `/webhooks/payments/kaia-pay` |                                                                                                                                                                                         |
| `PRICE_SOURCE`                                                          | `file`                        | `db` requires Postgres; production requires `db` or an explicit `PRICE_TABLE_FILE`                                                                                                      |
| `PRICE_TABLE_FILE`                                                      | example table                 | never commit real tables                                                                                                                                                                |
| `QUOTE_VALIDITY_HOURS`                                                  | `24`                          | 1–720                                                                                                                                                                                   |
| `CAP_MAX_QUANTITY`                                                      | `50`                          | over ⇒ `awaiting_human`                                                                                                                                                                 |
| `CAP_MAX_AMOUNT_MINOR`                                                  | code default                  | minor units of the charge currency; over ⇒ `awaiting_human`                                                                                                                             |
| `REPLY_WINDOW_HOURS`                                                    | `24`                          | auto-reply window after the last inbound message                                                                                                                                        |
| `PROVIDER_LIMITS_CACHE_SECONDS`                                         | `30`                          | 0–600                                                                                                                                                                                   |
| `RETENTION_DAYS`                                                        | `365`                         | 30–3650                                                                                                                                                                                 |
| `DEFAULT_LOCALE`                                                        | `es`                          |                                                                                                                                                                                         |
| `RATE_LIMIT_PER_MINUTE`                                                 | `60`                          | per agent, per process                                                                                                                                                                  |
| `MCP_MAX_BODY_BYTES`                                                    | `262144`                      |                                                                                                                                                                                         |
| `WEBHOOK_MAX_BODY_BYTES`                                                | `65536`                       |                                                                                                                                                                                         |
| `KB_MIN_CONFIDENCE`                                                     | `0.30`                        | tuned for the hashing embedder; re-tune for a real model                                                                                                                                |
| `KB_REQUIRED_POLICY_KEYS`                                               | `refunds,quote-validity`      |                                                                                                                                                                                         |
| `KB_SEED_EXAMPLES`                                                      | `false`                       | rejected in production                                                                                                                                                                  |
| `EMBEDDINGS_PROVIDER`                                                   | `hashing`                     | or `openai-compatible` (+ `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_MODEL`)                                                                                              |
| `EMBEDDINGS_DIM`                                                        | `256`                         | must be 256 with Postgres                                                                                                                                                               |
| `DNS_RESOLVER`                                                          | `node`                        | `offline` for tests                                                                                                                                                                     |
| `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES`                                 | empty                         | comma-separated                                                                                                                                                                         |
| `WORKSPACE_MONTHLY_ENABLED`                                             | `false`                       | monthly workspace plan (stage 1): adds the 1-month term; see [products.md](products.md)                                                                                                 |
| `WHATSAPP_ENABLED`                                                      | `false`                       | WhatsApp Cloud API channel; see [whatsapp.md](whatsapp.md) for every `WHATSAPP_*` variable                                                                                              |
| `WHATSAPP_WEBHOOK_PATH`                                                 | `/webhooks/whatsapp`          | route exists only when enabled                                                                                                                                                          |
| `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN` | —                             | secrets, required when enabled                                                                                                                                                          |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`                          | —                             | numeric ids, required when enabled                                                                                                                                                      |
| `WHATSAPP_GRAPH_VERSION`                                                | `v27.0`                       | Graph API version                                                                                                                                                                       |
| `WHATSAPP_FREE_SERVICE_MONTHLY` / `_WARN_AT`                            | `1000` / `800`                | monthly free service messages (UTC month) and warning threshold                                                                                                                         |
| `LICENSE_ACTIVE_WA_TEMPLATE`                                            | empty                         | utility template of the licence-active notice; sent only while Meta reports it APPROVED                                                                                                 |
| `WHATSAPP_CONTACT_CODE_TEMPLATE`                                        | empty                         | AUTHENTICATION template (copy-code button) that delivers the code verifying a mobile typed on the web; empty = typed mobiles cannot be verified (e-mail only); needs `WHATSAPP_ENABLED` |
| `OT_WA_REQUIRE_CONTACT_EMAIL`                                           | `true`                        | WhatsApp purchases also need a confirmed contact e-mail before the QR (confirmation by e-mail)                                                                                          |
| `ORDER_LOOKUP_CODE_KEY`                                                 | — (optional, ≥ 32 chars)      | HMAC key of the `find_my_order` one-time codes (`send_order_lookup_code`); unset → derived from `AUTH_CODE_PEPPER`; neither set → code recovery answers unavailable                     |
| `BOARD_TOKEN` / `BOARD_TOKEN_SHA256` / `BOARD_ACTOR`                    | —                             | board CLI only (see §6)                                                                                                                                                                 |
| `POSTHOG_API_KEY` / `POSTHOG_HOST`                                      | —                             | optional analytics; set both or neither; host https (e.g. `https://eu.i.posthog.com`)                                                                                                   |
| `ANALYTICS_PSEUDONYM_KEY`                                               | —                             | secret ≥ 32 chars; without it PostHog stays disabled (warning at boot)                                                                                                                  |
| `ANALYTICS_SWEEP_SECONDS`                                               | `300`                         | abandonment sweep interval, 30–86400 (only while analytics is enabled)                                                                                                                  |
| `ANALYTICS_RELAY_ENABLED`                                               | `true`                        | landing relay (analytics.md §6); needs `POSTHOG_API_KEY` + `POSTHOG_HOST` only                                                                                                          |
| `ANALYTICS_RELAY_ORIGINS`                                               | required in production¹       | exact bare https origins (no pattern; not `WEB_ALLOWED_ORIGINS`)                                                                                                                        |
| `ANALYTICS_RELAY_RATE_PER_MINUTE`                                       | `120`                         | per client IP, 1–10000 (uses `TRUST_PROXY`)                                                                                                                                             |
| `ANALYTICS_RELAY_MAX_BODY_BYTES`                                        | `4096`                        | 256–65536                                                                                                                                                                               |

### Feature groups (documented in their own docs)

Every later feature is **off by default** and validated at boot when switched on (missing secrets stop the
process; the reseller provider credentials are required only with `NODE_ENV=production`). The analytics relay
defaults to `true` but stays inert until `POSTHOG_API_KEY` and `POSTHOG_HOST` are set. Secrets belong in the secret store; the feature docs list each variable with its default.

| Feature                                                      | Switch / main variables                                                                                                                                                                                                                                                                                                                                                                                    | Details                                                              |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| WhatsApp Cloud API                                           | `WHATSAPP_ENABLED`; `WHATSAPP_*` (also `WHATSAPP_GRAPH_TIMEOUT_MS`, `WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_MAX_BODY_BYTES`)                                                                                                                                                                                                                                                                               | [whatsapp.md](whatsapp.md)                                           |
| WhatsApp → web handoff and ElevenLabs web agent              | `PUBLIC_WEB_BASE_URL`, `HANDOFF_TTL_HOURS`, `HANDOFF_RESUME_FAILURES_PER_MINUTE`; `ELEVENLABS_ENABLED`, `ELEVENLABS_WEBHOOK_SECRET` (+ `_PREVIOUS`), `ELEVENLABS_AGENT_IDS`, `ELEVENLABS_API_KEY`, `WEB_SUBJECT_PEPPER`, `WEB_ALLOWED_ORIGINS`, `WEB_ALLOWED_ORIGIN_PATTERN`, `PUBLIC_STATUS_RATE_LIMIT_PER_MINUTE`, `TRUST_PROXY`, `VOICE_*`, `CHAT_*`                                                    | [channels/elevenlabs.md](channels/elevenlabs.md)                     |
| Customer accounts / "Mi cuenta" (OTP and Google OIDC)        | `ACCOUNT_PORTAL_ENABLED`, `ACCOUNT_PORTAL_ORIGIN`, `AUTH_CODE_PEPPER`, `AUTH_OTP_*`, `SESSION_*`, `RESEND_API_KEY`, `AUTH_EMAIL_FROM`, `NOTICES_EMAIL_FROM`, `AUTH_GOOGLE_ENABLED`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `AUTH_GOOGLE_REDIRECT_URL`, `ACCOUNT_HANDOFF_TTL_MINUTES`, `ACCOUNT_AGENT_BINDING_HOURS`, `RENEWAL_REMINDERS_REQUIRE_APPROVAL`, `RENEWAL_REMINDER_WA_TEMPLATE` | [customer-accounts.md](customer-accounts.md)                         |
| SIAT invoicing by e-mail and Resend Inbound                  | `INVOICING_ENABLED`, `INVOICING_PROVIDER`, `INVOICE_PROVIDER_EMAIL`, `INVOICE_PROVIDER_FROM`, `INVOICE_ISSUER_CONFIG_JSON`, `INVOICE_PRODUCT_CODES_JSON`, `INVOICE_REQUIRE_BILLING_IDENTITY`, `INVOICE_EMAIL_DIRECT_SEND`, `INVOICE_PROVIDER_*` (hours, timezone, holidays, SLA), `INVOICE_INBOUND_ENABLED`, `RESEND_WEBHOOK_SECRET`, `INVOICE_INBOUND_*`, `RESEND_*`                                      | [siat-invoicing.md](siat-invoicing.md)                               |
| Reseller provider balance gate, finance release, caps and FX | `OT_RC_ENABLED`, `OT_RC_*` (credentials, proxy, plan map, cost table, caps, ceilings, FX bounds, limits admin token), `OT_BUSINESS_HOURS_*`, `OT_FINANCE_ALERT_EMAIL`, `OT_GROKBOT_FINANCE_WEBHOOK_URL` / `_SECRET`, `OT_FINANCE_RELEASE_TOKEN`, `OT_FINANCE_RELEASE_RATE_PER_MINUTE`                                                                                                                      | [reseller-provider-balance.md](reseller-provider-balance.md) §9, §13 |
| One-time discount codes admin                                | `OT_DISCOUNT_ADMIN_TOKEN` (own Bearer token, ≥ 32 chars; unset = `/admin/discount-codes` returns 404), `OT_DISCOUNT_ADMIN_RATE_PER_MINUTE`                                                                                                                                                                                                                                                                 | [runbooks/discount-codes.md](runbooks/discount-codes.md)             |
| Product analytics and landing relay                          | `POSTHOG_*`, `ANALYTICS_*` (rows above)                                                                                                                                                                                                                                                                                                                                                                    | [analytics.md](analytics.md)                                         |

`INVOICE_EMAIL_DIRECT_SEND` defaults to `false` in code (invoice delivery waits for board approval); production
sets it to `true`, so the invoice reaches the customer automatically. Real reseller provider costs, caps and plan ids live only
in the deployment configuration, never in the repository.

Production guards (`NODE_ENV=production`): `STORAGE=postgres`, `PAYMENT_PROVIDER≠fake`,
`DEV_BOOTSTRAP_AGENTS=false`, `KB_SEED_EXAMPLES=false`, `DNS_RESOLVER=node`, and `PRICE_SOURCE=db` or `PRICE_TABLE_FILE` set.

¹ **No production defaults for hosts and business figures.** Outside production these variables default to
fictitious values (`example.com` hosts, made-up figures; `NON_PRODUCTION_DEFAULTS` in `src/config/env.ts`). In
production boot fails, naming the variable, when it is unset and its feature is on:

| Variable(s)                                                                                                                                                   | Required in production when                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `PUBLIC_WEB_BASE_URL`                                                                                                                                         | `WHATSAPP_ENABLED`, `ELEVENLABS_ENABLED` or `ACCOUNT_PORTAL_ENABLED` |
| `WEB_ALLOWED_ORIGINS`, `WEB_ALLOWED_ORIGIN_PATTERN`, `VOICE_MONTHLY_CAP_MINUTES`                                                                              | `ELEVENLABS_ENABLED=true`                                            |
| `ANALYTICS_RELAY_ORIGINS`                                                                                                                                     | relay active (`ANALYTICS_RELAY_ENABLED` + PostHog key and host)      |
| `OT_RC_BALANCE_MARGIN_PCT`, `OT_RC_MAX_ORDER_USD`, `OT_RC_MAX_DAY_USD`, `OT_RC_LIMITS_CEILING_ORDER_USD`, `OT_RC_LIMITS_CEILING_DAY_USD`, `OT_RC_LOW_BALANCE` | `OT_RC_ENABLED=true`                                                 |
| `OT_RC_FX_USD_BOB_FALLBACK`                                                                                                                                   | `OT_RC_ENABLED=true` and `OT_RC_ACCOUNT_CURRENCY` ≠ `USD`            |
| Secrets belong in the host's secret store, never in the image.                                                                                                |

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

Rollout (on a managed container host):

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

### Scheduled jobs of later features

- `pnpm rc:sla-check` (`node dist/cli/rc-sla-check.js`): optional external trigger of the reseller provider sweep and
  SLA check; the server already runs it every 5 minutes while the gate is on. It needs Postgres,
  `OT_RC_ENABLED=true` and the full deployment environment (it sends finance alerts and customer notices).
- `pnpm rc:workspace-setup` (`node dist/cli/rc-workspace-setup.js`) every 15 minutes (`*/15 * * * *`) when
  `OT_RC_ADMIN_SETUP_ENABLED=true`: Google Workspace admin-setup retries, account-created notices and the DNS watch
  (reminders, 7-day escalation). Same environment as `rc:sla-check` ([workspace-admin-setup.md](workspace-admin-setup.md)).
- `pnpm board renewal-reminders` daily, if renewal reminders are used ([customer-accounts.md](customer-accounts.md)).
- The invoicing worker runs in-process (`INVOICE_WORKER_INTERVAL_SECONDS`); `pnpm board invoice-run` forces one
  pass ([siat-invoicing.md](siat-invoicing.md)).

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

| Path                                     | Exposure                                                                                                                                                                                                                                     |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /mcp`                              | to agent runtimes / channel clients (HTTPS, bearer token)                                                                                                                                                                                    |
| `POST <WEBHOOK_PATH>`                    | public HTTPS, for the payment provider (signature-verified)                                                                                                                                                                                  |
| `GET /healthz`                           | to the host's health checker; returns `{"ok":true}` (liveness only, no DB check)                                                                                                                                                             |
| `GET+POST <WHATSAPP_WEBHOOK_PATH>`       | public HTTPS for Meta, only with `WHATSAPP_ENABLED=true` (signature-verified)                                                                                                                                                                |
| `POST /webhooks/elevenlabs/post-call`    | public HTTPS for ElevenLabs, only with `ELEVENLABS_ENABLED=true` (HMAC-verified)                                                                                                                                                             |
| `GET /public/web-agent/status`           | public, for the website widget, only with `ELEVENLABS_ENABLED=true` (CORS allow-list, per-IP rate limit; set `TRUST_PROXY=true` behind a proxy that sets `X-Forwarded-For`)                                                                  |
| `POST /public/analytics/event`           | public, for the landing, only when the analytics relay is active (origin allow-list, per-IP rate limit) — [analytics.md](analytics.md)                                                                                                       |
| `POST /webhooks/email/resend`            | public HTTPS for Resend Inbound, only with `INVOICE_INBOUND_ENABLED=true` (which requires `INVOICING_PROVIDER=email`/`mock`, `RESEND_WEBHOOK_SECRET` and `RESEND_API_KEY`; Svix signature-verified) — [siat-invoicing.md](siat-invoicing.md) |
| `GET+POST /cuenta…`                      | "Mi cuenta" portal, only with `ACCOUNT_PORTAL_ENABLED=true`; `/` of the portal origin redirects to `/cuenta` — [customer-accounts.md](customer-accounts.md)                                                                                  |
| `POST /admin/rc/release-pending`         | finance agent only, with `OT_RC_ENABLED=true` and `OT_FINANCE_RELEASE_TOKEN` (else 404) — [reseller-provider-balance.md](reseller-provider-balance.md)                                                                                       |
| `GET+POST /admin/rc/limits`, `…/fx-rate` | CEO agent only, with `OT_RC_ENABLED=true` and `OT_RC_LIMITS_ADMIN_TOKEN` (else 404); `fx-rate` is 404 when the reseller provider account currency is USD — [reseller-provider-balance.md](reseller-provider-balance.md) §13                  |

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

## 9. Release gate (e2e sandbox)

Before deploying a commit: `pnpm e2e` (T1 contracts + T2 production-like sandbox, no secrets) is green for
that exact commit — the report's `gitSha` equals the deployed sha and `dirty` is `false`; expected failures
are allowed only with their known-bug mark, and an unexpected pass means the mark must be removed first. For
a change to an agent prompt (orchestrator prompts or the web agent prompt), a T3 run
(`pnpm e2e:conversation`) must also be green within the last 7 days with the deployed prompt's hash. See
[testing/e2e-runbook.md](testing/e2e-runbook.md).
