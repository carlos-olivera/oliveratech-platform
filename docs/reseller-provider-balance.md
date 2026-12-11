# Reseller provider balance gate

[English](reseller-provider-balance.md) · [Español](reseller-provider-balance.es.md)

The reseller provider is the wholesaler of the `workspace` product. Licences are bought from a prepaid balance held
at the provider. This feature buys automatically only when the balance covers the order and the order is inside the
caps; everything else goes to humans. It never moves money: no top-ups, no refunds through any API —
a refund is a board task, decided and executed by people outside the system.

**Inert by default.** With `OT_RC_ENABLED=false` (default) nothing here runs: no call to the provider, no rows in the
`rc_*` tables, no new fields in tool results, the release endpoint answers 404. Provisioning goes through the
configured `WorkspaceWholesaler` as before.

## 0. Currency model (read first)

- **Account currency = the currency the wallet is actually held in** (`OT_RC_ACCOUNT_CURRENCY`, default `BOB`;
  check the provider's operator panel). Every provider-side amount — balance, reservations, ledger, cost,
  `required`, the converted caps, the low-balance threshold, webhook/e-mail amounts, release and reconciliation
  responses — is an integer number of minor units (cents/centavos) of it. `rc_order_gates` and `rc_ledger` record
  the currency per row, as it was at the time (never restated); a reservation has its gate's currency.
- **The balance label may be wrong.** The read-only balance call answers `sellingcurrencysymbol` plus
  `sellingcurrencybalance` / `sellingcurrencylockedbalance`. The symbol is a label, not necessarily the wallet's
  real currency: a wallet held in USD (as the operator panel shows) can be labelled `"BOB"`. The label is
  accepted when it equals `OT_RC_REPORTED_CURRENCY_LABEL` (default: `OT_RC_ACCOUNT_CURRENCY`); the amounts are
  then read **as the account currency**, never converted. When the two differ, one `info` line is logged at boot
  (both codes, no figures). The add-order answer carries no currency: its `sellingamount` is read in the account
  currency.
- **The provider's internal rate.** The provider prices the wallet at its own rates, which differ from the
  official BCB rate. So the cost table is taken directly from the provider's `reseller-price.json` in the account
  currency (minor units per seat-month), never converted by us.
- **Caps are business policy in USD** (`OT_RC_MAX_ORDER_USD` / `_DAY_USD`, or the DB row of §13). With a non-USD
  account they are converted at each check with the **stored USD/<account> FX rate** (BCB official rate, §13):
  `cap_minor = floor(cap_usd_minor × rate_micros / 10^6)`, exact integer math (rate as a 6-decimal fixed-point
  integer). Example: `<order-cap-usd>` × `<rate>` → `<order-cap-bob>` per order. With a USD account the rate is 1
  and the FX endpoints answer 404.
- **Fail closed:** a balance labelled anything other than `OT_RC_REPORTED_CURRENCY_LABEL` is never compared — it
  is treated as unreadable (`rc_currency_mismatch`, logged) → pending_balance / awaiting_balance. A gate created
  in another currency is held for humans (`rc_currency_mismatch`). Sums (reservations, the day cap, awaiting
  totals, debits) only add rows of the current account currency.
- **Fallback cost with a USD account.** For a SKU missing from the cost table the cost is the quote amount in
  USD: the USD list total, else the BOB charged amount converted back at the quote's own FX, else — a BOB quote
  without FX — at the stored `USD/BOB` rate (the §13 row kept from when the account currency was BOB), else
  `OT_RC_FX_USD_BOB_FALLBACK` if set: `ceil(bob_minor × 10^6 / rate_micros)`, rounded UP (never understated).
  With no rate the quote is held (`rc_cost_unknown`). While the account is USD the §13 FX endpoints answer 404,
  so that stored row no longer changes: keep every SKU you sell in the cost table and the fallback stays unused.

### Recommended settings for a wallet held in USD but labelled BOB

Fictitious example figures only (set the real ones in the deployment configuration):

```dotenv
OT_RC_ACCOUNT_CURRENCY=USD              # what the operator panel shows
OT_RC_REPORTED_CURRENCY_LABEL=BOB       # what the balance API writes in sellingcurrencysymbol
# USD cents per seat-month; a number, or {"new":n,"renewal":n} optionally with "monthly":n (1-month tenure)
OT_RC_COST_TABLE_JSON={"ws-starter":100,"ws-standard":{"new":200,"renewal":190}}
OT_RC_LOW_BALANCE=48.00                 # USD (here 2 × 12 months of one ws-standard seat)
OT_RC_MAX_ORDER_USD=100                 # caps stay in USD; rate 1
OT_RC_MAX_DAY_USD=400
OT_RC_FX_USD_BOB_FALLBACK=10.00         # optional: only converts BOB quotes for SKUs missing from the cost table
```

Switch while nothing is in flight: `pnpm rc:reconcile` shows no active reservations and no `awaiting_balance`
orders. Rows created in BOB stay BOB: they are left out of the USD sums, and a BOB gate that reaches activation
is held for humans (`rc_currency_mismatch`).

## 1. Flow

After a new Workspace order is placed, the admin account is created at the reseller provider by code when
`OT_RC_ADMIN_SETUP_ENABLED=true`: see [workspace-admin-setup.md](workspace-admin-setup.md).

```text
create_quote (workspace)
  │ cost = cost table (BOB) or the quote amount in BOB → required = cost × (1 + margin)
  │ caps (USD × stored FX → BOB): required > order cap, or today's total + required > day cap ──► awaiting_human (cap_review)
  │ available = live provider balance − active reservations      [balance-state row locked]
  ├─ required ≤ available ─► fulfillment_mode=reserved, reservation (expires with the quote, then the QR)
  └─ otherwise / balance unreadable ─► fulfillment_mode=pending_balance + activation_notice
                                       (agent reads it; accept_activation_notice before issue_charge)
issue_charge ── pending_balance without accepted notice ─► balance_notice_not_accepted (no QR)
verified charge.paid (PaymentEventService)
  │ tax invoice enqueued IN the payment transaction (enqueueInvoiceInTx) — both paths, once per charge
  ├─ renewal ─► awaiting_human (renewal_requires_manual) + account_review task; reservation released, gate
  │             stops counting; nothing is bought — a person renews at the provider panel (§2 "Renewals")
  ├─ reserved: reservation pinned; after data confirmation:
  │     live balance − other reservations ≥ required ? ─► provisioning: rc_order_attempt row, provider add order
  │                                                         ├─ ok ─► active, reservation consumed, rc_debit,
  │                                                         │        customer "licencia activa" (e-mail + WhatsApp)
  │                                                         └─ fail ─► failed (+ board task), reservation released
  │                                                  : no ─► awaiting_balance (alerts)
  └─ pending_balance ─► awaiting_balance at once (finance e-mail + rc.order.awaiting_balance webhook)
awaiting_balance
  ├─ finance release (POST /admin/rc/release-pending, pnpm rc:release): real balance, FIFO by paid_at,
  │     activate while it fits and the caps allow ─► customer "licencia activa" (same notice) ─► rc.release.completed
  ├─ SLA (paid_at + 2 business hours) passed ─► once: finance alert + rc.order.sla_breached,
  │     customer delay notice offering a refund, board task refund_option
  └─ board cancel (pnpm board cancel-order) — refund handled manually
```

New order state `awaiting_balance`: `paid | data_confirmed → awaiting_balance → provisioning | awaiting_human |
cancelled`. It counts as paid (`PAID_OR_LATER`, `isOrderPaid`); customer label "pagado, en espera de
activación". Provisioning data can still be confirmed while waiting.

## 2. Decisions taken where the brief left a choice

- **Cost table unit**: `OT_RC_COST_TABLE_JSON` is SKU → account-currency minor units (BOB centavos or USD cents) **per seat per
  month**, either one number (both operations) or `{ "new": n, "renewal": n }` (the order's `operation` picks
  one); cost = entry × seats × months. The object form may add `"monthly": n` — the cost per seat of a
  **1-month tenure** (monthly workspace plan): a 1-month order costs `monthly × seats`; without `monthly` it
  falls back to the quote amount (`fallback_quote`, conservative) — never the annual per-month figure, which
  understates a 1-month tenure. Keys may include SKUs the plugin does not sell yet (`ws-plus`,
  `ws-enterprise`): harmless. A SKU without an entry falls back to the quote amount in the account currency
  (the charged amount when charged in it; a USD amount × the stored rate, rounded up; with a USD account a BOB
  amount ÷ the stored USD/BOB rate, rounded up — §0), recorded as
  `cost_source=fallback_quote`. If neither exists the quote is held (`rc_cost_unknown`). Real costs live only in
  the deployment configuration (owner's file), never in the repository.
- **Margin**: `required = ceil(cost × (1 + OT_RC_BALANCE_MARGIN_PCT/100))` to the centavo. Caps compare
  `required`, not cost.
- **Term**: `workspace` is sold for **12 months** (`termsMonths: [12]`; any other term → `term_not_supported`
  at `create_quote`). With `WORKSPACE_MONTHLY_ENABLED=true` the 1-month term is added (`[12, 1]`, stage 1 of the
  monthly plan, [products.md](products.md)): it is priced only by explicit `termMonths: 1` price entries (never
  the annual per-month price) and costed with the cost table's `monthly` figure (else `fallback_quote`).
- **Renewals**: never bought by code (annual and monthly alike). The add-order call must never renew and the
  provider's renew call is not integrated: a paid renewal goes to `awaiting_human` (`renewal_requires_manual`,
  one `account_review` task) in the payment transaction, its reservation is released (ledger
  `reservation_release`, detail `held:renewal_requires_manual`) and its gate stops counting toward the daily
  cap. `advance` and the release run hold renewals paid earlier the same way (release result `held`), and the
  adapter refuses `operation=renewal` without calling the provider. A person renews at the provider panel, then
  runs `pnpm board subscription-apply-order <orderId>` ([automatic-sale.md §1](automatic-sale.md)).
- **Balance unreadable at quote time → pending_balance** (logged `rc_balance_unavailable`): the customer is
  told the delayed ETA instead of being refused; nothing is bought until a later real read covers it. At
  activation time an unreadable balance also means `awaiting_balance`. The release run with an unreadable
  balance activates nothing (HTTP 503).
- **Daily cap** (USD day cap × FX, America/La_Paz day): sum of `required` of the gate rows created that day
  that still count — reservations (active or consumed), pending-balance sales and awaiting orders. A gate
  stops counting when its unpaid reservation expires, its activation fails, or its unpaid pending order
  expires/is cancelled. The release run additionally keeps the provider debits recorded today plus the run itself
  under the same cap (spend brake).
- **Over-cap holds** (`rc_order_usd_cap_exceeded`, `rc_day_usd_cap_exceeded`, `rc_cost_unknown`) are not
  releasable by `pnpm board release-order`: humans handle them (buy at the provider by hand, or cancel).
- **Reservation lifetime**: quote validity, then the QR expiry once the charge is issued; pinned (no expiry)
  once paid; consumed when the provider order succeeds, released on failure or when the order goes to `awaiting_balance`.
  Expired reservations are swept on every quote/claim/release and every 5 minutes.
- **Pending orders go to `awaiting_balance` at payment**, even before data confirmation (finance needs the
  alert and the SLA starts at payment). The release skips orders whose data is not confirmed
  (`blocked: data_not_confirmed`) without stopping the queue; it stops (strict FIFO) at the first order that
  does not fit the balance or the day budget.
- **Release CLI requires the board credential**; `rc:sla-check` and `rc:reconcile` need no board credential, only the deployment environment (Postgres, `OT_RC_ENABLED=true`).
- **Customer e-mail on file**: the purchase contact e-mail (`set_contact_details`, before the QR), else the
  customer's account e-mail contacts (verified first), else the lead's e-mail handle; an address on the order's new
  domain (e.g. the confirmed admin e-mail) only as a last resort.
- **"Mi cuenta" renewals**: the quote page shows the exact notice above the acceptance checkbox ("… y el plazo
  de activación"); submitting it records the notice acceptance (audit event `activation_notice_accepted`).
- **SLA refund task**: new board-task kind `refund_option` (reason `rc_activation_sla_breached`).

## 3. Customer notice (es-BO, exact)

Inside business hours, when an invoice will be issued (the order's billing identity has NIT/CI and razón
social):

> Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las
> 16:00). Tu factura está siendo emitida, te llega por correo apenas la emita nuestro proveedor. ¿Querés
> continuar?

"Sin factura" orders (NIT and razón social left blank: no invoice is issued) drop the invoice sentence:

> Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las
> 16:00). ¿Deseas continuar?

