# reseller provider balance gate

reseller provider ("RC") is the wholesaler of the `workspace` product. Licences are bought from a prepaid RC
balance. This feature buys automatically only when the balance covers the order and the order is inside the
USD caps; everything else goes to humans. It never moves money: no top-ups, no refunds through any API —
a refund is a board task, decided and executed by people outside the system.

**Inert by default.** With `OT_RC_ENABLED=false` (default) nothing here runs: no RC call, no rows in the
`rc_*` tables, no new fields in tool results, the release endpoint answers 404. Provisioning goes through the
configured `WorkspaceWholesaler` as before.

## 1. Flow

```text
create_quote (workspace)
  │ cost = cost table (or quote USD equivalent) → required = cost × (1 + margin)
  │ caps: required > OT_RC_MAX_ORDER_USD, or today's total + required > OT_RC_MAX_DAY_USD ──► awaiting_human (cap_review)
  │ available = live RC balance − active reservations            [balance-state row locked]
  ├─ required ≤ available ─► fulfillment_mode=reserved, reservation (expires with the quote, then the QR)
  └─ otherwise / balance unreadable ─► fulfillment_mode=pending_balance + activation_notice
                                       (agent reads it; accept_activation_notice before issue_charge)
issue_charge ── pending_balance without accepted notice ─► balance_notice_not_accepted (no QR)
verified charge.paid (PaymentEventService)
  │ invoice hook InvoiceEnqueuer.enqueueInvoice(orderId) — both paths, once, after commit
  ├─ reserved: reservation pinned; after data confirmation:
  │     live balance − other reservations ≥ required ? ─► provisioning: rc_order_attempt row, RC add order
  │                                                         ├─ ok ─► active, reservation consumed, rc_debit
  │                                                         └─ fail ─► failed (+ board task), reservation released
  │                                                  : no ─► awaiting_balance (alerts)
  └─ pending_balance ─► awaiting_balance at once (finance e-mail + rc.order.awaiting_balance webhook)
awaiting_balance
  ├─ finance release (POST /admin/rc/release-pending, pnpm rc:release): real balance, FIFO by paid_at,
  │     activate while it fits and the caps allow ─► customer e-mail "licencia activa" ─► rc.release.completed
  ├─ SLA (paid_at + 2 business hours) passed ─► once: finance alert + rc.order.sla_breached,
  │     customer delay notice offering a refund, board task refund_option
  └─ board cancel (pnpm board cancel-order) — refund handled manually
```

New order state `awaiting_balance`: `paid | data_confirmed → awaiting_balance → provisioning | awaiting_human |
cancelled`. It counts as paid (`PAID_OR_LATER`, `isOrderPaid`); customer label "pagado, en espera de
activación". Provisioning data can still be confirmed while waiting.

## 2. Decisions taken where the brief left a choice

- **Cost table unit**: `OT_RC_COST_TABLE_JSON` is SKU → USD minor units **per seat per month**; cost =
  entry × seats × months. A SKU without an entry falls back to the quote's USD equivalent (list total when
  the list price is in USD, else the charged amount converted back at the price-table FX rate without
  buffer), recorded as `cost_source=fallback_quote`. If neither exists the quote is held (`rc_cost_unknown`).
- **Margin**: `required = ceil(cost × (1 + OT_RC_BALANCE_MARGIN_PCT/100))` to the cent. Caps compare
  `required`, not cost.
- **Balance unreadable at quote time → pending_balance** (logged `rc_balance_unavailable`): the customer is
  told the delayed ETA instead of being refused; nothing is bought until a later real read covers it. At
  activation time an unreadable balance also means `awaiting_balance`. The release run with an unreadable
  balance activates nothing (HTTP 503).
- **Daily cap** (`OT_RC_MAX_DAY_USD`, America/La_Paz day): sum of `required` of the gate rows created that day
  that still count — reservations (active or consumed), pending-balance sales and awaiting orders. A gate
  stops counting when its unpaid reservation expires, its activation fails, or its unpaid pending order
  expires/is cancelled. The release run additionally keeps the RC debits recorded today plus the run itself
  under the same cap (spend brake).
- **Over-cap holds** (`rc_order_usd_cap_exceeded`, `rc_day_usd_cap_exceeded`, `rc_cost_unknown`) are not
  releasable by `pnpm board release-order`: humans handle them (buy at RC by hand, or cancel).
