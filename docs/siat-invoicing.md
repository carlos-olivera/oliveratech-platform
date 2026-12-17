# SIAT invoicing at payment through an e-mail provider (facturación en línea)

[English](siat-invoicing.md) · [Español](siat-invoicing.es.md)

## Summary

- **What happens:** when the payment provider confirms a payment (signed and verified webhook), in the **same
  transaction** that records the payment the system creates an invoicing job (`invoice_jobs`, one per charge). An
  internal process sends a plain-text invoice request by **e-mail** to the **invoicing provider** (the platform
  never talks to the SIN). The provider issues the invoice and **replies with the PDF**. The reply arrives through
  Resend Inbound (signed webhook); the system matches it to the request, validates the PDF, stores it and sends it
  to the customer. The invoice is also available for download in "Mi cuenta" (PDF only; there is no XML).
- **What the customer must give before the QR:** "¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón
  social. Si no nos das NIT y razón social, queda en blanco." (and the invoice e-mail, optional: it must be an e-mail
  verified in the conversation by a one-time code — or, in the portal, a verified e-mail of the account — else
  `email_not_verified`; without it the invoice goes to the order's verified contact e-mail). Both data are optional: **if the customer gives no NIT and razón
  social, no invoice is issued** ("sin factura": no invoice is requested from the provider, there is no task, the
  order shows "Factura en blanco" in Mi cuenta). The choice must be recorded before the QR (complete data or "sin
  factura"); with neither of the two the QR is not issued (`datos_facturacion_faltantes`); with only one of the
  two, error `datos_facturacion_incompletos`. A foreign company without registration in Bolivia uses `99001` (type
  OD). After the QR the data can no longer be changed through tools: a case is opened for a person.
- **Hours:** the request leaves **at any hour**; the provider's deadline (`INVOICE_PROVIDER_SLA_MINUTES`, 120
  business minutes by default) is counted only within its hours (Mon–Fri 08:00–18:00, Sat 08:00–16:00, La Paz, no
  holidays configured). When the deadline passes without an accepted PDF, a person receives **one** task
  (`provider_sla_exceeded`). Nothing is ever resent automatically. No delivery time is promised to the customer.
- **What always goes to a person:** a product without a provider code or a term other than 12 or 1 months, amounts
  that do not reconcile to the centavo, a reply without a PDF or with an invalid PDF, a reply that cannot be
  matched, a second PDF for an invoice already delivered, a reply to a void, a bounce of the e-mail to the
  provider.
- **Void:** only a person, with `pnpm board invoice-void --job … --reason … --case …`, within the SIN window (5th
  business day of the following month). An `ANULACION` e-mail is sent with the original PDF; the void is marked
  only when a person confirms the provider's reply (`invoice-void-confirm`). No agent can void, resend, accept
  replies or invoice additional users.
- **E-mail to the customer:** the code default is `INVOICE_EMAIL_DIRECT_SEND=false` (delivery waits for board
  approval). Production uses `true`, so the delivery of the invoice to the customer is automatic (documented
  exception: fiscal document of a customer purchase, fixed template, no advertising).
- **Configuration (never in the repository):** provider address, our sending address, allowed senders, issuer
  NIT and legal name, webhook secret, Resend key. Everything off by default.
- **Production smoke test (§16):** `pnpm board invoice-smoke-test --customer-email <your address>` sends the
  provider a request marked `PRUEBA` (Bs 1,00, no charge or order) and checks the whole return path, with
  invoicing still off and without the issuer data.

## 1. Flow

```mermaid
sequenceDiagram
  participant KP as Payment provider (signed webhook)
  participant PE as PaymentEventService
  participant DB as PostgreSQL
  participant W as InvoiceIssuanceService (worker)
  participant RS as Resend (send + inbound)
  participant P as Invoicing provider (e-mail)
  participant IN as InvoiceInboundService
  participant M as MessagingService / outbox
  participant B as board
  KP->>PE: charge.paid
  PE->>DB: ONE transaction: ledger + order paid + invoice_jobs(seq 0, key = charge id)
  PE->>W: kick (after commit; also every INVOICE_WORKER_INTERVAL_SECONDS)
  W->>DB: claim (FOR UPDATE SKIP LOCKED, lease) → sending
  W->>W: request from charge + quote snapshot + billing identity (or → needs_review)
  W->>DB: reference OT-FAC-XXXXXX + our Message-ID (stored before the send)
  W->>RS: request e-mail (Idempotency-Key, Message-ID) → sent_to_provider, SLA deadline
  RS->>P: plain-text request
  P-->>RS: reply with the invoice PDF (to our address)
  RS->>IN: email.received (Svix-signed) → 200 + pending row (replay-safe)
  IN->>RS: GET /emails/receiving/{id}, attachment download (allow-listed host, ≤ 5 MB)
  IN->>IN: sender allow-list + DMARC or aligned DKIM, match, PDF checks
  IN->>DB: ONE transaction: fiscal PDF ref, job validated (compare-and-set), invoices row, resolve invoice_due, outbox
  IN->>M: deliver PDF to the customer (direct) — or draft_approval task (default)
  W-->>B: invoice_due tasks (needs_review, SLA, bounces, duplicates, void replies)
```

When invoicing is disabled (`INVOICING_ENABLED=false`, the default), or the provider/issuer is not configured,
the payment transaction keeps today's behaviour: an `invoice_due` task (`payment_received_issue_tax_invoice`) and
the manual path `pnpm board record-invoice`.