Outside business hours "dentro de las 2 horas hábiles siguientes al pago" becomes "el próximo día hábil antes
de las 10:00" (both variants). The invoice sentence follows the same rule as invoicing at payment
(`isSinFactura` in `src/domain/invoicing.ts`, applied by `src/application/invoice-enqueue.ts`): only the explicit "sin factura" choice drops it; an
order with no billing identity recorded still owes its invoice, so the sentence stays
(`INVOICE_REQUIRE_BILLING_IDENTITY=false`).

Order of steps: billing identity, then the notice, then the QR. `create_quote` returns `fulfillment_mode` and
`activation_notice`; while the billing identity is required (`INVOICE_REQUIRE_BILLING_IDENTITY=true`) and not
recorded yet, `activation_notice` is `null` and `accept_activation_notice` refuses with
`datos_facturacion_faltantes`. `set_billing_details` returns the `activation_notice` worded from the recorded
choice (also in `get_order_status`); the agent reads it word for word, asks, and only after an explicit yes
calls `accept_activation_notice { order_id, quote_id, accepted: true }` (timestamp stored). `issue_charge`
refuses with `balance_notice_not_accepted` until then. If the invoice choice changes the wording of an already
accepted notice (before the QR), the acceptance is cleared and the customer accepts the new text. In "Mi
cuenta" the notice is shown next to the billing form (worded from the recorded or prefilled identity); if the
submitted form changes its wording, nothing is accepted and the page shows the right text to accept again.

