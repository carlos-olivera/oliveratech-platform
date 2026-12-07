# SIAT invoicing at payment (facturación en línea)

## Resumen

- **Qué pasa:** cuando el proveedor de pagos confirma un pago (webhook firmado y verificado), en la **misma
  transacción** que registra el pago el sistema crea un trabajo de facturación (`invoice_jobs`, uno por cobro). Un
  proceso interno emite la factura en el **sistema de facturación autorizado** (modalidad en línea, por API REST;
  la plataforma nunca habla con el SIN directamente), guarda el PDF (representación gráfica) y el XML (documento
  fiscal) y envía ambos por correo al cliente **el mismo día**. La factura también queda en "Mi cuenta" para
  descargar.
- **Qué debe dar el cliente antes del QR:** "¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón
  social" (y el correo para la factura). Sin esos datos el QR no se emite (`datos_facturacion_faltantes`). Solo
  si el total es **hasta Bs 1.000** y el cliente lo pide expresamente, la factura puede ir sin nombre (`S/N`,
  número `0`). Una empresa extranjera sin registro en Bolivia usa `99001`. Después del QR los datos ya no se
  cambian por herramientas: se abre un caso para una persona.
- **Contingencia:** si el SIN o el sistema de facturación están fuera de línea, el sistema autorizado emite fuera
  de línea (CUFD) y envía el paquete después (regla de 48–72 h). El cliente recibe una vez la representación
  gráfica; la plataforma consulta el estado hasta que quede validada. Si no hay respuesta, reintenta con espera
  creciente; pasado el plazo (60 min por defecto o a las 20:00 de La Paz) crea una tarea `invoice_due` para que
  una persona la emita **ese mismo día**. Nada se pierde en silencio.
- **Anulación:** solo una persona, con `pnpm board invoice-void` y un caso abierto, hasta el 5.º día hábil del
  mes siguiente (sin contar feriados). Ningún agente puede anular. La re-emisión (p. ej. NIT equivocado) también
  es solo por el directorio. El aviso al cliente queda como borrador para aprobación.
- **Correo:** por defecto el correo con la factura **espera aprobación** del directorio como todo mensaje
  saliente (`INVOICE_EMAIL_DIRECT_SEND=false`). Con `true` se envía directo, como segunda excepción documentada
  (obligación legal de entregar el documento fiscal, compra iniciada por el cliente, plantilla fija, sin
  publicidad). **Decisión pendiente del dueño.**
- **Qué es configuración (nunca en el repositorio):** NIT, razón social, dirección, sucursal y punto de venta,
  actividad económica, código de producto SIN, unidad de medida, método de pago, leyenda (variable
  `INVOICE_ISSUER_CONFIG_JSON`), la clave del sistema de facturación y el modelo de impuestos (`v2_included` hoy;
  `v3_transparent` cuando rija el IVA transparente; el **total cobrado no cambia**: cualquier cambio de precio es
  decisión del dueño).
- **Pendiente antes de producción:** elegir el sistema de facturación autorizado y escribir/validar su adaptador
  (el adaptador HTTP genérico es solo un esqueleto), cargar la configuración del emisor, confirmar con el
  proveedor los códigos marcados "TO CONFIRM" (documento para `S/N`, tipo de documento de `99001`, motivos de
  anulación, método de pago), y pruebas piloto en el ambiente de pruebas del proveedor (el adaptador `mock` emite
  documentos **sin validez fiscal** y está prohibido en producción).

## 1. Flow