- **Reservation lifetime**: quote validity, then the QR expiry once the charge is issued; pinned (no expiry)
  once paid; consumed on RC success, released on failure or when the order goes to `awaiting_balance`.
  Expired reservations are swept on every quote/claim/release and every 5 minutes.
- **Pending orders go to `awaiting_balance` at payment**, even before data confirmation (finance needs the
  alert and the SLA starts at payment). The release skips orders whose data is not confirmed
  (`blocked: data_not_confirmed`) without stopping the queue; it stops (strict FIFO) at the first order that
  does not fit the balance or the day budget.
- **Release CLI requires the board credential**; `rc:sla-check` and `rc:reconcile` only need DB access.
- **Customer e-mail on file**: the customer's account e-mail contacts (verified first, e.g. the admin e-mail
  confirmed in writing), else the confirmed admin e-mail, else the lead's e-mail handle.
- **"Mi cuenta" renewals**: the quote page shows the exact notice above the acceptance checkbox ("… y el plazo
  de activación"); submitting it records the notice acceptance (audit event `activation_notice_accepted`).
- **SLA refund task**: new board-task kind `refund_option` (reason `rc_activation_sla_breached`).

## 3. Customer notice (es-BO, exact)

Inside business hours:

> Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las
> 16:00). Tu factura te llega hoy. ¿Querés continuar?

Outside business hours "dentro de las 2 horas hábiles siguientes al pago" becomes "el próximo día hábil antes
de las 10:00". `create_quote` returns `fulfillment_mode` and `activation_notice`; the agent reads the notice
word for word, asks, and only after an explicit yes calls `accept_activation_notice { order_id, quote_id,
accepted: true }` (timestamp stored). `issue_charge` refuses with `balance_notice_not_accepted` until then.

Business calendar (`src/domain/business-calendar.ts`, separate from the voice `BUSINESS_HOURS`): Monday–Friday
`OT_BUSINESS_HOURS_WEEKDAY` (default 08:00–18:00), Saturday `OT_BUSINESS_HOURS_SATURDAY` (default 08:00–16:00,
or `closed`), Sunday closed, America/La_Paz. `addBusinessHours(Sat 15:30, 2) = Mon 09:30`.

## 4. Endpoints, tools and CLIs

| Surface                                                  | Who                              | What                                                                     |
| -------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------ |
| `POST /admin/rc/release-pending`                         | finance agent (Bearer)           | release run; body optional `{ "dry_run": boolean, "max_orders": 1–200 }` |
| `pnpm rc:release [--dry-run] [--max-orders N]`           | board (BOARD_TOKEN)              | same service                                                             |
| `pnpm rc:sla-check`                                      | scheduler / ops                  | sweep + SLA check (also every 5 min in the server)                       |
| `pnpm rc:reconcile`, MCP `get_wholesaler_reconciliation` | ops; `finance_supervisor`, `ceo` | live balance vs reservations, awaiting totals, RC ledger totals          |
| MCP `accept_activation_notice`                           | `sales`, `web_attention`         | records the customer's acceptance of the pending-balance notice          |

The endpoint exists only with `OT_RC_ENABLED=true` **and** `OT_FINANCE_RELEASE_TOKEN` set (else 404). Token:
≥ 32 chars, compared in constant time (sha256 of both sides); 401 on a missing/wrong token; per-IP rate limit
before authentication (`OT_FINANCE_RELEASE_RATE_PER_MINUTE`, default 6); body ≤ 1 KiB, strict schema.

Response (refs are order ids; no customer data):

```json
{
  "status": "ok",
  "dry_run": false,
  "activated": [{ "ref": "ord_…", "required_usd": "2.10", "rc_order_id": "12345" }],
  "failed": [],
  "held": [],
  "remaining": [{ "ref": "ord_…", "required_usd": "2.10" }],
  "balance_usd": "0.50",
  "available_usd": "0.50",
  "shortfall_usd": "1.60",
  "sla": { "notified": [] }
}
```

`status: "rc_unavailable"` (HTTP 503) when the balance cannot be read. `remaining[].blocked` is
`data_not_confirmed` or `day_cap` when something other than the balance stops an order; `held` lists orders
moved to humans (over the per-order cap, or an RC attempt already recorded).

## 5. Finance webhook

`POST OT_GROKBOT_FINANCE_WEBHOOK_URL`, JSON, timeout 5 s, at most one retry (network error, 5xx, 429), never on
the money path (sent detached after commit). Skipped (info log) when URL/secret are unset. Outcome logged by
delivery id only.

