# Payments: Kaia Pay integration

[English](payments-kaia-pay.md) · [Español](payments-kaia-pay.es.md)

> Kaia Pay is an **invite-only beta**. Test against its sandbox.

> **Contract: provisional (2026-12-01)**, relayed by the provider's agent, **not yet verified against
> the live server — TODO-sync-with-kaia-pay.** Every assumption below that depends on the provider is
> isolated in `src/adapters/payments/kaia-pay/` and must be confirmed in the sandbox before production.

Code: `src/adapters/payments/kaia-pay/rest-provider.ts` (REST client),
`src/adapters/payments/kaia-pay/webhook-verifier.ts` (webhook verification and event normalization),
`src/application/charge-service.ts`, `src/application/payment-event-service.ts`.

## 1. Scope: what we do and do not build

- We do **not** build a payment gateway. Kaia Pay creates QR charges and notifies payments; we are a
  merchant client.
- We do **not** implement the settlement rail. The settlement rail is internal to Kaia Pay: no
  `encript64`, no JWS of the rail, and we never call or expose the rail's internal webhook endpoint.
- Kaia Pay does **not** custody funds; payouts go to the merchant's bank account.

## 2. Merchant onboarding (outside this code)

Onboarding is **not self-serve**. It is done by the business owner in person:

1. Invitation from the provider.
2. Beta contract.
3. Legal-entity documents and a **BOB bank account in the merchant's name**.
4. Kaia Pay registers the merchant.
5. The API key is shown **once**; store it directly in the secret manager.
6. Commission contract (commission is per merchant contract, up to a provider-stated maximum; it is never
   hardcoded here).

Until onboarding is complete there is no merchant id (`mer_…`), no API key and no webhook secret; run with
`PAYMENT_PROVIDER=fake`.

## 3. Authentication and base URLs

- `Authorization: Bearer <KAIA_PAY_API_KEY>`; keys look like `pbk_live_…` or `pbk_test_…` (boot rejects
  other formats). The key comes **only** from `KAIA_PAY_API_KEY` and is never logged.
- Base URLs (`KAIA_PAY_BASE_URL`, https only):

| Environment | Base URL                            |
| ----------- | ----------------------------------- |
| Sandbox     | `https://sandbox.pay.kaialatam.com` |
| Production  | `https://api.pay.kaialatam.com`     |

Requests time out after 10 s and do not follow redirects.

## 4. Identifiers

