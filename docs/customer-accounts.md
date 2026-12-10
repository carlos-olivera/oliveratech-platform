# Customer accounts ("Mi cuenta")

## Resumen

- **Cliente automático:** al primer pago verificado de un lead (webhook firmado de Kaia Pay) el código crea el
  cliente (`cus_…`), su contacto inicial (correo o teléfono del lead, y el correo de administración confirmado
  por escrito para el aprovisionamiento) y la suscripción (`sub_…`) con su vencimiento. Nunca hay renovación
  automática (`auto_renew` siempre `false`, garantizado por la base de datos). La razón social y el NIT no se
  capturan en la cotización: se crea una tarea `account_review` para que el directorio los complete.
- **Sin contraseñas:** se ingresa a `/cuenta` con un código de 6 dígitos enviado por correo (Resend) a un
  contacto de un cliente existente, o con Google (opcional, apagado por defecto). Sesiones cortas
  (12 h máx., 30 min de inactividad), cookie `__Host-ot_session`, protección CSRF.
- **Mi cuenta:** suscripciones (dominio, plan, usuarios, vencimiento, días restantes), facturas y comprobantes,
  solicitudes, conversaciones (solo canal y fecha), contactos. "Renovar" / "Sumar usuarios" crean una cotización por el camino
  existente (precios solo de la tabla de precios), muestran las condiciones vigentes con aceptación explícita
  y emiten el QR de Kaia Pay. Los cambios sensibles (contactos, razón social/NIT, dominio) **solo** abren un caso
  para una persona.
- **Asistente web:** el botón "Hablar con el asistente" crea un enlace de un solo uso (15 min) que abre el
  agente web (rol `web_attention`) ya identificado; sus herramientas de cuenta actúan solo sobre ese cliente.
- **Portal en su propio origen** (p. ej. `https://cuenta.example.bo`), nunca el del sitio web.
- **Recordatorios:** 30/15/7/1 días antes del vencimiento (días calendario de La Paz). Correo en todos los
  hitos, WhatsApp solo el día 1 con una plantilla de utilidad aprobada. Por defecto **todo espera aprobación
  del directorio** (`RENEWAL_REMINDERS_REQUIRE_APPROVAL=true`).
- **Reglas resueltas por el dueño (6 dic 2026, §12):**
  - **OTP directo:** el código de acceso por correo se envía sin aprobación; es la única excepción documentada a
    "todo mensaje saliente necesita aprobación" (`AUTH_OTP_DIRECT_SEND=true`; con `false` el ingreso por correo
    queda desactivado).
  - **Asientos a mitad de período:** sumar usuarios antes del vencimiento abre un caso para una persona (sin
    prorrateo, no es autoservicio).
  - **NIT y razón social en facturas:** cada factura/comprobante guarda su propia copia de la razón social y el NIT
    y se conserva **unos 5 años** desde su fecha, **por confirmar con un abogado**; el borrado de un cliente no los
    quita y nada los elimina automáticamente.
  - **Sin acceso de solo lectura por dominio:** Google solo sirve para un correo de contacto verificado; ser usuario
    del dominio (`hd`) no da acceso.
  - **Correo de administración confirmado en la compra:** queda verificado (recibe los recordatorios aunque nunca
    haya ingresado).
  - **Baja y borrado:** pedirlo abre un caso humano; primero se cancela el servicio en proveedor reseller y recién después
    se borran los datos (`erase-subject` no avanza mientras haya una suscripción sin cancelar).
  - **Fusión de clientes:** manual.

## 1. Decisions taken where the brief left a choice

