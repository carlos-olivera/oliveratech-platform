# Automatic sale (happy path)

[English](automatic-sale.md) · [Español](automatic-sale.es.md)

Owner decision: when a customer pays and the reseller provider balance covers the order, the sale completes with no
human and no CLI — verified Kaia Pay `charge.paid` → order paid → balance gate → reseller provider order → invoice request to
the provider → service active → customer notified. Without balance the order waits in `awaiting_balance` for
the finance release ([reseller-provider-balance.md](reseller-provider-balance.md)); every non-happy case (caps, review
holds, mismatches, failures) still goes to humans.

## 1. "Licence active" notice — one shared path

Every order of the gated product (`workspace`, `OT_RC_ENABLED=true`) that becomes `active` gets the notice,
whether it was activated **instantly after payment** or by the **finance release**: both run
`FulfillmentService.provisionClaimed`, and the release service no longer sends anything itself.

```text
provisioning → active  (one transaction)
  ├─ provisioning result, lead won, order active
  └─ order_notices row (order, 'license_active')   ← unique per order: exists iff the activation committed
after the commit
  ├─ accounts.onOrderActive (subscription active, confirmed admin e-mail recorded)
  └─ LicenseActiveNotifier.afterActive → claim the row (lease) →
       e-mail "Tu licencia ya está activa"   (idempotency key license-active-<orderId>)
       WhatsApp hook (template LICENSE_ACTIVE_WA_TEMPLATE, at most once)
sweep (every 5 min with the reseller provider housekeeping, and `pnpm rc:sla-check`) → rows left pending
```

- **Exactly once.** The row is written in the activation transaction (migration `010_order_notices.sql`, UNIQUE
  `(order_id, kind)`): a second `advance`, a redelivered `charge.paid` or a second release run cannot create
  another one (the order is already `active`, and the insert is `ON CONFLICT DO NOTHING`). Processing claims the
  row atomically (`FOR UPDATE SKIP LOCKED` + lease token), so concurrent post-commit calls and sweeps on several
  replicas send nothing twice.
- **E-mail** to the customer's e-mail on file: the contact e-mail confirmed for the purchase before the QR
  (`set_contact_details`), else account e-mail contacts (verified first), else the lead's e-mail handle, and only as a
  last resort an address on the order's new domain (e.g. the admin e-mail confirmed for provisioning, a mailbox that
  does not exist until the customer creates it), with the e-mail service idempotency key
  `license-active-<orderId>`: a retry after a crash between "sent" and "recorded" is delivered once. Transient
  failures are retried with back-off (1, 2, 4, 8 … min, ≤ 1 h) up to 5 attempts, then the row is `failed` and an
  `escalation` board task (`license_active_notice_failed`) tells a human. No address on file, or no e-mail
  provider configured, is final (`no_customer_email`, `email_not_configured`; logged).
- **WhatsApp** at most once: the step is marked `in_progress` before the call; a crash mid-send is recorded as
  `interrupted` and never repeated (WhatsApp has no idempotency key; a duplicate is worse than a miss — the
  e-mail still goes).
- **Never blocks the activation.** All of it runs after the commit and never throws; a crash after the commit
  leaves the row `pending` for the sweep.
- The row holds ids, reason codes and timestamps only (no address, name or text). With `OT_RC_ENABLED=false`
  nothing changes (no notifier, no rows).

### Stalled activations (crash between the payment commit and `advance`)

The payment worker runs `advance` after its commit. If the process dies in between, the order would stay
`paid` (data confirmed) or `data_confirmed` with no one to move it. Every 5 minutes (with the account sync)
`FulfillmentService.resumeStalled` re-runs `advance` for such orders older than 10 minutes. It is safe to
repeat: transitions are compare-and-set, the gate re-reads the live balance under its lock and the
`rc_order_attempt` row is unique per order. Orders in `provisioning` (a reseller provider call may have happened) and held
orders are never touched.

### Renewals are always completed by a person