Business calendar (`src/domain/business-calendar.ts`, separate from the voice `BUSINESS_HOURS`): Monday–Friday
`OT_BUSINESS_HOURS_WEEKDAY` (default 08:00–18:00), Saturday `OT_BUSINESS_HOURS_SATURDAY` (default 08:00–16:00,
or `closed`), Sunday closed, America/La_Paz. `addBusinessHours(Sat 15:30, 2) = Mon 09:30`.

## 4. Endpoints, tools and CLIs

| Surface                                                  | Who                              | What                                                                                 |
| -------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------ |
| `POST /admin/rc/release-pending`                         | finance agent (Bearer)           | release run; body optional `{ "dry_run": boolean, "max_orders": 1–200 }`             |
| `pnpm rc:release [--dry-run] [--max-orders N]`           | board (BOARD_TOKEN)              | same service                                                                         |
| `pnpm rc:sla-check`                                      | scheduler / ops                  | sweep + SLA check (also every 5 min in the server)                                   |
| `pnpm rc:reconcile`, MCP `get_wholesaler_reconciliation` | ops; `finance_supervisor`, `ceo` | live balance vs reservations, awaiting totals, reseller provider ledger totals, caps |
| MCP `accept_activation_notice`                           | `sales`, `web_attention`         | records the customer's acceptance of the pending-balance notice                      |
| `GET/POST /admin/rc/limits`, `pnpm rc:limits`            | CEO agent (own Bearer) / board   | USD caps (§13)                                                                       |
| `GET/POST /admin/rc/fx-rate`, `pnpm rc:fx`               | CEO agent (own Bearer) / board   | USD/BOB rate (§13)                                                                   |

The endpoint exists only with `OT_RC_ENABLED=true` **and** `OT_FINANCE_RELEASE_TOKEN` set (else 404). Token:
≥ 32 chars, compared in constant time (sha256 of both sides); 401 on a missing/wrong token; per-IP rate limit
before authentication (`OT_FINANCE_RELEASE_RATE_PER_MINUTE`, default 6); body ≤ 1 KiB, strict schema.

Response (refs are order ids; no customer data; amounts in `currency`):

```json
{
  "status": "ok",
  "dry_run": false,
  "currency": "BOB",
  "activated": [{ "ref": "ord_…", "required": "<amount>", "rc_order_id": "<rc-order-id>" }],
  "failed": [],
  "held": [],
  "remaining": [{ "ref": "ord_…", "required": "<amount>" }],
  "balance": "<amount>",
  "available": "<amount>",
  "shortfall": "<amount>",
  "sla": { "notified": [] }
}
```

`pnpm rc:reconcile` / `get_wholesaler_reconciliation` answer `currency`, `rc_balance`, `balance_source` (`live | unavailable`), `reserved`,
`available`, `low_threshold`, `awaiting_balance { count, required }`, `shortfall`, `reservations[] { status,
count, amount }`, `ledger[] { kind, currency, count, amount }` and `caps { max_order_usd, max_day_usd, fx_rate,
fx_stale, order_cap, day_cap }`.

`status: "rc_unavailable"` (HTTP 503) when the balance cannot be read. `remaining[].blocked` is
`data_not_confirmed` or `day_cap` when something other than the balance stops an order; `held` lists orders
moved to humans (over the per-order cap, a reseller provider attempt already recorded, or a gate in another currency).

## 5. Finance webhook

`POST OT_GROKBOT_FINANCE_WEBHOOK_URL`, JSON, timeout 5 s, at most one retry (network error, 5xx, 429), never on
the money path (sent detached after commit). Skipped (info log) when URL/secret are unset. Outcome logged by
delivery id only.