Headers: `X-OT-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<rawBody>")>`, `X-OT-Event:
<event>`, `X-OT-Delivery: <uuid>` (= `delivery_id`).

```json
{
  "event": "rc.order.awaiting_balance | rc.order.sla_breached | rc.balance.low | rc.release.completed | rc.proxy.missing",
  "delivery_id": "uuid",
  "occurred_at": "2026-03-10T12:00:00.000Z",
  "order": {
    "ref": "ord_…",
    "sku": "ws-starter",
    "quantity": 2,
    "term_months": 12,
    "required_usd": "25.20",
    "cost_source": "cost_table | fallback_quote",
    "paid_at": "ISO UTC | null",
    "sla_due_at": "ISO UTC | null"
  },
  "balance": {
    "rc_balance_usd": "decimal | null (unreadable)",
    "reserved_usd": "decimal",
    "available_usd": "decimal | null",
    "shortfall_usd": "decimal | null",
    "low_threshold_usd": "decimal"
  },
  "billing_name": "EMPRESA FICTICIA S.R.L. | null"
}
```

`order` is `null` for `rc.balance.low`, `rc.release.completed` and `rc.proxy.missing`. Amounts are decimal strings in USD.
`billing_name` (razón social) is the only customer datum; never NIT, e-mail, phone or domain.

Verification (receiver, Node):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verify(secret, header, rawBody, nowSeconds = Math.floor(Date.now() / 1000)) {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m || Math.abs(nowSeconds - Number(m[1])) > 300) return false; // reject stale/replayed deliveries
  const expected = createHmac('sha256', secret).update(`${m[1]}.${rawBody}`, 'utf8').digest();
  const got = Buffer.from(m[2], 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}