When the order's billing identity is **"sin factura"** (§17), the payment transaction requests nothing: no job,
no task, whether invoicing is enabled or not.

### 1a. Trigger and entry point: `enqueueInvoice` (confirmed payment, not activation)

The invoice request is triggered by the **confirmed payment** (verified QR payment webhook), never by license
activation, fulfillment or provisioning. A paid order may wait — e.g. until the wholesaler balance is topped up —,
be held for review, or fail to activate: the invoice is owed anyway, because the money was received.

There is one code path (`src/application/invoice-enqueue.ts`):

- `enqueueInvoiceInTx(tx, ctx, { orderId, chargeId, paidAt, createdBy, refs? })` — transaction-scoped. The
  payment-event service calls it inside the payment transaction (ledger + order paid + this, atomically).
- `services.invoicing.enqueueInvoice(orderId, createdBy?)` — application entry point. It finds the order's
  **verified** paid charge (charge `paid` for the order's current quote, with a `payment_received` ledger entry
  that is not reversed), runs `enqueueInvoiceInTx` in its own transaction and kicks the worker.

Result `{ status, jobId, taskId }`:

| `status`           | Meaning                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `enqueued`         | a new job (seq 0, key = charge id) was written; the worker sends the request e-mail                    |
| `already_enqueued` | the charge already has a job (the one written at payment, or a re-issue): returned, never a second one |
| `human_task`       | invoicing inactive: the `invoice_due` task `payment_received_issue_tax_invoice` (opened once, reused)  |
| `not_requested`    | the order is recorded "sin factura" (no NIT nor razón social): no job, no task, nothing sent           |
| `already_invoiced` | a human already recorded the invoice of this charge (manual path): nothing to do                       |
| `no_paid_charge`   | the order has no verified paid charge (unknown order, unpaid, or payment reversed)                     |

`not_requested` comes **only** from a stored "sin factura" choice. An order **without any** billing identity
(legacy orders paid before 007, or `INVOICE_REQUIRE_BILLING_IDENTITY=false`) keeps the behaviour above: a job
(which goes to a human with `billing_identity_missing`) or, with invoicing off, the human task. The invoice is
never skipped because data is missing.