A paid workspace **renewal** (annual or monthly, generic `create_quote` or "Mi cuenta") never reaches the balance
claim nor the reseller provider: the provider's add-order call must never be used to renew and no renew call is
integrated yet. The guard is in the application layer (`FulfillmentService.requiresManualRenewal`, from the
plugin's `lifecycle.manualRenewal`):

- **In the payment transaction** the order goes `paid → awaiting_human` (`renewal_requires_manual`) with ONE
  `account_review` task (reason `renewal_requires_manual`, refs order/lead/quote). Any reservation of the order
  is released (ledger `reservation_release`, detail `held:renewal_requires_manual`) instead of pinned, and its
  gate stops counting toward the daily cap. The invoice job written in the same transaction stands; the
  customer still gets `payment_confirmed`; the account step records `held_for_review` (subscription untouched).
- **`advance`** (data confirmation, the stalled sweep) and the **finance release run** (`awaiting_balance`) apply
  the same hold to renewals paid before this guard existed (`held: renewal_requires_manual` in the run result;
  pinned reservations released). Defence in depth: the reseller provider adapter refuses `operation=renewal`
  (`renewal_requires_manual`) and a missing term (`rc_term_missing`) without any provider call.

Manual completion: renew the subscription at the reseller provider panel for the order's term and seats, then
`pnpm board subscription-apply-order <orderId>`, which extends the subscription by the order's term (from the
current expiry, or from the payment if already expired) and records the order as its last renewal; tell the
customer and resolve the task. The order itself stays `awaiting_human` as the record of the manual step.

## 2. WhatsApp `service_activated`

See [whatsapp.md §4](whatsapp.md). `LICENSE_ACTIVE_WA_TEMPLATE` (empty = off) names a UTILITY template, language
`WHATSAPP_TEMPLATE_LANGUAGE`, body `{{1}}` customer name (order billing legal name → customer legal name → lead
name → `cliente`), `{{2}}` domain, `{{3}}` plan title, `{{4}}` number of users. It is sent through
`MessagingService.send` → send policy (`license_active` is a system template: `never` unless the order is
`active`; `auto` in a customer-initiated thread or with transactional opt-in, otherwise a board draft) → outbox →
`WhatsAppOutbound`, only to a lead whose contact channel is WhatsApp. It is a no-op while the variable is unset
or WhatsApp Manager does not report the template **APPROVED** in category **UTILITY** for that language
(`GET /{WABA_ID}/message_templates?name=…&fields=name,status,category,language`, cached 10 min, fail closed on
any error; re-checked at delivery).

## 3. End-to-end trace

Production configuration assumed for "automatic": `PAYMENT_PROVIDER=kaia-pay` with the webhook secret,
`OT_RC_ENABLED=true` with credentials, proxy, plan map and customer id, `INVOICING_ENABLED=true` with
`INVOICING_PROVIDER=email`, provider/issuer/product codes, `INVOICE_INBOUND_ENABLED=true`,
`INVOICE_EMAIL_DIRECT_SEND=true`, Resend configured, WhatsApp enabled with approved templates.