// Use the raw request body (bytes as received), not re-serialized JSON. Deduplicate by X-OT-Delivery.
```

## 6. Alerts

- **awaiting_balance** (every entry): e-mail to `OT_FINANCE_ALERT_EMAIL` through the existing Resend notices
  sender (`NOTICES_EMAIL_FROM`): order ref, SKU, quantity, term, required USD (incl. margin, cost source),
  RC balance, reserved, available, shortfall, razón social, paid at, SLA. Plus the webhook. Unset address →
  warn log, skipped.
- **Low balance**: when the available balance (balance − reservations) read after a quote, activation or
  release is below `OT_RC_LOW_BALANCE_USD` — default 2 × the 12-month cost of one `ws-standard` seat from the
  cost table, else USD 100. At most once per 12 h, persisted (`rc_alert_state`, atomic claim).
- **SLA breached**: once per order (`sla_breached_at` set atomically): finance e-mail + webhook, customer
  delay e-mail offering a refund, board task `refund_option`.
- **Release completed**: webhook only.
- **Proxy missing** (production, §9a): finance e-mail + `rc.proxy.missing` webhook + `escalation` board task, at
  most once per 12 h.
- Customer: "Tu licencia ya está activa" e-mail after a release. WhatsApp: `LicenseActiveWhatsAppHook` is a
  no-op (`TODO(whatsapp-license-active-template)`): outside the 24 h window it needs an approved Meta template.

## 7. Invoicing hook

`InvoiceEnqueuer.enqueueInvoice(orderId)` (src/ports/reseller-provider.ts) is called by `PaymentEventService`
after the payment transaction committed, once per order that became `paid` (held for review included), in
both the reserved and the pending-balance path — at payment confirmation, not at activation. Errors are
logged and never affect the payment. The default adapter is `NoopInvoiceEnqueuer`; the invoicing branch
provides the real one and wires it in `src/app.ts` (`ctx.invoices`). The existing `invoice_due` board task
(written inside the payment transaction) is unchanged and coexists: until the real enqueuer exists it is the
operative path; afterwards the invoicing integration resolves it (e.g. `pnpm board record-invoice`). The
enqueuer must only enqueue (fast, idempotent by order id).

## 8. Data (migration `008_rc_balance.sql`, additive)

- `orders.state` check widened with `awaiting_balance`.
- `rc_balance_state` — one row, locked `FOR UPDATE` by every reservation/claim/release (cross-replica
  serialization; the in-memory adapter serializes in-process).
- `rc_order_gates` — per order: mode, cost, required, cost source, ETA, notice acceptance, paid/SLA/
  activation times, `released_at` (day-cap accounting).
- `rc_reservations` — one per order: amount, `active | consumed | released | expired`, `expires_at` (null =
  pinned).
- `rc_alert_state` — last throttled alert per kind (`balance_low`, `proxy_missing`).
- `rc_ledger` — append-only (UPDATE/DELETE/TRUNCATE rejected by trigger): `reservation`,
  `reservation_release`, `rc_order_attempt` (unique per order, written before calling RC), `rc_debit` (unique
  per order; RC-reported amount, else the estimated cost — see `detail`), `rc_debit_failed`,
  `balance_snapshot`, `manual_adjustment` (reserved for future board corrections).

Numbering: `007` is reserved by another unmerged branch. The runner (`migrate()`) already applies every file
not recorded yet, in name order, so the gap is harmless and a later `007_*` is still applied; only the unit
test that required contiguous numbers was relaxed (numbers start at 001, unique, increasing). 008 does not
depend on 007.

## 9. Configuration

| Variable                                                  | Default                      | Notes                                                               |
| --------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------- |
| `OT_RC_ENABLED`                                           | `false`                      | master switch                                                       |
| `OT_RC_API_BASE_URL`                                      | `https://httpapi.com`        | https                                                               |
| `OT_RC_PROXY_URL`                                         | —                            | secret; forward proxy with the fixed IP, required in production §9a |
| `OT_RC_AUTH_USERID`, `OT_RC_API_KEY`                      | —                            | secrets manager; required in production when enabled                |
| `OT_RC_REGION`                                            | `gbl`                        | path segment of `/api/gapps/{region}/add.json`                      |
| `OT_RC_CUSTOMER_ID`                                       | —                            | RC customer the orders are placed under; required in production     |
| `OT_RC_PLAN_MAP_JSON`                                     | —                            | `{"ws-starter":"<plan id>"}`; required in production                |
| `OT_RC_COST_TABLE_JSON`                                   | `{}`                         | USD minor per seat-month; deployment config, never committed        |
| `OT_RC_BALANCE_MARGIN_PCT`                                | `10`                          |                                                                     |
| `OT_RC_MAX_ORDER_USD`, `OT_RC_MAX_DAY_USD`                | `150`, `250`                 | USD                                                                 |
| `OT_RC_LOW_BALANCE_USD`                                   | derived                      | see §6                                                              |
| `OT_BUSINESS_HOURS_WEEKDAY`, `OT_BUSINESS_HOURS_SATURDAY` | `08:00-18:00`, `08:00-16:00` | `closed` allowed for Saturday                                       |
| `OT_FINANCE_ALERT_EMAIL`                                  | —                            | e.g. `finanzas@example.com`; unset → e-mails skipped                |
| `OT_GROKBOT_FINANCE_WEBHOOK_URL`, `…_SECRET`              | —                            | set together; secret ≥ 32 chars                                     |
| `OT_FINANCE_RELEASE_TOKEN`                                | —                            | ≥ 32 chars; unset → endpoint 404                                    |
| `OT_FINANCE_RELEASE_RATE_PER_MINUTE`                      | `6`                          | per client IP                                                       |

With `OT_RC_ENABLED=true` and no credentials outside production, the in-memory fake client (balance 0) is
used with a warning, so every order is pending_balance and nothing is bought.

## 9a. Fixed egress IP: forward proxy (`OT_RC_PROXY_URL`)

RC accepts API calls only from allow-listed IPs, so RC traffic leaves through an HTTP(S) forward proxy with a
fixed IP: `OT_RC_PROXY_URL=http://user:pass@host:3128` (secret).