| Prefix / format | Meaning                                       |
| --------------- | --------------------------------------------- |
| `mer_…`         | merchant                                      |
| `ch_…`          | charge (`providerChargeId`)                   |
| `KPY-` + 16 hex | charge reference (= the provider's `idTrans`) |
| `evt_…`         | webhook event id (dedupe key)                 |
| `whd_…`         | webhook delivery                              |
| `whsec_…`       | webhook signing secret                        |

`externalReference` is **our quote id**. It is **not unique** on the provider's side, so we never look up
charges by it; we match by `chargeId` and/or `KPY-` reference.

## 5. Response envelope

Success: `{ "ok": true, "data": … }` — Error: `{ "ok": false, "error": { "code", "message", "details" } }`.
Anything else is treated as `INVALID_RESPONSE`.

## 6. Creating a charge — `POST /v1/charges`

| Aspect                                                                                               | Behaviour                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Idempotency-Key`                                                                                    | Required, 8–64 chars. Derived only from the quote id and the attempt: attempt 1 = `oat-q-` + first 40 hex of sha256(`charge:<quoteId>`); attempt n ≥ 2 = same with sha256(`charge:<quoteId>:<n>`). One charge row per quote; a new attempt (new key) only after a definitive rejection. |
| Definitive rejection (4xx, e.g. `VALIDATION_ERROR`, merchant inactive, `409 IDEMPOTENCY_KEY_REUSED`) | Nothing was charged: charge `failed`. Up to 3 attempts per quote: attempts 1–2 keep the order `quoted` so the customer can retry (attempt 2 opens one `payment_review` task for ops visibility); attempt 3 ⇒ order `awaiting_human` + `payment_review` task.                            |
| `409 IDEMPOTENCY_IN_PROGRESS`                                                                        | Retry with backoff and the **same** key (bounded); afterwards the charge stays `creating` and a later call retries with the same key.                                                                                                                                                   |
| Network error / timeout / 5xx / 429                                                                  | Outcome unknown; charge stays `creating`; retry is safe with the same key.                                                                                                                                                                                                              |
| Unreadable `2xx` (`INVALID_RESPONSE`) or `qr_issued` without any QR                                  | The provider created/knows the charge: outcome unknown, **not** a rejection. Charge stays `creating`, no order transition, no task; a warn log names only the failing schema paths. A retry reuses the same key and gets the charge back.                                               |
| `amount`                                                                                             | BOB decimal with exactly 2 decimals, converted exactly from integer minor units (no float arithmetic). Only BOB is supported.                                                                                                                                                           |
| `description`                                                                                        | ≤ 120 chars, non-personal (`Pedido <order id suffix>`).                                                                                                                                                                                                                                 |
| `usoUnico`                                                                                           | `true` (one-time QR).                                                                                                                                                                                                                                                                   |
| `externalReference`                                                                                  | our quote id.                                                                                                                                                                                                                                                                           |
| `metadata`                                                                                           | `{ orderId, quoteId }` only — no PII.                                                                                                                                                                                                                                                   |
| Optional                                                                                             | `tiempoDuracion` (QR minutes, 1–999, from `KAIA_PAY_QR_DURATION_MINUTES`); `nombreComercio` (≤ 20, from `KAIA_PAY_MERCHANT_DISPLAY_NAME`). `fechaVencimiento` is supported by the provider but not sent.                                                                                |
| QR lifetime                                                                                          | Provider default is 15 minutes; we **always use `expiresAt` from the response**, never a computed value.                                                                                                                                                                                |

`201` response fields used: `chargeId`, `reference`, `status`, `amount`, `amountCents`, `currency`,
`expiresAt`, `qr.payload`, `qr.imagePngBase64`, `qr_image_url`, `qr_page_url`. Every QR field may be `null`
(the provider sends `qr.payload: null` when the QR is an image only); an empty or invalid link is read as `null`.
QR data is **passed through exactly** (never built or rewritten).

**Verification:** the returned `amount` (converted to minor units), `amountCents` and `currency` must all
equal the quote. Otherwise the charge becomes `rejected_mismatch`, the QR is never offered, the order goes
to `awaiting_human` and a `payment_review` task is opened.

## 7. Other wrapped endpoints

| Endpoint                                                             | Use                                                                                      |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `GET /v1/payments/status?chargeId=…` or `?reference=…`               | Informational poll (`get_order_status` with `poll_provider=true`). **Never marks paid.** |
| `GET /v1/limits`                                                     | Read before every charge (see §9).                                                       |
| `GET /v1/settlements/latest`                                         | Read-only settlement backup view (`get_settlement_info`).                                |
| `GET /v1/charges`, `GET /v1/charges/{id}`, `GET /v1/charges/{id}/qr` | Ops/finance reads; not exposed as agent tools.                                           |
| `POST /v1/charges/{id}/cancel` (with idempotency key)                | Ops use; not exposed as an agent tool.                                                   |
| `POST /v1/charges/{id}/refresh`                                      | Ops use; like the status poll, **never marks paid**.                                     |

## 8. Charge states

Provider status strings are treated as opaque except `paid` / `paid_late` in a verified `charge.paid`
event. Our own charge record moves through: `creating` → `qr_issued` → `paid` | `expired` | `cancelled` |
`failed` | `rejected_mismatch` (`cancel_requested` is reserved).

## 9. Limits

- The provider documents beta default limits; they are **not hardcoded** here.
- `GET /v1/limits` is read at issue time with a short cache (`PROVIDER_LIMITS_CACHE_SECONDS`, default 30 s).
- The response shape is undocumented: a tolerant parser accepts several plausible field names
  (per-charge maximum; rolling-window remaining, or max − used) and **fails closed** if it cannot
  determine both values. Failure ⇒ no charge.
- Quote amount over the per-charge maximum or the window remaining ⇒ order `awaiting_human` + `cap_review`
  task.
- The merchant must be active; provider rejections are definitive errors (nothing charged; retry-first, escalation
  after the third attempt — see §6). Unreadable limits ⇒ no charge; the customer may retry.
- Every customer-retryable `issue_charge` error carries `error.details` (`retryable`, `attempts_left`,
  `charged: false`, `quote_valid_until`, `quote_valid_until_bo`, `customer_message`, `next_step`): agents say
  `customer_message` word for word and never escalate on their own.

## 10. Webhooks

### Registration (owner/ops only)

There is **no agent tool** for webhook configuration (`webhook:configure` is a forbidden capability).
The owner registers it with the API key:

```bash
pnpm board kaia-pay-webhook-help     # prints the procedure; makes no network call

curl -X PUT "$KAIA_PAY_BASE_URL/v1/webhook" \
  -H "Authorization: Bearer $KAIA_PAY_API_KEY" -H "Content-Type: application/json" \
  -d '{"url":"https://<your-public-host>/webhooks/payments/kaia-pay","events":["charge.paid","charge.failed","charge.expired","charge.cancelled","settlement.confirmed","settlement.rejected","merchant.status_changed"]}'
```

Store the returned `whsec_…` as `KAIA_PAY_WEBHOOK_SECRET` (e.g. `whsec_REPLACE_ME` in examples). The path is
`WEBHOOK_PATH` (default `/webhooks/payments/kaia-pay`).

### Events

Per the provisional contract some event types are delivered by default and others are opt-in, and
`webhook.test` can be triggered to check delivery (TODO-sync-with-kaia-pay: confirm which are default).
Handling:

| Event                                                    | Handling                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `charge.paid` (incl. `status: paid_late` / `late: true`) | The **only** event that can mark paid (see §11)                                       |
| `charge.expired` / `charge.cancelled`                    | Charge and order (if still `charge_issued`) → `expired` / `cancelled`                 |
| `charge.failed`                                          | Charge `failed`; order (if still `charge_issued`) `awaiting_human` + `payment_review` |
| `settlement.confirmed`                                   | Settlement ledger entry + reconciliation (see §12)                                    |
| `settlement.rejected`                                    | `settlement_alert` task                                                               |
| `merchant.status_changed`                                | `merchant_status` task                                                                |
| `webhook.test`                                           | Recorded as a test event                                                              |
| `charge.created`                                         | Ignored (informational)                                                               |
| anything else                                            | Ignored (`unknown_event_type`)                                                        |

`charge.expired` / `charge.failed` / `charge.cancelled` for a charge that is already `paid` are ignored.

`charge.cancelled` and `merchant.status_changed` are opt-in at the provider; the registration template
printed by `pnpm board kaia-pay-webhook-help` subscribes to them.

### Verification

- Headers: `X-PayBo-Signature`, `X-PayBo-Event-Id`, `X-PayBo-Event-Type`; `apiVersion` `2026-11-10`.
- Signature: `t=<unix seconds>,v1=<hex>` where `v1 = HMAC-SHA256(whsec, "{t}.{raw_body}")` over the **raw**
  body bytes.
- Tolerance: 5 minutes (`KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS`, default 300).
- Constant-time comparison; several `v1=` values accepted (provider rotation grace); we also accept our
  own previous secret `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS` during our rotation.
- Event id must match `evt_…`; if the body repeats `id`/`type`, they must equal the headers.
- **Missing secret ⇒ every webhook is rejected** (`401`). This also applies with `PAYMENT_PROVIDER=fake`.
- Processing: verify → insert into `payment_events` (unique `(provider, event_id)` = dedupe) → respond
  `200` immediately → asynchronous worker processes the event. Duplicates answer `200` with
  `duplicate: true`.

### Simulating a payment locally

With `PAYMENT_PROVIDER=fake`, set `KAIA_PAY_WEBHOOK_SECRET` to any local test value (≥ 16 chars), issue a
charge, read its `provider_reference`, amount and currency with `get_order_status`, and post a signed
event. The fake provider's charge ids are `ch_fake<n>`.

```bash
BODY='{"id":"evt_dev_1","type":"charge.paid","apiVersion":"2026-11-10","data":{"chargeId":"ch_fake1","reference":"KPY-<16 hex from get_order_status>","status":"paid","amount":"<decimal>","amountCents":<minor units>,"currency":"BOB","late":false}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$KAIA_PAY_WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -s -X POST "http://localhost:8080/webhooks/payments/kaia-pay" \
  -H "Content-Type: application/json" \
  -H "X-PayBo-Signature: t=$T,v1=$SIG" -H "X-PayBo-Event-Id: evt_dev_1" -H "X-PayBo-Event-Type: charge.paid" \
  --data-binary "$BODY"
```

## 11. Marking an order paid

- Only a verified `charge.paid` event can mark paid, and only when the event's charge (by `chargeId` and/or
  `KPY-` reference, which must agree) is one we issued and `amount`, `amountCents` and `currency` match the
  charge and quote exactly, the event `status` is `paid` or `paid_late`, and the provider did not flag
  `amountMismatch`. Otherwise: `payment_review` task, event `rejected`.
- **Payment after the quote expired** (the quote's `valid_until` has passed, or the order is already
  `expired`; with or without `late: true` / `paid_late`): recorded (ledger + invoice job or `invoice_due`
  task), order `paid` then immediately `awaiting_human` + `payment_review`; never auto-provisioned. A
  `paid_late` event inside the quote's validity is processed as a normal payment (order `paid`; the ledger
  entry keeps `status: paid_late`).
- A payment for an order in any other state (not `charge_issued` or `expired`) is recorded and invoiced,
  and opens a `payment_review` task — except the extra payments below.
- **Duplicate vs extra payment.** The same payment delivered again (same event id → deduplicated at ingest; or the
  same charge without a different provider payment reference `providerPaymentId` / `payerProviderTxId`) is
  idempotent (`already_recorded`, no money). A REAL extra payment — another provider payment of an already-paid
  charge (`second_payment_same_charge`), a payment of another charge of an order already paid
  (`order_already_paid`), or a payment for a cancelled order (`order_cancelled`) — is never dropped and never
  refunded automatically: one ledger entry of kind `extra_payment_received` (`refs.refundDue=true`,
  `refs.extraReason`; counted as received money in the settlement reconciliation, never order revenue, no invoice;
  unique per provider, charge and payment reference, so a redelivery is idempotent), a `refund_request` case
  escalated to the board (task reason `case_refund_request`), and one e-mail to the customer (contact e-mail first;
  never the admin mailbox of a domain that is not active yet): «Hola: recibimos un pago adicional para tu pedido
  {ref}. No tienes que hacer nada: te lo devolvemos dentro de 48 horas. Si tienes dudas, responde a este correo.» A
  person refunds and the board records the reversal (`pnpm board ledger-reverse`).
- Status polls and `refresh` never mark paid. Screenshots are never accepted.

### Ledger on payment

One `payment_received` entry with the **GROSS** amount only — no commission, no net. Reference fields:
`paymentProvider`, `chargeId`, `reference`, `externalReference`, `amount`, `amountCents`, `currency`,
`status` (`paid` | `paid_late`), `paidAt`, `eventId`, `late`, and only when sent by the provider: `rail`,
`providerPaymentId`, `payerProviderTxId`. Payer data arrives masked and is not stored beyond the optional
`payerProviderTxId`. The provider issues no PDF/receipt. The tax invoice: with SIAT invoicing enabled the same
transaction writes an `invoice_jobs` row and the invoice is requested automatically from the invoicing
provider by e-mail
([siat-invoicing.md](siat-invoicing.md)); otherwise an `invoice_due` board task reminds humans to issue it.
`issue_charge` refuses until the buyer's billing identity or the blank-invoice choice ("sin factura" internally,
`invoice_requested=false`) is recorded (`datos_facturacion_faltantes`); such an order requests no invoice.

## 12. Settlement (dispersión)

- Commission and net come **only** from `settlement.confirmed` / `settlement.rejected` events or
  `GET /v1/settlements/latest`.
- The provider syncs settlements at **08:00 and 12:00 America/La_Paz**; check `lastSyncedAt`.
- One `settlement_reported` ledger entry per `dispersionId` with the provider-reported gross, commission,
  net and count (entry amount = net).
- Reconciliation is **batch-level**: `gross − commission = net`, and gross/count vs. verified payments not
  yet settled. Discrepancy ⇒ `settlement_alert`; never auto-corrected.
- The settlement `transactions[]` rows carry no `chargeId` or `KPY-` reference; we do **not** assume any
  `txnCode` join (TODO-sync-with-kaia-pay: verify in sandbox).
- Binding proof of payout = provider settlement + bank statement. Payout can take up to 24 business hours.

## 13. Optional OAuth MCP (not used by the backend)

- Production only: `https://mcp.pay.kaialatam.com/mcp` (authorization server
  `https://auth.pay.kaialatam.com/`). The sandbox has **no** MCP.