```mermaid
sequenceDiagram
  participant KP as Payment provider (signed webhook)
  participant PE as PaymentEventService
  participant DB as PostgreSQL
  participant W as InvoiceIssuanceService (worker)
  participant IP as InvoicingProvider (authorized system)
  participant ST as DocumentStorage (fiscal_documents)
  participant M as MessagingService / outbox
  participant B as board
  KP->>PE: charge.paid
  PE->>DB: ONE transaction: ledger + order paid + invoice_jobs(seq 0, key = charge id)
  PE->>W: kick (after commit; also every INVOICE_WORKER_INTERVAL_SECONDS)
  W->>DB: claim (FOR UPDATE SKIP LOCKED, lease) → issuing
  W->>W: deterministic draft (charge + quote + catalogue + billing identity + issuer config)
  alt previous attempt with unknown outcome
    W->>IP: getStatus(idempotency key)
  end
  W->>IP: issue(draft, key)
  IP-->>W: validated | pending_contingency | rejected | transient_error
  W->>ST: PDF + XML (sha256, immutable)
  W->>DB: job validated/contingency + invoices row + resolve invoice_due + outbox e-mail (one transaction)
  W->>M: deliver (direct mode) — or draft_approval task (default)
  W-->>B: invoice_due task on rejection, max attempts, SLA, same-day cutoff
```

When invoicing is disabled (`INVOICING_ENABLED=false`, the default), or the provider/issuer is not configured,
the payment transaction keeps today's behaviour: an `invoice_due` task (`payment_received_issue_tax_invoice`) and
the manual path `pnpm board record-invoice`.

## 2. Job state machine

```mermaid
stateDiagram-v2
  [*] --> queued: payment transaction (seq 0) / board re-issue (seq n)
  queued --> issuing: claim (lease)
  failed_retryable --> issuing: claim when due (backoff)
  issuing --> issuing: lease expired (crashed worker) — provider queried by key first
  issuing --> validated
  issuing --> contingency: issued offline (CUFD)
  issuing --> rejected: provider/SIN refusal, draft refused → invoice_due task
  issuing --> failed_retryable: transient error (max attempts → invoice_due task)
  contingency --> validated: status poll
  contingency --> rejected: SIN refused the package → invoice_due task
  queued --> cancelled: human recorded a manual invoice (no provider contact)
  failed_retryable --> cancelled: manual invoice after provider says not_found
  validated --> [*]
```

- `escalated_at` is set when a job goes to a human (rejected, `max_attempts`, `sla_exceeded`,
  `same_day_cutoff`, `contingency_overdue`). Escalated queued/failed/issuing jobs are **not** claimed again until
  `pnpm board invoice-retry <jobId>` (this prevents a human and the worker from issuing the same sale twice).
  Contingency polling continues after an escalation.
- Backoff: 30 s × 2^(attempts−1), capped at 30 min, ±20 % jitter; `INVOICE_MAX_ATTEMPTS` (8).
- A voided job keeps its status and gets `voided_at`; the charge can then be re-issued (`seq` n, key
  `<chargeId>-r<n>`).

## 3. Exactly one fiscal document per paid charge

| Layer         | Guarantee                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Outbox        | The job is inserted in the payment transaction; `UNIQUE (charge_id, seq)`; replays find the payment already recorded                   |
| Live job      | Partial unique index: at most one job per charge that is not voided/rejected/cancelled                                                 |
| Provider      | Idempotency key = charge id, sent as the external/idempotency reference; the mock returns the same document for the same key           |
| Retry         | Any attempt after the first first calls `getStatus(key)`; only `not_found` leads to `issue`                                            |
| Workers       | Claim = one `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED)` with a lease token; `finish` only applies with the token           |
| Humans        | `record-invoice` refuses while a job is issuing/validated/contingency or the provider has (or may have) a document; cancels other jobs |
| Escalated job | No automatic issuance until the board resumes it                                                                                       |
| Re-issue      | Board only, with an open case, after a void/rejection                                                                                  |

## 4. Data model (migration `007_siat_invoicing.sql`, additive; `invoices.legal_name` / `nit` come from `006_invoice_billing_identity.sql`)

