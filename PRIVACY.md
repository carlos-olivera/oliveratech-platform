# Privacy

[English](PRIVACY.md) · [Español](PRIVACY.es.md)

This document describes what personal data `oliveratech-platform` processes, why, for how long, and how
data-subject rights are served. It describes the software's behaviour; it is **not legal advice**. Each
business that deploys it is the data controller and must adapt its own privacy notice and legal bases to
its jurisdiction.

## Data inventory

| Data                     | Where (table)                                                | Personal data                                                                                                                                                                                                             | Purpose                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leads                    | `leads`                                                      | optional display name, contact channel and handle (e.g. a messaging number), locale                                                                                                                                       | identify and reply to the customer                                                                                                                          |
| Consents                 | `consents`                                                   | purpose (`transactional`, `marketing`, `data_processing`), granted/denied, source, evidence reference                                                                                                                     | record consent decisions; latest decision per purpose wins                                                                                                  |
| Threads and interactions | `threads`, `interactions`                                    | conversation summaries written by agents                                                                                                                                                                                  | context for sales/support                                                                                                                                   |
| Follow-ups               | `follow_ups`                                                 | reason text                                                                                                                                                                                                               | scheduling                                                                                                                                                  |
| Support cases            | `cases`                                                      | case summary and notes                                                                                                                                                                                                    | support, escalations                                                                                                                                        |
| Orders                   | `orders`                                                     | product facts (e.g. domain, phone number for a top-up) and the double-confirmed provisioning data (e.g. admin e-mail, card-holder name)                                                                                   | fulfil the purchase                                                                                                                                         |
| Quotes and charges       | `quotes`, `charges`                                          | none (amounts, ids, provider references, QR data)                                                                                                                                                                         | the money path                                                                                                                                              |
| Outbox                   | `outbox`                                                     | outbound message bodies                                                                                                                                                                                                   | delivery and board approval                                                                                                                                 |
| WhatsApp channel         | `whatsapp_messages`, `channel_work_items`, `whatsapp_events` | message ids, types and delivery statuses (no content); work-queue items; verified webhook data (WhatsApp id and text) kept only until processed                                                                           | channel delivery, attention queue, crash-safe processing                                                                                                    |
| Board tasks              | `board_tasks`                                                | ids and reason codes; free-text escalation reasons may contain personal data (redacted on erasure)                                                                                                                        | human review                                                                                                                                                |
| Payment events           | `payment_events`                                             | minimal projection; masked payer data is dropped, only an optional provider transaction id is kept                                                                                                                        | payment confirmation                                                                                                                                        |
| Audit log                | `audit_log`                                                  | none: agent id, role, tool, outcome, correlation id, duration (no arguments or results)                                                                                                                                   | accountability                                                                                                                                              |
| Ledger                   | `ledger_entries`                                             | none: amounts, currency, provider references, event ids                                                                                                                                                                   | accounting                                                                                                                                                  |
| Agents                   | `agents`                                                     | none (agent names, token hashes)                                                                                                                                                                                          | authentication                                                                                                                                              |
| Knowledge base           | `kb_documents`, `kb_chunks`                                  | none expected (business policies)                                                                                                                                                                                         | answers with citations                                                                                                                                      |
| Conversation insights    | `conversation_insights`                                      | linked to a lead: channel, locale, intent and outcome codes, KB-gap flag — no free text                                                                                                                                   | service quality metrics                                                                                                                                     |
| Unanswered questions     | `unanswered_questions`                                       | none intended: redacted question text (e-mails, phone/NIT-like numbers, URLs stripped), no lead/thread link; names cannot be fully excluded                                                                               | KB-gap list for improving the knowledge base                                                                                                                |
| Analytics emission log   | `analytics_emitted`                                          | none (event kind + quote/charge id, timestamp)                                                                                                                                                                            | exactly-once server-side analytics events                                                                                                                   |
| Handoff links            | `handoff_links`                                              | lead and WhatsApp thread link, reason code, timestamps; the token is kept only as a sha256 hash                                                                                                                           | WhatsApp → web handoff (single use)                                                                                                                         |
| Web conversation links   | `web_conversation_links`                                     | web-agent conversation id → lead (and handoff), first seen                                                                                                                                                                | file the post-call summary on the right lead                                                                                                                |
| Web conversations        | `web_conversations`                                          | usage only (id, channel, start, duration, success, lead link, HMAC subject key); no transcript, audio or summary                                                                                                          | voice limits, usage reporting                                                                                                                               |
| Customers                | `customers`                                                  | legal name and NIT (business data; personal data for sole traders), primary domain, origin lead                                                                                                                           | contract, invoicing                                                                                                                                         |
| Customer contacts        | `customer_contacts`                                          | e-mail addresses and phone numbers with role, verification time and origin (`source = order_contact`: the purchase contact read back and confirmed before the QR)                                                         | sign-in, reminders, account administration                                                                                                                  |
| Subscriptions            | `subscriptions`, `customer_order_links`                      | domain, plan, seats, term and expiry (no amounts)                                                                                                                                                                         | the service sold, renewals                                                                                                                                  |
| Invoices and receipts    | `invoices`                                                   | ids, SIAT number, CUF (manual), date, opaque document reference, snapshot of the legal name and NIT the document was issued to                                                                                            | tax obligations, customer access to documents                                                                                                               |
| Billing identities       | `billing_identities`                                         | per order: "sin factura" choice, or document type and number (NIT/CI/…), CI complement, legal name, invoice e-mail                                                                                                        | issuing the SIAT tax invoice (legal obligation)                                                                                                             |
| Purchase contacts        | `order_contacts`                                             | per order: contact e-mail (an address the customer already uses; never one on the domain being bought) and optional mobile (E.164, typed by the customer or the WhatsApp number they confirmed), confirmation time        | telling the customer that the payment was confirmed and the licence is active (licence-active e-mail and WhatsApp notice); second factor of `find_my_order` |
| Invoice jobs             | `invoice_jobs`                                               | none directly: ids, status, `OT-FAC` reference, Message-IDs, e-mail service ids, invoice number, document refs                                                                                                            | issuance, fiscal history (voided documents too)                                                                                                             |
| Fiscal documents         | `fiscal_documents`                                           | the invoice PDF received from the provider (buyer document number and legal name), immutable                                                                                                                              | legal obligation to keep and deliver fiscal documents                                                                                                       |
| Provider replies         | `inbound_emails`, `email_webhook_events`                     | no customer data: service ids, status/reason, matched job, PDF sha256, provider address or a sha256, subject; no body                                                                                                     | matching provider invoices, replay protection                                                                                                               |
| Sign-in codes            | `auth_otp_challenges`                                        | HMAC of the e-mail, code and IP only (keyed with `AUTH_CODE_PEPPER`)                                                                                                                                                      | passwordless sign-in, rate limits                                                                                                                           |
| Portal sessions          | `customer_sessions`                                          | customer/contact ids, method, timestamps, sha256 of the cookie token                                                                                                                                                      | authentication                                                                                                                                              |
| Renewal reminders        | `renewal_reminders` (+ `outbox`)                             | subscription, milestone, channel, contact id; the message body lives in `outbox`                                                                                                                                          | renewal notices (approved by the board by default)                                                                                                          |
| Order notices            | `order_notices` (+ `outbox` for WhatsApp)                    | none: order id, status, per-channel reason codes, timestamps; the WhatsApp body (name, domain) lives in `outbox`                                                                                                          | "licencia activa" notice exactly once per order                                                                                                             |
| Wholesaler balance gate  | `rc_*` tables (see docs/reseller-provider-balance.md)        | none: order ids, amounts in the reseller provider account currency, timestamps, reason codes, reseller provider order ids; the caps/FX audit (`rc_admin_audit`) also keeps the operator's `requested_by` label and reason | buying licences at the wholesaler, reconciliation                                                                                                           |