- Scopes `kp:read`, `kp:charge`. It cannot write webhooks and does not replace the API key.
- `KAIA_PAY_MCP_URL` exists for documentation/tooling only; the backend always uses REST.

## 14. Boot behaviour

| Setting                           | Behaviour                                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `PAYMENT_PROVIDER=fake` (default) | Dev/test test double; no money moves; a warning is logged; **rejected when `NODE_ENV=production`** |
| `PAYMENT_PROVIDER=kaia-pay`       | Requires `KAIA_PAY_API_KEY`, `KAIA_PAY_BASE_URL` and `KAIA_PAY_WEBHOOK_SECRET`, or boot fails      |

Example (placeholders only):

```bash
PAYMENT_PROVIDER=kaia-pay
KAIA_PAY_BASE_URL=https://sandbox.pay.kaialatam.com
KAIA_PAY_API_KEY=pbk_test_REPLACE_ME
KAIA_PAY_WEBHOOK_SECRET=whsec_REPLACE_ME
```

## 15. Open items (TODO-sync-with-kaia-pay)

- [ ] `GET /v1/limits` response shape (field names, units, window definition).
- [ ] Settlement payload field names and units (`gross`/`commission`/`net` decimals vs. `…Cents`,
      `dispersionId`, `count`, `lastSyncedAt`).
