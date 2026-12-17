# Runbook: one-time discount codes

[English](discount-codes.md) · [Español](discount-codes.es.md)

For the **owner** (or whoever the owner delegates). Codes are created by a person through the admin endpoint; agents
can only apply a code that a customer gives them, right before the QR. Owner request, 16 Dec 2026.

## How a code works (read first)

- A code is **alphanumeric** (A–Z, 0–9, 3–64 characters). It is stored **normalized** (trimmed, uppercase), so
  `demo123`, `Demo123` and `DEMO123` are the same code; a duplicate is refused (`409`).
- It is bound to **one exact purchase**: product (`workspace`), plan SKU (e.g. `ws-starter`), term in months (e.g.
  `12` = annual) and number of users (`seats`). All four must match the quote exactly.
- It replaces the quote total by a **fixed final total in Bs, VAT included** (`final_total_bs`), like every price.
  Any total is accepted (at least Bs 0,01 per user). When it does not split exactly by the number of users, the
  invoice has two items with the same product code: e.g. 3 users, `1000.00` → 2 × Bs 333,33 + 1 × Bs 333,34 =
  Bs 1.000,00 (quantities add up to the users, subtotals to the charged total).
- It is **single use**: when the agent applies it, it is **reserved** for that order; the **verified payment**
  (signed webhook) marks it **used**. If the quote lapses without a QR, the QR expires, the charge fails or is
  cancelled, or the customer removes it, the reservation is **released** and the code is active again. A code
  reserved by one customer cannot be applied by another one.
- The agent asks «¿Tienes un código de descuento?» right before the QR. After the QR no code can be applied.
- Since 17 Dec 2026 the question is **enforced by code**: an agent's `issue_charge` refuses the first QR of a quote
  without a code with `discount_step_required` (nothing charged, no call to the payment gateway provider;
  `customer_message` = «¿Tienes un código de descuento?») until the step is settled: a code applied
  (`apply_discount_code`), removed (`remove_discount_code`) or the customer's «no» (`decline_discount_code`). A failed
  code (invalid, used, other purchase) does not settle it; rate limited and «no saving» do (the purchase continues at
  the quote total). The moment is stored in `quotes.discount_step_done_at` (migration 016). Not gated: a quote that
  already has a charge (re-issuing its QR, a retry after a rejection) and the "Mi cuenta" portal renewal (the customer
  pays from their account: no conversation, no code field).
- The QR, the tax invoice (users × discounted unit price; two items when the total does not split exactly) and the ledger use the discounted total. The
  purchase at the reseller provider (plan, users, term) and its cost do not change.
- Code values are visible **only** here (admin endpoint and the `discount_codes` table). They never appear in logs,
  agent answers, board tasks or analytics. Do not paste real codes in chats, tickets, the repository or the docs.

## Common rules

- Token: `OT_DISCOUNT_ADMIN_TOKEN` (its own token; the reseller provider admin tokens do not work here). Read it from
  a file or secret, never print it, never put it on the command line.
- Without `OT_DISCOUNT_ADMIN_TOKEN` the endpoints do not exist (`404`). Requests are rate-limited per IP
  (`OT_DISCOUNT_ADMIN_RATE_PER_MINUTE`, default 10) before authentication.
- The examples use **fake** placeholders (`FAKE1`, `DEMO123`). Use your real code only in the actual request.

Session setup (bash):

```bash
set +x                                    # never trace commands carrying the token
ADMIN_TOKEN=$(cat /path/to/secret)        # example path
PLATFORM_URL=https://<your-platform-host>
auth() { printf 'Authorization: Bearer %s\n' "$ADMIN_TOKEN"; }
```

## Create a code

```bash
curl -sS -X POST "$PLATFORM_URL/admin/discount-codes" -H @<(auth) -H 'Content-Type: application/json' \
  -d '{"code":"FAKE1","plan":"ws-starter","term_months":12,"seats":3,"final_total_bs":"<total, e.g. 999.99>","note":"<who/why>"}'
```