**Web agent (ElevenLabs).** The post-call webhook never stores the transcript or audio (enable only the
transcription event in ElevenLabs, never audio). The conversation summary produced by ElevenLabs is stored
only when the conversation is linked to a known lead, as a redacted internal CRM note (≤ 2000 chars);
otherwise only the usage row is kept. The browser id sent by the website (`ot_sid`) is never stored: only
its HMAC with `WEB_SUBJECT_PEPPER` (subject key), used for the daily voice-call limit. The `handoff_token`
dynamic variable is ignored.

Logs: structured JSON with mandatory redaction of contact data, names, message bodies, tokens and
secrets.

**Purchase contacts (`order_contacts`).** Asked before the QR (`set_contact_details`), read back to the customer and
recorded only after they confirm; web purchases need an e-mail (mobile optional), WhatsApp purchases confirm the
WhatsApp number and, while `OT_WA_REQUIRE_CONTACT_EMAIL=true` (default), also need a contact e-mail. Used only for the
payment/activation notices (the web chat has no outbound push, so the payment confirmation of a web purchase is
e-mailed to it; the confirmed e-mail is the transactional opt-in for that notice), the renewal reminders (the contact
e-mail is their primary target; the verified admin/billing e-mails only when there is none) and the extra-payment
e-mail; after the verified payment they are copied to the customer account marked `source = order_contact` (if not
already there), **verified** when the order carries the proof of a one-time code (or it is the lead's own WhatsApp
number), unverified for orders recorded before 14 Dec 2026. Agents only ever see them masked;
they never appear in logs, the audit trail or analytics. `find_my_order` (a customer asking about a purchase from a
new chat) uses the contact e-mail as a second factor and returns only a coarse status — no e-mail, phone, name, NIT,
amount, plan, ids or QR links; a wrong e-mail answers exactly like an unknown domain, and lookups are rate-limited
per conversation and per domain. The visible order reference (12 characters, in our e-mails and the payment
description «Pedido …») plus the domain is also accepted.