Integration with the wholesaler-balance flow ([reseller-provider-balance.md](reseller-provider-balance.md) §7): both gate
paths (reserved and pending-balance) rely on the single `enqueueInvoiceInTx` call in the payment transaction;
activation, `awaiting_balance`, the finance release or a failed reseller provider order never create or skip an invoice.
`services.invoicing.enqueueInvoice(orderId)` may be called at any time after the payment; it is idempotent and
safe to call repeatedly or concurrently (unique `(charge, seq)` index; a lost race returns the winner's job). It
does not wait for or depend on activation, and nothing else creates invoice jobs. Normally the job already exists
from the payment transaction, so the call returns `already_enqueued`; it creates one only for charges paid while
invoicing was off (then switched on).

Held payments: a payment received after the quote expired (late payment, order `awaiting_human`) or in an
unexpected order state is **still invoiced** — the platform has no automatic refund path; a refund is a human
case, and the board handles the invoice of a refunded sale (`invoice-void` inside the SIN window).

## 2. Job state machine

```mermaid
stateDiagram-v2
  [*] --> queued: payment transaction (seq 0) / board re-issue or add-users (seq n)
  queued --> sending: claim (lease)
  failed_retryable --> sending: claim when due (backoff)
  sending --> sending: lease expired (crashed worker): same Message-ID and key
  sending --> sent_to_provider: e-mail accepted by Resend
  sending --> failed_retryable: transient (max attempts → task, escalated)
  sending --> rejected: refused by the e-mail service → task
  sending --> needs_review: no product code / amount mismatch / no billing identity
  sent_to_provider --> validated: PDF reply accepted
  sent_to_provider --> needs_review: reply without PDF / invalid PDF / content mismatch (if required)
  needs_review --> validated: later valid reply, or board invoice-accept-inbound
  sent_to_provider --> sent_to_provider: board invoice-resend (REENVÍO, same reference)
  validated --> void_requested: board invoice-void (ANULACION e-mail)
  void_requested --> voided: board invoice-void-confirm
  queued --> cancelled: manual record-invoice / replaced by add-users
  needs_review --> cancelled: manual record-invoice
  validated --> [*]
  voided --> [*]
```

- A job is **live** unless `rejected`, `cancelled` or `voided`; at most one live job per charge (unique index).
- `escalated_at` is set when the job goes to a human. Escalated unsent jobs are not claimed again until
  `pnpm board invoice-retry <jobId>` (only for jobs never sent). The SLA escalation keeps `sent_to_provider`: a late
  reply is still accepted.
- Backoff of sends: 30 s × 2^(attempts−1), capped at 30 min, ±20 % jitter; `INVOICE_MAX_ATTEMPTS` (8).

## 3. Request e-mail (exact format)

Reference: `OT-FAC-` + 6 characters of Crockford base32 (`0-9A-Z` without `I L O U`), drawn from crypto randomness,
unique per job (unique index; a collision draws again), stored before the first send and never changed.

Subject `Solicitud de factura OT-FAC-7K3Q9X`; plain text, Spanish, one labeled field per line, amounts in
Bolivian format (`1.234,50`, always `Bs`). Example (fictitious example figures and data):

```
Solicitud de factura

Referencia: OT-FAC-7K3Q9X

Ítem 1
Código de producto: GWS-START-ANUAL
Cantidad: 3
Precio unitario: Bs 996,00
Subtotal: Bs 2.988,00

Total factura: Bs 2.988,00

Tipo de documento: NIT
Número de documento: 1000000010
Razón social: EMPRESA FICTICIA S.R.L.
Correo del cliente: cliente@example.com

Gracias.
Olivera Tech
```

(The signature is the issuer `tradeName` from configuration; all values above are fictitious.)

| Buyer                      | Lines                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| NIT                        | `Tipo de documento: NIT`, `Número de documento: <nit>`, `Razón social: …`                         |
| CI (+ complement)          | `Tipo de documento: CI`, `Número de documento: <ci>`, `Complemento: 1A` (only if present)         |
| CEX / PAS / OD             | `Tipo de documento: CEX` (`PAS`, `OD`) and the number                                             |
| Foreign company, no NIT/CI | `Tipo de documento: OD`, `Número de documento: 99001` (the branch does not store a foreign id)    |
| `Correo del cliente`       | billing e-mail → verified billing contact → verified admin contact → lead e-mail; omitted if none |

- "Sin factura" orders produce no request at all (there is no `S/N` / `0` request: a blank NIT means no invoice).
- **PRUEBA** (board only, `invoice-smoke-test`, §16): subject `PRUEBA - Solicitud de factura OT-FAC-…`, first body
  line `PRUEBA: no emitir factura`, one line `TEST-SMOKE` × 1 at `Bs 1,00`, buyer CI `0000000` / `PRUEBA`, no
  customer e-mail line, Resend tag `invoice_smoke_request`.
- **REENVÍO** (board only, `invoice-resend --job`): same reference, subject `REENVÍO - Solicitud de factura
OT-FAC-…`, first body line `REENVÍO (misma solicitud, no emitir dos veces)`.
- **ANULACION** (board only, `invoice-void`): subject `ANULACION factura OT-FAC-…`; body `Referencia`,
  `Número de factura` (if known), `Motivo: <code> - <label>` (SIN catalogue 1–4, labels TO CONFIRM with the
  provider), and the original PDF attached.
- Sending (Resend): from `INVOICE_PROVIDER_FROM`, to `INVOICE_PROVIDER_EMAIL`, `reply_to` = from, header
  `Idempotency-Key: ot-fac-<ref>-<request|void>-<n>`, our own `Message-ID: <ot-fac-<ref>.<random>@<domain of
INVOICE_PROVIDER_FROM>>`, tag `category=invoice_request`. The Message-ID and the Resend e-mail id are stored on the
  job (first request, latest request/resend, void). A retried send reuses both, so it is delivered once.
- Requests are sent **at any hour** (outbox worker): the provider address is fixed configuration, the only
  automatic outbound e-mail exception besides sign-in codes (docs/threat-model.md).

## 4. Product codes and amounts

| Catalogue SKU             | Provider code, 12-month term (new **and** renewal) | Provider code, 1-month term (monthly plan) |
| ------------------------- | -------------------------------------------------- | ------------------------------------------ |
| `workspace/ws-starter`    | `GWS-START-ANUAL`                                  | `GWS-START-MO`                             |
| `workspace/ws-standard`   | `GWS-STD-ANUAL`                                    | `GWS-STD-MO`                               |
| `workspace/ws-plus`       | `GWS-PLUS-ANUAL`                                   | `GWS-PLUS-MO`                              |
| `workspace/ws-enterprise` | `GWS-ENT-ANUAL`                                    | `GWS-ENT-MO`                               |
| add-users line (board)    | `GWS-ADD-USR` (`INVOICE_ADD_USERS_PRODUCT_CODE`)   | —                                          |

- The code is looked up by (type, SKU, term): 12 months → the annual code, 1 month → the monthly code, any other
  term → none. Overridable with `INVOICE_PRODUCT_CODES_JSON` (merged over the defaults): key `<type>/<sku>` for
  12 months (as before), `<type>/<sku>@1` for 1 month, e.g. `{"workspace/ws-starter@1":"<CODE>"}`; any other key
  is a boot error. Legacy `<sku>-renewal` ids map to their base SKU. Any other term or an unmapped SKU →
  `needs_review`, task `no_provider_product_code`. Never guessed.
- **Monthly plan, stage 1** ([products.md](products.md)): each paid month is its own charge and invoice — the
  first month at payment, each manually completed renewal at its own payment — with one monthly-code line. The
  "sin factura" rule is unchanged. Deferred to stage 2: invoicing per automatic monthly cycle.
- `ws-plus` (`Business Plus seat`) and `ws-enterprise` (`Enterprise Plus seat`) exist in the catalogue but have no
  price entry in the example table: they stay non-quotable (`price_not_configured`) until the owner loads prices.
- Amounts come only from the paid charge and the quote snapshot (never the current price table): `Cantidad` =
  licences (quote quantity) for the line's term (one year, or one month for the monthly plan — one line for the
  paid month; the request text has no term wording besides the code), unit price = charged amount / quantity, subtotal = unit × quantity, total
  = charge amount. Without FX (the production price table is in BOB: `chargeCurrency: BOB`, BOB unit prices, no
  FX) the quote list price × billable units must also equal the charge. Anything that does not reconcile exactly to
  the centavo → `needs_review`, task `amount_mismatch`. Only the fictitious example table
  (`config/prices.example.json`) converts USD with FX; such a total may not divide by the number of users and then
  goes to a human.
