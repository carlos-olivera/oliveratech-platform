# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- Price-table entries accept an optional `operation` (`new` | `renewal`), so a product can price a renewal or
  transfer differently from a new sale. Without it an entry applies to both (no change for existing tables).
  `get_prices` takes an optional `operation` (default `new`), and `create_quote` prices the order's
  `operation`. Before this, a renewal was always quoted at the new-sale price.
- Public analytics relay for the landing: `POST /public/analytics/event` (+ `OPTIONS` preflight) validates
  anonymous browser events (exact origin allow-list, allow-listed event names and property keys, `anon-…`
  ids, PII-looking values dropped, body cap, per-IP rate limit) and forwards them to PostHog EU
  server-side, fire-and-forget, so the PostHog key never reaches the browser. No IP or request headers are
  forwarded or logged; no cookies. New `ANALYTICS_RELAY_ENABLED` (default `true`; active only with
  `POSTHOG_API_KEY` + `POSTHOG_HOST`), `ANALYTICS_RELAY_ORIGINS`, `ANALYTICS_RELAY_RATE_PER_MINUTE`,
  `ANALYTICS_RELAY_MAX_BODY_BYTES`. The boot `listening` log reports `analyticsRelay`.

### Fixed

- The sign-in code page now names the configured lifetime ("El código vence en 10 minutos", or "1 minuto").
- `GET /` on the "Mi cuenta" origin (`ACCOUNT_PORTAL_ORIGIN`, e.g. cuenta.oliveratech.com) redirects to
  `/cuenta`. The API origin is unchanged (still 404).

### Added (automatic SIAT invoicing at payment)

- Invoices are requested from an authorized invoicing provider **by e-mail** and its PDF reply is received
  through Resend Inbound. Everything is off by default (`INVOICING_ENABLED`, `INVOICING_PROVIDER=none`,
  `INVOICE_INBOUND_ENABLED=false`).
- Migration `007_siat_invoicing.sql` (on top of `006_invoice_billing_identity.sql`) (additive):
  `billing_identities` (per order; `invoice_requested` false = "sin factura"), `invoice_jobs` (transactional outbox, one per paid charge, unique `OT-FAC`
  reference, Message-IDs, SLA deadline, re-issues as new sequences), `fiscal_documents` (PDF `bytea`, sha256,
  content check, append-only), `inbound_emails` (provider replies, metadata only), `email_webhook_events` (replay
  protection), `invoice_smoke_jobs` (board smoke tests; `fiscal_documents.is_test`, `inbound_emails.smoke_job_id`),
  SIAT columns on `invoices` (the 005 number/CUF check is widened for job + PDF rows), `outbox.invoice_job_id`.
- Billing identity before the QR: MCP `get_billing_details` / `set_billing_details` (attention, web_attention,
  sales; customer-scoped in Mi cuenta conversations); `99001` for unregistered foreign buyers, never
  `99002/99003`; `issue_charge` refuses with `datos_facturacion_faltantes` until the choice is recorded; optional
  NIT verification with a board-approved exception code; locked after the QR (opens a case). Mi cuenta renewal
  form asks for it (prefilled from the customer record).
- **"Sin factura" (owner rule): "Si no nos das NIT y razón social, no emitimos factura."** NIT/CI and razón
  social are both optional; both blank with the explicit choice (`set_billing_details invoice_requested=false`,
  or the portal billing fieldset submitted blank) records "sin factura": at payment `enqueueInvoice` returns
  `not_requested` (no job, no `invoice_due` task, nothing sent), analytics `invoice_not_requested`, Mi cuenta
  shows "Sin factura (no se proporcionó NIT ni razón social)", `get_order` returns `invoice_choice`, board
  `invoice-jobs` lists such orders. Only one of the two → `datos_facturacion_incompletos`. Orders without any
  billing identity keep the job / human task. Board `invoice-request-late` invoices a "sin factura" order
  later after a human completes the identity. The `S/N` + `0` consumidor-final path (≤ Bs 1.000) was removed.
- `InvoiceIssuanceService`: plain-text request e-mail (exact, golden-tested format; product code per SKU —
  `GWS-START-ANUAL`, `GWS-STD-ANUAL`, `GWS-PLUS-ANUAL`, `GWS-ENT-ANUAL` for 12-month terms, overridable with
  `INVOICE_PRODUCT_CODES_JSON`; amounts from the paid charge and quote snapshot that must reconcile to the
  centavo; Bolivian amount format), sent at any hour to `INVOICE_PROVIDER_EMAIL` from `INVOICE_PROVIDER_FROM`
  with our Message-ID and a Resend idempotency key, `SKIP LOCKED` leases and backoff; SLA counted in the
  provider's business hours (`INVOICE_PROVIDER_BUSINESS_HOURS`, `_TIMEZONE`, `_HOLIDAYS`, `_SLA_MINUTES`) with one
  `provider_sla_exceeded` task and no automatic resend; `needs_review` with reason-coded `invoice_due` tasks.
