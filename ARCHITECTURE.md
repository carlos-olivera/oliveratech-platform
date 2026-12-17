# Architecture

[English](ARCHITECTURE.md) · [Español](ARCHITECTURE.es.md)

This document describes how `oliveratech-platform` is built and why. It reflects the code in `src/`;
where the code and this document disagree, the code wins and this document is a bug.

## 1. Principles

1. **MCP is the only operating interface for agents.** Agents (sales, attention, support, marketing,
   finance supervisor, CEO, QA) and channels (WhatsApp, web chat, ElevenLabs web voice) are MCP clients.
2. **The money path is deterministic code.** Prices, FX, buffers, quote amounts and expiry, charges,
   paid/active status and the ledger are computed and written by code. No tool accepts amounts, prices,
   FX, currency, payment status or order state as input.
3. **Fail closed.** Missing policies, unreadable provider limits, amount mismatches, unknown charges,
   unverifiable webhooks: the system stops and escalates to the board instead of guessing.
4. **Humans decide exceptions** through the board CLI, never through MCP.
5. **The knowledge base explains; tools state facts.** Figures and statuses never live in the KB.

## 2. Hexagonal layout

```
src/
  domain/          Pure rules, no I/O
    order/state-machine.ts   order lifecycle (transition table)
    money.ts                 integer minor units, FX micros, basis-point buffers
    pricing/price-table.ts   price-table schema + computePrice()
    send-policy.ts           outbound bands: auto / draft_for_approval / never
    whatsapp.ts              24 h service window, inbound classification, status ordering
    web-agent.ts             handoff tokens, voice availability under the monthly cap, channel alarms,
                             public payment status mapping (status + domain only), web resume limits
    accounts.ts              customers, contacts, subscriptions (never auto-renew), terms in La Paz months,
                             reminder milestones, OTP/session/CSRF hashing helpers
    time.ts                  America/La_Paz display, calendar days/months, business hours (voice)
    business-calendar.ts     wholesaler activation calendar: isOpen, nextOpening, addBusinessHours
    rc-balance.ts            Reseller provider gate rules: cost/margin, USD caps, webhook payload + HMAC signing
    rc-limits.ts             DB-backed reseller provider caps (USD) and USD→account-currency FX rate: exact parsing, audit shape
    customer-copy.ts         Spanish customer-facing copy: state/policy labels, reminders, reseller provider notices and e-mails
    rate-limit.ts            token bucket (per agent / per IP)
    ledger.ts                hash-chain function
    invoicing.ts             SIAT billing identity (nominativity), invoice draft (v2/v3 VAT), amount in
                             Spanish words, void window, job states
    kb/                      document format, chunking, content hash, price linter
    products/                ProductTypePlugin contract + registry
  ports/           Interfaces: repositories, PaymentProvider, PaymentEventVerifier, embeddings, channels, DNS,
                   WhatsAppClient + WhatsAppWebhookVerifier, PostCallWebhookVerifier + ElevenLabsAccount,
                   EmailSender, DocumentStorage, GoogleOidcClient (accounts.ts), InvoicingProvider +
                   InboundEmailSource + EmailWebhookVerifier (invoicing.ts), AnalyticsSink (analytics.ts),
                   ResellerProviderClient, FinanceWebhookSender, LicenseActiveWhatsAppHook (reseller-provider.ts),
                   WhatsAppTemplateStatusReader (whatsapp.ts)
  application/     Use cases: quote, charge, payment events, fulfillment, messaging, CRM, KB, KB sync,
                   privacy, finance, board, channel gateway (WhatsApp inbound) + WhatsApp outbound,
                   analytics (metrics, KB gaps, abandonment sweep), WhatsApp → web handoff,
                   web conversations (post-call webhook, public status), channel usage,
                   customer accounts (account, customer auth, renewal reminders),
                   SIAT invoicing (billing identity, invoice request worker, provider replies, smoke test),
                   Reseller provider balance gate (rc-balance-service, rc-release-service, rc-alerts,
                   rc-limits-service), licence-active notice (license-active-notifier + WhatsApp hook,
                   order_notices outbox)
  adapters/        postgres/ (pg + pgvector), memory/, payments/fake-provider.ts,
                   payments/kaia-pay/{rest-provider,webhook-verifier}.ts, embeddings/, file price table,
                   whatsapp/{graph-client,webhook,fake-client}.ts,
                   analytics/ (no-op and PostHog sinks), elevenlabs/{webhook,account}.ts,
                   email/ (Resend sender, Resend Inbound client, Svix webhook verifier, fakes), storage/
                   (not configured + memory), postgres/fiscal-documents.ts, invoicing/ (not-configured, e-mail
                   provider, mock), google/oidc.ts, whatsapp/template-status.ts (approval gate),
                   reseller-provider/{http-client,fake-client,workspace-wholesaler,finance-webhook}.ts
  products/        workspace plugin + stub plugins (virtual-card, mobile-topup, software-subscription)
  mcp/             tools.ts (catalogue), roles.ts (deny-by-default allow-lists per role: attention,
                   web_attention, sales, support, marketing, finance_supervisor, ceo, qa, channel_gateway),
                   capabilities.ts (forbidden list),
                   executor.ts (authz → rate limit → validation → handler → audit), auth.ts, rate-limit.ts
  http/            node:http server: POST /mcp, POST <WEBHOOK_PATH>, GET+POST <WHATSAPP_WEBHOOK_PATH>,
                   POST /webhooks/elevenlabs/post-call, POST /webhooks/email/resend (Resend Inbound),
                   GET /public/web-agent/status, GET /public/web-agent/payment-status,
                   POST /public/web-agent/resume, POST /public/analytics/event (landing relay,
                   analytics-relay.ts), GET /healthz,
                   /cuenta/* ("Mi cuenta" portal, server-rendered, portal.ts + portal-views.ts; GET / on the
                   portal host redirects to /cuenta),
                   POST /admin/rc/release-pending (finance release, Bearer token; 404 when disabled),
                   GET+POST /admin/discount-codes[/<id>[/disable]] (one-time discount codes admin, a Bearer token of its
                   own; 404 when disabled),
                   GET+POST /admin/rc/limits and /admin/rc/fx-rate (reseller provider caps / FX admin, a Bearer token of
                   its own; 404 when disabled)
  cli/             board, migrate, kb-sync, kb-lint, privacy-purge, stdio (dev MCP),
                   rc-release, rc-sla-check, rc-reconcile, rc-limits, rc-fx (`pnpm rc:*`)
  config/env.ts    zod-validated environment, boot rules
  observability/   JSON logger with mandatory redaction
  app.ts           composition root (wires adapters to ports from config)
  main.ts          HTTP entry point
migrations/        append-only SQL, 001_init … 015_discount_codes (WhatsApp, analytics, handoff/voice, customer
                   accounts, billing identity, SIAT invoicing, reseller provider balance gate, reseller provider caps/FX,
                   order notices, purchase contacts, Workspace admin setup, web resume handoff reason, contact
                   verification codes, one-time discount codes), checksums.json
```