| Table / columns         | Notes                                                                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing_identities`    | PK `order_id`: SIAT document type (1 CI, 2 CEX, 3 PAS, 4 OD, 5 NIT), normalized number, CI complement, legal name, invoice e-mail, anonymous flag, NIT verification, `exception_code` (0/1, board), source, actor |
| `invoice_jobs`          | the outbox and fiscal history: status, attempts, lease, provider ref, number, CUF, emission type, PDF/XML refs + sha256, escalation, e-mail bookkeeping, void data                                                |
| `fiscal_documents`      | `ref` (`fdoc_<uuid>`), content type (PDF/XML), size ≤ 5 MiB, sha256, `bytea`; append-only (trigger)                                                                                                               |
| `invoices` (+ columns)  | `status` (validated, contingency, voided, rejected), provider, provider ref, emission type, `xml_ref`, sha256s, validated/voided at, void reason code, void case id, `job_id`                                     |
| `outbox.invoice_job_id` | the delivery e-mail (and the void notice) of a job; the recipient is resolved at delivery, never stored in the outbox                                                                                             |

Choice: the billing identity lives in its own table keyed by order (not new columns on `orders`) so the order row
and its redaction rules stay untouched and the fiscal record has its own retention. The `invoices` row of a
charge is its **current** fiscal document; every document ever issued (voided ones too) stays in `invoice_jobs`.

## 5. Ports and adapters

`src/ports/invoicing.ts` — `InvoicingProvider { issue(draft, key), getStatus(key | providerRef), void(ref,
reason), verifyNit?(nit), health() }`; results `validated | pending_contingency | rejected | transient_error`;
errors `InvoicingTransientError` / `InvoicingPermanentError`.

| Adapter (`INVOICING_PROVIDER`) | Behaviour                                                                                                                                                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`                         | fail closed → human `invoice_due` task as before                                                                                                                                                                                                                       |
| `mock`                         | deterministic sandbox: CUF = sha256 of the key, sequential numbers, PDF stamped "SIN VALIDEZ FISCAL — SANDBOX", minimal XML; switchable behaviours (validated, contingency then validated, rejected invalid NIT, down, timeout after issue); **refused in production** |
| `http`                         | generic REST/JSON skeleton: `Idempotency-Key`, bearer key, 15 s timeout, no redirects, 5xx/429/network → transient, 4xx → rejected. Paths and field mapping are placeholders isolated in `HttpJsonMapping`: adapt and validate against the chosen provider             |

`DocumentStorage` gains `put()`; with `STORAGE=postgres` documents go to `fiscal_documents`
(`PgFiscalDocumentStorage`), in memory otherwise. `EmailMessage.attachments` carries the PDF and XML (Resend).

## 6. Configuration

| Variable                           | Default       | Notes                                                                           |
| ---------------------------------- | ------------- | ------------------------------------------------------------------------------- |
| `INVOICING_ENABLED`                | `false`       | requires a provider other than `none` and a valid issuer config                 |
| `INVOICING_PROVIDER`               | `none`        | `none`, `mock` (never in production), `http`                                    |
| `INVOICING_API_BASE_URL`           | —             | https; required for `http`                                                      |
| `INVOICING_API_KEY`                | —             | secret; required for `http`; never logged                                       |
| `INVOICE_TAX_MODEL`                | `v2_included` | `v2_included` or `v3_transparent`                                               |
| `INVOICE_ISSUER_CONFIG_JSON`       | —             | issuer data (below); errors name fields, never values                           |
| `INVOICE_REQUIRE_BILLING_IDENTITY` | `true`        | `issue_charge` refuses without a billing identity                               |
| `INVOICE_EMAIL_DIRECT_SEND`        | `false`       | `false`: the delivery e-mail waits for board approval                           |
| `INVOICE_SLA_MINUTES`              | `60`          | not validated N minutes after the payment → human task                          |
| `INVOICE_SAME_DAY_CUTOFF_HOUR`     | `20`          | La Paz hour; payments before it must be invoiced (or handed to a human) by then |
| `INVOICE_MAX_ATTEMPTS`             | `8`           | transient attempts before a human task                                          |
| `INVOICE_WORKER_INTERVAL_SECONDS`  | `60`          | sweep interval (the worker is also kicked after each payment)                   |