**Contact verification codes (`contact_verifications`).** Every e-mail of a purchase (and a mobile typed in the web
chat) is proven by a 6-digit code before it is used (`send_contact_code` → the customer types it → `verify_contact_code`;
owner rule, 14 Dec 2026). Only HMACs are stored (with `AUTH_CODE_PEPPER`: of the address, of the code bound to the row,
of the conversation key) plus the lead id, channel, times (code valid 10 minutes, proof 24 h) and attempt count — never
the address, the code or the conversation id. Rows are deleted by `pnpm privacy:purge` once both the code and the proof
ended (kept at least 24 h for the per-address limits) and with the lead on erasure. The order contact keeps only when it
was verified (`order_contacts.email_verified_at` / `phone_verified_at`). Mobile codes go by a WhatsApp authentication
template only when `WHATSAPP_CONTACT_CODE_TEMPLATE` is configured.

**One-time lookup codes (`order_lookup_codes`).** For a customer in a new chat who only remembers the contact e-mail,
`send_order_lookup_code` e-mails a 6-digit code to that address if a recent order has it as confirmed contact e-mail;
the answer is always the same (it never reveals whether a purchase exists). Only HMACs are stored (of the code, bound
to the row; of the conversation id) plus the order id, expiry (10 minutes), attempt count (max 5) and use time —
never the code, the e-mail or the conversation id; rate limits per e-mail are keyed by its HMAC. Expired rows are
deleted by `pnpm privacy:purge`; erasing a lead deletes the codes of its orders. Key: `ORDER_LOOKUP_CODE_KEY`, else
derived from `AUTH_CODE_PEPPER`.

**Extra payments.** When a real extra payment arrives (another payment of an already-paid order, or a payment for a
cancelled order), the customer is e-mailed once that it will be refunded within 48 hours — to the purchase contact
e-mail first, never to the admin mailbox of a domain that is not active yet. The ledger entry holds provider
references and amounts only; the refund case summary carries no personal data.

## Legal bases (generic)

Typical mapping (to be confirmed by the controller for its jurisdiction):

- **Contract / pre-contractual steps:** lead, thread, quote, order, charge, provisioning data.
- **Consent:** marketing messages (the send policy blocks marketing without recorded marketing consent);
  business-initiated transactional contact outside a customer thread requires transactional opt-in or
  board approval.
- **Legal obligation:** ledger and invoicing records.
- **Legitimate interest:** security, fraud prevention, audit log, support history.

## Minimization

- Agents store only what is needed; `upsert_lead` accepts a handle and optional display name only.
- WhatsApp: only the WhatsApp id (as the lead handle) and text of text messages are kept; profile names,
  captions, media and locations are not stored or downloaded; raw webhook data is cleared once processed.
- `get_lead` does not return the contact handle to agents.
- Product facts are validated by strict per-product schemas (unknown fields rejected).
- Provider metadata sent with charges contains only order and quote ids; the charge description is a
  non-personal order label.
- The payer data the provider sends arrives masked and is not stored, except an optional provider
  transaction id (`payerProviderTxId`) kept in the ledger reference fields.