- Trigger at confirmed payment, not activation: `enqueueInvoiceInTx` (used inside the payment transaction) and
  `services.invoicing.enqueueInvoice(orderId)` (entry point for other flows, e.g. the wholesaler-balance flow) —
  one code path, idempotent (`enqueued | already_enqueued | human_task | not_requested | already_invoiced |
no_paid_charge`),
  verified paid charge required, independent of fulfillment; held/late payments are invoiced too.
- `InvoiceInboundService` and `POST /webhooks/email/resend`: Svix signature (±5 min, replay-safe, async), Resend
  Inbound fetch with an SSRF-guarded, size-capped attachment download, sender allow-list plus DMARC or aligned DKIM,
  matching
  by Message-ID → subject → body, bounded PDF validation (magic, encryption, 5 MB, zip-bomb-safe content check for
  the buyer document and issuer NIT; `INVOICE_PDF_REQUIRE_CONTENT_MATCH`), compare-and-set acceptance, duplicates
  never delivered, bounce tasks. Delivery e-mail with the PDF (approval by default, `INVOICE_EMAIL_DIRECT_SEND`)
  and the Mi cuenta PDF download. Analytics `invoice_issued`, `invoice_failed`; audit `invoice:<event>`.
- Ports/adapters: `InvoicingProvider` (submit / requestVoid) with not-configured, e-mail and mock (refused in
  production) adapters; `InboundEmailSource` (Resend Inbound client + memory fake); `SvixWebhookVerifier`;
  `DocumentStorage.put` with a Postgres adapter; `EmailMessage` gains optional from override, reply-to, custom
  headers and idempotency key (existing callers unchanged).
- Workspace catalogue lists `ws-plus` (Business Plus seat) and `ws-enterprise` (Enterprise Plus seat); without a
  price entry they stay non-quotable.
- Board CLI: `invoice-jobs`, `invoice-run`, `invoice-retry`, `invoice-resend`, `invoice-void` (ANULACION e-mail
  with the PDF, open case, 5th business day window), `invoice-void-confirm`, `invoice-reissue`,
  `invoice-add-users`, `invoice-inbound`, `invoice-accept-inbound`, `invoice-nit-exception`, `invoice-health`,
  `invoice-request-late`. Forbidden capabilities `invoice:issue`, `invoice:void`. Docs: `docs/siat-invoicing.md`.
- Production smoke test without a charge: `pnpm board invoice-smoke-test --customer-email <addr>` sends a
  `PRUEBA` request (subject `PRUEBA - …`, first line `PRUEBA: no emitir factura`, `TEST-SMOKE` × 1 at Bs 1,00,
  buyer `PRUEBA`) to `INVOICE_PROVIDER_EMAIL` through the real e-mail adapter; the reply passes the same inbound
  checks (content check skipped), the PDF is stored as a test and e-mailed only to the given address; no
  invoices row, no order or customer change. `pnpm board invoice-smoke-status --job <id>`. Works with
  `INVOICING_ENABLED=false`: `INVOICE_ISSUER_CONFIG_JSON` is now required only when `INVOICING_ENABLED=true`
  (no longer for `INVOICING_PROVIDER=email`).

### Changed

- `record-invoice` refuses while an automatic invoice exists or a request waits for the provider within its SLA.
- Erasure clears the invoice e-mail of billing identities (the fiscal record stays); export includes them.

### Added (customer accounts, passwordless auth, "Mi cuenta", renewal reminders)

- Migration `005_customer_accounts.sql` (additive): `customers`, `customer_contacts`, `subscriptions`
  (`auto_renew` always false, DB check), `invoices` (receipts and SIAT invoices), `customer_order_links`,
  `auth_otp_challenges`, `customer_sessions`, `renewal_reminders`; `outbox.contact_id/subscription_id`;
  customer-scoped `handoff_links` (reason `account`) and `web_conversation_links.customer_id`. Memory and
  Postgres adapters with parity, concurrency and migration integration tests.
- Customer, contacts, subscription and receipt created by code from the first verified payment (post-commit,
  exactly once per order, periodic sweep); renewals extend the subscription; activation sets the vendor
  reference. Board tasks `account_review` for missing NIT/legal name and subscription conflicts.
