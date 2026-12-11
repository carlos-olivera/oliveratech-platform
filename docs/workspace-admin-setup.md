# Google Workspace admin setup after the reseller provider order

[Español](workspace-admin-setup.es.md)

Behind `OT_RC_ADMIN_SETUP_ENABLED` (default `false`; needs `OT_RC_ENABLED=true`). With the flag off everything
behaves as before. Related: [reseller-provider-balance.md](reseller-provider-balance.md) (order placement, balance
gate), [automatic-sale.md](automatic-sale.md) (licence-active notice).

## Why

A new Workspace order placed with the reseller provider (`POST /api/gapps/{region}/add.json`) waits in
`InActive` / `WAITING_FOR_ADMIN_DETAILS` until its admin account is created with
`POST /api/gapps/{region}/admin/add.json`. After that the order details show `Active` (order status such as
`FETCHING_TOKEN`) and Google e-mails the ALTERNATE address a "create your password" link. The platform never
handles, generates, stores, logs or sends a Google password (the call has no password parameter).

## Flow

1. **Before payment** (workspace admin step, double confirmation with read-back): `adminEmail` (on the domain),
   `adminFirstName`, `adminLastName` — asked as one short question in the same step as the e-mail: «¿Cuál es el
   nombre y apellido del administrador?». With the flag off the name fields are accepted but optional.
2. **`issue_charge` refuses** a NEW Workspace order (no payment gateway call, nothing charged) — right after the
   contact check (`datos_contacto_faltantes`, set_contact_details), so the questions keep the approved order
   (admin e-mail and names → invoice → contact → QR) — with
   `workspace_admin_data_missing` and `details = { missing: [...], invalid: [...], problems, customer_message,
next_step }` (`customer_message`: neutral Spanish, tú, built from the missing/invalid fields, e.g. «Para crear tu
   cuenta de administrador necesito tu nombre y apellido … Con eso genero tu QR.») when the
   admin e-mail / first name / last name are not confirmed, or when there is no contact e-mail OUTSIDE the
   customer's domain (`missing: ["contactEmail"]`, or `invalid: ["contactEmail"]` when the only one is on the domain
   or a subdomain).
3. **Data sent** to admin add: `order-id` (provider order id), `email-address` (admin), `first-name`, `last-name`,
   `alternate-email-address` = the order's **contact e-mail** (never asked twice; resolved from the contact e-mail
   confirmed in the order's contact step (`order_contacts`, set_contact_details), then the customer's account
   contacts — verified first —, the lead's e-mail handle and the invoice delivery e-mail: the first one outside the
   domain), `name` = razón social or the admin's full name, `company` = razón social → admin full name → domain,
   `zip` = `0000`. No `transfer-token` (transfers are handled separately). Request bodies and provider messages are
   never logged; the admin names stay in the order confirmation (erased with the subject).
4. **After the provider order succeeds** — direct activation after payment AND an order released later from the
   balance hold (`rc:release`), both through `FulfillmentService.provisionClaimed` — one `workspace_setups` row is
   written in the activation transaction (unique per order) and processed right after the commit.
5. **Account-created notice** (replaces the licence-active notice for new Workspace orders when the flag is on):
   sent ONLY after admin add succeeded, to the CONTACT e-mail (the admin mailbox cannot receive mail until MX
   points to Google), idempotency key `workspace-account-created-<orderId>`, counted as sent only when the e-mail
   provider accepted it. Text: `workspaceAccountCreatedEmailEs` in `src/domain/customer-copy.ts`.
6. **DNS watch** (`pnpm rc:workspace-setup`): TXT at the domain containing `google-site-verification=` and MX
   records that are all Google (`smtp.google.com`, `aspmx.l.google.com`, `*.aspmx.l.google.com`). Both present →
   `active`. We cannot see the console's "Verify" click; the records being published is our signal. Reminders to
   the contact e-mail at most once after 24 h and once after 72 h from the notice (listing only the missing
   record(s)); after 7 days without both records one `account_review` board task
   (`workspace_domain_not_verified`).

## State machine (`workspace_setups.status`)

```text
admin_pending ──admin add ok / details show the admin exists──▶ admin_created ──notice handled──▶ awaiting_domain_verification ──TXT + MX found──▶ active
      │
      └──permanent error / retries exhausted / data missing──▶ failed (board task)
```

The order state is unchanged (`active` = paid and placed at the reseller provider). Customer-facing output says
«activa / ya está activo» ONLY once the setup is `active` — the only completion signal the code has is the DNS
watch above (verification TXT and Google MX published); there is no other check, so until then the account is
"created, DNS pending" (`workspaceSetupDone` in `src/domain/workspace-setup.ts`):

| Setup status                                    | `get_order_status` / `find_my_order`                                                                                                                                      | Mi cuenta / templates                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `admin_pending`, `failed`                       | `active: false`; `customer_status` `activating` / `in_review`; `workspace_setup.customer_status_es` «en configuración»                                                    | «en configuración»; `license_active` template refused                                              |
| `admin_created`, `awaiting_domain_verification` | `active: false`; `customer_status` `dns_pending`; `customer_message` «ya creamos tu cuenta … faltan estos pasos de DNS» (below); `next_steps_es` (password link, TXT, MX) | «cuenta creada; falta verificar el dominio y activar el correo»; `license_active` template refused |
| `active`                                        | `customer_status` `active`, «¡Listo! … ya está activo.» (no confirmation-e-mail sentence: the setup sends no licence-active e-mail)                                       | unchanged                                                                                          |