| Topic                        | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Column naming                | Primary keys are `id` with prefixes `cus_`, `cct_`, `sub_`, `inv_`, `otp_`, `ses_`, `rmd_` (repo convention); references are `customer_id`, `order_id`, …                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| When the customer is created | At the first **recorded** verified payment of a lead (also when that payment is held for review). Applied **after** the payment transaction commits (post-commit hook in the payment worker) plus an idempotent sweep (`AccountService.sync`, every 5 min and on boot, `pnpm board accounts-sync`): an account bug can never block or roll back a verified payment. `customer_order_links` (PK = order id) makes it exactly-once.                                                                                                                                                                                                               |
| NIT / legal name             | Orders and quotes capture neither (workspace facts are `{ domain }` only). The customer is created with nulls and an `account_review` task (`customer_billing_data_missing`); the board fills them with `pnpm board customer-set-billing`. Every invoice/receipt row keeps its own snapshot (`legal_name`, `nit`, migration 006): taken at creation from the order's billing identity when present (automatic SIAT issuance, migration 007) or from the customer record, backfilled when the board records the data later (only where still null), never overwritten (except a board re-issue after void, which writes a new current document). |
| Held payments                | A payment held for review (late / expired quote) creates the customer and a receipt but **no** subscription (`effect = held_for_review`). After review: `pnpm board subscription-apply-order <orderId>`.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Subscription start / expiry  | New: starts at the payment, expires `+ term` calendar months (La Paz wall time, month-end clamped). Renewal: `max(current expiry, payment) + term` (no retroactive coverage). Status `pending` until the order is `active` (provisioned); manual provisioning: `pnpm board subscription-activate <sub> --vendor-ref <reseller provider id>`.                                                                                                                                                                                                                                                                                                         |
| "Sumar usuarios"             | A renewal quote with more seats (new total from the next term). Mid-term additions need proration, which the price tables do not express, so they are a case for a human (`seats_now`). Seat reductions are not self-service either. **Approved rule** (owner, 6 Dec 2026).                                                                                                                                                                                                                                                                                                                                                                     |
| Renewal of our own tenant    | The workspace plugin holds domains whose MX already points at the suite (transfer flow). Only through `AccountService.createRenewalQuote` (portal / customer-scoped agent, internal `renewalOf`) and only for the customer's **active** subscription with the **same SKU and domain and not fewer seats** is that single reason dropped (`renewal_of_own_subscription`); caps, other holds and policies still apply. The generic `create_quote` never gets it. A paid renewal that changes the SKU or reduces seats is **held** (`renewal_changes_plan_or_reduces_seats`, board applies with `subscription-apply-order`).                       |
| Portal path                  | `/cuenta`, served by this service on `ACCOUNT_PORTAL_ORIGIN`, which must be its **own origin** (boot fails if it equals the public website or a widget origin).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Style                        | No brand tokens exist in this repo: neutral dark navy / white, system fonts, no external resources.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Audit                        | Reuses the append-only `audit_log` (tool = `account:<event>`, role `customer`/`board`/`system`/`agent`) with pseudonymous actors only (`customer:cus_…`, `email:<HMAC prefix>`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Cases                        | Reuses `cases` with a new category `account_change` (+ `account_review` board task). Only the board can resolve it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Document storage             | No storage exists yet: `DocumentStorage` port with a **not-configured** adapter. Invoice PDFs show "documento aún no disponible" until an adapter exists; receipts are printable HTML rendered from charge data.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Reminder link                | Plain `ACCOUNT_PORTAL_ORIGIN/cuenta` (no token): reminders sit in the outbox for approval and can be forwarded; sign-in is by code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Multiple accounts per e-mail | The session is bound to one contact; the dashboard offers "Cambiar de cuenta" among customers where the same e-mail is an active contact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## 2. Data model (migrations `005_customer_accounts.sql` and `006_invoice_billing_identity.sql`, additive)

```mermaid
erDiagram
  leads ||--o| customers : "origin lead"
  orders ||--o| customer_order_links : "applied once"
  customers ||--o{ customer_contacts : has
  customers ||--o{ subscriptions : has
  customers ||--o{ invoices : has
  charges ||--o{ invoices : "receipt / invoice"
  customers ||--o{ customer_sessions : has
  subscriptions ||--o{ renewal_reminders : "per cycle+milestone"
  outbox ||--o| renewal_reminders : queued
  customers ||--o{ handoff_links : "customer-scoped"
  customers ||--o{ web_conversation_links : "agent binding"
```

| Table                    | Notes                                                                                                                                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `customers`              | legal name, NIT (digits, `^[0-9]{5,20}$`), primary domain, `lead_id` UNIQUE, `created_from_order_id`, status `active/suspended/closed`, `erased_at`; UNIQUE (nit, domain) when both set                                                                                  |
| `customer_contacts`      | kind `email/phone`, normalized value, role `admin/billing`, `verified_at`, `removed_at`; UNIQUE active (customer, kind, value)                                                                                                                                           |
| `subscriptions`          | domain, product type + catalogue SKU, seats, `term_months`, starts/expires, `vendor_order_ref`, `auto_renew` NOT NULL DEFAULT false **CHECK (auto_renew = false)**, status `pending/active/suspended/cancelled`, `created_from_order_id` UNIQUE, `last_renewal_order_id` |
| `invoices`               | kind `invoice/receipt`, SIAT number, CUF (manual records; 007 also allows automatic rows with job + PDF), `issued_on` (La Paz date), opaque `pdf_ref`; UNIQUE (charge, kind); `legal_name` / `nit` snapshot (006), kept on erasure                                       |
| `customer_order_links`   | order → customer, subscription, effect (`customer_only`, `subscription_created`, `subscription_extended`, `held_for_review`)                                                                                                                                             |
| `auth_otp_challenges`    | HMAC of e-mail, code and IP only; attempts/max; at most one open challenge per e-mail (partial UNIQUE index)                                                                                                                                                             |
| `customer_sessions`      | sha256 of the token, customer, contact, method, last seen, absolute expiry, revocation; 006 requires a contact on new rows (CHECK `contact_id IS NOT NULL OR revoked_at IS NOT NULL`, `NOT VALID`)                                                                       |
| `renewal_reminders`      | UNIQUE (subscription, cycle expiry, milestone, channel, contact): job idempotency; `queued` (with outbox id) or `skipped` (with reason)                                                                                                                                  |
| `outbox` (+2 columns)    | `contact_id`, `subscription_id`                                                                                                                                                                                                                                          |
| `handoff_links` (004)    | + `customer_id`, `thread_id` nullable, reason `account`, CHECK (thread or customer)                                                                                                                                                                                      |
| `web_conversation_links` | + `customer_id` (customer binding of a web-agent conversation)                                                                                                                                                                                                           |

Memory and Postgres adapters implement the same ports; `test/integration/accounts-postgres.test.ts` checks
parity, concurrency, 005 on top of 001–004 and 006 on top of 001–005.

## 3. Lifecycle

```mermaid
sequenceDiagram
  participant KP as Kaia Pay (signed webhook)
  participant PE as PaymentEventService
  participant AS as AccountService
  participant F as FulfillmentService
  participant B as board
  KP->>PE: charge.paid
  PE->>PE: ledger + order paid + invoice_due (one transaction)
  PE->>AS: applyPaidOrder (after commit; sweep retries)
  AS->>AS: customer (once per lead) + contacts + subscription (pending) + receipt + link
  AS-->>B: account_review: customer_billing_data_missing
  PE->>F: advance (provisioning)
  F->>AS: onOrderActive → subscription active, vendor ref, confirmed admin e-mail contact (verified)
  B->>AS: record-invoice (SIAT number, CUF, pdf ref) → resolves invoice_due (manual path)
```

Renewal (portal, customer-scoped agent or any sales agent with `operation: renewal`) goes through
`QuoteService.createQuote` → `acceptTerms` → `ChargeService.issueCharge`, then the same webhook path; on payment
the matching subscription (same customer, product type and domain) is extended.

### SIAT invoicing (automatic)

With `INVOICING_ENABLED=true` the payment transaction writes an invoice job instead of the `invoice_due` task; the
invoice is requested from the invoicing provider by e-mail, and its PDF reply is validated, stored and e-mailed to
the customer ([siat-invoicing.md](siat-invoicing.md)). The renewal acceptance form in Mi cuenta asks for the
billing data (NIT or CI and razón social, prefilled from the customer record) before the QR; both may be left
blank — "Si no nos das NIT y razón social, no emitimos factura." — and the order is then "sin factura" (no invoice
is requested; Mi cuenta shows "Sin factura (no se proporcionó NIT ni razón social)" on its receipt and
subscription; see [siat-invoicing.md §17](siat-invoicing.md)). Mi cuenta lists
automatic invoices with the PDF download (`/cuenta/documentos/<inv>`, owner only; the number is shown when the
provider stated it) and marks voided ones. `record-invoice` still works as the manual path when invoicing is off
or a human took over; it is refused while an automatic document exists or a request waits for the provider within
its SLA (and cancels jobs that never reached the provider, need review, or passed their SLA).

## 4. Authentication (no passwords)

### E-mail one-time code

1. `POST /cuenta/ingresar` (Origin + CSRF). Generic answer always: _"Si el correo está registrado, te enviamos un
   código de acceso."_ A code is created only if the e-mail is an active contact of a non-closed customer.
2. Code: `randomInt` 6 digits; stored as `HMAC(AUTH_CODE_PEPPER, otp:<challengeId>:<code>)`; TTL
   `AUTH_OTP_TTL_MINUTES` (10); `AUTH_OTP_MAX_ATTEMPTS` (5) counted by one conditional UPDATE before comparing
   (constant time); a new challenge invalidates the previous one; consumption is a conditional UPDATE (one wins).
3. Sent **directly** with Resend (not via the outbox), not awaited (response time does not depend on the
   provider). Contains only the code and a warning.
4. Success marks every active contact with that address verified and starts a session.

| Limit                       | Default         | Where                                               |
| --------------------------- | --------------- | --------------------------------------------------- |
| codes per e-mail / 15 min   | 3               | DB count, silent (generic answer: no oracle)        |
| codes per e-mail / day      | 10              | DB count, silent                                    |
| requests per IP / 15 min    | 10              | in-process, answered openly ("demasiados intentos") |
| requests per IP / day       | 50              | in-process                                          |
| wrong codes per IP / 15 min | 3× per-IP limit | in-process                                          |

The IP is the socket address, or the **last** `X-Forwarded-For` entry with `TRUST_PROXY=true` (same rule as #10).

> **Resolved (owner, 6 Dec 2026) — exception to "every outbound message needs approval".** A sign-in code that
> waits for approval is useless, so the OTP e-mail is sent directly. It is the **single** documented exception:
> user-initiated, security-only content, no marketing, only to an existing contact. `AUTH_OTP_DIRECT_SEND=true`
> (default); the flag stays so it can be turned off, which disables e-mail sign-in (Google stays possible if
> enabled).

### Sessions

32 random bytes (base64url) in `__Host-ot_session; Path=/; HttpOnly; Secure; SameSite=Lax`; only sha256 stored.
Absolute `SESSION_ABSOLUTE_HOURS` (12), idle `SESSION_IDLE_MINUTES` (30). New token on every login (the old
one presented by the browser is revoked) and on account switch; logout revokes. Each request re-checks the
customer (not closed/erased) and the contact (not removed). Every session is bound to a contact: a session
without one (only possible from the removed hosted-domain sign-in) is revoked as invalid (`no_contact`).

### CSRF

Every state change is a `POST` that must (a) come from `ACCOUNT_PORTAL_ORIGIN` (`Origin`, or `Referer` when the
browser omits `Origin`; pages send `Referrer-Policy: same-origin`) and (b) carry a synchronizer token
`HMAC(key, "csrf:session:<id>")` (or bound to the `__Host-ot_login` nonce before login). SameSite=Lax is a
third layer. The only state-changing `GET` is the Google callback, protected by state + PKCE.

### Google (OIDC), off by default

`AUTH_GOOGLE_ENABLED=true` + client id/secret + `AUTH_GOOGLE_REDIRECT_URL` (must be
`<ACCOUNT_PORTAL_ORIGIN>/cuenta/google/callback`). Authorization code flow with PKCE S256, `state` and `nonce`
kept in an HMAC-signed 10-minute `__Host-ot_oidc` cookie. ID token verified with `jose` against Google's JWKS:
RS256, `iss` ∈ {`https://accounts.google.com`, `accounts.google.com`}, `aud` = client id, `exp`, `nonce`,
`email_verified = true`. Entitlement — the only one: the e-mail is a **verified** contact of a customer with an
active subscription **and** Google is authoritative for it (`@gmail.com`, or its domain equals the token's `hd`) —
a consumer Google account created with a company address stays "verified" after its owner loses the mailbox.
The session is always bound to that contact. The `hd` claim alone never entitles anyone: there is **no**
domain-wide or read-only access (owner decision, 6 Dec 2026). Unverified contacts sign in by e-mail code first.

## 5. Portal routes (`/cuenta`, only with `ACCOUNT_PORTAL_ENABLED=true`)

| Route                                       | Method | Purpose                                                    |
| ------------------------------------------- | ------ | ---------------------------------------------------------- |
| `/cuenta`                                   | GET    | login, or the dashboard                                    |
| `/cuenta/ingresar`, `/cuenta/verificar`     | POST   | request / verify code                                      |
| `/cuenta/google`, `/cuenta/google/callback` | GET    | Google sign-in                                             |
| `/cuenta/salir`, `/cuenta/cambiar`          | POST   | logout, switch account                                     |
| `/cuenta/renovar`                           | POST   | renewal quote (seats ≥ current, term from the catalogue)   |
| `/cuenta/cotizacion/<quo_…>`                | GET    | quote, exact policy texts, QR when issued                  |
| `/cuenta/cotizacion/<quo_…>/aceptar`        | POST   | explicit acceptance (checkbox) → QR                        |
| `/cuenta/documentos/<inv_…>`                | GET    | receipt (HTML) or invoice PDF (storage port)               |
| `/cuenta/solicitud`                         | POST   | change or erasure request → case + `account_review` task   |
| `/cuenta/agente`                            | POST   | customer-scoped handoff → `PUBLIC_WEB_BASE_URL/?h=<token>` |

Every response: `Cache-Control: no-store`, CSP `default-src 'none'; style-src 'self'; img-src 'self' data: https:;
form-action 'self' <website origin>; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY`,
`nosniff`. No JavaScript, no CDN, every value HTML-escaped, ids only (never e-mails) in URLs. Other customers'
ids → 404. The quote page refuses acceptance if any policy changed after the quote (new quote needed).

## 6. Web agent scoping (extends #10)

`POST /cuenta/agente` mints a **customer-scoped** handoff (same `handoff_links` table: token sha256 only,
single use, `ACCOUNT_HANDOFF_TTL_MINUTES` = 15, a new one revokes the previous, ≤ 10 per customer per day).
`resume_handoff` (customer-scoped links: **web_attention only**, whose conversation id is per visitor) returns `source_channel: 'account'`, the lead and minimal customer
context (customer id, legal name, subscriptions summary, open cases) and binds the conversation
(`X-Correlation-Id` → `web_conversation_links.customer_id`) for `ACCOUNT_AGENT_BINDING_HOURS` (2).

| Tool                     | Roles         | Capability        | Notes                                          |
| ------------------------ | ------------- | ----------------- | ---------------------------------------------- |
| `get_customer_account`   | web_attention | `account:read`    | contacts masked                                |
| `list_subscriptions`     | web_attention | `account:read`    |                                                |
| `request_renewal_quote`  | web_attention | `quote:create`    | existing quote path; no amounts in input       |
| `request_account_change` | web_attention | `account:request` | opens a case (also `erasure`); changes nothing |

None takes a customer id: without the binding they return `forbidden`, and a subscription of another customer
is `not_found`. A conversation already bound to one customer is never rebound to another (the second link is
refused). `create_handoff_link` (WhatsApp) cannot use the `account` reason.

## 7. Renewal reminders

`pnpm board renewal-reminders [--dry-run]` (schedule daily). For subscriptions `active`/`pending` expiring in
30/15/7/1 La Paz calendar days: e-mail to every **verified** admin/billing e-mail contact at each milestone (the
admin e-mail confirmed at purchase is verified from the start, so it gets them even if the customer never
signed in);
WhatsApp only at 1 day to the origin lead's WhatsApp handle with the utility template
`RENEWAL_REMINDER_WA_TEMPLATE` (parameters: `{{1}}` domain, `{{2}}` expiry date, `{{3}}` Mi cuenta link). Missing
template / channel / contact → a `skipped` row with the reason. Idempotent per subscription cycle, milestone,
channel and recipient. Text: absolute date, no amounts, no token, "No se renueva automáticamente".

| `RENEWAL_REMINDERS_REQUIRE_APPROVAL` | What happens                                                                                                                                                                                                                                                         |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true` (default)                     | Every item is `pending_approval` + `draft_approval` task; nothing leaves until `pnpm board approve-draft`.                                                                                                                                                           |
| `false`                              | The normal send policy decides: a transactional reminder is sent automatically **only** if the lead has a recorded transactional opt-in (or, on WhatsApp, a customer-initiated thread) and no open money/legal case; otherwise it is still a draft. Marketing never. |

At delivery (approval or auto) the reminder is refused as `reminder_stale` if the subscription was renewed,
cancelled or already expired, or the contact was removed. E-mail goes through the `EmailSender` port
(`NOTICES_EMAIL_FROM`).

## 8. Board operations

`accounts-sync`, `record-invoice <orderId> <siat> <cuf> [--pdf-ref]`, `customer-set-billing <cus> [--legal-name]
[--nit]`, `customer-contact-add <cus> email|phone <value> admin|billing`, `customer-contact-remove <cct>`,
`subscription-apply-order <orderId>`, `subscription-activate <sub> [--vendor-ref]`, `subscription-cancel <sub>`
(records a cancellation already done at reseller provider; no vendor API call), `renewal-reminders`. All audited.

## 9. Privacy and retention

- Export (`export-subject`) includes the account (sessions without token hashes).
- Erasure is a **human case that cancels at reseller provider first** (owner decision, 6 Dec 2026):
  1. The customer (Mi cuenta → "Dar de baja la cuenta y borrar mis datos") or the web agent
     (`request_account_change` with `erasure`) **requests** it: an `account_change` case (money/legal, so
     outbound to the subject needs approval while open) and an `account_review` task
     `account_change:erasure` with the subscription ids and vendor order refs. Nothing is cancelled or erased.
     An open erasure case of the customer is reused.
  2. A human cancels the service at reseller provider, then `pnpm board subscription-cancel <sub>` for each
     subscription (status `cancelled` only, audited).
  3. `pnpm board erase-subject <leadId>`. While any subscription is not `cancelled` it does **nothing** and
     returns `{ deferred: true, reason: 'vendor_subscription_active', caseId, subscriptionIds, vendorOrderRefs }`
     (opening or reusing the erasure case): never a half-erasure.
  4. Once all are cancelled it completes: contacts, sessions, OTP challenges of the contact e-mails, reminders,
     customer-scoped outbox items and agent bindings are deleted; subscriptions lose their domain; the customer
     row becomes pseudonymous (`legal_name`, `nit`, `primary_domain` null, `closed`, `erased_at`).
- **Kept** on erasure: invoice/receipt rows **with their razón social / NIT snapshot** (ids, SIAT number, CUF,
  date, document reference), stored PDFs, order links, ledger. Intended retention: **about 5 years from
  `issued_on`** (`TAX_INVOICE_RETENTION_YEARS = 5`) — an operating assumption **to be confirmed with a lawyer**
  (por confirmar con un abogado); no statute is cited here. Nothing deletes them automatically and they are
  outside the `RETENTION_DAYS` purge. **Follow-up:** a later purge of invoice identity after that period waits for
  the legal confirmation.
- Purge (`privacy:purge`): OTP challenges after 24 h; sessions 7 days after expiry/revocation; leads whose
  customer has a subscription expiring after the cutoff are not purged; an inactive customer with a subscription
  not cancelled yet is reported in `deferredLeadIds` (erasure case opened or reused), not erased. Audit rows
  follow the existing policy (kept, no PII).
- No new analytics events; `handoff_link_sent` accepts `source_channel: 'account'`.

## 10. Interaction with PR #10

Reuses `handoff_links` (+ `customer_id`), `resume_handoff`, `web_conversation_links` (+ `customer_id`), the
`web_attention` role, the client-IP rule and `PUBLIC_WEB_BASE_URL/?h=`. The WhatsApp handoff is unchanged;
`004` keeps its checksum. A link carrying a customer replaces an earlier link without one for the same
conversation.

## 11. What the owner must configure

1. Resend: verified sender domain; `RESEND_API_KEY`, `AUTH_EMAIL_FROM` (and optionally `NOTICES_EMAIL_FROM`).
2. `ACCOUNT_PORTAL_ENABLED=true`, `ACCOUNT_PORTAL_ORIGIN` (a dedicated https origin, e.g. `https://cuenta.example.bo`, that reaches this service at `/cuenta`),
   `AUTH_CODE_PEPPER` (≥ 32 random chars, secret manager; rotating it invalidates open codes and CSRF forms).
3. Google (optional): OAuth client "Web application" with redirect URI
   `<ACCOUNT_PORTAL_ORIGIN>/cuenta/google/callback`, scopes `openid email`; set the three variables and
   `AUTH_GOOGLE_ENABLED=true`.
4. WhatsApp: a **Utility** template (3 body parameters above) and `RENEWAL_REMINDER_WA_TEMPLATE`.
5. Schedule `pnpm board renewal-reminders` daily and keep `pnpm privacy:purge` daily.
6. Website: on `?h=` from Mi cuenta, behave as for #10 (pass `handoff_token`, strip `h`), and keep the ElevenLabs
   `X-Correlation-Id` header.
7. Document storage: with `STORAGE=postgres` fiscal documents live in `fiscal_documents` (migration 007);
   PDFs recorded manually with `record-invoice --pdf-ref` must use an `fdoc_…` reference to be downloadable.

## 12. Resolved decisions (owner, 6 Dec 2026)

The questions left open in the first version of this document were decided by the owner on 6 Dec 2026. They are
rules now, not questions:

1. **OTP sent directly.** The sign-in code e-mail is the single documented exception to "every outbound message
   needs approval" (user-initiated, security-only, no marketing). `AUTH_OTP_DIRECT_SEND=true` stays the default;
   the flag remains so it can be turned off, which disables e-mail sign-in.
2. **Mid-term seat changes open a human case** (`seats_now`): no proration, not self-service. More seats are
   self-service only as a renewal from the next term.
3. **NIT and legal name stay on invoices for about 5 years — to be confirmed with a lawyer.** Invoice/receipt rows
   snapshot `legal_name` and `nit` (migration 006; receipts at the first verified payment, SIAT invoices when
   recorded, backfilled when the board records the data later, never overwritten). Erasure pseudonymizes the
   customer row but keeps those fields and the stored PDFs. `TAX_INVOICE_RETENTION_YEARS = 5` from `issued_on` is
   an operating assumption, not a cited statute. No automatic deletion; a later purge of invoice identity is a
   follow-up that waits for the legal confirmation.
4. **No read-only access for the whole domain.** Google sign-in works only for a verified contact e-mail of a
   customer with an active subscription, where Google is authoritative for the address; the session is always
   bound to that contact. The hosted-domain (`hd`) sign-in, read-only sessions and their portal views were
   removed. `listByDomain` remains for account review (duplicate-domain board tasks) only.
5. **The admin e-mail confirmed at purchase counts as verified.** `adminEmail` / `accountEmail` of the order's
   confirmed provisioning values are stored verified (an existing unverified contact with that address is marked
   verified), at the first paid order and when the order becomes `active`. The lead's own e-mail/phone is not
   verified just because the lead exists.
6. **An erasure request opens a human case that cancels at reseller provider** (§9): request → case + board task with
   vendor refs; the human cancels at the vendor and runs `subscription-cancel`; `erase-subject` defers while any
   subscription is not cancelled and completes afterwards, keeping invoices with their NIT/legal-name snapshot.
7. **Merging customers stays manual.** There is no merge feature; two customers of the same company (two leads)
   are handled by a person.