- No tax id is needed without an invoice: the customer may leave NIT/CI and razón social blank ("Si no nos das
  NIT y razón social, queda en blanco."). The order is then recorded "sin factura" internally (`invoice_requested =
false`) with no document number, legal name or invoice e-mail, and nothing is sent to the invoicing provider.
- The board smoke test of the invoicing provider (`invoice-smoke-test`) sends only synthetic data (`PRUEBA`);
  the operator's own test address it stores is never printed by the board.

## Retention

- `RETENTION_DAYS` (default 365, minimum 30) controls the purge window.
- `pnpm privacy:purge [--dry-run]` (schedule it, e.g. daily) erases leads whose last activity is older
  than the window, that have no current marketing consent and no open order (states other than `active`,
  `cancelled`, `expired`, `failed`).
- Ledger entries and order/charge records are kept for accounting obligations without PII.
- SIAT invoicing: `invoices`, `invoice_jobs`, `fiscal_documents` and the billing identity of each order (document
  type, number, complement, legal name) are kept for the tax retention period (assumed indefinitely in the
  platform; to be confirmed by the accountant) because they are part of the fiscal record. They are **not**
  erased with the subject; the invoice e-mail of the billing identity **is** removed on erasure. The billing
  identity is included in `export-subject`.
- Customer accounts: OTP challenges are deleted after 24 h and portal sessions 7 days after they expired or
  were revoked (same `pnpm privacy:purge`); a lead whose customer has a subscription expiring after the cutoff
  is not purged, and one whose subscription is not cancelled yet is deferred (erasure case for a human, see
  below).
- Invoices and receipts: the rows (with their legal name / NIT snapshot) and the stored PDFs are kept for
  **about 5 years from the issue date** (`TAX_INVOICE_RETENTION_YEARS = 5`). This is an operating assumption
  **to be confirmed with a lawyer** (por confirmar con un abogado), not a cited legal requirement. They are not
  part of the `RETENTION_DAYS` purge and nothing deletes them automatically; purging the legal name / NIT of
  older documents is a follow-up that waits for that confirmation.
- Purchase contacts (`order_contacts`) last updated before the window are deleted by the same purge (the account
  keeps its own contacts); they are deleted with the subject on erasure. Expired one-time lookup codes
  (`order_lookup_codes`) are deleted by the same purge, and with the subject's orders on erasure.
- The same purge deletes `conversation_insights` recorded before the window (they are also deleted with
  their lead on erasure) and `unanswered_questions` whose last occurrence is older than the window
  (whatever their status); `analytics_emitted` rows are kept 90 days; `web_conversations` usage rows
  started before the window are deleted too.

## Data-subject rights

Performed by the board through the CLI (board credential required):

| Right                | Command                                                                                                                                     | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access / portability | `pnpm board export-subject <leadId>`                                                                                                        | JSON with lead, consents, threads, interactions, follow-ups, cases, orders, billing identities, purchase contacts (`order_contacts`), WhatsApp message records, work items, conversation insights, handoff links (without the token hash), web conversation usage rows and, for a customer, the account (customer, contacts, subscriptions, invoice/receipt rows, sessions without the token hash, renewal reminders)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Erasure              | request from Mi cuenta or the web agent (opens a case), then `pnpm board subscription-cancel <sub>` and `pnpm board erase-subject <leadId>` | a request only opens a human case (board task with the vendor order refs); a person first cancels the service at the reseller provider and records it with `subscription-cancel`; `erase-subject` erases nothing while any subscription of the customer is not cancelled (returns `deferred`, opens or reuses the erasure case). Then it deletes conversation insights, handoff links and web conversation links, unlinks web conversation usage rows from the lead; for a customer: deletes contacts, sessions, sign-in challenges, renewal reminders and customer-addressed outbox items, removes the domain from its (cancelled) subscriptions and keeps a pseudonymous customer row (legal name, NIT and domain removed) plus the invoice/receipt rows **with their legal name / NIT snapshot** (tax records, about 5 years, to be confirmed with a lawyer); clears the invoice e-mail of its billing identities (document number and legal name stay: fiscal record); deletes interactions, threads, follow-ups, outbox messages, cases, WhatsApp message records, work items and unprocessed WhatsApp webhook data mentioning the subject; redacts escalation reasons in board tasks (linked to the lead directly or via its orders); deletes the purchase contacts (`order_contacts`) and one-time lookup codes (`order_lookup_codes`) of its orders; redacts order facts and confirmed provisioning values; deletes consents; if the lead has no orders the lead is deleted, otherwise a pseudonymous lead row (no name, no handle, `erased_at` set — skipped by later purges) is kept so order and ledger references stay valid |

The ledger keeps only non-PII references (ids, amounts, provider references). Rectification is done by
the agent updating the lead (`upsert_lead`) or by the board.

## Processors and third parties

Depending on configuration:

- **Payment provider (Kaia Pay):** creates QR charges and sends payment/settlement events. Receives amount,
  description, our quote id as external reference and order/quote ids as metadata.
- **Embeddings provider** (only when `EMBEDDINGS_PROVIDER=openai-compatible`): receives KB document text
  and search queries written by agents. With the default `hashing` provider nothing leaves the service.
- **Meta (WhatsApp Cloud API)** when `WHATSAPP_ENABLED=true`: carries the conversation; receives the
  customer's WhatsApp id and the outbound messages/template parameters.
- **Channel providers** (web chat, ElevenLabs web voice): process the conversation
  itself under their own terms; they act as MCP clients of this service. ElevenLabs additionally sends a
  signed post-call event (see above for what is kept). With `ELEVENLABS_API_KEY` set, the platform only
  reads the account's subscription usage (no personal data).
- **Product analytics (PostHog, EU host)** — only when `POSTHOG_API_KEY`, `POSTHOG_HOST` and
  `ANALYTICS_PSEUDONYM_KEY` are configured. Server-side events carry a pseudonymous id (HMAC-SHA256 of the
  lead id with a secret key; the lead id itself is never sent) and allow-listed, non-personal properties
  only (product type, SKU, quantity, amount and currency, channel, intent/outcome codes, flags); no person
  profiles (`$process_person_profile: false`), no GeoIP. The website (separate repo) sends anonymous,
  allow-listed events (random per-page-load id, no cookies) to a platform relay (active with
  `POSTHOG_API_KEY` + `POSTHOG_HOST`, off with `ANALYTICS_RELAY_ENABLED=false`) that forwards them to
  PostHog without the visitor's IP or any request header; the IP is used only for in-memory rate
  limiting and is never logged or stored. Erasure in PostHog: delete the subject's `distinct_id` (procedure in
  [docs/analytics.md](docs/analytics.md)); rotating the pseudonym key unlinks past events.
- **Resend (transactional e-mail)** when `RESEND_API_KEY` is set: receives the recipient address and the
  message (sign-in codes; approved renewal reminders; invoice e-mails with the PDF attached; invoice requests to
  the invoicing provider; finance alerts and the customer's activation notices described below). With `INVOICE_INBOUND_ENABLED=true` it also receives the provider's replies (Resend
  Inbound); the platform fetches them, keeps metadata only (no body) and the accepted PDF.
- **Invoicing provider** (only with `INVOICING_ENABLED=true` and `INVOICING_PROVIDER=email`; the board
  smoke test sends it only a synthetic `PRUEBA` request without customer data): receives, **by e-mail**, per paid
  order that requests an invoice: the `OT-FAC` reference, product codes, quantities and amounts, the buyer's document
  type and number (CI complement if any), razón social, and the customer's invoice e-mail address; it issues the
  invoice to the SIN and replies with the PDF. Processor under the business's contract; e-mail between the
  platform's sending subdomain and the provider travels over the e-mail system (TLS where both sides support it).
  Retention: `inbound_emails` rows that did not become a fiscal document are deleted after 180 days, webhook
  delivery ids after 7 days; accepted rows stay with the fiscal record.
- **Google (sign-in)** only with `AUTH_GOOGLE_ENABLED=true`: the customer authenticates at Google; we receive an
  ID token and keep nothing from it except the session (e-mail and `hd` are only compared, never stored).
- **Reseller provider** (only with `OT_RC_ENABLED=true`): receives the order's domain, seats, term and plan to place
  the Workspace order under our reseller provider customer id; it may need the administrator e-mail during setup at the reseller provider (out of
  scope here).
- **Finance alerts** (only when configured): the finance e-mail address (`OT_FINANCE_ALERT_EMAIL`, via Resend)
  and the finance agent webhook receive the order id, SKU, quantity, term, amounts in the reseller provider account currency (BOB) and the customer's razón
  social — never NIT, e-mail, phone or domain. When an order is activated (right after payment or when an order held
  for wholesaler balance is released), the customer receives a "licence active" notice at their e-mail on file, and a
  delay notice if the activation SLA is breached (transactional, about their own paid order); WhatsApp leads only,
  once the template is approved, also get the "licencia activa" WhatsApp template (Meta receives their number, name
  or razón social, domain, plan and number of users).
- **Hosting and database provider** chosen by the deployer.

## Security of processing

See [SECURITY.md](SECURITY.md) and [docs/threat-model.md](docs/threat-model.md).