- One-time discount code (the quote carries `original_amount_minor`; docs/runbooks/discount-codes.md): the charge is
  the code's fixed total and the list-price check uses the original total. If that fixed total does not divide by
  the number of users, the request has **two items with the same product code**: base = ⌊total / users⌋, r = total −
  base × users; item 1 = users − r at the base unit price, item 2 = r at base + Bs 0,01 (e.g. 3 users, Bs 1.000,00 →
  `Cantidad: 2` × `Bs 333,33` + `Cantidad: 1` × `Bs 333,34`, `Total factura: Bs 1.000,00`). Quantities add up to
  the users and subtotals to the charge exactly; a REENVÍO repeats the same items. Without a discount code a
  non-exact unit price stays `amount_mismatch`.
- **Add users mid-term:** there is no add-users purchase flow (`seats_now` is a human case without proration,
  docs/customer-accounts.md). The line is supported explicitly: `pnpm board invoice-add-users --charge <id>
--quantity <n> --amount-bs <amount>` works only for a verified paid charge before any request for it was sent;
  `--amount-bs` must equal the charge exactly and divide into an exact unit price; the line is re-derived from the
  charge. An unsent job waiting for review (e.g. `no_provider_product_code`) is cancelled and replaced.
  **Gap:** today nothing creates a paid charge for a `seats_now` case; when that exists, this command invoices it.

## 5. Provider replies (Resend Inbound)

- Route `POST /webhooks/email/resend` exists only with `INVOICE_INBOUND_ENABLED=true` and `RESEND_WEBHOOK_SECRET`
  (otherwise 404). Raw body capped (`RESEND_WEBHOOK_MAX_BODY_BYTES`). Svix signature: `svix-id`, `svix-timestamp`,
  `svix-signature` (`v1,<base64>` list), HMAC-SHA256 over `${id}.${timestamp}.${rawBody}` with the base64 key after
  `whsec_`, constant-time compare, ±5 min. 401 on failure. Every verified delivery id is stored
  (`email_webhook_events`, unique) and the received e-mail id is unique in `inbound_emails`: replays and Resend
  retries are no-ops. The route answers 200 at once; processing is asynchronous (worker).
- `email.received`: `GET /emails/receiving/{id}` (from, subject, text, headers, authentication, attachments), then
  `GET /emails/receiving/{email_id}/attachments/{id}` → `download_url`. Downloads only https URLs on the default
  port, without credentials, whose host is or ends with an allow-listed suffix (`RESEND_DOWNLOAD_HOST_SUFFIXES`,
  default `resend.app,resend.com`; IP literals refused), without our API key, without redirects, with a timeout and
  a hard 5 MB streamed cap.
- **Sender:** the From address (exactly one, lowercased) must be in `INVOICE_INBOUND_ALLOWED_SENDERS` (default:
  `INVOICE_PROVIDER_EMAIL`) **and** that domain must be authenticated (`INVOICE_INBOUND_REQUIRE_AUTH`, default
  true): DMARC pass, or DKIM pass with a signing domain (`d=`) aligned with the From domain. A DKIM pass for another
  domain is not accepted (it proves nothing about the From address). Otherwise the row is `rejected_sender` with
  the sha256 of the address only, nothing downloaded, no task.
- **Matching:** (1) a stored Message-ID in `In-Reply-To`/`References` (case-insensitive, brackets normalized);
  (2) `OT-FAC-XXXXXX` in the subject; (3) in the text body. Several candidates, or a subject or body naming
  another reference than the match → `match_conflict`; nothing → `unmatched`. Both: `needs_review` + one aggregated task
  `invoice_inbound_unmatched` (no order, no PII). The board routes it with `invoice-accept-inbound`.
- **PDF:** exactly one attachment that is a PDF (`application/pdf` or `.pdf`), declared and actual size ≤ 5 MB,
  starts with `%PDF-`, ends with `%%EOF`, no `/Encrypt`; sha256 recorded. Problems → job `needs_review` with
  `reply_without_pdf`, `multiple_pdfs`, `invalid_pdf`, `encrypted_pdf`, `pdf_too_large`. A provider error message
  (no PDF) is just `reply_without_pdf`.
- **Content check:** the text strings of the content streams (uncompressed and FlateDecode inflated with a 20 MB
  total output bound: zip bombs stop there; never offsets or other PDF structure) are searched, as whole numbers,
  for the buyer's document number (not for `0`/`99001`) and the issuer NIT: `verified`,
  `not_found` or `unreadable`, stored on the fiscal document and the job. Only with
  `INVOICE_PDF_REQUIRE_CONTENT_MATCH=true` does a non-`verified` result go to a human (`pdf_content_<result>`).
- **Accepted:** stored in `fiscal_documents`; in one transaction the job goes `validated` only if it is still
  awaiting a reply (compare-and-set), the `invoices` row is written (number if the reply states exactly one
  `Factura N° …`, else null; CUF null — it is on the PDF), open `invoice_due` tasks of the order are resolved and
  the delivery e-mail is queued. Mi cuenta offers the PDF download.
- **Duplicates:** a second PDF for a validated job → `duplicate`, nothing delivered, task `invoice_duplicate_reply`.
  A text-only reply after validation is `ignored`. Replies for a `void_requested` job → task `invoice_void_reply`
  (never interpreted). Replies for a job not waiting (cancelled, rejected …) → task.