Answer `201` with the stored code: `id` (`dsc_…`), `code` (normalized), `plan`, `term_months`, `seats`,
`final_total_bs`, `status: "active"`. Errors (`400` unless noted; values are never echoed): `invalid_code`,
`invalid_plan`, `term_not_supported` (with `supported_terms_months`), `invalid_seats`, `invalid_amount` (less than Bs 0,01 per user),
`invalid_body` (field names only), `duplicate_code` (`409`).
Optional fields: `product_type` (default `workspace`), `note` (≤ 500 characters), `created_by`.

## List and inspect

```bash
curl -sS "$PLATFORM_URL/admin/discount-codes?status=active" -H @<(auth)     # status: active|reserved|used|disabled
curl -sS "$PLATFORM_URL/admin/discount-codes/dsc_<id>" -H @<(auth)          # one code + its audit trail
```

Prefer the `id` in the path: proxies may log paths, and a code value in a URL is one more place where it is written.
The single-code view includes `reserved_order_id` / `reserved_at`, `used_order_id` / `used_at` and `events`
(`created`, `reserved`, `released` with reason, `used`, `disabled`, `rejected` attempts without the attempted value,
`use_conflict`).

## Disable a code

```bash
curl -sS -X POST "$PLATFORM_URL/admin/discount-codes/dsc_<id>/disable" -H @<(auth) \
  -H 'Content-Type: application/json' -d '{"reason":"<short reason>"}'
```

- `active` → `disabled` (`200`).
- `used` → refused (`409 code_used`): a used code is history.
- `reserved` by an order **without a QR** → refused (`409 code_reserved`, with `reserved_order_id`) unless you repeat
  with `{"force": true}` (or `?force=true`): the reservation is dropped, that quote goes back to its normal total
  and the code is disabled. Tell the customer if they were already told the discounted total.
- `reserved` by an order **with a QR** → always refused (`409 code_reserved_with_qr`): that QR may still be paid at
  the discounted total. Wait until it expires (the code is released) or is paid (the code is used).
- `disabled` → `409 already_disabled`.

## What the customer hears (agent answers)

| Situation                                       | Code                                    | Customer copy (summary)                                                        |
| ----------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------ |
| Applied                                         | —                                       | «Listo, apliqué tu código. El total queda en Bs X (antes Bs Y), IVA incluido.» |
| Unknown, mistyped or disabled                   | `discount_code_invalid`                 | same answer for all three (nothing to guess from)                              |
| Already used / reserved by another customer     | `discount_code_used`                    | «Ese código ya fue usado y es de un solo uso…»                                 |
| Other plan, term or number of users             | `discount_code_does_not_match_purchase` | «Ese código es válido solo para Google Workspace Starter anual de 3 usuarios.» |
| QR already generated                            | `discount_code_charge_already_issued`   | the code applies before the QR only                                            |
| 5 failed attempts (order/conversation; 10 lead) | `discount_code_rate_limited`            | no more attempts for 24 h; the purchase continues                              |
| QR requested before the question was settled    | `discount_step_required`                | «¿Tienes un código de descuento?» (nothing charged)                            |

## Troubleshooting

- **The customer says the code was rejected**: `GET …/dsc_<id>` and read `events`. A `rejected` event shows the
  reason (`does_not_match_purchase`, `reserved_elsewhere`, `used`, `disabled`…); a code with no event was never
  typed correctly (unknown codes are recorded without a code id).
- **A code stays `reserved`**: the server releases lapsed reservations every 5 minutes (quote expired without a QR,
  QR expired, charge failed or cancelled). If the order is still open with a live QR, it stays reserved on purpose.
- **`use_conflict` event / `discount_code_conflict_on_payment` task**: an order was paid at the discounted total
  after its reservation had been released and the code was taken by another order. The payment is valid and kept;
  decide with the owner whether the second order keeps the code (nothing is refunded automatically).
