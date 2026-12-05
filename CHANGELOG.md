# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added (analytics & agent-readable metrics — see docs/analytics.md)

- Migration `002_analytics.sql` (additive): `conversation_insights`, `unanswered_questions`,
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