Dependencies point inwards: `domain` imports nothing outside itself; `application` depends on `domain`
and `ports`; adapters implement ports; `app.ts` is the only place that chooses implementations
(`STORAGE`, `PAYMENT_PROVIDER`, `PRICE_SOURCE`, `EMBEDDINGS_PROVIDER`, `AUTH_MODE`, `DNS_RESOLVER`,
`INVOICING_PROVIDER`, PostHog analytics sink, `OT_RC_ENABLED`).

### Request path for a tool call

```mermaid
sequenceDiagram
  participant C as MCP client (agent / channel)
  participant H as http/server.ts (POST /mcp)
  participant A as mcp/auth.ts
  participant S as McpServer (per request)
  participant E as mcp/executor.ts
  participant SV as application service
  C->>H: JSON-RPC over Streamable HTTP + Bearer token
  H->>A: authenticate (token hash lookup or JWT)
  A-->>H: { agentId, role } or 401
  H->>S: build server with ONLY the role's tools (stateless)
  S->>E: execute(identity, tool, args)
  E->>E: allow-list check → rate limit → strict zod parse
  E->>SV: handler
  SV-->>E: result / DomainError
  E->>E: audit (who, tool, outcome; no args, no results)
  E-->>C: { ok, data } or { ok:false, error }
```

## 3. The money path