| #   | Step                                                                                            | Where                                                                                       | Automatic in production config?                                                                                                                                 | Human / CLI / board needed when                                                                                                                                                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Kaia Pay webhook: HMAC over `{t}.{raw body}`, 5-min tolerance, dedupe by event id, 200 fast     | `PaymentEventService.ingest`, `payment_events`                                              | Yes (worker kicked per event and every 30 s)                                                                                                                    | Never on the happy path; unverifiable → 401                                                                                                                                                                                                                      |
| 2   | Charge paid: exact amount/currency, ledger `payment_received`, order `paid`, reservation pinned | `PaymentEventService.onPaid` (one transaction)                                              | Yes                                                                                                                                                             | Mismatch, unknown charge, late payment → `payment_review` task; a redelivered event is idempotent; a REAL extra payment → ledger `extra_payment_received` (refund due), `refund_request` case for the board, one e-mail to the customer (see §2 below the table) |
| 3   | Invoice enqueued in the same transaction (or nothing for "sin factura")                         | `enqueueInvoiceInTx`                                                                        | Yes (`invoice_jobs` row)                                                                                                                                        | `INVOICING_ENABLED=false` → `invoice_due` task (manual invoice, `pnpm board record-invoice`)                                                                                                                                                                     |
| 4   | Customer + subscription (pending) from the paid order                                           | `AccountService.applyPaidOrder` post-commit + 5-min `accounts.sync`                         | Yes                                                                                                                                                             | First purchase of a customer always opens an `account_review` task `customer_billing_data_missing` (non-blocking; see §4 C)                                                                                                                                      |
| 5   | `payment_confirmed` message                                                                     | `PaymentEventService.afterPaid` → `MessagingService.send`                                   | WhatsApp leads with a customer-initiated thread (or transactional opt-in): yes, utility template                                                                | No thread/opt-in → board draft; web/e-mail leads: e-mailed to the order's confirmed contact e-mail (`sent` only if the e-mail provider accepted it; else `failed`, see §4 A)                                                                                     |
| 6   | Data confirmation precondition (domain + admin e-mail, read back)                               | `confirm_provisioning_data` (sales / web agent over MCP)                                    | Yes — done by the agent before or after payment, no human                                                                                                       | Renewals are held for a person at payment (see §1, §4 B)                                                                                                                                                                                                         |
| 7   | Balance gate: live balance − other reservations, USD caps × FX, double-buy guard row            | `RcBalanceService.claimActivation`                                                          | Yes                                                                                                                                                             | Not covered / unreadable → `awaiting_balance` (finance release); over caps / attempt exists → `awaiting_human`                                                                                                                                                   |
| 8   | Reseller provider order (`add`, `auto-renew=false`), ledger, reservation consumed               | workspace provisioner → `HttpResellerProviderClient`, `onProvisionedIn`                     | Yes                                                                                                                                                             | Provider refuses / times out → `failed` + `provisioning_failure` task; auto-renew ON → `escalation` task                                                                                                                                                         |
| 9   | Order `active` + `order_notices` row (same transaction)                                         | `FulfillmentService.provisionClaimed`                                                       | Yes (**new**)                                                                                                                                                   | —                                                                                                                                                                                                                                                                |
| 10  | Subscription `active`, confirmed admin e-mail stored                                            | `AccountService.onOrderActive` post-commit + sweep                                          | Yes                                                                                                                                                             | —                                                                                                                                                                                                                                                                |
| 11  | Licence-active e-mail to the customer                                                           | `LicenseActiveNotifier` post-commit + 5-min sweep                                           | Yes (**new** for the instant path; before this change only the release path sent it)                                                                            | No e-mail on file / provider unset → logged; 5 failed attempts → `escalation` task                                                                                                                                                                               |
| 12  | Licence-active WhatsApp (`service_activated`)                                                   | `WhatsAppLicenseActiveHook` → send policy → outbox → `WhatsAppOutbound`                     | Yes when `LICENSE_ACTIVE_WA_TEMPLATE` is set, Meta reports it APPROVED/UTILITY, the lead is on WhatsApp with a customer thread or opt-in (**new**; was a no-op) | No thread/opt-in → board draft; not approved / unset → skipped                                                                                                                                                                                                   |
| 13  | Invoice request e-mail to the provider (fixed format, single configured address, any hour)      | `InvoiceIssuanceService` worker (kicked after commit, every 60 s)                           | Yes                                                                                                                                                             | No product code for the SKU, amounts not reconciling, no billing identity → `needs_review` / `invoice_due`; provider SLA exceeded → `invoice_due`                                                                                                                |
| 14  | Provider reply (PDF) via Resend Inbound (Svix-verified), sender auth, match, PDF checks         | `POST /webhooks/email/resend` → `InvoiceInboundService`                                     | Yes                                                                                                                                                             | Unmatched, no/multiple PDF, unauthenticated sender, bounce → `invoice_due`                                                                                                                                                                                       |
| 15  | Invoice delivery e-mail to the customer (PDF attached)                                          | outbox `invoice_delivery` → `MessagingService.deliverInvoiceEmail`                          | Yes with `INVOICE_EMAIL_DIRECT_SEND=true` (retried by the worker, never sent twice)                                                                             | Default `false` → `pnpm board approve-draft`; 5 failures / no address → `invoice_due`                                                                                                                                                                            |
| 16  | Crash recovery                                                                                  | payment events 30 s; `accounts.sync` + `resumeStalled` 5 min; notices 5 min; invoice worker | Yes (`resumeStalled` is **new**)                                                                                                                                | An order left in `provisioning` (provider call may have happened) stays for humans by design                                                                                                                                                                     |