- [ ] Webhook body envelope beyond the headers (`id`, `type`, `apiVersion`, `data` layout).
- [ ] Which events are delivered by default vs. opt-in.
- [ ] Error codes for an inactive or suspended merchant.
- [ ] Additional ledger fields worth recording (rail, provider payment id).
- [ ] Whether any transaction-level join exists between settlement rows and charges (`txnCode`).
- [ ] Provider charge status strings.

## 16. Owner payment alert (optional)

When a customer reaches the payment step, the platform can notify the owner's own endpoint. The alert is sent
each time a **new** payment QR is issued, i.e. when an order moves to `charge_issued` with a QR, from any path
that calls `issue_charge` (web chat, WhatsApp, the "Mi cuenta" portal). The single place is
`ChargeService.createAtProvider`, after the charge (`qr_issued`) and the order transition are committed.

Nothing is sent when an existing QR is reused, when the payment gateway provider reports the (replayed) charge as
already paid (`awaiting_payment_confirmation`), or when the charge fails.

| Variable                         | Meaning                                                                       |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `OT_PAYMENT_ALERT_WEBHOOK_URL`   | https URL of the receiver                                                     |
| `OT_PAYMENT_ALERT_WEBHOOK_TOKEN` | 16–512 printable characters, sent as `Authorization: Bearer <token>` (secret) |