- Outbound events: `email.bounced` / `email.failed` of a provider request or void → task
  `provider_request_bounced`; `email.delivery_delayed` / `email.complained` are audited only. Events about other
  e-mails of the platform are ignored.
- Inbound content is untrusted data: only the reference, Message-IDs and an invoice number are read; nothing is
  ever followed as an instruction, rendered or forwarded.

## 6. SLA in provider business hours

`businessDeadline(sentAt, schedule, minutes)` (src/domain/business-hours.ts) counts only open minutes: a request
sent outside hours starts its clock at the next opening; nights, closed days and `INVOICE_PROVIDER_HOLIDAYS` do
not count; a deadline can fall exactly at closing. The deadline is stored on the job at each (re)send. Expiry →
one `provider_sla_exceeded` task (the job keeps waiting; no automatic resend). The API-era "same day by 20:00"
escalation is gone: the provider works in its own hours, so a fixed same-day cutoff would only create noise.

## 7. Data model (migration `007_siat_invoicing.sql`; `invoices.legal_name` / `nit` come from 006)

| Table / columns         | Notes                                                                                                                                                                                                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing_identities`    | PK `order_id`: `invoice_requested` (false = "sin factura"), SIAT document type (1 CI, 2 CEX, 3 PAS, 4 OD, 5 NIT), number, CI complement, legal name, invoice e-mail, NIT verification, `exception_code`, source, actor. CHECK: complete identity, or "sin factura" with no document/name/e-mail |
| `invoice_smoke_jobs`    | board smoke tests (§16): reference, Message-ID, Resend ids, status, match method, PDF ref/sha256, delivery result, the operator's test address; `is_test` always true; no charge/order/customer columns                                                                                         |
| `invoice_jobs`          | outbox and fiscal history: status, attempts, lease, `provider_reference` (unique), Message-IDs, Resend ids, `sent_at`, `sla_due_at`, `resend_count`, `add_users_quantity`, `needs_review_reason`, number, PDF ref/sha256/content check, void data                                               |
| `fiscal_documents`      | `ref` (`fdoc_<uuid>`), `application/pdf` only, ≤ 5 MiB, sha256, `content_check`, `is_test` (smoke-test PDF), `bytea`; append-only (trigger)                                                                                                                                                     |
| `inbound_emails`        | one row per received e-mail: Resend id (unique), svix id (unique), status, reason, matched job **or** smoke job, attachment sha256, fiscal document ref; sender address only if allow-listed (else sha256); subject ≤ 200 chars; **no body**                                                    |
| `email_webhook_events`  | every verified webhook delivery id (replay protection), kept 7 days                                                                                                                                                                                                                             |
| `invoices` (+ columns)  | `status` (validated, voided, rejected), provider, `provider_ref` (= OT-FAC reference), `pdf_sha256`, validated/voided at, void reason/case, `job_id`. The 005 CHECK is widened: number + CUF, **or** job + PDF                                                                                  |
| `outbox.invoice_job_id` | the delivery e-mail (and the void notice) of a job; the recipient is resolved at delivery, never stored in the outbox                                                                                                                                                                           |

## 8. Ports and adapters

`src/ports/invoicing.ts`: `InvoicingProvider { submit(request) → submitted | transient_error | rejected,
requestVoid(...), verifyNit?, health() }`; `InboundEmailSource { getEmail, downloadAttachment }`;
`EmailWebhookVerifier`.

| Adapter               | Behaviour                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| `none`                | fail closed → human `invoice_due` task as before                                                       |
| `email`               | `EmailInvoicingProvider` over `ResendEmailSender` (from override, reply_to, headers, idempotency key)  |
| `mock`                | records requests in memory (tests/dev), same idempotency behaviour; **refused in production**          |
| `ResendInboundClient` | received e-mails + attachments (injected fetch, configurable base URL, SSRF guard, size cap, timeouts) |
| `SvixWebhookVerifier` | Resend webhook signatures, no dependency                                                               |

The generic HTTP/JSON adapter, the XML document, the tax-model draft (v2/v3), contingency polling and the
same-day cutoff of the API design were removed: the provider computes the invoice and the platform only checks
amounts it can prove.

## 9. Configuration

| Variable                            | Default                                | Meaning                                                                   |
| ----------------------------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| `INVOICING_ENABLED`                 | `false`                                | payments create invoice jobs (needs a provider and the issuer config)     |
| `INVOICING_PROVIDER`                | `none`                                 | `none`, `email`, `mock` (never in production)                             |
| `INVOICE_PROVIDER_EMAIL`            | —                                      | provider address; required for `email`                                    |
| `INVOICE_PROVIDER_FROM`             | —                                      | our sender `Name <address>`; required for `email`; Message-ID domain      |
| `RESEND_API_KEY`                    | —                                      | existing; required for `email` and inbound                                |
| `RESEND_WEBHOOK_SECRET`             | —                                      | `whsec_…`; required for `email` and inbound; never logged                 |
| `INVOICE_ISSUER_CONFIG_JSON`        | —                                      | `{nit, legalName, tradeName?}`; required only when enabled                |
| `INVOICE_PRODUCT_CODES_JSON`        | —                                      | product code overrides (`<type>/<sku>`, `<type>/<sku>@1`)                 |
| `INVOICE_ADD_USERS_PRODUCT_CODE`    | `GWS-ADD-USR`                          | add-users line code                                                       |
| `INVOICE_REQUIRE_BILLING_IDENTITY`  | `true`                                 | `issue_charge` refuses until identity or "sin factura" is recorded        |
| `INVOICE_EMAIL_DIRECT_SEND`         | `false`                                | `false`: waits for board approval; production sets `true` (automatic)     |
| `INVOICE_PROVIDER_BUSINESS_HOURS`   | `mon-fri 08:00-18:00; sat 08:00-16:00` | strict format; days not listed are closed                                 |
| `INVOICE_PROVIDER_TIMEZONE`         | `America/La_Paz`                       | IANA zone                                                                 |
| `INVOICE_PROVIDER_HOLIDAYS`         | —                                      | `YYYY-MM-DD,…` closed all day                                             |
| `INVOICE_PROVIDER_SLA_MINUTES`      | `120`                                  | open minutes for a reply                                                  |
| `INVOICE_MAX_ATTEMPTS`              | `8`                                    | transient send failures before a task                                     |
| `INVOICE_WORKER_INTERVAL_SECONDS`   | `60`                                   | sweep interval (also kicked after payments and webhooks)                  |
| `INVOICE_INBOUND_ENABLED`           | `false`                                | route exists only when true and the secret is set (any INVOICING_ENABLED) |
| `INVOICE_INBOUND_ALLOWED_SENDERS`   | `INVOICE_PROVIDER_EMAIL`               | comma list of reply senders                                               |
| `INVOICE_INBOUND_REQUIRE_AUTH`      | `true`                                 | DMARC or aligned DKIM must pass                                           |
| `INVOICE_PDF_REQUIRE_CONTENT_MATCH` | `false`                                | `true`: content check must be `verified`                                  |
| `RESEND_WEBHOOK_MAX_BODY_BYTES`     | `262144`                               | webhook body cap                                                          |
| `RESEND_API_BASE_URL`               | `https://api.resend.com`               | for tests                                                                 |
| `RESEND_DOWNLOAD_HOST_SUFFIXES`     | `resend.app,resend.com`                | allowed attachment download hosts                                         |