`INVOICE_ISSUER_CONFIG_JSON` keys: `nit`, `legalName`, `tradeName` (e-mail subject), `municipality`, `address`,
`phone`, `branchCode`, `pointOfSaleCode`, `activityCode`, `defaultSinProductCode`, `unitCode`,
`paymentMethodCode`, `documentSectorCode`, `legend` (from the SIN leyendas catalogue), `skuOverrides`
(`"<productType>/<sku>": { activityCode?, sinProductCode?, unitCode? }`).

## 7. SIN rules implemented

| Rule                                                                                                                                                        | Where                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Nominativity: above Bs 1.000 the buyer is identified (constant, not config)                                                                                 | `NOMINATIVE_THRESHOLD_MINOR`, `normalizeBillingIdentity`, draft re-check                                                                                     |
| Anonymous ≤ Bs 1.000: legal name `S/N`, number `0` (document type: CI — TO CONFIRM)                                                                         | `ANONYMOUS_*` constants                                                                                                                                      |
| Foreign entity without Bolivian registration: `99001` (with OD — TO CONFIRM)                                                                                | `FOREIGN_UNREGISTERED_*`                                                                                                                                     |
| `99002` / `99003` never used                                                                                                                                | domain validation + DB check                                                                                                                                 |
| Invalid NIT → `codigoExcepcion = 1` only after a human confirms                                                                                             | `pnpm board invoice-nit-exception`                                                                                                                           |
| Contingency: package within 48–72 h after the event                                                                                                         | provider's job; we poll every 15 min and alert after 72 h                                                                                                    |
| Void window: until the 5th business day of the month after issuance                                                                                         | `voidDeadlineDay` (Mon–Fri; **holidays not counted**: the platform refuses earlier than the law, never later); afterwards a credit/debit note (out of scope) |
| Graphic-representation legend "Este documento es la Representación Gráfica de un Documento Fiscal Digital emitido en una modalidad de facturación en línea" | draft `legends`, delivery e-mail                                                                                                                             |
| Leyenda from the SIN catalogue                                                                                                                              | issuer config `legend`                                                                                                                                       |
| Amount in words ("Mil doscientos cincuenta 50/100 Bolivianos")                                                                                              | `amountToSpanishWords`                                                                                                                                       |
| Emission date = payment confirmation, America/La_Paz                                                                                                        | `laPazIsoLocal(job.paidAt)` (re-issues: when the board requested them). The provider may stamp the actual issuance time — TO CONFIRM                         |

## 8. Tax model (v2 / v3)

- **`v2_included`** (today): unit price VAT-included. Quantity = billable units when the charged amount divides
  evenly into them; otherwise one unit for the whole amount (the description keeps the quantity). IVA = 13 % of
  the invoiced total (half-up), informational (crédito fiscal).
- **`v3_transparent`** (RND 102600000034, Ley 1733; date pending a decree): the **charged total does not
  change**. Net unit = round_half_up(gross unit × 100/113); line VAT = round_half_up(net subtotal × 13 %); the
  difference to the charged total (rounding) is added to the **last line's VAT**. If the drift over many units
  exceeds half a centavo per unit, the line is expressed as one unit.
- In both models `net + VAT` (or the VAT-included subtotal) must equal the charged amount, and the quote amount must
  equal the charge; otherwise the draft is refused and a human gets the job.

## 9. Delivery e-mail

Fixed Spanish template (`invoiceEmailText`): subject "Tu factura de {tradeName} N° {número}", order, detail,
total, emission date, CUF, the contingency note when applicable, "El archivo XML adjunto es el documento fiscal
digital; el PDF es su representación gráfica", the graphic-representation legend; no links, no marketing.
Attachments: PDF + XML. Recipient (resolved at delivery): billing identity e-mail → verified billing contact →
verified admin contact → the lead's e-mail handle; none → `invoice_due` task `invoice_delivery_failed:…`.
Failed deliveries are retried (≤ 5, spaced); a delivered e-mail is never re-sent (`emailed_at`). A contingency
document is e-mailed once (no second e-mail when it is validated).