```mermaid
sequenceDiagram
  autonumber
  participant AG as sales agent (MCP)
  participant Q as QuoteService
  participant KB as KbService
  participant CH as ChargeService
  participant KP as Kaia Pay REST
  participant WH as webhook endpoint
  participant PE as PaymentEventService (worker)
  participant F as FulfillmentService
  participant B as board

  AG->>Q: check_eligibility(product_type, facts)
  AG->>Q: send_contact_code(lead, e-mail) → customer types the 6 digits → verify_contact_code(lead, code)
  AG->>Q: create_quote(lead, product_type, sku, quantity, term, facts)
  Q->>Q: plugin eligibility (code) → computePrice(price table, FX micros, buffer bps)
  Q->>KB: requiredPolicyRefs (global + product) — missing policy ⇒ fail closed
  Q->>Q: e-mail verified in this conversation? else email_not_verified (nothing created)
  alt quantity/amount cap exceeded or eligibility requires review
    Q->>B: order → awaiting_human + cap_review task
  else
    Q-->>AG: order quoted, quote {amount, valid_until, policies_to_disclose}
  end
  AG->>Q: accept_quote_terms(order, quote, exact policy refs)
  AG->>Q: set_billing_details(order, NIT/CI + razón social, or "sin factura") — required before the QR
  AG->>Q: set_contact_details(order, contact e-mail / mobile, read back) — verified values only, required before the QR
  AG->>Q: «¿Tienes un código de descuento?» → apply_discount_code(quote, code) only with a code the customer gives, else decline_discount_code(quote)
  Q->>Q: exact purchase match, single-use reservation, quote repriced to the code's fixed total (no charge yet)
  AG->>CH: issue_charge(quote_id)
  CH->>KP: GET /v1/limits (short cache) — unreadable ⇒ refuse (fail closed)
  alt over per-charge or window limit
    CH->>B: order → awaiting_human + cap_review task
  else
    CH->>KP: POST /v1/charges (Idempotency-Key derived from quote id)
    KP-->>CH: chargeId, KPY- reference, amount, amountCents, currency, expiresAt, QR
    CH->>CH: verify amount + amountCents + currency == quote, else awaiting_human
    CH-->>AG: QR passed through exactly (send with template charge_qr_link)
  end
  KP->>WH: signed event (charge.paid …)
  WH->>WH: HMAC-SHA256 over "{t}.{raw_body}", 5-min tolerance, constant time
  WH->>WH: insert payment_events (unique provider+evt_ id) → 200 fast
  WH->>PE: kick async worker
  PE->>PE: exact charge/amount/currency match
  PE->>PE: ledger payment_received (GROSS) + order → paid + invoice job (or invoice_due task if invoicing is off)
  PE->>F: advance()
  AG->>F: confirm_provisioning_data(values, read_back_values)
  F->>F: paid + confirmed ⇒ data_confirmed → provisioning → plugin provisioner
  F-->>B: active, or failed + provisioning_failure task
```

Key properties, all enforced in code:

| Step            | Rule                                                                                                                                                                                                                                | Where                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Eligibility     | Checked by code before any quote exists; plugin facts schema is strict                                                                                                                                                              | `QuoteService.createQuote`, plugins                              |
| Price           | Only from the active price table; FX is fixed-point (micros), buffer in basis points, rounding up                                                                                                                                   | `domain/pricing/price-table.ts`, `domain/money.ts`               |
| Caps            | `CAP_MAX_QUANTITY` / `CAP_MAX_AMOUNT_MINOR` ⇒ `awaiting_human` + `cap_review` task                                                                                                                                                  | `QuoteService`                                                   |
| Disclosure      | Required policies (`KB_REQUIRED_POLICY_KEYS` + plugin `requiredPolicyKeys`) attached to the quote; missing ⇒ `policy_not_available`                                                                                                 | `KbService.requiredPolicyRefs`                                   |
| Acceptance      | Agent must echo exactly the quote's `policies_to_disclose` (doc id, version, content hash)                                                                                                                                          | `QuoteService.acceptTerms`                                       |
| Limits          | Provider limits read before each charge (cache `PROVIDER_LIMITS_CACHE_SECONDS`); unreadable ⇒ no charge                                                                                                                             | `ChargeService.issueCharge`                                      |
| Idempotency     | `Idempotency-Key = "oat-q-" + sha256("charge:" + quoteId)[0..40]`; one charge per quote (DB unique)                                                                                                                                 | `chargeIdempotencyKey`                                           |
| Provider answer | `amount`, `amountCents` and `currency` must equal the quote; otherwise `rejected_mismatch` + escalation                                                                                                                             | `ChargeService.createAtProvider`                                 |
| Paid            | Only `PaymentEventService` (verified `charge.paid`) can transition to `paid`                                                                                                                                                        | `payment-event-service.ts`                                       |
| Ledger          | `payment_received` with the GROSS amount only; commission/net only from settlements                                                                                                                                                 | same                                                             |
| Extra payment   | A real extra payment (already-paid charge/order, cancelled order) → `extra_payment_received` (refund due) + `refund_request` case                                                                                                   | same                                                             |
| Google MX       | A domain whose MX points to Google (not our customer's) → `google_mx_manual_review`; `create_quote` refuses, nothing created, a person reviews it                                                                                   | `QuoteService.createQuote`                                       |
| Billing         | `issue_charge` refuses until NIT/CI + razón social or the explicit "sin factura" choice is recorded (then no invoice)                                                                                                               | `assertBillingReady`                                             |
| Contact         | `issue_charge` refuses until the contact is recorded (web: e-mail; WhatsApp: the confirmed number + e-mail while `OT_WA_REQUIRE_CONTACT_EMAIL=true`) — `datos_contacto_faltantes`                                                   | `assertContactReady`                                             |
| Verification    | An e-mail is always proven by a one-time code bound to the lead and the conversation before the quote, the contact, an invoice e-mail and the QR; a typed mobile too; the WhatsApp sender number is trusted                         | `ContactVerificationService`, `assertContactReady`               |
| Discount code   | Single use, exact purchase (plan, term, seats), applied before the QR only; reserved atomically, used only by the verified payment, released when the order/QR ends; the quote is repriced so QR = webhook check = invoice = ledger | `DiscountCodeService`, `transitionOrder`, `markDiscountUsedInTx` |
| Invoice         | Verified payment → `invoice_jobs` row in the same transaction → SIAT invoice issued by the worker (or `invoice_due` task when off)                                                                                                  | `PaymentEventService`, `InvoiceIssuanceService`                  |
| Provisioning    | Requires `paid` AND double-confirmed data; idempotency key `prov-<orderId>`; failures never auto-retried                                                                                                                            | `FulfillmentService`                                             |

Status polls (`get_order_status` with `poll_provider=true`) are informational only and never transition
an order.

## 4. Order state machine

Copied from `src/domain/order/state-machine.ts`. Illegal transitions throw.

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> quoted
  draft --> awaiting_human
  draft --> cancelled
  quoted --> charge_issued
  quoted --> expired
  quoted --> cancelled
  quoted --> awaiting_human
  charge_issued --> paid: verified charge.paid only
  charge_issued --> expired
  charge_issued --> cancelled
  charge_issued --> awaiting_human
  paid --> data_confirmed
  paid --> awaiting_human
  paid --> awaiting_balance: reseller provider gate, pending_balance sale
  data_confirmed --> provisioning
  data_confirmed --> awaiting_human
  data_confirmed --> awaiting_balance: reseller provider gate, balance re-check fails
  awaiting_balance --> provisioning: finance release
  awaiting_balance --> awaiting_human
  awaiting_balance --> cancelled: board cancel
  provisioning --> active
  provisioning --> failed
  provisioning --> awaiting_human
  failed --> awaiting_human
  awaiting_human --> quoted: board release
  awaiting_human --> cancelled: board cancel
  expired --> paid: verified late payment
  expired --> awaiting_human
  active --> [*]
  cancelled --> [*]
```

- Terminal states: `active`, `cancelled`. "Paid or later": `paid`, `data_confirmed`, `provisioning`, `active`,
  `failed`, `awaiting_balance` (failed and awaiting_balance are only reachable after a verified payment). Whether an order is paid is computed by
  `isOrderPaid` (paid-or-later state, or its charge marked paid by a verified webhook — covers orders
  held in `awaiting_human` after payment).
- Google Workspace orders (with `OT_RC_ADMIN_SETUP_ENABLED`) also carry a separate setup status
  (`workspace_setups`): `admin_pending → admin_created → awaiting_domain_verification → active`, plus `failed`.
  The order stays `active`; customer-facing output says «en configuración» until the admin account exists
  ([docs/workspace-admin-setup.md](docs/workspace-admin-setup.md)).
- `charge.paid` is accepted only with `status` = `paid` | `paid_late`. ANY verified payment received at or
  after the quote's `validUntil` (late flag or not, order `expired` or still `charge_issued`) is recorded
  and immediately held (`paid → awaiting_human`, reason `late_payment_on_expired_quote` or
  `payment_after_quote_expired`); it is never auto-provisioned.
- An issued QR is reused only while the order is `charge_issued` and neither the QR nor the quote has
  expired; otherwise the order expires and a new quote is required (the `charge_qr_link` template refuses
  expired QRs too).
- The board CLI can only release holds whose reasons are cap/eligibility reviews or provider limits
  (`quantity_cap_exceeded`, `amount_cap_exceeded`, `eligibility_requires_review`,
  `provider_per_charge_limit_exceeded`, `provider_window_limit_exceeded`) and only while the quote is still
  valid; other holds are handled manually.

## 5. What agents can never do

`src/mcp/capabilities.ts` declares capability tags for every tool and a list of **forbidden capabilities**
that no tool, for any role, may carry; a test asserts it, together with forbidden tool-name patterns.

| Forbidden capability                | Only path that exists                                                            |
| ----------------------------------- | -------------------------------------------------------------------------------- |
| `payment:mark_paid`                 | verified `charge.paid` webhook → `PaymentEventService`                           |
| `order:set_state`, `order:activate` | application code via the state machine                                           |
| `provision:run`                     | `FulfillmentService` after payment + confirmation                                |
| `ledger:write`, `ledger:edit`       | payment worker; reversals via `pnpm board ledger-reverse`                        |
| `price:write`                       | `pnpm board load-prices` / deployment config                                     |
| `refund:issue`                      | humans (refund cases auto-escalate)                                              |
| `wholesaler:fund`                   | none in code (deliberately absent)                                               |
| `webhook:configure`                 | owner/ops with the provider API (`pnpm board kaia-pay-webhook-help`)             |
| `draft:approve`                     | `pnpm board approve-draft`                                                       |
| `agent:manage`                      | `pnpm board create-agent` / `deactivate-agent`                                   |
| `privacy:erase`                     | `pnpm board erase-subject`, `pnpm privacy:purge`                                 |
| `invoice:issue`                     | invoicing worker after a verified payment; re-issue `pnpm board invoice-reissue` |
| `invoice:void`                      | `pnpm board invoice-void` (open case, SIN window)                                |

Additional tool-level guarantees: strict input schemas with bounded strings; customer text is stored as
data and never interpreted; tools return code-computed figures (`amount_minor`, `display`) only.

## 6. Outbound send policy

Every outbound message goes through `decideSend()` (`src/domain/send-policy.ts`). Anything not
explicitly `auto` falls to `draft_for_approval`.

| Band                                               | When                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `never` (blocked)                                  | paid ads; text claiming _paid_ when the order is not paid-or-later; text claiming _active_ when the order is not `active`; `payment_confirmed` template on an unpaid order; marketing without marketing consent; on WhatsApp: free text outside the 24 h service window, any marketing                                                          |
| `draft_for_approval` (board task `draft_approval`) | any marketing; first contact or a business-initiated thread without transactional opt-in; `transactional` without a template; free text containing amounts; `declares_new_condition=true`; open money/legal case or money/legal wording; reply outside a customer-initiated thread or after `REPLY_WINDOW_HOURS` since the last inbound message |
| `auto` (sent)                                      | a reply in a customer-initiated thread inside the reply window; an approved transactional template (`quote_summary`, `charge_qr_link`, `quote_reminder`, `payment_confirmed`, `purchase_details`) whose body is rendered by code                                                                                                                |

Invoice e-mails to customers (`invoice_delivery` with the provider's PDF, `invoice_void_notice`) are outbox items
too: they wait for board approval unless `INVOICE_EMAIL_DIRECT_SEND=true` (delivery only; void notices always
wait). The code default is `false`; production sets `true` (owner decision: invoice delivery to the customer is
automatic). Invoice **requests** to the provider are not outbox messages: they go automatically, at any hour, but only
to the single configured provider address (`INVOICE_PROVIDER_EMAIL`), with a fixed code-rendered format. See
[docs/siat-invoicing.md](docs/siat-invoicing.md).

On board approval the `never` rules are re-evaluated against current state and cannot be overridden.

Delivery: WhatsApp goes through `WhatsAppOutbound`. The web chat/voice has no outbound push, so an order notice
(transactional template tied to an order) for a channel without an outbound adapter is e-mailed to the order's
confirmed contact e-mail (`order_contacts`) and counted `sent` only when the e-mail provider accepted it; otherwise it
is `failed` (`no_contact_email`, `email_not_configured`, provider code). Any other message on such a channel fails
with `channel_not_supported`: a log line is never a delivery.

## 7. Knowledge base

- **Structured policy registry.** Documents (`policy`, `faq`, `script`, `product_sheet`,
  `contract_summary`) carry `doc_id`, `version`, `valid_from`/`valid_to`, `policy_key`, `product_type`,
  `locale`, `source` and scalar normative `facts`, all versioned together.
- **Versioning.** Publishing is idempotent by **content hash** (sha256 of content + meaning-bearing
  metadata). A changed document becomes version _n+1_; the previous version is retired with
  `valid_to = new valid_from`. Only one active version per `doc_id` (DB unique index).
- **Retrieval.** Chunks are embedded into `vector(256)` (pgvector, HNSW cosine) and indexed with a
  `tsvector` (GIN). Candidates from both are fused with **reciprocal rank fusion** (k = 60), then a
  confidence score (vector similarity + query-term coverage) is computed. If the top confidence is below
  `KB_MIN_CONFIDENCE` (default 0.30, tuned for the local hashing embedder; re-tune it for a real
  embedding model), the result is `confirmed=false` with no fragments and the agent must not answer.
- **Point in time.** `as_of` selects the versions in force at that instant; every result carries a
  citation (`doc_id`, `version`, `chunk_id`, validity, `content_hash`).
- **HARD RULE — no figures in the KB.** Prices, FX rates, buffers, quote amounts and expiry, paid/active
  status, balances and ledger figures never live in the KB. The ingestion linter
  (`src/domain/kb/lint.ts`) rejects documents whose title, content or facts contain price-like content,
  and every KB response carries `structured_data_notice` plus `use_tools_for` (e.g. `get_prices`,
  `get_order_status`) when the query asks for figures or status.

Details: [docs/knowledge-base.md](docs/knowledge-base.md).

## 8. Multi-product plugin model

Everything product-specific sits behind `ProductTypePlugin` (`src/domain/products/plugin.ts`): SKUs and
pricing unit, strict facts schema, eligibility, lifecycle, confirmation fields (with `mustMatchFact`),
required policy keys and a `Provisioner`. Orders, quotes, charges, ledger, CRM and KB are shared. Plugins
are registered in `src/app.ts`. Details: [docs/products.md](docs/products.md).

## 9. Settlement and reconciliation

- Commission and net amounts are known **only** from the provider's settlement (`settlement.confirmed`
  webhook, or `GET /v1/settlements/latest` as a read-only backup view for `finance_supervisor`).
- Each `settlement.confirmed` writes exactly one `settlement_reported` ledger entry per `dispersionId`
  (DB unique index) with the provider-reported gross, commission, net and count; the entry amount is the
  reported net.
- Reconciliation is **batch-level**: reported gross and count are compared with the verified payments
  not yet covered by earlier settlements, and `gross − commission = net` is checked. Any discrepancy opens
  a `settlement_alert` board task and is **never auto-corrected**. `settlement.rejected` also raises an
  alert.
- The provider's settlement rows carry no charge id or `KPY-` reference, so no per-transaction join is
  assumed (`TODO-sync-with-kaia-pay`).

## 10. Append-only ledger

- `ledger_entries` has `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` triggers that raise an exception.
- Each entry stores `prev_hash` and `entry_hash = sha256(canonical(prevHash, seq, at, kind, orderId,
amountMinor, currency, refs, reversesEntryId, memo, createdBy))`; appends are serialized with an advisory
  lock so `seq` and the chain are linear.
- Kinds: `payment_received`, `extra_payment_received` (a verified real extra payment, `refs.refundDue=true`; received
  money in the settlement reconciliation, never order revenue, no invoice; refunded by a person), `settlement_reported`,
  `reversal`.
- Unique indexes allow one `payment_received` per provider charge, one `extra_payment_received` per (provider, charge,
  payment reference), one `settlement_reported` per dispersion, one reversal per entry.
- Corrections are new `reversal` entries (negated amount, `reverses_entry_id`) written only by
  `pnpm board ledger-reverse`.
- Entries hold provider references and amounts, never PII.
- Recommended in production: the application DB role has only `SELECT, INSERT` on `ledger_entries`
  ([docs/deployment.md](docs/deployment.md)).

## 11. Payment events pipeline

`POST <WEBHOOK_PATH>` reads the raw body (bounded by `WEBHOOK_MAX_BODY_BYTES`), verifies, inserts into
`payment_events` (unique `(provider, event_id)` ⇒ replay/redelivery dedupe) and answers `200` immediately.
An in-process worker drains pending events sequentially (kicked on each new event and every 30 s); a
processing error marks the event `rejected` and opens a `payment_review` task. The `payment_events` table
is the durable queue.

### WhatsApp channel

`GET|POST <WHATSAPP_WEBHOOK_PATH>` (only when `WHATSAPP_ENABLED=true`) follows the same pattern: verify
`X-Hub-Signature-256` over the raw body, store the minimized verified delivery in `whatsapp_events`
(dedupe by body hash), answer `200`, drain asynchronously. `ChannelGatewayService` (deterministic, no AI)
creates/associates the lead by WhatsApp id, records verified inbound interactions, moves the thread's
24 h window from the message timestamp, dedupes by `wamid` and enqueues `channel_work_items` for the
attention agent (MCP). Outbound WhatsApp messages pass the send policy with channel rules (free text only
inside the window, no marketing) and are delivered by `WhatsAppOutbound` over the Graph API, which records
delivery statuses and counts service messages per month. Details: [docs/whatsapp.md](docs/whatsapp.md).

### Web agent (ElevenLabs) and WhatsApp → web handoff

The ElevenLabs web agent (chat + voice) is an MCP client with role `web_attention`. A WhatsApp agent issues a
single-use link (`create_handoff_link`, token stored as sha256 only); the web agent redeems it once
(`resume_handoff`, atomic conditional update) and gets the lead context. `POST /webhooks/elevenlabs/post-call`
verifies the `ElevenLabs-Signature` HMAC over the raw body and stores one usage row per conversation (no
transcript, no audio); a conversation linked to a lead (via the agent's `X-Correlation-Id`) gets the redacted
summary as a CRM note. Voice availability under the monthly cap is a pure domain rule exposed to the widget
by `GET /public/web-agent/status`; `get_channel_usage` reports usage and alarms. Handoff reasons: the
WhatsApp ones (`quote`, `purchase`, `long_support`, `voice_note`, `other`), `account` (minted by "Mi cuenta")
and `web_resume` (minted by code for the same browser, never by an agent). Payment feedback for the
request/response widget: `GET /public/web-agent/payment-status?cid=<conversation id>` returns only
`{status, domain}` of the linked lead's recent order (read-only, never calls the provider), and
`POST /public/web-agent/resume` mints a 15-minute `web_resume` token the widget passes as `handoff_token` when a
closed chat is reopened. Details:
[docs/channels/elevenlabs.md](docs/channels/elevenlabs.md).

### Customer accounts ("Mi cuenta")

A customer and its subscriptions are created by code from verified payments (post-commit, exactly once per
order, plus a sweep); nothing renews automatically. Customers sign in without passwords (e-mail one-time code
via Resend, optional Google OIDC) at `/cuenta`, renew through the existing quote/terms/charge path, and open the
web agent with a customer-scoped single-use link whose tools act on that customer only. Sensitive changes are
cases for humans. Renewal reminders (30/15/7/1 days) are outbox items waiting for board approval by default.
Details: [docs/customer-accounts.md](docs/customer-accounts.md).

### Wholesaler balance gate (reseller provider)

Inert unless `OT_RC_ENABLED=true`. At quote time code compares the order's wholesale cost (+ margin) with the live
reseller provider balance minus active reservations: covered → a reservation (serialized on a locked DB row) and
automatic activation after payment; not covered (or balance unreadable) → `pending_balance`, the agent must read a
fixed notice and record the customer's acceptance before the QR. Paid pending orders wait in `awaiting_balance`
(finance e-mail + signed webhook, SLA of 2 business hours) until finance releases them (`pnpm rc:release` or
`POST /admin/rc/release-pending`); `pnpm rc:sla-check` (also run by the server every 5 minutes) handles SLA
breaches and `pnpm rc:reconcile` is a read-only reconciliation view. USD caps per order and per day (DB-backed and
audited, adjustable with `pnpm rc:limits` or `/admin/rc/limits`; the USD→account-currency rate with `pnpm rc:fx` or
`/admin/rc/fx-rate`) send everything else to humans; an `rc_order_attempt` entry in the append-only reseller provider ledger
(`rc_ledger`, unique per order) is written before every reseller provider call, so nothing is bought twice. Nothing moves money
(no top-ups, no refunds). Every activation (instant or released) writes a durable `order_notices` row in its
transaction and the customer gets the "licencia activa" e-mail and, when approved at Meta, the WhatsApp template
exactly once ([docs/automatic-sale.md](docs/automatic-sale.md)). Tax invoicing is not a gate step: the verified payment transaction enqueues it once per
charge in both paths (SIAT invoicing below). Details: [docs/reseller-provider-balance.md](docs/reseller-provider-balance.md).

### SIAT invoicing

The verified payment transaction writes an `invoice_jobs` row (transactional outbox, one per charge). The
`InvoiceIssuanceService` worker (kicked after the commit and every `INVOICE_WORKER_INTERVAL_SECONDS`) claims jobs
with `FOR UPDATE SKIP LOCKED` and a lease, builds the request from the paid charge and the quote snapshot
(product code per SKU, amounts that must reconcile to the centavo), assigns a unique `OT-FAC-XXXXXX` reference
and Message-ID and e-mails it through the `InvoicingProvider` port (invoicing provider reached by e-mail,
Resend idempotency key). The provider replies with the PDF: `POST /webhooks/email/resend` (Svix-verified,
replay-safe, async) feeds `InvoiceInboundService`, which checks the sender (allow-list + DMARC or aligned DKIM), matches the
reply (Message-ID → subject → body), validates the single PDF (bounded checks, never rendered), and accepts it in
one transaction (compare-and-set on the job, `fiscal_documents`, `invoices` row, delivery e-mail). Anything else
— no product code, amount mismatch, SLA in the provider's business hours exceeded, bounce, reply without PDF,
duplicate, unmatched — becomes an `invoice_due` task. Resends, voids, re-issues, add-users lines and routing a
reply are board-only. Details: [docs/siat-invoicing.md](docs/siat-invoicing.md).

### One-time discount codes

The owner creates codes through `/admin/discount-codes` (own token): alphanumeric, single use, bound to one exact
purchase (product, plan SKU, term, seats) and a fixed final total in Bs (VAT included). Right before `issue_charge` the
agent asks «¿Tienes un código de descuento?»; `apply_discount_code(quote_id, code)` (no amount input) checks the purchase,
reserves the code with a conditional update and reprices the quote under its row lock while it has no charge
(`quotes.discount_code_id`, `original_amount_minor`). The verified payment marks it used in the payment transaction; an
order that expires, is cancelled or is held after a charge failure releases it in `transitionOrder`, and a sweep (every
5 minutes) releases lapsed quotes/QRs. Failed attempts are append-only `discount_code_events`, rate-limited per order,
lead and conversation; unknown, malformed and disabled codes share one answer. The question itself is enforced: an
agent's `issue_charge` refuses the first QR of a quote without a code (`discount_step_required`, no charge) until
`apply_discount_code`, `remove_discount_code` or `decline_discount_code` settled it (`quotes.discount_step_done_at`,
migration 016); the "Mi cuenta" portal renewal is not gated. Details:
[docs/runbooks/discount-codes.md](docs/runbooks/discount-codes.md), threat model §24.

## 12. Alternatives considered

| Decision             | Chosen                                                                   | Alternatives                          | Why                                                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vector store         | **pgvector** in the same PostgreSQL                                      | Separate vector DB (Qdrant, Pinecone) | One database, one backup, one transaction boundary; versioned documents and chunks are published atomically; corpus is small (policies, FAQs) so HNSW in Postgres is ample; no extra vendor holding business documents.     |
| Data access          | **Plain SQL** with `pg`                                                  | ORM / query builder                   | The money path relies on explicit transactions, advisory locks, partial unique indexes and triggers; plain SQL keeps them visible and reviewable. Fewer dependencies.                                                       |
| HTTP                 | **`node:http`**                                                          | Express / Fastify                     | A handful of routes; raw-body access is required for HMAC; fewer dependencies and less attack surface.                                                                                                                      |
| Lint/format          | **ESLint (typescript-eslint, type-aware) + Prettier**                    | Biome                                 | Type-aware rules (`no-floating-promises`, `no-misused-promises`) matter for async money code; Biome is faster but its type-aware coverage is narrower; speed is not a bottleneck at this size.                              |
| Payment backend path | **Provider REST API with merchant API key**                              | Provider's OAuth MCP server           | The backend needs idempotent charge creation, limits and server-side secrets without a user OAuth flow; the provider MCP cannot write webhooks and does not replace the API key. The MCP remains optional for humans/tools. |
| MCP transport        | **Stateless Streamable HTTP** (`POST /mcp`, JSON responses, no sessions) | Stateful sessions / SSE               | Each request is authenticated and scoped to one agent; no sticky sessions; horizontal scaling is trivial; nothing to resume.                                                                                                |
| Async payments       | **In-process worker + `payment_events` table**                           | External queue (Redis, SQS-like)      | The table already gives durability and dedupe; one less moving part at this scale. Revisit when running many replicas.                                                                                                      |
| Validation           | **zod** (env, tool inputs, price tables, provider payloads)              | Hand-written checks / JSON Schema     | One schema language for boot config, MCP schemas and adapters; strict objects reject unknown keys.                                                                                                                          |
| Money                | **Integer minor units, bigint FX math**                                  | Floats / decimal libraries            | Exactness with no dependency; conversions to provider decimals are string-based.                                                                                                                                            |

## 13. Analytics and metrics

The database is the source of truth for funnel, abandonment, conversation outcomes and the KB-gap list;
agents read them through read-only MCP tools (`analytics:read`), and attention/sales/support record
outcomes and unanswered questions (`analytics:write`, codes or redacted text only). Optionally, the
`AnalyticsSink` port exports allow-listed, pseudonymous server-side events to PostHog (EU) after each
commit, fire-and-forget — analytics can never affect the money path. Details and the role table:
[docs/analytics.md](docs/analytics.md).

## 14. Stack

Node.js ≥ 20.19, TypeScript (strict), `@modelcontextprotocol/sdk`, `zod`, `pg`, PostgreSQL with `pgvector`,
`jose` (JWT mode), `yaml` (KB front-matter), `undici` (reseller provider proxy agent), Vitest 4, ESLint + Prettier, pnpm.