Headers: `X-OT-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<rawBody>")>`, `X-OT-Event:
<event>`, `X-OT-Delivery: <uuid>` (= `delivery_id`).

```json
{
  "event": "rc.order.awaiting_balance | rc.order.sla_breached | rc.order.autorenew_on | rc.balance.low | rc.release.completed | rc.proxy.missing | rc.limits.changed | rc.limits.reverted | rc.fx_rate.changed | rc.fx_rate.stale",
  "delivery_id": "uuid",
  "occurred_at": "2026-03-10T12:00:00.000Z",
  "currency": "BOB",
  "order": {
    "ref": "ord_…",
    "sku": "ws-starter",
    "quantity": 2,
    "term_months": 12,
    "required": "<amount>",
    "cost_source": "cost_table | fallback_quote",
    "paid_at": "ISO UTC | null",
    "sla_due_at": "ISO UTC | null"
  },
  "balance": {
    "rc_balance": "decimal | null (unreadable / not read)",
    "reserved": "decimal",
    "available": "decimal | null",
    "shortfall": "decimal | null",
    "low_threshold": "decimal"
  },
  "billing_name": "EMPRESA FICTICIA S.R.L. | null"
}
```

`order` is `null` for every event but `rc.order.*`. Amounts are decimal strings in `currency` (the reseller provider
account currency). `rc.limits.changed` / `rc.limits.reverted` add a `limits` object and `rc.fx_rate.*` an `fx`
object (§13); those events do not read the reseller provider balance (`rc_balance`, `available`, `shortfall` are null).

```json
"limits": {
  "kind": "limits | limits_revert_expired",
  "old": { "max_order_usd": "<order-cap-usd>", "max_day_usd": "<day-cap-usd>", "effective_until": null },
  "new": { "max_order_usd": "<new-order-cap-usd>", "max_day_usd": "<day-cap-usd>", "effective_until": null },
  "order_cap": "<order-cap-bob>", "day_cap": "<day-cap-bob>", "fx_rate": "<rate>",
  "requested_by": "<owner> via CEO agent", "reason": "…", "request_id": "lim-…", "actor": "admin_endpoint | cli | system"
}
"fx": {
  "pair": "USD/BOB", "old_rate": "<old-rate>", "rate": "<rate>", "change_pct": "<pct>",
  "source_url": "https://www.bcb.gob.bo/…", "rate_date": "2026-12-11", "updated_at": "ISO", "age_hours": 0,
  "forced": false, "requested_by": "…", "reason": "…", "request_id": "fx-2026-12-11", "actor": "admin_endpoint"
}
```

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
  sender (`NOTICES_EMAIL_FROM`): order ref, SKU, quantity, term, required (incl. margin, cost source), reseller provider
  balance, reserved, available, shortfall — in BOB with the USD equivalent at the stored rate for readability
  (`BOB <amount> (≈ USD <amount>)`) — razón social, paid at, SLA. Plus the webhook. Unset address →
  warn log, skipped.
- **Low balance**: when the available balance (balance − reservations) read after a quote, activation or
  release is below `OT_RC_LOW_BALANCE` (account currency; required in production, an example value outside it).
  A threshold derived from the cost table (a multiple of the 12-month cost of one `ws-standard` seat, new price,
  else the equivalent of a fictitious USD fallback, `src/domain/rc-balance.ts`) exists only for settings built
  without it (tests). At most once per
  12 h, persisted (`rc_alert_state`, atomic claim).
- **SLA breached**: once per order (`sla_breached_at` set atomically): finance e-mail + webhook, customer
  delay e-mail offering a refund, board task `refund_option`.
- **Release completed**: webhook only.
- **Caps / FX changed, temporary caps reverted, FX stale** (§13): finance e-mail + webhook; stale at most once
  per 12 h.
- **Auto-renew reported ON** (§14): `escalation` board task per order; finance e-mail + `rc.order.autorenew_on`
  at most once per 12 h.
- **Proxy missing** (production, §9a): finance e-mail + `rc.proxy.missing` webhook + `escalation` board task, at
  most once per 12 h.
- Customer: "Tu licencia ya está activa" e-mail **and** the WhatsApp template `LICENSE_ACTIVE_WA_TEMPLATE` (when
  approved at Meta) for every activation — instant after payment or by the finance release — exactly once per order
  (durable `order_notices` row written with the activation, retried by the 5-minute sweep). See
  [automatic-sale.md](automatic-sale.md).

## 7. Invoicing (SIAT, wired)

Tax invoicing is not part of the gate: it is triggered at **payment confirmation**, never at activation, by
the SIAT invoicing integration ([siat-invoicing.md](siat-invoicing.md)). `PaymentEventService` calls
`enqueueInvoiceInTx` (src/application/invoice-enqueue.ts) inside the same transaction that records the
verified payment, for every paid outcome — reserved (→ automatic activation), pending-balance (→
`awaiting_balance`), held for review, paid in an unexpected state — before the gate pins the reservation.
So both gate paths share one mechanism and the order's later fate (activation, `awaiting_balance`, finance
release, a failed reseller provider order) never creates or skips an invoice. After the commit the invoicing worker is
kicked (`services.invoicing`).

- Exactly once per charge: one `invoice_jobs` row (seq 0, unique per charge); a replayed or redelivered
  `charge.paid` is already recorded in the ledger and enqueues nothing (tested, reserved and pending-balance).
- Invoicing off (`INVOICING_ENABLED=false` or no provider/issuer): one human `invoice_due` task
  (`payment_received_issue_tax_invoice`), as before.
- "Sin factura" (the customer left NIT/CI and razón social blank): no job, no task, no e-mail to the
  provider; reservation, activation, `awaiting_balance`, alerts and release continue unchanged. The finance
  alert e-mail and webhook then carry `billing_name` null ("(pendiente)" in the e-mail): the razón social
  comes from the order's billing identity, else the customer record.