## 10. Failure modes

| Situation                            | Result                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------- |
| Invoicing disabled / not configured  | `invoice_due` task at payment (manual path)                                  |
| Billing identity missing at issuance | rejected → `invoice_rejected:draft_billing_identity_missing`                 |
| Amount/quote/currency inconsistency  | rejected (`draft_amount_mismatch`, …)                                        |
| Provider down / timeout              | retry with backoff, query by key first; SLA/cutoff/max attempts → human task |
| Provider or SIN rejection            | rejected → human task with the provider reason code                          |
| Contingency not validated in 72 h    | alert task, polling continues                                                |
| Storage failure                      | treated as transient (the document is fetched again by key)                  |
| Worker crash mid-call                | lease expires; next claim queries by key                                     |
| Manual invoice recorded meanwhile    | job cancelled (never contacted provider) or `record-invoice` refused         |

## 11. Runbook (board CLI)

```bash
pnpm board invoice-health                         # provider health + job counts
pnpm board invoice-jobs [--status failed_retryable]
pnpm board invoice-run                            # one worker pass
pnpm board invoice-retry <jobId>                  # resume an escalated job (queries the provider first)
pnpm board invoice-nit-exception <orderId>        # a person confirmed the NIT → codigoExcepcion = 1
pnpm board invoice-void <invoiceId> --reason <1-4> --case <caseId>
pnpm board invoice-reissue <chargeId> --case <caseId> --doc-type NIT --doc-number <n> --legal-name "<razón social>" [--email <e-mail>]
pnpm board record-invoice <orderId> <siat> <cuf> [--pdf-ref <key>]   # manual path (still available)
pnpm board approve-draft <messageId>              # delivery e-mails / void notices in approval mode
```

An `invoice_due` task carries `refs.jobId`/`refs.chargeId` and a reason code (no buyer data). Typical handling:
check `invoice-jobs`; if the provider is back, `invoice-retry`; otherwise issue in the authorized system and
`record-invoice` (refused if an automatic document exists).

## 12. Agents and MCP

| Tool                  | Roles                           | Capability      | Notes                                                                    |
| --------------------- | ------------------------------- | --------------- | ------------------------------------------------------------------------ |
| `get_billing_details` | attention, web_attention, sales | `billing:read`  | masked values, `required`, `anonymous_allowed`, customer-record proposal |
| `set_billing_details` | attention, web_attention, sales | `billing:write` | no amounts; locked after the QR (opens a billing case)                   |

`sales` also holds them because it issues QRs. In a web conversation bound to a customer ("Mi cuenta") they act
on that customer's orders only. `invoice:issue` and `invoice:void` are forbidden capabilities (test-enforced);
no tool name may contain `void`/`anul`/`issue_invoice`. `get_ledger_summary` includes invoice-job counts.

## 13. Audit, privacy, retention

- Audit (`audit_log`, tool `invoice:<event>`): transitions (`validated`, `contingency`, `rejected`, `escalated`,
  `failed_retryable`, `cancelled`, `voided`, `void_refused`, `retry_requested`, `reissue_requested`,
  `billing_identity_set`, …) with job id, charge id and order id in the correlation id, reason code and actor —
  never NIT/CI, names, e-mails or amounts.
- Analytics (allow-listed, pseudonymous): `invoice_issued {product_type, emission_type, tax_model}`,
  `invoice_contingency {product_type}`, `invoice_failed {product_type, reason}`. The ledger is unchanged (money only).
- Erasure keeps `invoices`, `invoice_jobs`, `fiscal_documents` and the billing identity (document type, number,
  legal name: fiscal record); the invoice e-mail is removed. Export includes the billing identities.