Valid combinations: `INVOICING_PROVIDER=email` (+ its addresses, Resend key and webhook secret) and
`INVOICE_INBOUND_ENABLED=true` work with `INVOICING_ENABLED=false` and **without** `INVOICE_ISSUER_CONFIG_JSON`
(smoke test before go-live); the issuer data is required only for `INVOICING_ENABLED=true`. While invoicing is
off, a real (non-test) provider reply has no job to match and becomes an `unmatched` inbound row for review.

Errors name variables (and JSON keys) only, never values. The boot `listening` log carries booleans only
(`invoicing`, `invoicingEmailProvider`, `invoiceInbound`).

## 10. SIN rules implemented

| Rule                                                                | Where                                                                                                                                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No NIT and no razón social → no invoice ("sin factura", owner rule) | `normalizeBillingIdentity` (explicit `invoiceRequested: false`), `enqueueInvoiceInTx` → `not_requested`                                                                  |
| Foreign entity without registration: `99001` with OD (TO CONFIRM)   | `FOREIGN_UNREGISTERED_*`                                                                                                                                                 |
| `99002` / `99003` never used                                        | domain validation + DB check                                                                                                                                             |
| Invalid NIT → `codigoExcepcion = 1` only after a human confirms     | `pnpm board invoice-nit-exception` (the e-mail provider offers no NIT check)                                                                                             |
| Void window: until the 5th business day of the month after issuance | `voidDeadlineDay` (holidays not counted: refuses earlier than the law, never later); the issue day used is the **request** day, never later than the provider's emission |

## 11. Failure modes

| Situation                                  | Result                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------ |
| Invoicing disabled / not configured        | `invoice_due` task at payment (manual path)                                          |
| No product code / term not 12 or 1 months  | `needs_review`, task `no_provider_product_code` (nothing sent)                       |
| Amounts do not reconcile                   | `needs_review`, task `amount_mismatch` (nothing sent)                                |
| Resend down / 429 / 5xx                    | retry with the same key and Message-ID; max → task                                   |
| Resend refuses (4xx)                       | `rejected`, task `invoice_rejected:provider_refused:http_<n>`                        |
| Request bounced                            | task `provider_request_bounced`                                                      |
| No reply within the SLA                    | one task `provider_sla_exceeded`; no automatic resend                                |
| Reply without PDF / invalid / several PDFs | `needs_review` with the reason code                                                  |
| Unmatched / conflicting reply              | inbound `needs_review`, aggregated task                                              |
| Spoofed / unauthenticated sender           | `rejected_sender` (hash only), no task                                               |
| Second PDF after validation                | `duplicate`, no delivery, task                                                       |
| Inbound service down / signed URL expired  | retried with backoff (≤ 6 attempts), then `needs_review`                             |
| Worker crash mid-send                      | lease expires; next claim re-sends with the same key (delivered once)                |
| Send outcome unknown (timeout, 5xx)        | marked; automatic retries reuse the key; after ~23 h only `invoice-resend` (REENVÍO) |

## 12. Runbook (board CLI)