- Renewal quotes made from Mi cuenta / the customer-scoped agent for the customer's own active subscription
  (same plan and domain, not fewer seats) are no longer held as "existing tenant" transfers; paid renewals that
  change the plan or reduce seats are held for the board.
- Passwordless sign-in: e-mail one-time codes via Resend (`EmailSender` port) and optional Google OIDC
  (PKCE, state, nonce, local/remote JWKS); server-side sessions in `__Host-` cookies; CSRF (Origin +
  synchronizer token); per-e-mail and per-IP rate limits; generic answers.
- "Mi cuenta" at `/cuenta` (server-rendered, Spanish, no JavaScript, strict CSP): subscriptions, invoices and
  receipts, cases and conversations, contacts, renewal / more seats through the existing quote, terms and QR
  path, sensitive changes as cases, "Hablar con el asistente" (customer-scoped handoff).
- MCP `get_customer_account`, `list_subscriptions`, `request_renewal_quote`, `request_account_change`
  (web_attention only), scoped to the customer bound by the handoff; capabilities
  `account:read`, `account:request`.
- Renewal reminders (`pnpm board renewal-reminders`): 30/15/7/1 La Paz days, e-mail to verified contacts,
  WhatsApp utility template only at 1 day, board approval by default (`RENEWAL_REMINDERS_REQUIRE_APPROVAL`).
- Board CLI: `accounts-sync`, `record-invoice`, `customer-set-billing`, `customer-contact-add|remove`,
  `subscription-apply-order`, `subscription-activate`. Account events in `audit_log` (pseudonymous).
- Privacy: export/erasure cover the account (tax records kept); purge deletes OTP challenges after 24 h and
  sessions 7 days after they end. Docs: [docs/customer-accounts.md](docs/customer-accounts.md), threat model §19.
- Applied the owner's 7 decisions of 6 Dec 2026 (docs/customer-accounts.md §12, no longer open questions):
  OTP sent directly (single documented exception); mid-term seats as a human case; migration
  `006_invoice_billing_identity.sql` — invoices/receipts snapshot razón social/NIT, kept on erasure (~5 years, to
  be confirmed with a lawyer; no automatic deletion); Google hosted-domain (read-only) sign-in removed, every
  session bound to a contact; the admin e-mail confirmed at purchase is stored verified; erasure requests
  (`erasure` change kind) open a human case, `erase-subject` defers while a subscription is not cancelled and
  `pnpm board subscription-cancel` records the vendor cancellation; customer merges stay manual.

### Added (WhatsApp → web handoff, ElevenLabs post-call webhook, voice limits, channel usage)

- Migration `004_handoff_voice.sql` (additive): `handoff_links`, `web_conversation_links`,
  `web_conversations`, read indexes, and the `web_attention` value in the agents role check. Memory and
  Postgres adapters with parity and concurrency integration tests.
- MCP `create_handoff_link` (attention, sales, support): single-use 24 h link (`PUBLIC_WEB_BASE_URL/?h=…`)
  for an existing WhatsApp thread; token = 32 random bytes, stored only as sha256; a new link revokes the
  previous unused one; at most 5 per thread per rolling 24 h.
- MCP `resume_handoff` (web_attention, attention): atomic single-use redemption returning the lead, locale,
  reason and a redacted summary (last ≤ 10 messages, open cases, order ids). One generic `not_found` for
  every invalid/expired/used/revoked token; failed attempts rate limited per web conversation
  (`HANDOFF_RESUME_FAILURES_PER_MINUTE`) with a looser per-agent brake.
- New role `web_attention` for the ElevenLabs web agent: attention without the WhatsApp work queue, plus
  `resume_handoff` and the purchase money path (`create_quote`, `get_quote`, `accept_quote_terms`,
  `issue_charge`, `confirm_provisioning_data`) under the same rules as sales (amounts only from tools,
  QR issued by code, payment only via the signed provider webhook, critical data confirmed in writing).
  MCP calls with `X-Correlation-Id` (web roles) link the web conversation to the lead.
- `POST /webhooks/elevenlabs/post-call` (only with `ELEVENLABS_ENABLED=true`): `ElevenLabs-Signature` HMAC
  over the raw body (constant time, 30 min tolerance, rotation secret), agent allow-list, idempotent by
  conversation id. Stores a usage row only (never transcript or audio, never `handoff_token`); a linked
  lead gets the redacted summary as an internal CRM note.
- Voice limits and flags (approved defaults: 400 min/month, 8 min per call with a warning at 7, chat 20 min,
  inactivity 45 s / 5 min, 3 voice calls per browser per day, kill switch) with the pure
  `voiceAvailability` rule (≥ 80 % → business hours Mon–Fri 09:00–18:00 La Paz; ≥ 100 % → voice off).