- **Only the RC adapter uses it.** `HttpResellerProviderClient` builds its own undici `ProxyAgent` and passes it as
  the `dispatcher` of its own requests (undici's `fetch`, pinned `undici ~7.30.5`). Nothing sets
  `setGlobalDispatcher`, `HTTP_PROXY` or `HTTPS_PROXY`: Kaia Pay, Resend, PostHog, ElevenLabs, Google, the
  embeddings provider and the finance webhook keep going direct (tested, including a source scan that only
  `src/adapters/reseller-provider/http-client.ts` references undici/dispatchers).
- HTTPS targets are tunnelled (CONNECT), so the proxy sees only `host:443`, not the URL that carries the RC
  credentials. The proxy credentials are taken out of the URI and sent as a Basic `Proxy-Authorization` token.
- **Secret handling**: validated as an `http(s)://[user:password@]host:port` URL at boot (errors name the
  variable, never the value); redacted by key (`proxy`) and by the URL-credentials pattern; never logged — on a
  proxy/network failure only the error name is logged and the error is `reseller provider unavailable: network`.
- **Missing in production** (`NODE_ENV=production`, `OT_RC_ENABLED=true`, HTTP adapter): the app still boots
  (the rest of the platform keeps running; boot logs `rc_proxy_not_configured`), but the adapter never makes a
  direct call. Balance reads fail with `rc_proxy_not_configured` → quotes become `pending_balance`, paid orders
  wait in `awaiting_balance`, the release run answers 503; an order call would return
  `{ ok: false, reason: 'rc_proxy_not_configured' }` (nothing sent). Each refusal raises the
  `rc.proxy.missing` alert: finance e-mail + webhook (`order: null`) + an `escalation` board task, at most
  once per 12 h (persisted claim `proxy_missing`, like the low-balance alert). Refusing to boot was rejected:
  it would take down sales, payments and support for a wholesaler-only misconfiguration.
- **Outside production** (or with the fake client) calls may go direct; with `OT_RC_PROXY_URL` set they use
  the proxy there too.

## 10. reseller provider API (to verify before enabling)

- `GET {base}/api/billing/reseller-balance.json?auth-userid=…&api-key=…` → parsed as `availablebalance`, else
  `sellingcurrencybalance − lockedbalance`; a selling currency other than USD fails closed. Decimals floored to
  the cent. The credentials travel in the query string (as documented by RC): this URL is never logged, and the
  forward proxy (§9a) only sees the CONNECT target.
- `POST {base}/api/gapps/{region}/add.json` (form body: `auth-userid`, `api-key`, `domain-name`, `months`,
  `no-of-accounts`, `customer-id`, `plan-id`, `invoice-option=NoInvoice`) → `entityid` (or `orderid`) as the RC
  order id; `sellingamount` (absolute value) as the reported debit when present; `status: ERROR` /
  `actionstatus: Failed` → `rc_rejected`. No answer, 5xx or an unparseable body → `rc_unavailable`: the order
  may exist at RC, so the order fails to a board task and humans check RC before anything else.
- **First run**: from the allow-listed IP, with a test reseller account, call both endpoints once and confirm
  field names, number formats, the selling currency, that POST form parameters are accepted, and what
  `sellingamount` means (sign, currency). Adjust `parseRcBalance` / `parseRcAddOrder` if needed before setting
  `OT_RC_ENABLED=true` in production.

## 11. Failure modes

| Failure                                 | Behaviour                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------ |
| RC balance unreadable (quote)           | pending_balance + notice; logged `rc_balance_unavailable`                                  |
| RC balance unreadable (activation)      | awaiting_balance + alerts                                                                  |
| RC balance unreadable (release)         | nothing activated, HTTP 503 / `status: rc_unavailable`                                     |
| RC refuses / times out on the order     | `failed` + `provisioning_failure` task, reservation released, `rc_debit_failed`            |
| Second webhook / advance / release      | guarded transitions + unique `rc_order_attempt`: never a second RC order                   |
| Attempt row exists, order back in queue | held (`rc_order_already_attempted`), never re-bought automatically                         |
| Concurrent quotes / releases            | serialized on the balance-state row (`FOR UPDATE`), orders locked `FOR UPDATE SKIP LOCKED` |
| Webhook endpoint down                   | one retry, then logged; money path unaffected                                              |
| Finance e-mail unset / Resend down      | warn log; the order still waits; the SLA check still runs                                  |
| Alert storms                            | low balance ≤ 1 per 12 h; SLA once per order; awaiting alert once per entry                |
| Proxy unset in production               | no direct call; `rc_proxy_not_configured`; pending/awaiting; alert ≤ 1 per 12 h            |
| Proxy down / wrong credentials          | `rc_unavailable` (network): same fail-closed paths; nothing about the proxy is logged      |

## 12. Open gaps and assumptions

- RC response formats are unverified (see §10). Admin/customer account setup at RC, the IP allow-list and
  running the forward proxy itself are out of scope; the proxy must not log request lines or bodies.
- One RC customer id for every order (`OT_RC_CUSTOMER_ID`); per-customer RC accounts are not modelled.
- Public holidays are not in the business calendar.
- No automatic retry of failed RC orders; no reconciliation against RC invoices/transactions beyond the ledger
  totals (the RC statement remains the source of truth).
- The notice text says "sábados hasta las 16:00" verbatim even if `OT_BUSINESS_HOURS_SATURDAY` changes.
- WhatsApp licence-active notice needs an approved Meta template (hook is a no-op).
- The real `InvoiceEnqueuer` comes from the invoicing branch.
- `manual_adjustment` ledger rows have no board command yet.