```bash
pnpm board invoice-health                                       # provider + inbound + counts
pnpm board invoice-jobs [--status sent_to_provider]             # reference, state, sla_due_at (no buyer data); without --status also the "sin factura" orders
pnpm board invoice-run                                          # one worker pass
pnpm board invoice-retry <jobId>                                # resume an unsent job escalated after max attempts
pnpm board invoice-resend --job <jobId>                         # REENVÍO, same reference
pnpm board invoice-inbound [--status needs_review|all]          # received replies (ids, status, reason)
pnpm board invoice-accept-inbound --inbound <id> --job <jobId>  # route a reply that needed review
pnpm board invoice-void --job <jobId> --reason <1-4> --case <caseId>
pnpm board invoice-void-confirm --job <jobId>                   # after reading the provider's answer
pnpm board invoice-reissue <chargeId> --case <caseId> [--doc-type … --doc-number … --legal-name …]
pnpm board invoice-request-late --order <orderId> --case <caseId> --doc-type … --doc-number … --legal-name … [--complement …] [--email …]
pnpm board invoice-add-users --charge <chargeId> --quantity <n> --amount-bs <amount>
pnpm board invoice-nit-exception <orderId>
pnpm board record-invoice <orderId> <siat> <cuf> [--pdf-ref <key>]   # manual path
pnpm board approve-draft <messageId>                            # customer e-mails in approval mode
pnpm board invoice-smoke-test --customer-email <your address>   # §16: PRUEBA request, live round-trip
pnpm board invoice-smoke-status --job <smokeJobId>              # §16: state, match, checks, sha256, delivery
```

`record-invoice` cancels a job that never reached the provider, a job in `needs_review`, or a sent job whose SLA
was exceeded (confirm with the provider first that it did not issue); it refuses while a request is waiting
within its SLA, while a send with an unknown outcome is still being retried, or when a document exists.

A send whose outcome is unknown (timeout, network error or 5xx after the e-mail service may have accepted it) is
marked on the job (`send_outcome_unknown_at`). Automatic retries reuse the same idempotency key, which the e-mail
service honours for about 24 h; after ~23 h `invoice-retry` is refused and the only way to repeat is
`invoice-resend` (REENVÍO, same reference, "no emitir dos veces").

## 13. Agents and MCP

| Tool                  | Roles                           | Capability      | Notes                                                                |
| --------------------- | ------------------------------- | --------------- | -------------------------------------------------------------------- |
| `get_billing_details` | attention, web_attention, sales | `billing:read`  | masked values or `sin_factura`, `required`, customer-record proposal |
| `set_billing_details` | attention, web_attention, sales | `billing:write` | identity, or `invoice_requested=false`; locked after the QR (case)   |

`invoice:issue` and `invoice:void` are forbidden capabilities (test-enforced); no tool name may contain
`void`/`anul`/`issue_invoice`. Resend, void, accept-inbound and add-users exist only in the board CLI.

## 14. Audit, privacy, retention

- Audit (`audit_log`, tool `invoice:<event>`): `sent_to_provider`, `failed_retryable`, `rejected`, `needs_review`,
  `escalated`, `validated`, `resent`, `void_requested`, `voided`, `inbound_accepted`, `provider_email_event`,
  `reissue_requested`, `add_users_requested`, `cancelled`, … with job and charge ids and a reason code — never
  NIT/CI, names, e-mail addresses, subjects or amounts.
- Analytics (allow-listed): `invoice_issued {product_type}`, `invoice_failed {product_type, reason}` with reason
  `rejected | needs_review | max_attempts | provider_sla_exceeded`, `invoice_not_requested {product_type}` (a paid
  "sin factura" order, emitted once by the payment path).
- The provider receives, per request, the buyer's document type/number, razón social and the customer's invoice
  e-mail (PRIVACY.md). `inbound_emails` holds no customer data by design (no body); unaccepted rows are deleted
  after 180 days, webhook delivery ids after 7 days. Fiscal records (billing identity, invoices, jobs, PDFs) are kept
  on erasure; the invoice e-mail of the billing identity is removed.

## 15. Go-live checklist (operator)

1. Agree with the provider: the request format above (one invoice per `Referencia`; a `REENVÍO` is the same
   request; replies keep the reference in the subject and attach exactly one PDF), the business hours/holidays, the
   SLA, the `99001` document type, the void reason labels, how voids are confirmed, and that a `PRUEBA` request
   is never issued (smoke test, §16).
2. DNS for a dedicated subdomain (e.g. `facturas.<your-domain>`): add it as a **sending** domain in Resend (SPF,
   DKIM and the return-path records Resend shows) and as an **inbound** domain (the MX record Resend shows). Add a
   DMARC record for the subdomain. Values come from the Resend dashboard; none are in this repository.
3. Create the Resend webhook to `https://<your-platform-host>/webhooks/email/resend` with `email.received`,
   `email.bounced`, `email.failed`, `email.delivery_delayed`; store its `whsec_…` secret as
   `RESEND_WEBHOOK_SECRET` in the secret manager.
4. Set `INVOICE_PROVIDER_EMAIL`, `INVOICE_PROVIDER_FROM` (on the subdomain), `INVOICE_ISSUER_CONFIG_JSON`,
   optionally `INVOICE_INBOUND_ALLOWED_SENDERS`, `INVOICE_PROVIDER_HOLIDAYS`; keep `INVOICE_INBOUND_REQUIRE_AUTH=true`.
5. Turn on `INVOICING_PROVIDER=email` and `INVOICE_INBOUND_ENABLED=true` first with `INVOICING_ENABLED=false` (the
   issuer data is not needed yet) and run the smoke test (§16); check `pnpm board invoice-health`.