- Public `GET /public/web-agent/status?sid=…` for the widget: availability and limits only, CORS allow-list
  (`WEB_ALLOWED_ORIGINS`, `WEB_ALLOWED_ORIGIN_PATTERN`), `no-store`, per-IP rate limit.
- MCP `get_channel_usage` (ceo, finance_supervisor, qa) and `pnpm board channel-usage [YYYY-MM]`: voice
  minutes vs cap, daily minutes, chat conversations, handoff deflection, WhatsApp free-tier usage and
  unapproved marketing, ElevenLabs credits (optional read-only `ELEVENLABS_API_KEY`), alarms for the CEO
  digest and last-7-days totals for the Monday report.
- Analytics events `handoff_link_sent`, `handoff_link_opened`, `web_conversation_started`, `voice_minutes`
  (allow-listed; lead pseudonym, or a subject pseudonym for anonymous visitors).
- Privacy: export/erasure cover handoff and web conversation data; the retention purge deletes old web
  usage rows. Docs: channels/elevenlabs, agents/elevenlabs-web, whatsapp, analytics, threat model, PRIVACY.
- The token-bucket rate limiter moved to `src/domain/rate-limit.ts` (re-exported from `src/mcp/`).

- Board CLI: `create-agent <name> <role> --token-env VAR` registers a bearer token generated elsewhere (read from `$VAR`, stored hashed, idempotent, never printed), so operators can provision agent identities without the token passing through a terminal or logs.

### Added (WhatsApp Cloud API channel)

- Direct WhatsApp Cloud API integration (no BSP), off by default (`WHATSAPP_ENABLED`). Webhook at
  `WHATSAPP_WEBHOOK_PATH` (default `/webhooks/whatsapp`): GET verify-token handshake; POST with mandatory
  `X-Hub-Signature-256` verification (constant time), body limit, persisted inbox + async worker,
  idempotency by body hash and `wamid`. See [docs/whatsapp.md](docs/whatsapp.md).
- Deterministic `channel_gateway` service: lead by WhatsApp id, verified inbound interactions, 24 h window
  from the message timestamp, attention work items; status webhooks stored on outbound records.
- Outbound Graph API adapter (default `v27.0`, timeouts, no token/number logging): free text only inside
  the window, utility templates outside; marketing refused by policy and adapter. Send policy gains
  channel rules (`never` for undeliverable free text and WhatsApp marketing); outbox status `failed`.
- Non-text inbound (voice notes, images, …) stored as type only, with a fixed text reply. Nothing from
  WhatsApp can confirm a payment (tests included).
- MCP (attention only): `list_pending_conversations`, `read_conversation`, `mark_conversation_handled`.
- Monthly service-message counter (UTC) with board alerts at `WHATSAPP_FREE_SERVICE_WARN_AT` and
  `WHATSAPP_FREE_SERVICE_MONTHLY`; `pnpm board whatsapp-usage`.
- Privacy export/erasure cover WhatsApp records and unprocessed webhook data.
- Migration `002_whatsapp.sql` (additive; widens the outbox status check).

### Added (analytics & agent-readable metrics — see docs/analytics.md)

- Migration `003_analytics.sql` (additive): `conversation_insights`, `unanswered_questions`,
  `analytics_emitted` and read indexes; memory and Postgres adapters with identical semantics.
- Optional PostHog (EU) export through a new `AnalyticsSink` port: `NoopAnalyticsSink` /
  `PostHogAnalyticsSink` (global `fetch`, bounded queue, batching, retries, never throws). Enabled only with
  `POSTHOG_API_KEY` + `POSTHOG_HOST` + `ANALYTICS_PSEUDONYM_KEY`; HMAC pseudonymous ids, strict per-event
  allow-list plus PII safety net, no person profiles, no GeoIP.
- Server-side events after commit: `lead_created`, `quote_created`, `terms_accepted`, `charge_issued`,
  `payment_confirmed`, `order_active`, `order_failed`, `conversation_outcome`, `kb_gap_detected`, and
  `quote_abandoned` / `qr_abandoned` from the exactly-once `AbandonmentSweep`
  (`ANALYTICS_SWEEP_SECONDS`).
- MCP tools (capabilities `analytics:read` / `analytics:write`, deny by default): `get_funnel_stats`,
  `list_abandoned_quotes`, `list_unanswered_questions`, `get_conversation_stats`,
  `record_conversation_outcome`, `report_unanswered_question`.
- Automatic KB-gap capture when `search_knowledge` has no confident answer (redacted, deduplicated);
  board CLI `kb-gaps` and `kb-gap-resolve` (human-only).
