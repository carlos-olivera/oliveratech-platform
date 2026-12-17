<p align="center">
  <img src="docs/assets/readme-banner.png" alt="oliveratech-platform — A small business run by AI agents, with a human board" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-platform/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/carlos-olivera/oliveratech-platform/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-platform/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/carlos-olivera/oliveratech-platform?style=flat"></a>
  <a href="https://github.com/carlos-olivera/oliveratech-platform/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22"><img alt="Good first issues" src="https://img.shields.io/github/issues/carlos-olivera/oliveratech-platform/good%20first%20issue"></a>
  <a href="https://x.com/carlos_olivera"><img alt="X: @carlos_olivera" src="https://img.shields.io/badge/X-@carlos__olivera-000000?logo=x&logoColor=white"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.es.md">Español</a>
</p>

# oliveratech-platform

**The open-source agentic commerce core of Olivera Tech**: a PostgreSQL CRM, an MCP server that is the
_only_ operating interface for AI agents, a deterministic money path, and a versioned knowledge base.
AI agents (attention, web attention, sales, support, marketing, finance supervisor, CEO, QA) talk to it
through MCP with one identity and a closed tool list per role; humans on the **board** approve what needs
judgement.

> 🤝 **Sister repo:** the agents themselves (OpenAI Agents SDK orchestrator, one MCP identity per role, human
> approvals) live in [oliveratech-agents](https://github.com/carlos-olivera/oliveratech-agents).

## Why it's different

|                                                                                   🧮 Deterministic money path                                                                                    |                                                                              🔌 MCP as the only interface                                                                               |                                                                             📚 Versioned knowledge base                                                                             |                                                                                               🧑‍⚖️ Human approver with a decision log                                                                                                |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| Prices, FX, quote amounts, expiry, paid/active status and the ledger are computed and written by **code**, never by a language model. No MCP tool accepts amounts, prices, currencies or states. | Every agent and channel (WhatsApp, web chat, web voice) is an **MCP client**. Roles are deny-by-default, tokens are per agent, and money/approval capabilities are forbidden to agents. | Policies, FAQs, scripts and product sheets carry a version, validity date, content hash and citations, so answers can be traced to a source. The KB never holds prices or statuses. | Outbound messages without consent, exceptions, refunds and legal matters wait for the **board**. Every tool call is recorded in the audit log (no arguments or results stored), and caps/FX changes in an append-only admin audit. |

## Architecture

```mermaid
flowchart LR
  subgraph Channels[MCP clients]
    WA[WhatsApp bridge]
    WC[Web chat]
    EL[ElevenLabs web agent]
  end
  subgraph Core[oliveratech-platform]
    MCP[POST /mcp<br/>roles + strict schemas]
    APP[application services]
    DOM[domain rules]
    WH[POST webhook paths<br/>HMAC verify + dedupe]
    W[in-process workers<br/>payment events, invoicing, reseller provider sweep]
    PORTAL["/cuenta portal<br/>OTP + Google OIDC"]
    ADMIN["/admin/rc/*<br/>finance release, caps, FX"]
  end
  PG[(PostgreSQL + pgvector)]
  KP[Kaia Pay REST]
  RS[Resend<br/>e-mail + Inbound]
  INV[Invoicing provider<br/>by e-mail]
  PROV[Reseller provider API<br/>via forward proxy]
  BOARD[board + rc CLIs - humans]

  WA & WC & EL --> MCP --> APP --> DOM
  APP --> PG
  APP --> KP
  APP --> PROV
  APP -- OTP, notices, invoice requests --> RS --> INV
  INV -- PDF reply --> RS -- signed inbound events --> WH
  KP -- signed events --> WH --> PG
  W --> APP
  PORTAL --> APP
  ADMIN --> APP
  BOARD --> APP
```

Full details: [ARCHITECTURE.md](ARCHITECTURE.md).

## See it in action

<table>
  <tr>
    <td align="center"><img src="docs/assets/web-chat-quote.png" alt="Web chat: the assistant checks the customer's domain, quotes 5 Standard users for 12 months, records the accepted terms and billing details, and shows a sandbox payment QR" width="100%"><br><sub>Web chat quoting: eligibility, quote, terms, sandbox QR</sub></td>
    <td align="center"><img src="docs/assets/whatsapp-conversation.png" alt="Generic chat mockup of a WhatsApp conversation using the platform's message templates: quote summary, payment QR link, payment confirmed and order details" width="100%"><br><sub>WhatsApp conversation (mockup built from the real templates)</sub></td>
    <td align="center"><img src="docs/assets/board-decision-log.png" alt="Board decision log listing example tasks proposed by agents, each approved or rejected by a person on the board" width="100%"><br><sub>Board decision log: agents propose, a person decides</sub></td>
  </tr>
</table>

<p align="center">
  <img src="docs/assets/web-chat-quote.gif" alt="Animated walkthrough of the web chat quoting a customer from first message to sandbox payment QR" width="80%"><br>
  <sub><i>Made from a local run with fictional test data: example prices, fictional company “Demo SRL”, sandbox payment (no real charge).</i></sub>
</p>

## Quickstart

Requirements: Node.js ≥ 20.19 and pnpm (see `packageManager` in `package.json`).

```bash
pnpm install
cp .env.example .env
KB_SEED_EXAMPLES=true DEV_BOOTSTRAP_AGENTS=true DNS_RESOLVER=offline pnpm dev
```

This starts the platform with in-memory storage, the example KB and one development token per role
(printed to stderr). Then call the MCP endpoint:

```bash
curl -s http://localhost:8080/mcp \
  -H "Authorization: Bearer <dev-token-from-stderr>" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

With PostgreSQL (the `pgvector` extension is required) set `STORAGE=postgres` and `DATABASE_URL`, then run
`pnpm migrate`. A production container image is built with `docker build -t oliveratech-platform .`; see
[docs/deployment.md](docs/deployment.md).

## Contribute

We welcome issues and pull requests — see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md).

- 🌱 **Good first issues:** [browse the list](https://github.com/carlos-olivera/oliveratech-platform/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
- 💬 **Discussions:** [join the conversation](https://github.com/carlos-olivera/oliveratech-platform/discussions)
- 📣 **Tell us what you contributed:** [comment on the pinned issue #23](https://github.com/carlos-olivera/oliveratech-platform/issues/23)

<p align="center">
  <a href="https://github.com/carlos-olivera/oliveratech-platform/graphs/contributors"><img src="https://contrib.rocks/image?repo=carlos-olivera/oliveratech-platform" alt="Contributors"></a>
</p>

---

## What and why

`oliveratech-platform` is **the agentic heart** of a small business that resells digital products
(productivity-suite seats, virtual cards, mobile top-ups, software subscriptions). It combines:

- **A CRM in PostgreSQL**: leads, consents, threads and interactions, follow-ups, support cases, orders,
  quotes, charges, board tasks and an outbox.
- **An MCP server as the ONLY operating interface for AI agents.** Each agent (`attention`, `web_attention`, `sales`,
  `support`, `marketing`, `finance_supervisor`, `ceo`, `qa`, plus the non-LLM channel bridge `channel_gateway`) has its own identity and a closed tool
  allow-list. Channels (WhatsApp, web chat, the ElevenLabs web voice agent) are **MCP clients** with no
  business logic of their own.
- **A deterministic money path**: prices, FX, buffer, quote amounts, expiry, paid/active status and the
  ledger are computed and written by **code**, never by a language model. No MCP tool accepts amounts,
  prices, currencies or states as input.
- **A versioned knowledge base (KB)**: policies, FAQs, scripts and product sheets with versions, validity
  (`as_of`), content hashes and citations. The KB **never** holds prices or statuses.

Humans (the **board**) only do what needs human judgement: approve spend, exceptions and new conditions,
outbound messages without consent, refunds and legal matters. They act through the **board CLI**
(`pnpm board …`), which is not reachable through MCP.

## Development notes

- stdio MCP server for a single role (memory storage, fake provider, example KB): `MCP_DEV_ROLE=sales pnpm dev:stdio`.
- With PostgreSQL (the `pgvector` extension is required):

```bash
export STORAGE=postgres DATABASE_URL=postgres://<user>:<password>@localhost:5432/<db>
pnpm migrate
```

- With `DNS_RESOLVER=offline` only domains under the reserved `.test` and `.example` TLDs "exist"
  (e.g. `my-company.test`), so `workspace` can be quoted offline; any other domain answers
  `domain_not_resolvable`. Use `DNS_RESOLVER=node` for real domains (required in production).
- `PAYMENT_PROVIDER=fake` (the default) never moves money. An order only becomes `paid` through a
  verified, signed webhook, so to simulate one locally set `KAIA_PAY_WEBHOOK_SECRET` to a test value and
  post a signed event (see [docs/payments-kaia-pay.md](docs/payments-kaia-pay.md)).
- `pnpm board …`, `pnpm kb:sync` (without `--dry-run`) and `pnpm privacy:purge` require `STORAGE=postgres`.

## Configuration

All configuration comes from environment variables and is validated at boot (`src/config/env.ts`); any
invalid value stops the process (error messages name variables, never values). `.env.example` lists every
variable with comments. Summary:

| Group                            | Main variables                                                                                                                                                                                                                                                                                     | Notes                                                                                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server                           | `NODE_ENV`, `HOST`, `PORT`, `LOG_LEVEL`                                                                                                                                                                                                                                                            | `PORT` defaults to 8080                                                                                                                                                      |
| Storage                          | `STORAGE` (`memory`\|`postgres`), `DATABASE_URL`, `DATABASE_SSL`                                                                                                                                                                                                                                   | production requires `postgres`                                                                                                                                               |
| MCP auth                         | `AUTH_MODE` (`token`\|`jwt`), `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_JWKS_URL`, `JWT_ROLE_CLAIM`, `DEV_BOOTSTRAP_AGENTS`                                                                                                                                                                               | `DEV_BOOTSTRAP_AGENTS` rejected in production                                                                                                                                |
| Payments                         | `PAYMENT_PROVIDER` (`fake`\|`kaia-pay`), `KAIA_PAY_BASE_URL`, `KAIA_PAY_API_KEY`, `KAIA_PAY_WEBHOOK_SECRET`, `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`, `KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS`, `KAIA_PAY_QR_DURATION_MINUTES`, `KAIA_PAY_MERCHANT_DISPLAY_NAME`, `KAIA_PAY_MCP_URL`, `WEBHOOK_PATH`        | `fake` rejected in production                                                                                                                                                |
| Prices                           | `PRICE_SOURCE` (`file`\|`db`), `PRICE_TABLE_FILE`                                                                                                                                                                                                                                                  | production requires `db` or an explicit file                                                                                                                                 |
| Business rules                   | `QUOTE_VALIDITY_HOURS`, `CAP_MAX_QUANTITY`, `CAP_MAX_AMOUNT_MINOR`, `REPLY_WINDOW_HOURS`, `PROVIDER_LIMITS_CACHE_SECONDS`, `RETENTION_DAYS`, `DEFAULT_LOCALE`                                                                                                                                      | amounts in minor units                                                                                                                                                       |
| Limits                           | `RATE_LIMIT_PER_MINUTE`, `MCP_MAX_BODY_BYTES`, `WEBHOOK_MAX_BODY_BYTES`                                                                                                                                                                                                                            | per agent / per request                                                                                                                                                      |
| Knowledge base                   | `KB_MIN_CONFIDENCE`, `KB_REQUIRED_POLICY_KEYS`, `KB_SEED_EXAMPLES`, `EMBEDDINGS_PROVIDER`, `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_DIM`                                                                                                                       | with Postgres `EMBEDDINGS_DIM` must be 256; `KB_MIN_CONFIDENCE` (default 0.30) is tuned for the local hashing embedder — re-tune it when switching to a real embedding model |
| WhatsApp                         | `WHATSAPP_ENABLED`, `WHATSAPP_WEBHOOK_PATH`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`, `WHATSAPP_GRAPH_VERSION`, `WHATSAPP_FREE_SERVICE_MONTHLY`, `WHATSAPP_FREE_SERVICE_WARN_AT`, `WHATSAPP_CONTACT_CODE_TEMPLATE` | off by default; when on, every secret is required. See [docs/whatsapp.md](docs/whatsapp.md)                                                                                  |
| Products                         | `DNS_RESOLVER` (`node`\|`offline`), `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES`                                                                                                                                                                                                                        |                                                                                                                                                                              |
| Handoff and ElevenLabs web agent | `PUBLIC_WEB_BASE_URL`, `HANDOFF_TTL_HOURS`, `ELEVENLABS_ENABLED`, `ELEVENLABS_WEBHOOK_SECRET`, `ELEVENLABS_AGENT_IDS`, `ELEVENLABS_API_KEY`, `WEB_SUBJECT_PEPPER`, `WEB_ALLOWED_ORIGINS`, `TRUST_PROXY`, `VOICE_*`, `CHAT_*`                                                                       | off by default. See [docs/channels/elevenlabs.md](docs/channels/elevenlabs.md)                                                                                               |
| Customer accounts / "Mi cuenta"  | `ACCOUNT_PORTAL_ENABLED`, `ACCOUNT_PORTAL_ORIGIN`, `AUTH_CODE_PEPPER`, `AUTH_OTP_*`, `SESSION_*`, `RESEND_API_KEY`, `AUTH_EMAIL_FROM`, `NOTICES_EMAIL_FROM`, `AUTH_GOOGLE_ENABLED`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `AUTH_GOOGLE_REDIRECT_URL`, `ACCOUNT_*`, `RENEWAL_*`   | off by default; e-mail OTP sign-in, optional Google sign-in. See [docs/customer-accounts.md](docs/customer-accounts.md)                                                      |
| SIAT invoicing (e-mail / Resend) | `INVOICING_ENABLED`, `INVOICING_PROVIDER`, `INVOICE_PROVIDER_EMAIL`, `INVOICE_PROVIDER_FROM`, `INVOICE_ISSUER_CONFIG_JSON`, `INVOICE_REQUIRE_BILLING_IDENTITY`, `INVOICE_EMAIL_DIRECT_SEND`, `INVOICE_INBOUND_ENABLED`, `RESEND_WEBHOOK_SECRET`, `INVOICE_PROVIDER_*`, `INVOICE_INBOUND_*`         | off by default; `INVOICE_EMAIL_DIRECT_SEND` is `false` in code and `true` in production (automatic delivery). See [docs/siat-invoicing.md](docs/siat-invoicing.md)           |
| Reseller provider balance gate   | `OT_RC_ENABLED`, `OT_RC_*`, `OT_BUSINESS_HOURS_*`, `OT_FINANCE_ALERT_EMAIL`, `OT_GROKBOT_FINANCE_WEBHOOK_URL`, `OT_GROKBOT_FINANCE_WEBHOOK_SECRET`, `OT_FINANCE_RELEASE_TOKEN`                                                                                                                     | inert by default; real costs, caps and ids only in deployment config. See [docs/reseller-provider-balance.md](docs/reseller-provider-balance.md)                             |
| One-time discount codes          | `OT_DISCOUNT_ADMIN_TOKEN`, `OT_DISCOUNT_ADMIN_RATE_PER_MINUTE`                                                                                                                                                                                                                                     | Admin endpoint `/admin/discount-codes` (own token; unset = 404); see [docs/runbooks/discount-codes.md](docs/runbooks/discount-codes.md)                                      |
| Analytics                        | `POSTHOG_API_KEY`, `POSTHOG_HOST`, `ANALYTICS_PSEUDONYM_KEY`, `ANALYTICS_SWEEP_SECONDS`, `ANALYTICS_RELAY_*`                                                                                                                                                                                       | optional (PostHog EU). See [docs/analytics.md](docs/analytics.md)                                                                                                            |
| Board CLI                        | `BOARD_TOKEN`, `BOARD_TOKEN_SHA256`, `BOARD_ACTOR`                                                                                                                                                                                                                                                 | only read by `pnpm board`                                                                                                                                                    |

Full table with defaults and boot rules: [docs/deployment.md](docs/deployment.md).

## Payment provider status

Kaia Pay is an **invite-only beta** payment provider. Its adapter follows a REST contract that is **provisional (2026-12-01)**: relayed by the
provider's agent and not yet verified against the live server (marked `TODO-sync-with-kaia-pay` in code).
`PAYMENT_PROVIDER=fake` is the default for development and tests and is rejected in production. See
[docs/payments-kaia-pay.md](docs/payments-kaia-pay.md).

## Running tests

```bash
pnpm test          # unit + integration
pnpm test:unit
pnpm test:integration
pnpm lint          # eslint + prettier --check
pnpm typecheck
```

Integration tests run only when `DATABASE_URL` points to PostgreSQL with `pgvector`, for example:

```bash
docker run --rm -d -p 5432:5432 -e POSTGRES_PASSWORD=dev pgvector/pgvector:pg17
DATABASE_URL=postgres://postgres:dev@localhost:5432/postgres pnpm test
```

## MCP tools

Deny by default: a tool not granted to a role is neither listed nor callable, and the executor re-checks
authorization on every call. All input schemas are strict (unknown keys rejected). Source of truth:
`src/mcp/tools.ts` and `src/mcp/roles.ts`.

| Tool                            | Roles                                                                 | Read-only |
| ------------------------------- | --------------------------------------------------------------------- | --------- |
| `get_lead`                      | attention, web_attention, sales, support, marketing                   | yes       |
| `upsert_lead`                   | attention, web_attention, sales, marketing, channel_gateway           | no        |
| `record_consent`                | attention, web_attention, sales, marketing, channel_gateway¹          | no        |
| `move_lead_stage`               | sales                                                                 | no        |
| `log_interaction`               | attention, web_attention, sales, support, marketing, channel_gateway¹ | no        |
| `schedule_follow_up`            | attention, web_attention, sales, support                              | no        |
| `search_knowledge`              | attention, web_attention, sales, support, marketing, ceo, qa          | yes       |
| `get_policy`                    | attention, web_attention, sales, support, marketing, ceo, qa          | yes       |
| `get_prices`                    | attention, web_attention, sales, support, marketing, ceo, qa          | yes       |
| `check_eligibility`             | attention, web_attention, sales                                       | yes       |
| `create_quote`                  | sales, web_attention                                                  | no        |
| `get_quote`                     | sales, web_attention, finance_supervisor, ceo, qa                     | yes       |
| `accept_quote_terms`            | sales, web_attention                                                  | no        |
| `accept_activation_notice`      | sales, web_attention⁴                                                 | no        |
| `get_billing_details`           | attention, web_attention, sales                                       | yes       |
| `set_billing_details`           | attention, web_attention, sales                                       | no        |
| `send_contact_code`             | attention, web_attention, sales⁶                                      | no        |
| `verify_contact_code`           | attention, web_attention, sales⁶                                      | no        |
| `issue_charge`                  | sales, web_attention                                                  | no        |
| `get_order_status`              | attention, web_attention, sales, support, finance_supervisor, ceo, qa | yes       |
| `get_order`                     | support, finance_supervisor, ceo                                      | yes       |
| `confirm_provisioning_data`     | sales, support, web_attention                                         | no        |
| `open_case`                     | attention, web_attention, support                                     | no        |
| `update_case`                   | support (not `resolved` for billing/refund/legal)                     | no        |
| `escalate_to_human`             | attention, web_attention, sales, support, finance_supervisor, ceo     | no        |
| `send_message`                  | attention, web_attention, sales, support, marketing                   | no        |
| `list_pending_conversations`    | attention                                                             | yes       |
| `read_conversation`             | attention                                                             | yes       |
| `mark_conversation_handled`     | attention                                                             | no        |
| `create_handoff_link`           | attention, sales, support                                             | no        |
| `resume_handoff`                | attention, web_attention³                                             | no        |
| `get_customer_account`          | web_attention⁵                                                        | yes       |
| `list_subscriptions`            | web_attention⁵                                                        | yes       |
| `request_renewal_quote`         | web_attention⁵                                                        | no        |
| `request_account_change`        | web_attention⁵                                                        | no        |
| `get_ledger_summary`            | finance_supervisor, ceo                                               | yes       |
| `get_settlement_info`           | finance_supervisor                                                    | yes       |
| `get_wholesaler_reconciliation` | finance_supervisor, ceo                                               | yes       |
| `list_board_tasks`              | finance_supervisor, ceo                                               | yes       |
| `get_funnel_stats`              | ceo, finance_supervisor, marketing²                                   | yes       |
| `list_abandoned_quotes`         | ceo, finance_supervisor, sales                                        | yes       |
| `list_unanswered_questions`     | ceo, marketing, support, qa                                           | yes       |
| `get_conversation_stats`        | ceo, marketing, support, qa                                           | yes       |
| `get_channel_usage`             | ceo, finance_supervisor, qa                                           | yes       |
| `record_conversation_outcome`   | attention, web_attention, sales, support                              | no        |
| `report_unanswered_question`    | attention, web_attention, sales, support                              | no        |

¹ `channel_gateway` is not an LLM agent: it is the deterministic channel bridge (e.g. the WhatsApp/web-chat
webhook receiver). Only inbound messages it logs are `verified`; only verified inbound messages open
customer threads / reply windows (needed for `auto` replies) and serve as evidence for consent grants
recorded by LLM agents. Inbound text logged by an LLM agent is kept as a note but unlocks nothing.

² Revenue per currency is included only for `finance_supervisor` and `ceo`. Analytics tools, KB gaps and
the optional PostHog export: [docs/analytics.md](docs/analytics.md).

³ `web_attention` is the ElevenLabs web agent (chat + voice): `attention` without the WhatsApp work queue,
plus `resume_handoff` to redeem single-use WhatsApp → web handoff links. Web conversations, limits and the
post-call webhook: [docs/channels/elevenlabs.md](docs/channels/elevenlabs.md).

⁴ Only for a `workspace` quote with `fulfillment_mode=pending_balance` (reseller provider balance gate): records the
customer's explicit acceptance of the activation notice; `issue_charge` refuses until then. The billing tools
record who the SIAT invoice is issued to (or "sin factura") before the QR:
[docs/reseller-provider-balance.md](docs/reseller-provider-balance.md), [docs/siat-invoicing.md](docs/siat-invoicing.md).

⁵ Customer-account tools work only in a web conversation bound to a customer by a customer-scoped handoff from
"Mi cuenta"; they take no customer id and refuse anywhere else:
[docs/customer-accounts.md](docs/customer-accounts.md).

⁶ Contact verification (owner rule, 14 Dec 2026): every e-mail is proven by a 6-digit code before it is used — no
quote, contact, invoice e-mail or QR otherwise (`email_not_verified`); a mobile typed on the web too
(`phone_not_verified`; `phone_verification_unavailable` while no WhatsApp authentication template is configured);
only the WhatsApp sender's own number is trusted as is. Codes are bound to the lead and the conversation and never
returned to the agent: [ARCHITECTURE.md](ARCHITECTURE.md) §3, [docs/threat-model.md](docs/threat-model.md) §23.

Agent system-prompt templates: [docs/agents/](docs/agents/). The orchestrator that runs these agents: [oliveratech-agents](https://github.com/carlos-olivera/oliveratech-agents). Channel notes: [docs/channels/elevenlabs.md](docs/channels/elevenlabs.md), [docs/whatsapp.md](docs/whatsapp.md).

## Board CLI

Every command (except `help` and `kaia-pay-webhook-help`) requires `BOARD_TOKEN` (operator secret) whose
SHA-256 equals `BOARD_TOKEN_SHA256` (deployment config), and `STORAGE=postgres`. `BOARD_ACTOR` labels the
actor in records.

| Command                                                                                      | Effect                                                                                |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `pnpm board list-tasks` / `resolve-task <taskId>`                                            | Open board tasks (escalations, invoice due, reviews, alerts)                          |
| `pnpm board resolve-case <caseId>`                                                           | Close a billing/refund/legal case (agents cannot)                                     |
| `pnpm board list-drafts` / `approve-draft <messageId>` / `reject-draft <messageId>`          | Outbound drafts awaiting approval (`never` rules are re-checked on approval)          |
| `pnpm board release-order <orderId>` / `cancel-order <orderId>`                              | Release an order held for caps or provider limits back to `quoted`, or cancel it      |
| `pnpm board create-agent <name> <role>` / `deactivate-agent <agentId>`                       | Agent identities (token printed once; only its hash is stored)                        |
| `pnpm board load-prices <file.json>`                                                         | Validate and activate a price-table version                                           |
| `pnpm board ledger-reverse <entryId> <reason…>`                                              | Append a reversal entry (the original is never modified)                              |
| `pnpm board export-subject <leadId>` / `erase-subject <leadId>`                              | Data-subject rights                                                                   |
| `pnpm board kaia-pay-webhook-help`                                                           | How the owner registers the provider webhook (no network call)                        |
| `pnpm board whatsapp-usage [YYYY-MM]`                                                        | WhatsApp service messages this month (UTC) vs the free allowance                      |
| `pnpm board kb-gaps [--status open]` / `kb-gap-resolve <id> --status added_to_kb\|dismissed` | Review the KB-gap list and mark gaps covered or dismissed (humans only)               |
| `pnpm board channel-usage [YYYY-MM]`                                                         | Month usage (La Paz calendar): web voice/chat, handoffs, WhatsApp, credits and alarms |

Commands by area (`pnpm board help` lists them all; details in each doc):

- **Customer accounts** ([docs/customer-accounts.md](docs/customer-accounts.md)): `renewal-reminders`,
  `accounts-sync`, `record-invoice`, `customer-set-billing`, `customer-contact-add` / `customer-contact-remove`,
  `subscription-apply-order` / `subscription-activate` / `subscription-cancel`. Erasing a customer
  (`erase-subject`) waits until every subscription is cancelled at the reseller provider.
- **SIAT invoicing** ([docs/siat-invoicing.md](docs/siat-invoicing.md)): `invoice-jobs`, `invoice-run`,
  `invoice-retry`, `invoice-resend`, `invoice-void` / `invoice-void-confirm`, `invoice-reissue`,
  `invoice-request-late`, `invoice-add-users`, `invoice-inbound` / `invoice-accept-inbound`,
  `invoice-nit-exception`, `invoice-health`, `invoice-smoke-test` / `invoice-smoke-status`.

Other CLIs: `pnpm migrate`, `pnpm kb:lint`, `pnpm kb:sync`, `pnpm privacy:purge` (see
[docs/knowledge-base.md](docs/knowledge-base.md) and [docs/deployment.md](docs/deployment.md)) and the reseller provider
CLIs ([docs/reseller-provider-balance.md](docs/reseller-provider-balance.md)): `pnpm rc:release` (release orders awaiting
balance; board credential), `pnpm rc:sla-check` and `pnpm rc:reconcile` (no board credential; they need the deployment environment
with Postgres and `OT_RC_ENABLED=true`), `pnpm rc:limits`
and `pnpm rc:fx` (audited caps and FX rate; board credential).

## Security notes

- Agents can never mark payments, set order states, activate or provision, write or edit the ledger, set
  prices, refund, fund the wholesaler, configure webhooks, approve drafts, manage agents or erase data.
  These capabilities are forbidden and a test asserts no tool carries them.
- Only a verified `charge.paid` webhook (HMAC-SHA256, 5-minute tolerance, dedupe by `evt_…` id) can mark
  an order paid. Status polls never do; screenshots are never proof of payment.
- Per-agent bearer tokens are stored hashed; logs pass through mandatory PII/secret redaction.
- Report vulnerabilities only through GitHub private vulnerability reporting — see [SECURITY.md](SECURITY.md).

More: [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [PRIVACY.md](PRIVACY.md),
[docs/threat-model.md](docs/threat-model.md) — full list below.

## Documentation

Availability: **EN + ES** = English file `X.md` plus its Spanish version `X.es.md`.

| Document                                                                         | Contents                                                                     | Languages                                           |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------- |
| [ARCHITECTURE.md](ARCHITECTURE.md)                                               | Hexagonal architecture, money path, MCP, modules and flows                   | EN + ES                                             |
| [SECURITY.md](SECURITY.md)                                                       | Security policy and how to report vulnerabilities                            | EN + ES                                             |
| [PRIVACY.md](PRIVACY.md)                                                         | Personal data, retention, data-subject rights                                | EN + ES                                             |
| [CONTRIBUTING.md](CONTRIBUTING.md)                                               | How to contribute                                                            | EN + ES                                             |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)                                         | Code of conduct                                                              | EN + ES                                             |
| [CHANGELOG.md](CHANGELOG.md)                                                     | Changelog                                                                    | EN                                                  |
| [docs/deployment.md](docs/deployment.md)                                         | Deployment, environment variables, database, network exposure                | EN + ES                                             |
| [docs/products.md](docs/products.md)                                             | Product-type plugins                                                         | EN + ES                                             |
| [docs/knowledge-base.md](docs/knowledge-base.md)                                 | KB format, sync and rules                                                    | EN + ES                                             |
| [docs/payments-kaia-pay.md](docs/payments-kaia-pay.md)                           | Kaia Pay integration (provisional contract)                                  | EN + ES                                             |
| [docs/whatsapp.md](docs/whatsapp.md)                                             | WhatsApp Cloud API channel                                                   | EN + ES                                             |
| [docs/channels/elevenlabs.md](docs/channels/elevenlabs.md)                       | ElevenLabs web agent (chat + voice), WhatsApp → web handoff, limits          | EN + ES                                             |
| [docs/customer-accounts.md](docs/customer-accounts.md)                           | Customer accounts, "Mi cuenta" portal, OTP and Google sign-in, renewals      | EN + ES                                             |
| [docs/siat-invoicing.md](docs/siat-invoicing.md)                                 | SIAT invoicing by e-mail at confirmed payment, Resend Inbound, "sin factura" | EN + ES                                             |
| [docs/reseller-provider-balance.md](docs/reseller-provider-balance.md)           | Reseller provider balance gate, finance release, alerts, caps and FX         | EN + ES                                             |
| [docs/automatic-sale.md](docs/automatic-sale.md)                                 | Automatic sale end to end, licence-active notice, open owner decisions       | EN + ES                                             |
| [docs/runbooks/cambiar-limites-rc.en.md](docs/runbooks/cambiar-limites-rc.en.md) | CEO-agent runbook: USD/BOB rate and reseller provider caps                   | EN + ES ([es](docs/runbooks/cambiar-limites-rc.md)) |
| [docs/analytics.md](docs/analytics.md)                                           | Metrics, KB gaps, optional PostHog export and landing relay                  | EN + ES                                             |
| [docs/threat-model.md](docs/threat-model.md)                                     | Threat model and residual risks                                              | EN + ES                                             |
| [docs/agents/](docs/agents/)                                                     | Agent prompt templates (Spanish, with English operator notes)                | ES (+ EN notes)                                     |
| [docs/reviews/](docs/reviews/)                                                   | Historical record of independent reviews                                     | EN                                                  |
| [kb/examples/](kb/examples/)                                                     | Example KB content (not documentation)                                       | ES / EN                                             |

---

## License

MIT © 2026 Olivera Tech. See `LICENSE`.