**Duplicate vs extra payments (step 2).** The same provider event delivered again (same event id, or the same charge
without a different provider payment reference) is idempotent. A REAL extra payment — another provider payment of an
already-paid charge, a payment of another charge of an order that is already paid, or a payment for a cancelled order —
is never dropped and never refunded automatically: it is recorded as ledger kind `extra_payment_received`
(`refs.refundDue=true`, `refs.extraReason`; received money in the settlement reconciliation, never order revenue, no
invoice), opens a `refund_request` case escalated to the board (task reason `case_refund_request`) and e-mails the
customer once — the contact e-mail first, never the admin mailbox of a domain that is not active yet: «Hola: recibimos
un pago adicional para tu pedido {ref}. No tienes que hacer nada: te lo devolvemos dentro de 48 horas. Si tienes
dudas, responde a este correo.» A person makes the refund and the board writes the reversal. Idempotent per
(provider, charge, payment reference).

No CLI is part of the happy path: `pnpm board record-invoice` (invoicing off), `pnpm board accounts-sync`
(the server already sweeps), `pnpm rc:release` / `POST /admin/rc/release-pending` (only for `awaiting_balance`)
and `pnpm board approve-draft` (only drafts) are for the other cases.

## 4. Open points that need an owner decision (not implemented)

- **A. Payment confirmation for e-mail / web leads — resolved.** The web chat/voice has no outbound push, so an
  order notice (payment confirmation, QR link, quote summary, purchase details) for a channel without an outbound
  adapter is e-mailed to the order's confirmed contact e-mail (`set_contact_details`; for an e-mail lead, its own
  address). It counts as `sent` only when the e-mail provider accepted it; otherwise the outbox row is `failed`
  (`no_contact_email`, `email_not_configured` or the provider's code). Any other message on a channel without an
  adapter fails with `channel_not_supported` — a log line is never a delivery. The contact e-mail confirmed before
  the QR is the transactional opt-in for the payment confirmation.
- **B. Renewals are not automatic.** Enforced in code (§1 "Renewals are always completed by a person"): every
  paid renewal is held for a person and never reaches the add-order call. Automating renewals needs the provider's
  renew call (not verified yet) — deferred to stage 2 of the monthly plan ([products.md](products.md)).
- **C. `account_review: customer_billing_data_missing`** is opened for every new customer although the order's
  billing identity usually carries NIT and razón social. It does not block the sale; prefilling the customer
  record from the billing identity (and dropping the task when complete) is an owner call (invoice identity vs
  account holder).
- **D. `INVOICE_EMAIL_DIRECT_SEND` defaults to `false`.** Production must set it to `true` for step 15 to be
  automatic (owner already decided direct send; this is configuration, not code).
- **E. Meta setup.** Create and get approved the UTILITY templates `service_activated` (4 body parameters above)
  and `payment_confirmed`; set `LICENSE_ACTIVE_WA_TEMPLATE=service_activated`. Only the licence-active template is
  approval-gated in code; the other transactional templates are sent as configured and fail at Meta if not
  approved.
- Existing gaps stay as documented in [reseller-provider-balance.md §12](reseller-provider-balance.md) (unverified
  add-order answer, public holidays, no automatic retry of failed reseller provider orders).