- The former placeholder port (`InvoiceEnqueuer`, no-op adapter, post-commit call) was removed when the
  invoicing branch merged: a second, post-commit trigger would have been redundant.

## 8. Data (migration `008_rc_balance.sql`, additive)

- `orders.state` check widened with `awaiting_balance`.
- `rc_balance_state` — one row, locked `FOR UPDATE` by every reservation/claim/release (cross-replica
  serialization; the in-memory adapter serializes in-process).
- `rc_order_gates` — per order: mode, `currency`, `cost_minor`, `required_minor`, cost source, ETA, notice acceptance, paid/SLA/
  activation times, `released_at` (day-cap accounting).
- `rc_reservations` — one per order: `amount_minor` (the gate's currency), `active | consumed | released | expired`, `expires_at` (null =
  pinned).
- `rc_alert_state` — last throttled alert per kind (`balance_low`, `proxy_missing`, `fx_stale`,
  `autorenew_on`).
- `rc_ledger` — append-only (UPDATE/DELETE/TRUNCATE rejected by trigger), `currency` + `amount_minor`,
  `balance_before_minor`, `balance_after_minor`: `reservation`,
  `reservation_release`, `rc_order_attempt` (unique per order, written before calling the reseller provider), `rc_debit` (unique
  per order; amount reported by the provider, else the estimated cost — see `detail`), `rc_debit_failed`,
  `balance_snapshot`, `manual_adjustment` (reserved for future board corrections).

Numbering: 008 was written while `007` was reserved by another branch (since merged as
`007_siat_invoicing.sql`). The runner (`migrate()`) applies every file not recorded yet, in name order, so a
`007_*` merged after 008 is still applied; the unit test only requires numbers that start at 001, are unique
and increase. 008 does not depend on 007. `009_rc_limits.sql` (caps, FX, audit — §13) follows 008.

## 9. Configuration