Both set: on. Both unset (or empty): off, with no network call and no extra reads. Only one set: off, with one
warning at boot (boot does not fail).

Delivery is fire-and-forget: one `POST` (`content-type: application/json`), 3 s timeout, no retries, never awaited
by the charge, so a slow or failing receiver never changes or delays the QR. Outcomes are logged with the order
and charge ids and the HTTP status or error name only, never the URL, the token, the body or customer data.

Body (fields are `null` when unknown):

```json
{
  "event": "charge_issued",
  "occurred_at": "2026-01-01T12:00:00.000Z",
  "order_id": "…",
  "charge_id": "…",
  "quote_id": "…",
  "channel": "whatsapp | web_chat | web_voice | email | phone | other | portal",
  "customer": { "name": "…", "email": "…", "phone": "…" },
  "billing": {
    "invoice_requested": true,
    "legal_name": "…",
    "document_type": "NIT | CI | CEX | PAS | OD",
    "document_number": "…",
    "complement": null
  },
  "domain": "example.com",
  "product": { "product_type": "workspace", "sku": "…", "plan": "…", "operation": "new | renewal" },
  "users": 2,
  "term_months": 12,
  "amount": 100.5,
  "amount_minor": 10050,
  "amount_display": "Bs 100.50",
  "currency": "BOB",
  "qr_expires_at": "2026-01-01T12:15:00.000Z",
  "portal_url": "https://<portal origin>/cuenta/cotizacion/<quote id>",
  "test": false
}
```

- `channel`: `portal` when the customer generated the QR in "Mi cuenta"; otherwise the lead's channel.
- `customer.email` / `phone`: the order contact confirmed before the QR, else the lead's handle on its channel.
- `portal_url`: only with the customer portal enabled (`ACCOUNT_PORTAL_ENABLED`).
- `test`: `true` with `PAYMENT_PROVIDER=fake`, a `pbk_test_` key or a `sandbox.` base URL.

The body carries customer personal data by design: the receiver must be an endpoint the owner controls, must check
the bearer token, and must not forward or log it beyond what the owner needs.