- Privacy: insights are exported/erased with the subject; `privacy:purge` applies `RETENTION_DAYS` to
  insights and KB-gap questions and keeps `analytics_emitted` 90 days.

### Fixed (independent review 2026-12-01 — see docs/reviews/2026-12-01-antigravity.md)

- Money path: `charge.paid` requires status `paid`/`paid_late`; any payment at/after quote expiry is held
  for review; expired QRs/quotes are never reused or sent; transient provider errors keep the charge
  retryable with the same idempotency key; cached provider limits are decremented per charge; paid orders
  whose provisioning failed (or that are held after payment) are reported paid and get their confirmation.
- Policy acceptance requires exact set equality (no duplicate refs).
- KB: NaN scores fail closed; RRF order preserved; linter catches reversed percentage phrasing and numeric
  money facts; future-dated versions can be superseded/retired.
- Ledger: reconciliation excludes reversed entries; finance views aggregate in SQL without truncation.
- Privacy: erasure redacts order-linked escalations, deletes consents, marks erased leads (`erased_at`).
- Send-policy trust boundary: new non-LLM `channel_gateway` role; only its inbound messages are verified;
  consent grants by agents need verified evidence; money/legal cases closed only via `pnpm board resolve-case`.
- Second review pass: retried charges are offered only if still payable (expired/paid/failed provider
  replays handled); case-only escalations linked and erased; consent evidence must post-date the latest
  decision and be recent; migrations are append-only (checksums recorded by `migrate()` and pinned in
  `migrations/checksums.json`); KB/rate-limiter/MX-suffix low-severity fixes.
- Postgres test harness uses collision-free ids; the fake provider derives charge ids from the
  idempotency key; unique violations surface as `conflict`.
- Low-severity hardening: settlement figure validation, MX label-boundary match, JWT `sub` bounds,
  bounded rate-limiter buckets, `DATABASE_SSL=1` in migrate, redacted startup errors, doc fixes, pinned
  base image minor version.

## 0.1.0 — 2026-12-01

Initial public release.

### Added

- MCP server (stateless Streamable HTTP at `POST /mcp`, plus a stdio dev server) as the only operating
  interface for AI agents, with 24 tools, per-role allow-lists for `attention`, `sales`, `support`,
  `marketing`, `finance_supervisor`, `ceo` and `qa`, strict input schemas, per-agent rate limiting and an
  audit log without arguments or PII.
- Forbidden-capability model (no tool can mark payments, set states, write the ledger, set prices,
  refund, configure webhooks, approve drafts, manage agents or erase data), enforced by tests.
- Agent authentication by hashed per-agent bearer tokens or JWT (issuer/audience/JWKS, role claim).
- CRM in PostgreSQL: leads, consents, threads, interactions, follow-ups, cases, board tasks, outbox.
- Deterministic money path: eligibility → quote (price table, FX in micros, buffer in basis points, caps,
  disclosed policies) → terms acceptance → charge (provider limits first, idempotency key from the quote
  id, amount/currency verification) → verified webhook → paid → GROSS ledger entry → `invoice_due` task →
  double confirmation → provisioning.
- Order state machine with `awaiting_human` holds and late-payment handling.
- Kaia Pay REST adapter and webhook verifier (HMAC-SHA256, 5-minute tolerance, rotation support) —
  contract provisional, `TODO-sync-with-kaia-pay`; fake provider for development and tests.
- Settlement handling: one `settlement_reported` ledger entry per dispersion, batch-level reconciliation
  and `settlement_alert` tasks.
- Append-only ledger (DB triggers, hash chain, board-only reversal entries).
- Outbound send policy with `auto` / `draft_for_approval` / `never` bands and code-rendered
  transactional templates.
- Versioned knowledge base: YAML front-matter documents, content-hash idempotent publishing, retirement
  of previous versions, pgvector + full-text retrieval fused with RRF, confidence threshold, `as_of`
  queries, citations, and an ingestion linter that rejects price-like content. `pnpm kb:sync` and
  `pnpm kb:lint`.
- Product plugin model with the `workspace` plugin (DNS-based eligibility, wholesaler port) and stub
  plugins `virtual-card`, `mobile-topup`, `software-subscription`.
- Board CLI (`pnpm board …`), migrations (`pnpm migrate`), privacy purge (`pnpm privacy:purge`),
  subject export/erasure.
- Boot-time configuration validation with production guards.
- Documentation: README (ES/EN), architecture, security, privacy, threat model, payments, products,
  knowledge base, deployment, agent prompt templates, ElevenLabs channel guide.