| Variable                                                  | Default                      | Notes                                                                                                                                             |
| --------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OT_RC_ENABLED`                                           | `false`                      | master switch                                                                                                                                     |
| `OT_RC_API_BASE_URL`                                      | `https://httpapi.com`        | https                                                                                                                                             |
| `OT_RC_PROXY_URL`                                         | —                            | secret; forward proxy with the fixed IP, required in production §9a                                                                               |
| `OT_RC_AUTH_USERID`, `OT_RC_API_KEY`                      | —                            | secrets manager; required in production when enabled                                                                                              |
| `OT_RC_RESELLER_ID`                                       | `OT_RC_AUTH_USERID`          | `reseller-id` of the balance read (required by the provider)                                                                                      |
| `OT_RC_ACCOUNT_CURRENCY`                                  | `BOB`                        | Reseller provider wallet currency; every provider amount uses it (§0)                                                                             |
| `OT_RC_REPORTED_CURRENCY_LABEL`                           | `OT_RC_ACCOUNT_CURRENCY`     | 3 letters; balance label read as the account currency; any other label fails closed (§0)                                                          |
| `OT_RC_REGION`                                            | `gbl`                        | path segment of `/api/gapps/{region}/add.json`                                                                                                    |
| `OT_RC_CUSTOMER_ID`                                       | —                            | Reseller provider customer the orders are placed under; required in production                                                                    |
| `OT_RC_PLAN_MAP_JSON`                                     | —                            | SKU → reseller provider plan id, e.g. `{"ws-starter":"<rc-plan-id>"}` (ids from the provider's catalogue for your region); required in production |
| `OT_RC_COST_TABLE_JSON`                                   | `{}`                         | account-currency minor units per seat-month, `n` or `{new,renewal[,monthly]}`; never committed                                                    |
| `OT_RC_BALANCE_MARGIN_PCT`                                | required in prod (below)     | safety margin over the cost (§2)                                                                                                                  |
| `OT_RC_MAX_ORDER_USD`, `OT_RC_MAX_DAY_USD`                | required in prod (below)     | USD; defaults while no DB row (§13); order ≤ day ≤ ceilings; set per deployment                                                                   |
| `OT_RC_LIMITS_CEILING_ORDER_USD`, `…_DAY_USD`             | required in prod (below)     | USD hard ceilings of runtime changes; set per deployment                                                                                          |
| `OT_RC_FX_USD_BOB_FALLBACK`                               | required in prod (below)     | USD→account rate until a stored rate exists; USD account: optional, BOB fallback cost only (§0)                                                   |
| `OT_RC_FX_MIN`, `OT_RC_FX_MAX`                            | in code                      | absolute bounds (also with `force`)                                                                                                               |
| `OT_RC_LIMITS_ADMIN_TOKEN`                                | —                            | ≥ 32 chars, ≠ release token; unset → §13 endpoints 404                                                                                            |
| `OT_RC_LIMITS_RATE_PER_MINUTE`                            | `10`                         | per client IP, before auth                                                                                                                        |
| `OT_RC_LOW_BALANCE`                                       | required in prod (below)     | account currency; see §6                                                                                                                          |
| `OT_BUSINESS_HOURS_WEEKDAY`, `OT_BUSINESS_HOURS_SATURDAY` | `08:00-18:00`, `08:00-16:00` | `closed` allowed for Saturday                                                                                                                     |
| `OT_FINANCE_ALERT_EMAIL`                                  | —                            | e.g. `finanzas@example.com`; unset → e-mails skipped                                                                                              |
| `OT_GROKBOT_FINANCE_WEBHOOK_URL`, `…_SECRET`              | —                            | set together; secret ≥ 32 chars                                                                                                                   |
| `OT_FINANCE_RELEASE_TOKEN`                                | —                            | ≥ 32 chars; unset → endpoint 404                                                                                                                  |
| `OT_FINANCE_RELEASE_RATE_PER_MINUTE`                      | `6`                          | per client IP                                                                                                                                     |

With `OT_RC_ENABLED=true` and no credentials outside production, the in-memory fake client (balance 0) is
used with a warning, so every order is pending_balance and nothing is bought.

**Business-policy figures have no production default.** With `NODE_ENV=production` and `OT_RC_ENABLED=true`,
boot fails naming each unset variable: `OT_RC_BALANCE_MARGIN_PCT`, `OT_RC_MAX_ORDER_USD`, `OT_RC_MAX_DAY_USD`,
`OT_RC_LIMITS_CEILING_ORDER_USD`, `OT_RC_LIMITS_CEILING_DAY_USD`, `OT_RC_LOW_BALANCE`, and
`OT_RC_FX_USD_BOB_FALLBACK` unless the account currency is USD (then it stays unset unless configured — never
the example figure). Outside production they default to the
fictitious values of `.env.example` (`NON_PRODUCTION_DEFAULTS` in `src/config/env.ts`); the real figures live
only in the deployment configuration.

## 9a. Fixed egress IP: forward proxy (`OT_RC_PROXY_URL`)

The reseller provider accepts API calls only from allow-listed IPs, so its traffic leaves through an HTTP(S) forward proxy with a
fixed IP: `OT_RC_PROXY_URL=http://user:pass@host:3128` (secret).

- **Only the reseller provider adapter uses it.** `HttpResellerProviderClient` builds its own undici `ProxyAgent` and passes it as
  the `dispatcher` of its own requests (undici's `fetch`, pinned `undici ~7.30.5`). Nothing sets
  `setGlobalDispatcher`, `HTTP_PROXY` or `HTTPS_PROXY`: Kaia Pay, Resend, PostHog, ElevenLabs, Google, the
  embeddings provider and the finance webhook keep going direct (tested, including a source scan that only
  `src/adapters/reseller-provider/http-client.ts` references undici/dispatchers).
- HTTPS targets are tunnelled (CONNECT), so the proxy sees only `host:443`, not the URL that carries the provider
  credentials. The proxy credentials are taken out of the URI and sent as a Basic `Proxy-Authorization` token.
- **Secret handling**: validated as an `http(s)://[user:password@]host:port` URL at boot (errors name the
  variable, never the value); redacted by key (`proxy`) and by the URL-credentials pattern; never logged — on a
  proxy/network failure only the error name is logged and the error is `Reseller provider unavailable: network`.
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

## 10. Reseller provider API (to verify before enabling)

- `GET {base}/api/billing/reseller-balance.json?auth-userid=…&api-key=…&reseller-id=…` (**confirmed live**;
  `reseller-id` is required, same value as `auth-userid`) → `{"sellingcurrencysymbol":"<currency>",
"sellingcurrencybalance":<number>,"sellingcurrencylockedbalance":<number>}`. Available = balance − locked, clamped at
  0, computed in exact 1e-6 units and rounded DOWN to the centavo; all three fields are required (anything else
  fails closed). The currency is compared with `OT_RC_REPORTED_CURRENCY_LABEL` (default `OT_RC_ACCOUNT_CURRENCY`;
  `rc_currency_mismatch`) and the amounts are read in the account currency (§0). The
  credentials travel in the query string (as documented by the provider): URLs and query strings are never logged (logs
  carry `op`, HTTP status and a reason code only — tested on the success, HTTP-error, timeout and parse-failure
  paths), and the forward proxy (§9a) only sees the CONNECT target.
- `POST {base}/api/gapps/{region}/add.json` (form body: `auth-userid`, `api-key`, `domain-name`, `months`,
  `no-of-accounts`, `customer-id`, `plan-id`, `invoice-option=NoInvoice`, **`auto-renew=false`** — §14) →
  `entityid` (or `orderid`) as the provider order id; `sellingamount` (absolute value, account currency) as the reported
  debit when present; `status: ERROR` /
  `actionstatus: Failed` → `rc_rejected`. No answer, 5xx or an unparseable body → `rc_unavailable`: the order
  may exist at the provider, so the order fails to a board task and humans check the provider before anything else.
- **Still to verify** on the first real order (the balance read is confirmed): that POST form parameters
  are accepted, what `sellingamount` means (sign, currency) and whether/how the answer reports the auto-renew
  state. Adjust `parseRcAddOrder` if needed before setting `OT_RC_ENABLED=true` in production.

## 11. Failure modes

| Failure                                                | Behaviour                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Reseller provider balance unreadable (quote)           | pending_balance + notice; logged `rc_balance_unavailable`                                  |
| Reseller provider balance unreadable (activation)      | awaiting_balance + alerts                                                                  |
| Reseller provider balance unreadable (release)         | nothing activated, HTTP 503 / `status: rc_unavailable`                                     |
| The reseller provider refuses / times out on the order | `failed` + `provisioning_failure` task, reservation released, `rc_debit_failed`            |
| Second webhook / advance / release                     | guarded transitions + unique `rc_order_attempt`: never a second provider order             |
| Attempt row exists, order back in queue                | held (`rc_order_already_attempted`), never re-bought automatically                         |
| Concurrent quotes / releases                           | serialized on the balance-state row (`FOR UPDATE`), orders locked `FOR UPDATE SKIP LOCKED` |
| Webhook endpoint down                                  | one retry, then logged; money path unaffected                                              |
| Finance e-mail unset / Resend down                     | warn log; the order still waits; the SLA check still runs                                  |
| Alert storms                                           | low balance ≤ 1 per 12 h; SLA once per order; awaiting alert once per entry                |
| Proxy unset in production                              | no direct call; `rc_proxy_not_configured`; pending/awaiting; alert ≤ 1 per 12 h            |
| Proxy down / wrong credentials                         | `rc_unavailable` (network): same fail-closed paths; nothing about the proxy is logged      |
| Balance with an unexpected currency label              | `rc_currency_mismatch`: treated as unreadable (pending/awaiting), logged                   |
| Stored FX rate older than 72 h                         | still applied (sales continue); `rc.fx_rate.stale` e-mail + webhook ≤ 1 per 12 h           |
| The reseller provider reports auto-renew ON            | order stays active; `escalation` task per order; alert ≤ 1 per 12 h; humans turn it off    |
| Caps change notification fails                         | logged; the change stays committed (notifications are detached)                            |

## 12. Open gaps and assumptions

- The add-order response format is unverified (see §10); the balance read is confirmed.
- No reseller provider endpoint is called to switch auto-renew off after the fact (no verified documented form): humans do it
  in the provider panel (§14).
- The cost table and the reseller provider's internal USD→BOB rate can drift from the BCB rate used for the caps: the
  caps are a USD spend brake converted at the official rate, not a statement of the provider's prices. Admin/customer account setup at the provider, the IP allow-list and
  running the forward proxy itself are out of scope; the proxy must not log request lines or bodies.
- One reseller provider customer id for every order (`OT_RC_CUSTOMER_ID`); per-customer provider accounts are not modelled.
- Public holidays are not in the business calendar.
- No automatic retry of failed reseller provider orders; no reconciliation against provider invoices/transactions beyond the ledger
  totals (the provider statement remains the source of truth).
- The notice text says "sábados hasta las 16:00" verbatim even if `OT_BUSINESS_HOURS_SATURDAY` changes.
- WhatsApp licence-active notice is sent only once the `service_activated` template is approved at Meta and
  `LICENSE_ACTIVE_WA_TEMPLATE` is set ([automatic-sale.md](automatic-sale.md)).
- The automatic sale end to end, step by step, and the points still needing an owner decision:
  [automatic-sale.md §3–4](automatic-sale.md).
- `manual_adjustment` ledger rows have no board command yet.

## 13. Caps and FX administration (DB-backed, audited)

The caps are business policy in **USD**; the reseller provider wallet is in **BOB**. The stored USD/BOB rate (official BCB
rate, updated once per business day by the CEO agent — runbook
[docs/runbooks/cambiar-limites-rc.en.md](runbooks/cambiar-limites-rc.en.md)) converts them at every check.

**Effective values.** Caps: the `rc_limits` row if present (an expired temporary raise reads as its permanent
values), else `OT_RC_MAX_ORDER_USD` / `_DAY_USD`; clamped to `OT_RC_LIMITS_CEILING_*` (logged
`rc_limits_clamped_to_ceiling`). Rate: the `rc_fx_rate` row for `USD/<account currency>` if present, else
`OT_RC_FX_USD_BOB_FALLBACK`. A rate older than 72 h (by `updated_at`) **still applies** — sales are never
blocked — but raises `rc.fx_rate.stale` (e-mail + webhook, ≤ 1 per 12 h); staleness is checked on quote,
activation, release, the 5-minute timer and every GET. Quote, activation and release read the effective caps
through `RcLimitsService` with a ≤ 5 s cache, invalidated by every change in the process (other replicas
converge within 5 s): **a change applies without a restart or redeploy**.

**Changes** run under the balance-state lock in one transaction with their audit row; idempotent by
`request_id` (same payload → the original result with `replayed: true`; different payload → 409
`request_id_conflict`); `dry_run` validates and computes but stores nothing. After commit, detached:
finance e-mail to `OT_FINANCE_ALERT_EMAIL` + webhook (`rc.limits.changed`, `rc.limits.reverted`,
`rc.fx_rate.changed`); a failed notification never rolls the change back. A confirmation of the same rate is
audited and refreshes the age without a notification.

### Endpoints

Exist only with `OT_RC_ENABLED=true` **and** `OT_RC_LIMITS_ADMIN_TOKEN` set (else 404; `/admin/rc/fx-rate` is
also 404 when the account currency is USD). `Authorization: Bearer <OT_RC_LIMITS_ADMIN_TOKEN>` — a token of its
own: the release token is refused here (401) and this token is refused by `/admin/rc/release-pending`; config
refuses equal values. Constant-time compare; per-IP rate limit **before** authentication
(`OT_RC_LIMITS_RATE_PER_MINUTE`, default 10, shared by both routes); bodies strict JSON ≤ 2 KB; the token is
never echoed or logged. Errors: `{ "error": "<code>", "message": "…" }` — 400 validation (`invalid_json`;
`invalid_body` with `fields` listing field names and issue codes only, never values), 401 `unauthenticated`,
404 `not_found` (the CLI reports `fx_not_applicable` when the account currency is USD), 405
`method_not_allowed`, 409 `request_id_conflict` / `fx_change_too_large`, 413 `payload_too_large`, 429
`rate_limited`.

`GET /admin/rc/limits` →

```json
{
  "currency": "BOB",
  "limits": { "currency": "USD", "max_order_usd": "<order-cap-usd>", "max_day_usd": "<day-cap-usd>", "source": "env_default | db",
              "effective_until": null, "reverts_to": null, "clamped_to_ceiling": false },
  "fx": { "pair": "USD/BOB", "rate": "<rate>", "source": "db | env_fallback", "source_url": "https://www.bcb.gob.bo/",
          "rate_date": "YYYY-MM-DD", "updated_at": "ISO", "age_hours": 3, "stale": false },
  "caps": { "currency": "BOB", "order_cap_account_currency": "<order-cap-bob>", "day_cap_account_currency": "<day-cap-bob>" },
  "ceilings": { "currency": "USD", "max_order_usd": "<order-ceiling-usd>", "max_day_usd": "<day-ceiling-usd>" },
  "audit": [ { "id": "…", "request_id": "…", "kind": "limits", "old_value": {…}, "new_value": {…}, "forced": false,
               "effective_until": null, "requested_by": "…", "reason": "…", "actor": "admin_endpoint", "created_at": "ISO" } ]
}
```

`POST /admin/rc/limits` body (at least one amount; amounts are USD, decimal string or number, > 0, ≤ 2 decimals,
no exponent):

```json
{
  "max_order_usd": "<new-order-cap-usd>",
  "max_day_usd": "<day-cap-usd>",
  "effective_until": "YYYY-MM-DDT22:00:00-04:00",
  "reason": "…",
  "requested_by": "<owner> via CEO agent",
  "request_id": "lim-YYYY-MM-DD-1",
  "dry_run": true
}
```

Rules: merged with the current values, order ≤ day, ≤ ceilings (`above_ceiling`), unchanged values →
`no_change`; `effective_until` (optional) in the future and ≤ 30 days ahead — a **temporary** change that
reverts automatically to the previous permanent values on the first read after it (one
`limits_revert_expired` audit row, `rc.limits.reverted`); `reason` 1–500, `requested_by` 1–120, `request_id`
`[A-Za-z0-9._:-]{1,100}` (generated when absent). Codes: `invalid_amount`, `amount_required`,
`order_exceeds_day`, `above_ceiling`, `no_change`, `invalid_effective_until`, `invalid_reason`,
`invalid_requested_by`, `invalid_request_id`. Response:

```json
{
  "status": "ok | dry_run",
  "replayed": false,
  "request_id": "lim-…",
  "audit_id": "rcadm_… | null",
  "currency": "USD",
  "old": {
    "max_order_usd": "<order-cap-usd>",
    "max_day_usd": "<day-cap-usd>",
    "effective_until": null,
    "source": "env_default"
  },
  "new": { "max_order_usd": "<new-order-cap-usd>", "max_day_usd": "<day-cap-usd>", "effective_until": null },
  "effective_caps": {
    "currency": "BOB",
    "fx_rate": "<rate>",
    "order_cap": "<order-cap-bob>",
    "day_cap": "<day-cap-bob>"
  }
}
```

`GET /admin/rc/fx-rate` → `pair, rate, source, source_url, rate_date, updated_at, age_hours, stale,
stale_after_hours (72), max_change_pct (10), bounds {min, max}, fallback_rate, effective_caps, audit[]` (last 10).

`POST /admin/rc/fx-rate` body:

```json
{
  "currency_pair": "USD/BOB",
  "rate": "<rate>",
  "source_url": "https://www.bcb.gob.bo/…",
  "rate_date": "YYYY-MM-DD",
  "requested_by": "CEO agent (pre-authorized daily update)",
  "reason": "BCB official rate of the day",
  "request_id": "fx-YYYY-MM-DD",
  "dry_run": false,
  "force": false
}
```

Rules: only `USD/<account currency>` (`invalid_pair`); rate > 0 with ≤ 6 decimals (`invalid_rate`) and within
`OT_RC_FX_MIN`..`OT_RC_FX_MAX` even with force (`rate_out_of_bounds`); `source_url` https, ≤ 300 chars, no
credentials, **never fetched by us** (`invalid_source_url`); `rate_date` a real date, not in the future and
not older than 7 days (La Paz) (`invalid_rate_date`); a change of more than ±10 % vs the stored rate (or the
fallback) → 409 `fx_change_too_large` unless `force: true` **and** a reason of ≥ 20 chars
(`force_reason_too_short`); the audit row then has `forced = true`. Response: `status, replayed, request_id,
audit_id, pair, old {rate, source, source_url, rate_date}, new {rate, source_url, rate_date}, change_pct,
forced, effective_caps`.

CLIs (board credential, same service, audit `actor = cli`): `pnpm rc:limits get | set [--order <usd>]
[--day <usd>] --reason "…" --requested-by "…" [--until ISO] [--dry-run] [--request-id X]` (at least one of
`--order` / `--day`) and `pnpm rc:fx get | set --rate <rate> --source-url https://… --rate-date YYYY-MM-DD
--reason "…" --requested-by "…" [--pair USD/BOB] [--force] [--dry-run] [--request-id X]`. Unknown or repeated
flags are refused.

### Audit (`rc_admin_audit`, migration 009)

One append-only table for both kinds (UPDATE/DELETE/TRUNCATE rejected by trigger): `id`, `seq`, `request_id`
UNIQUE, `kind` (`limits | fx_rate | limits_revert_expired`), `old_value` / `new_value` jsonb (caps:
`{"currency":"USD","max_order_usd":"<usd>","max_day_usd":"<usd>","effective_until":null,…}`; FX:
`{"pair":"USD/BOB","rate":"<rate>","source_url":…,"rate_date":…}`), `forced`, `effective_until`,
`requested_by` (≤ 120), `reason` (≤ 500, required), `actor` (`admin_endpoint | cli | migration | system`),
`request_hash` (sha256 of the normalized request, replay detection), `created_at`. Dry runs are never stored.
`rc_limits` (single row, USD minor, CHECK order ≤ day, previous permanent values while temporary) and
`rc_fx_rate` (one row per pair, `numeric(12,6)`) point to the audit row of their last change. 009 seeds no
rate: a new install uses `OT_RC_FX_USD_BOB_FALLBACK` (required in production) until the first `rc:fx set`.
Installs migrated before the public-repo scrub keep the rate row an earlier version of 009 seeded (audit row
with `requested_by=seed`, `actor=migration`); see CHANGELOG ("superseded checksums").

**Rollback**: POST the previous values (they are in `GET` → `audit[].old_value`), or use `effective_until` for
changes meant to be temporary. Nothing is ever edited in place in the audit.

## 14. Auto-renew is always off

The reseller provider auto-renews Workspace orders by default, drawing on our wallet before expiry (7 days before for terms under
3 months, 30 days before otherwise). That would buy without a paid order. Therefore **every provider order call
sends `auto-renew=false`** (tested on the request body; the gapps `add.json` call is the only order-creating
or modifying call the adapter makes). If a provider answer reports the auto-renew state (`autorenew`, `auto-renew`,
`isautorenew`, `auto_renew`, any case) and it is not clearly false, it is treated as ON: the order stays active (it was paid
and bought), an `escalation` board task with reason `rc_autorenew_on` is recorded per order in the provisioning
transaction, and finance gets an e-mail + `rc.order.autorenew_on` webhook (≤ 1 per 12 h). The system does not
call any provider endpoint to change the setting (none with a verified, documented form): humans switch it off in the
provider panel. Our own subscriptions table keeps `auto_renew = false` by constraint (customer accounts).
