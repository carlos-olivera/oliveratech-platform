# Privacy

This document describes what personal data `oliveratech-platform` processes, why, for how long, and how
data-subject rights are served. It describes the software's behaviour; it is **not legal advice**. Each
business that deploys it is the data controller and must adapt its own privacy notice and legal bases to
its jurisdiction.

## Data inventory

| Data                     | Where (table)                                                | Personal data                                                                                                                                   | Purpose                                                    |
| ------------------------ | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Leads                    | `leads`                                                      | optional display name, contact channel and handle (e.g. a messaging number), locale                                                             | identify and reply to the customer                         |
| Consents                 | `consents`                                                   | purpose (`transactional`, `marketing`, `data_processing`), granted/denied, source, evidence reference                                           | record consent decisions; latest decision per purpose wins |
| Threads and interactions | `threads`, `interactions`                                    | conversation summaries written by agents                                                                                                        | context for sales/support                                  |
| Follow-ups               | `follow_ups`                                                 | reason text                                                                                                                                     | scheduling                                                 |
| Support cases            | `cases`                                                      | case summary and notes                                                                                                                          | support, escalations                                       |
| Orders                   | `orders`                                                     | product facts (e.g. domain, phone number for a top-up) and the double-confirmed provisioning data (e.g. admin e-mail, card-holder name)         | fulfil the purchase                                        |
| Quotes and charges       | `quotes`, `charges`                                          | none (amounts, ids, provider references, QR data)                                                                                               | the money path                                             |
| Outbox                   | `outbox`                                                     | outbound message bodies                                                                                                                         | delivery and board approval                                |
| WhatsApp channel         | `whatsapp_messages`, `channel_work_items`, `whatsapp_events` | message ids, types and delivery statuses (no content); work-queue items; verified webhook data (WhatsApp id and text) kept only until processed | channel delivery, attention queue, crash-safe processing   |
| Board tasks              | `board_tasks`                                                | ids and reason codes; free-text escalation reasons may contain personal data (redacted on erasure)                                              | human review                                               |
| Payment events           | `payment_events`                                             | minimal projection; masked payer data is dropped, only an optional provider transaction id is kept                                              | payment confirmation                                       |
| Audit log                | `audit_log`                                                  | none: agent id, role, tool, outcome, correlation id, duration (no arguments or results)                                                         | accountability                                             |
| Ledger                   | `ledger_entries`                                             | none: amounts, currency, provider references, event ids                                                                                         | accounting                                                 |
| Agents                   | `agents`                                                     | none (agent names, token hashes)                                                                                                                | authentication                                             |
| Knowledge base           | `kb_documents`, `kb_chunks`                                  | none expected (business policies)                                                                                                               | answers with citations                                     |
| Conversation insights    | `conversation_insights`                                      | linked to a lead: channel, locale, intent and outcome codes, KB-gap flag — no free text                                                         | service quality metrics                                    |
| Unanswered questions     | `unanswered_questions`                                       | none intended: redacted question text (e-mails, phone/NIT-like numbers, URLs stripped), no lead/thread link; names cannot be fully excluded     | KB-gap list for improving the knowledge base               |
| Analytics emission log   | `analytics_emitted`                                          | none (event kind + quote/charge id, timestamp)                                                                                                  | exactly-once server-side analytics events                  |
| Handoff links            | `handoff_links`                                              | lead and WhatsApp thread link, reason code, timestamps; the token is kept only as a sha256 hash                                                 | WhatsApp → web handoff (single use)                        |
| Web conversation links   | `web_conversation_links`                                     | web-agent conversation id → lead (and handoff), first seen                                                                                      | file the post-call summary on the right lead               |
| Web conversations        | `web_conversations`                                          | usage only (id, channel, start, duration, success, lead link, HMAC subject key); no transcript, audio or summary                                | voice limits, usage reporting                              |

**Web agent (ElevenLabs).** The post-call webhook never stores the transcript or audio (enable only the
transcription event in ElevenLabs, never audio). The conversation summary produced by ElevenLabs is stored
only when the conversation is linked to a known lead, as a redacted internal CRM note (≤ 2000 chars);
otherwise only the usage row is kept. The browser id sent by the website (`ot_sid`) is never stored: only
its HMAC with `WEB_SUBJECT_PEPPER` (subject key), used for the daily voice-call limit. The `handoff_token`
dynamic variable is ignored.

Logs: structured JSON with mandatory redaction of contact data, names, message bodies, tokens and
secrets.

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

## Retention

- `RETENTION_DAYS` (default 365, minimum 30) controls the purge window.
- `pnpm privacy:purge [--dry-run]` (schedule it, e.g. daily) erases leads whose last activity is older
  than the window, that have no current marketing consent and no open order (states other than `active`,
  `cancelled`, `expired`, `failed`).
- Ledger entries and order/charge records are kept for accounting obligations without PII.
- The same purge deletes `conversation_insights` recorded before the window (they are also deleted with
  their lead on erasure) and `unanswered_questions` whose last occurrence is older than the window
  (whatever their status); `analytics_emitted` rows are kept 90 days; `web_conversations` usage rows
  started before the window are deleted too.

## Data-subject rights

Performed by the board through the CLI (board credential required):

| Right                | Command                              | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Access / portability | `pnpm board export-subject <leadId>` | JSON with lead, consents, threads, interactions, follow-ups, cases, orders, WhatsApp message records, work items, conversation insights, handoff links (without the token hash) and web conversation usage rows                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Erasure              | `pnpm board erase-subject <leadId>`  | deletes conversation insights, handoff links and web conversation links, unlinks web conversation usage rows from the lead, deletes interactions, threads, follow-ups, outbox messages, cases, WhatsApp message records, work items and unprocessed WhatsApp webhook data mentioning the subject; redacts escalation reasons in board tasks (linked to the lead directly or via its orders); redacts order facts and confirmed provisioning values; deletes consents; if the lead has no orders the lead is deleted, otherwise a pseudonymous lead row (no name, no handle, `erased_at` set — skipped by later purges) is kept so order and ledger references stay valid |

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
  profiles (`$process_person_profile: false`), no GeoIP. The website (separate repo) uses posthog-js
  cookieless (`persistence: 'memory'`), without session recording, autocapture or `identify()`, and
  respects Do-Not-Track. Erasure in PostHog: delete the subject's `distinct_id` (procedure in
  [docs/analytics.md](docs/analytics.md)); rotating the pseudonym key unlinks past events.
- **Hosting and database provider** chosen by the deployer.

## Security of processing

See [SECURITY.md](SECURITY.md) and [docs/threat-model.md](docs/threat-model.md).
