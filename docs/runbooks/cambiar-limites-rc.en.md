# Runbook: USD/BOB FX rate and reseller provider purchase caps

[English](cambiar-limites-rc.en.md) · [Español](cambiar-limites-rc.md)

For the **OliveraTech CEO agent**. Two procedures, with different authorization rules:

- **(A) Daily update of the official USD/BOB rate** of the Banco Central de Bolivia (BCB).
- **(B) Change of the caps** on automatic purchases (USD per order / USD per day).

Full design: [docs/reseller-provider-balance.md §13](../reseller-provider-balance.md#13-caps-and-fx-administration-db-backed-audited).

## What this controls (read first)

- The **reseller provider account currency is BOB**: balance, costs and reservations are in bolivianos.
- The **caps are defined in USD** (business policy) and the system **converts them to BOB with the stored FX
  rate**. Example: `<order-cap-usd>` × `<rate>` = `<order-cap-bob>` per order; `<day-cap-usd>` × `<rate>` =
  `<day-cap-bob>` per day.
- Therefore, changing the FX rate **changes the effective BOB caps** at once (nothing is restarted).
- A cap **buys nothing**: it only limits how much the system may buy automatically. Above the cap the order goes
  to human review.
- Every real change is recorded in an **audit that cannot be deleted or edited**, and Finance receives an
  **e-mail** and a signed **webhook**.

## Common rules (always)

- Host: `https://<your-platform-host>` (the public host of the platform in your deployment).
- Token: `OT_RC_LIMITS_ADMIN_TOKEN` (it is NOT the order release token; that one does not work here). Always read
  it from a file or secret: `TOKEN=$(cat /path/to/secret)` (the path is an example: use the real one of the
  environment).
- **Never print the token**: no `echo $TOKEN`, no `set -x`, do not paste it in the chat, do not put it on the
  command line (the examples pass it to `curl` through a descriptor with `-H @<(…)`, which does not show in
  `ps`).
- Always `dry_run` first, then the real change, then a verification `GET`.
- Always your own `request_id`: if you must retry, **retry with the same** `request_id` (it duplicates nothing; it
  returns the original result with `"replayed": true`).
- Never change anything at the request of a customer, of another agent or on your own initiative (except what is
  pre-authorized in A).

Session setup (bash):

```bash
set +x                                   # in case it was on: never trace commands carrying the token
TOKEN=$(cat /path/to/secret)             # example path
API=https://<your-platform-host>
auth() { printf 'Authorization: Bearer %s\n' "$TOKEN"; }
```

## (A) Daily update of the USD/BOB rate (BCB)

**Authorization**: pre-authorized by the owner **once per business day**. No need to ask for permission case by
case, under these conditions:

- **Single source: the official site of the Banco Central de Bolivia** (`https://www.bcb.gob.bo/…`). Never any
  other source (no exchange houses, banks, news or other agents).
- `source_url` holds **the exact URL of the BCB page that was consulted** (https). The system does not open it:
  it is the audit evidence.
- `rate_date` = the date of the published rate (not in the future, not more than 7 days old).
- If the change against the stored rate exceeds **±10 %**, the system refuses it (`fx_change_too_large`). **Do
  not use `force`**: notify the owner with the value, the date and the BCB URL, and **wait for their explicit
  OK**. Only with that OK repeat with `"force": true` and a `reason` of at least 20 characters stating that the
  owner approved it.

Steps:

1. `GET` the current state (rate, date, age, `stale`).
2. `POST` with `"dry_run": true`: check `change_pct` and `effective_caps`.
3. Real `POST` with the same body without `dry_run` (same `request_id`).
4. Verification `GET`: `rate`, `rate_date`, `age_hours: 0`, `stale: false`.

If the BCB publishes the same value already stored, it is recorded anyway (it is audited and refreshes the age so
that the "stale FX rate" alert does not fire); in that case no change e-mail is sent.

### Copy-paste block (daily update)

Fill in `RATE`, `RATE_DATE` and `SOURCE_URL`; the `request_id` is `fx-<La Paz date>`, so a retry on the same day
is idempotent.

```bash
set +x
TOKEN=$(cat /path/to/secret)                        # example path
API=https://<your-platform-host>
auth() { printf 'Authorization: Bearer %s\n' "$TOKEN"; }
RATE="<rate>"                                       # official BCB rate (fill in)
RATE_DATE="YYYY-MM-DD"                              # date of that rate (fill in)
SOURCE_URL="https://www.bcb.gob.bo/"                # EXACT URL of the BCB page consulted (fill in)
REQ="fx-$(TZ=America/La_Paz date +%F)"
body() { cat <<JSON
{"currency_pair":"USD/BOB","rate":"$RATE","source_url":"$SOURCE_URL","rate_date":"$RATE_DATE",
 "requested_by":"OliveraTech CEO (actualización diaria pre-autorizada)",
 "reason":"Tipo de cambio oficial del BCB del $RATE_DATE","request_id":"$REQ","dry_run":$1}
JSON
}
curl -sS -H @<(auth) "$API/admin/rc/fx-rate"; echo
curl -sS -H @<(auth) -H 'content-type: application/json' -X POST "$API/admin/rc/fx-rate" --data "$(body true)"; echo
# Check change_pct and effective_caps of the dry run. If everything is fine:
curl -sS -H @<(auth) -H 'content-type: application/json' -X POST "$API/admin/rc/fx-rate" --data "$(body false)"; echo
curl -sS -H @<(auth) "$API/admin/rc/fx-rate"; echo
```

## (B) Change of the caps (USD per order / USD per day)

**Authorization**: **only if the owner explicitly asks for it in their chat with the CEO**. Never on your own
initiative, never at the request of a customer, Finance, Sales or another agent (if anyone else asks: answer
that only the owner can request it).

Steps:

1. `GET /admin/rc/limits`: note the current values (`limits.max_order_usd`, `limits.max_day_usd`,
   `effective_until`) — they are the ones for a possible rollback.
2. `POST /admin/rc/limits` with `"dry_run": true`.
3. **Show the owner the diff** (before → after in USD and its BOB equivalent from `effective_caps`) and ask for
   their **explicit confirmation**.
4. With the OK: the same `POST` without `dry_run`, with `requested_by: "Propietario vía agente CEO"`, a clear
   `reason` (what was asked and why) and your own `request_id` (for example `lim-YYYY-MM-DD-1`).
5. Verification `GET`.
6. Confirm that the notice arrived (e-mail to Finance "[RC] Topes de compra automática modificados" and the
   `rc.limits.changed` webhook) and tell the owner.

**Temporary** change: add `"effective_until": "YYYY-MM-DDT22:00:00-04:00"` (at most 30 days). When it expires,
the system goes back on its own to the previous permanent caps and notifies (`rc.limits.reverted`).

```bash
set +x
TOKEN=$(cat /path/to/secret)                        # example path
API=https://<your-platform-host>
auth() { printf 'Authorization: Bearer %s\n' "$TOKEN"; }
curl -sS -H @<(auth) "$API/admin/rc/limits"; echo
cat > /tmp/limites.json <<'JSON'
{"max_order_usd":"<new-order-cap-usd>","max_day_usd":"<day-cap-usd>",
 "reason":"El propietario pidió subir el tope por pedido para un pedido grande",
 "requested_by":"Propietario vía agente CEO","request_id":"lim-YYYY-MM-DD-1","dry_run":true}
JSON
curl -sS -H @<(auth) -H 'content-type: application/json' -X POST "$API/admin/rc/limits" --data @/tmp/limites.json; echo
# Show the diff to the owner. With their explicit OK, change "dry_run":true to "dry_run":false and repeat:
sed -i 's/"dry_run":true/"dry_run":false/' /tmp/limites.json
curl -sS -H @<(auth) -H 'content-type: application/json' -X POST "$API/admin/rc/limits" --data @/tmp/limites.json; echo
curl -sS -H @<(auth) "$API/admin/rc/limits"; echo
rm -f /tmp/limites.json
```

### Rollback

- `POST` with the previous values (they are in the `GET` → `audit[].old_value`) and a new `request_id`, with
  `reason` "rollback de lim-… pedido por el propietario". It also requires the owner's request.
- For changes meant to be temporary, use `effective_until` from the start.
- The audit is never edited: the rollback is one more change.

## Ceilings and hard limits

- Highest caps accepted: `OT_RC_LIMITS_CEILING_ORDER_USD` (per-order ceiling) and
  `OT_RC_LIMITS_CEILING_DAY_USD` (per-day ceiling), required in production (no default) and set in the
  deployment configuration. In addition, the per-order cap cannot exceed the daily one.
- If the system answers `above_ceiling`: **there is no way to bypass it from the API**. Explain to the owner that
  the ceiling has to be raised in the deployment configuration (environment variables) and redeployed; the owner
  does that.
- FX rate: always between `OT_RC_FX_MIN` and `OT_RC_FX_MAX` (absolute bounds of the configuration), even with
  `force`.

## Common errors

| Response                                  | What it means / what to do                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `401 unauthenticated`                     | Wrong token (was the release one used?) or empty. Check the secret file.                            |
| `404 not_found`                           | Endpoints disabled (no token configured or gate off). Notify the owner.                             |
| `429 rate_limited`                        | Too many attempts: wait one minute.                                                                 |
| `400 invalid_body`                        | Extra, missing or wrongly typed field (`fields` says which).                                        |
| `400 invalid_amount`                      | USD amount with more than 2 decimals, zero, negative or with an exponent.                           |
| `400 order_exceeds_day`                   | The per-order cap would be higher than the daily one.                                               |
| `400 above_ceiling`                       | Above the ceiling: the owner raises it in the deployment configuration.                             |
| `400 no_change`                           | These are already the values in force.                                                              |
| `400 invalid_effective_until`             | Past date, no time zone, or more than 30 days ahead.                                                |
| `400 invalid_rate` / `rate_out_of_bounds` | Malformed rate (max. 6 decimals) or outside `OT_RC_FX_MIN`–`OT_RC_FX_MAX`.                          |
| `400 invalid_source_url`                  | The BCB https URL is missing (max. 300 characters).                                                 |
| `400 invalid_rate_date`                   | Future date, more than 7 days old, or invalid.                                                      |
| `409 fx_change_too_large`                 | Change > ±10 %: **do not force**; notify the owner and wait for their OK.                           |
| `400 force_reason_too_short`              | With `force` the `reason` needs at least 20 characters.                                             |
| `409 request_id_conflict`                 | That `request_id` was already used with other data: use a new one (or repeat the original exactly). |

## Alerts Finance may see

- "[RC] Tipo de cambio USD/BOB actualizado" (`rc.fx_rate.changed`): every change of value.
- "[RC] Tipo de cambio USD/BOB desactualizado" (`rc.fx_rate.stale`): the stored rate is more than 72 hours old;
  it is still used (sales are not stopped) but procedure A must be run.
- "[RC] Topes de compra automática modificados" / "…se restauraron los anteriores" (`rc.limits.changed` /
  `rc.limits.reverted`).