`dns_pending` customer message (`customerStatusMessage` in `src/domain/order/customer-status.ts`): «Recibimos tu
pago y ya creamos tu cuenta de Google Workspace para {dominio}. Para empezar a usarla faltan estos pasos de DNS:

1. entra a admin.google.com con {admin} y crea tu contraseña con el enlace que te llegó a tu correo de contacto;
2. agrega el registro TXT de verificación que te muestra la consola; 3) agrega el registro MX (smtp.google.com,
   prioridad 1) para recibir correo. Si quieres, te ayudamos con estos pasos.» A record already seen by the DNS watch
   (`dns_txt_found_at` / `dns_mx_found_at`) is left out. `{admin}` is the admin address in `get_order_status` (same
   conversation, where the customer gave it) and «tu usuario administrador» in `find_my_order` (a new chat never gets
   personal data). The licence-active e-mail and WhatsApp notice are skipped (`skipped:workspace_setup` /
   `workspace_setup_pending`) for an order whose setup is not finished.

## Failure handling

- **Exactly once**: unique row per order; work is claimed under a lease (`FOR UPDATE SKIP LOCKED` on Postgres). A
  second trigger (replayed webhook, sweep, second instance) never calls admin add again once it succeeded or while
  it is in flight.
- **Transient** (no answer / timeout, HTTP 5xx or 429, unreadable 2xx, provider message saying "temporarily" /
  "try again", proxy not configured): retried with exponential back-off (1, 2, 4, 8 min …, max 1 h), up to 5
  attempts. **Before every retry** the order details are read back (`GET /api/gapps/{region}/details.json`): if
  the order no longer waits for its admin (e.g. `currentstatus=Active`, no `WAITING_FOR_ADMIN…`), the admin is
  treated as created and admin add is not called again. Details unreadable → no blind call; retried later.
  `attempts` and `next_attempt_at` are persisted, so a restart loses nothing.
- **Permanent** (provider `ERROR`, other 4xx, admin data missing, retries exhausted): `failed`, one
  `provisioning_failure` board task (`workspace_admin_setup_failed`, refs: reason code, provider order id,
  attempts — no personal data), no customer notice; the customer sees «en configuración». A person checks the
  provider panel, creates the admin by hand if needed and tells the customer.
- **Notice e-mail** failures are retried (back-off, 5 attempts); then an `escalation` task
  (`workspace_account_notice_failed`) and the DNS watch continues.
- After success the order details are read back and `currentstatus` / `orderstatus` are recorded on the row.

## Data

`migrations/012_workspace_setups.sql` (additive): `order_id` (PK → orders), `rc_order_id`, `status`, `attempts`,
`notice_attempts`, `next_attempt_at`, lease (`locked_until`, `lock_token`), `last_error_code` (reason code, no PII),
`provider_currentstatus`, `provider_orderstatus`, `admin_created_at`, `notice_sent_at`, `reminder_24h_sent_at`,
`reminder_72h_sent_at`, `escalated_at`, `dns_txt_found_at`, `dns_mx_found_at`, timestamps. No names, e-mail
addresses, provider messages or passwords. Privacy: erasure redacts the order confirmation (admin names) and facts
(domain); the row then stops being watched (`failed`, `order_redacted`). `exportSubject` lists the rows.

## Deploy runbook

1. Deploy the code with the flag OFF (`OT_RC_ADMIN_SETUP_ENABLED=false`, default) and run the migration:
   `pnpm migrate` (or `node dist/cli/migrate.js`) → applies `012_workspace_setups.sql`.
2. The contact step (`set_contact_details`, migration `011_order_contacts.sql`) stores a contact e-mail outside the
   customer's domain before the QR: web always, WhatsApp while `OT_WA_REQUIRE_CONTACT_EMAIL=true` (default). With
   that flag off, a WhatsApp buyer who gives only the number gets `workspace_admin_data_missing`
   (`missing: ["contactEmail"]`) once the admin setup flag is on.
3. Add the cron service (Railway cron, same image and environment as the app, Postgres, `OT_RC_ENABLED=true`):
   command `node dist/cli/rc-workspace-setup.js` (`pnpm rc:workspace-setup`; `--no-dns` skips the DNS watch),
   schedule `*/15 * * * *`. The server also retries due admin calls and notices every 5 minutes.
4. Set `OT_RC_ADMIN_SETUP_ENABLED=true` and redeploy. Agents now ask the admin's first and last name in the admin
   step.
5. Watch the board for `workspace_admin_setup_failed`, `workspace_account_notice_failed` and
   `workspace_domain_not_verified`. Rollback: set the flag to `false` (rows stay; nothing else reads them).

## Follow-ups

- WhatsApp «cuenta creada» notice once the template is approved by Meta (not built now; today the notice goes by
  e-mail to the contact e-mail only).
- Confirm on the next real order that any provider status other than Active means the admin is still pending.