6. Load prices for any SKU that should be sold (`ws-plus`, `ws-enterprise` are not quotable until then).
7. Set `INVOICE_EMAIL_DIRECT_SEND=true` (the owner's decision: automatic delivery to the customer; the code default
   `false` keeps board approval) and decide `INVOICE_PDF_REQUIRE_CONTENT_MATCH`; then `INVOICING_ENABLED=true`.

## 16. Production smoke test (board only, no charge)

A live round-trip with the provider **before** invoicing is enabled and before the issuer data exists. It
touches no charge, order, customer or `invoices` row: smoke jobs live in their own table (`invoice_smoke_jobs`).

Required environment (production values from the secret manager; nothing else of invoicing):

```bash
INVOICING_PROVIDER=email
INVOICE_PROVIDER_EMAIL=<provider address>
INVOICE_PROVIDER_FROM="Facturación <facturacion@<subdomain>>"
RESEND_API_KEY=…            # existing
RESEND_WEBHOOK_SECRET=whsec_…
INVOICE_INBOUND_ENABLED=true
# INVOICING_ENABLED stays false; INVOICE_ISSUER_CONFIG_JSON may stay unset.
```

Procedure:

1. Deploy with the variables above (the webhook route `POST /webhooks/email/resend` exists; the worker processes
   replies every `INVOICE_WORKER_INTERVAL_SECONDS`).
2. `pnpm board invoice-smoke-test --customer-email <your own test address>` — creates the smoke job and sends,
   through the real e-mail adapter (Message-ID, idempotency key `ot-fac-<ref>-smoke-0`), the `PRUEBA` request
   (§3) to `INVOICE_PROVIDER_EMAIL`. Prints only `jobId`, `reference` (`OT-FAC-XXXXXX`), `resendEmailId` and
   `status` (`send_failed` + reason if Resend refused it; run the command again for a new job).
3. Ask the provider to answer the e-mail with a test PDF (never a real invoice).
4. The reply goes through the same inbound path as a real one: Svix signature, sender allow-list + DMARC or
   aligned DKIM, matching (Message-ID → subject → body), PDF validation (one PDF, ≤ 5 MB, `%PDF-`/`%%EOF`, not
   encrypted). The content check against buyer/issuer is skipped for a test. Accepted: the PDF is stored in
   `fiscal_documents` with `is_test = true`, the smoke job becomes `validated` (compare-and-set), and the PDF is
   e-mailed (Resend tag `invoice_smoke`) **only** to the `--customer-email` stored on the job. No invoices row,
   no customer or order change, no customer delivery e-mail. A second PDF is a `duplicate` (not delivered; task
   `invoice_smoke_duplicate_reply`); a reply without/with an invalid PDF leaves the smoke job `needs_review`
   (a later valid reply still validates it); a bounce of the request is recorded on the smoke job.
5. `pnpm board invoice-smoke-status --job <jobId>` — `status`, `matchMethod` (`header`/`subject`/`body`),
   `pdfCheck` (`ok` or the reason), `contentCheck: skipped_for_test`, `sha256`, `delivered` (no addresses).

## 17. "Sin factura" (owner rule)

The customer may leave NIT/CI **and** razón social blank: then no invoice is requested.

- Tri-state per order: no `billing_identities` row (nothing recorded: `issue_charge` refuses with
  `datos_facturacion_faltantes`, agents must ask), a complete identity, or `invoice_requested = false`. Only one
  of number and name → `datos_facturacion_incompletos`. "Sin factura" is never inferred from blanks alone: MCP
  needs `invoice_requested=false` explicitly; the portal form records it when its billing fieldset (which states
  "Si no nos das NIT y razón social, queda en blanco.") is submitted with both fields blank. No invoice
  e-mail is kept for "sin factura".
- An invoice e-mail with blank NIT and razón social is refused (`datos_facturacion_incompletos`): it shows the
  customer wants an invoice. With `INVOICE_REQUIRE_BILLING_IDENTITY=false` (legacy mode) a blank portal form
  records nothing (the order keeps the job / human-task path).
- Board guards: `invoice-reissue` without billing flags and `invoice-add-users` refuse a "sin factura" order
  (use `invoice-request-late`); `invoice-accept-inbound` refuses a reply that belongs to a smoke test.
- At payment: `not_requested` (no job, no task, nothing sent), analytics `invoice_not_requested`. The receipt
  (comprobante) keeps no razón social/NIT snapshot. Mi cuenta shows "Factura en blanco (no se proporcionó NIT ni
  razón social)" on the order's receipt and on the subscription. `get_order` (MCP) returns
  `invoice_choice: sin_factura`; `pnpm board invoice-jobs` lists the "sin factura" orders.
- After the QR agents cannot change the choice (a billing case is opened, as for any change).
- The customer asks for the invoice after paying: a human opens/uses a billing case and runs
  `pnpm board invoice-request-late --order <id> --case <caseId> --doc-type … --doc-number … --legal-name …`. The
  identity is completed (source `board`) and the invoice starts through `enqueueInvoice` (a job, or the human
  task when invoicing is off). Only for a "sin factura" order whose charge has no invoice job yet; whether a late
  invoice is still possible for that period is the human's call.
- Privacy: the "sin factura" choice is part of the billing identity (export includes `invoiceRequested`); no tax
  id is collected for such an order.
