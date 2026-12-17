# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Changed: the discount-code question is enforced before the QR (owner request, 17 Dec 2026)

- In a local WhatsApp e2e the sales agent (a smaller model) answered «Sigamos» with `set_contact_details` and
  `issue_charge` in one turn and never asked «¿Tienes un código de descuento?»: `set_contact_details` returned
  `next_step` «Call issue_charge with quote_id …» (and `create_quote`, `accept_activation_notice`,
  `set_billing_details` and `CONFIRMED_DATA_NEXT_STEP` also pointed straight at `issue_charge`), which it followed
  instead of the prompt's discount step.
- New column `quotes.discount_step_done_at` (migration `016_discount_step.sql`, additive, re-runnable): when the
  discount step was settled. Set by `apply_discount_code` (applied or already applied, and by the
  `discount_code_rate_limited` / `discount_code_no_saving` answers, which end the step at the quote total),
  `remove_discount_code` and the new tool `decline_discount_code({ quote_id })` (the customer's «no»; idempotent; a
  quote that carries a code keeps it; after the QR it answers ok without changes). Roles: exactly those holding
  `issue_charge` (`web_attention`, `sales`).
- MCP `issue_charge` refuses the FIRST QR of a quote without a code while the step is pending with
  `discount_step_required` (`details.customer_message` = «¿Tienes un código de descuento?», `details.next_step`: say it,
  wait, then `decline_discount_code` or `apply_discount_code`, then `issue_charge`). It runs after the existing pre-QR
  checks (terms, activation notice, billing, contact, admin data keep priority) and before any payment gateway provider
  call. Not gated: a quote that already has a charge row (re-issuing a QR stays idempotent; retries after a rejection)
  and `ChargeService.issueCharge` callers other than the agent tool — the "Mi cuenta" portal renewal
  (`AccountService.acceptAndCharge`: no conversation and no code field).
- `next_step` texts that led straight to the QR now lead to the question first: `set_contact_details` and
  `accept_activation_notice` (plus `discount_step`: `pending` / `applied` / `declined`), `create_quote`,
  `set_billing_details`, `confirm_provisioning_data`; the failed-code answers (`discount_code_invalid`,
  `discount_code_used`, `discount_code_does_not_match_purchase`) say `decline_discount_code` then `issue_charge`.
- Agent templates (`docs/agents/sales.md`, `docs/agents/elevenlabs-web.md`), runbook, channel docs and threat model
  updated. E2E runner: `readyForCharge` (and the two scenarios that build the purchase by hand) call
  `decline_discount_code` before the QR.

### Changed: monthly plan explanation without «lo pagado no es reembolsable» (owner request, 17 Dec 2026)

- The monthly-plan line of the attention, web, sales and support agent templates no longer says «lo pagado no es
  reembolsable»: «… no hay débito automático; cada renovación mensual se coordina con el cliente …». The refund
  policy documents are unchanged.

### Changed: terms step sends the links instead of a policy summary (owner request, 17 Dec 2026)

- `create_quote` / `request_renewal_quote` `next_step` no longer says «Disclose the policies (get_policy)»: it tells
  the agent to send the fixed message `TERMS_LINKS_MESSAGE_ES` (`src/domain/customer-copy.ts`) word for word — the
  links to Olivera Tech's service conditions and to the Google Workspace terms, and «¿Aceptas nuestras condiciones
  del servicio para continuar?» — without summarizing the policies (questions are answered with `get_policy` /
  `search_knowledge`), and to call `accept_quote_terms` echoing `policies_to_disclose` exactly only after an explicit
  yes. Acceptance and its enforcement (`terms_not_accepted`) are unchanged.
- Agent templates `docs/agents/sales.md` and `docs/agents/elevenlabs-web.md` (new CONDICIONES rule) and the example
  sales script (`kb/examples/global/script-sales.es.md`) describe the same step.
- The send policy needed no change: the message is `auto` as a WhatsApp reply in a customer thread (URLs are already
  ignored by the price lint; no paid/active, money/legal or amount match). Tests in `test/unit/terms-links.test.ts`.

### Added: one-time discount codes (owner request, 16 Dec 2026)

«Crea la funcionalidad de código de descuento, que debe preguntar antes de cobrar. Los códigos serán de un solo uso,
los generaré yo… alfanuméricos… asociados a una compra específica.»

- Admin endpoint `/admin/discount-codes` (own Bearer token `OT_DISCOUNT_ADMIN_TOKEN`, constant-time check, rate limit
  before auth `OT_DISCOUNT_ADMIN_RATE_PER_MINUTE`; 404 when unset): create (`code`, `plan`, `term_months`, `seats`,
  `final_total_bs`, `note`; `409 duplicate_code`), list (status filter), get one with its audit trail, disable (never
  a used code; a reserved code only with `force` and only while its order has no QR). Runbook
  `docs/runbooks/discount-codes.md` (+ `.es.md`).
- Codes are alphanumeric (normalized trim + uppercase, 3–64 characters), bound to one exact purchase (product, plan
  SKU, term, seats) and to a fixed final total in Bs (VAT included; any total of at least Bs 0,01 per seat). Single use: `active → reserved` (apply) `→ used` (verified payment, same transaction), or back to
  `active` when the order expires, is cancelled or is held after a charge failure (`transitionOrder`), when a quote
  lapses without a QR (sweep every 5 minutes, also lazily), or when the customer removes it before the QR.
- New MCP tools `apply_discount_code(quote_id, code)` and `remove_discount_code(quote_id)` for `web_attention` and
  `sales` (the roles that issue QRs; capability `discount:apply`; no amount input). Errors with `customer_message`
  (neutral Spanish, tú) and `next_step`: `discount_code_invalid` (unknown, malformed and disabled share it),
  `discount_code_used`, `discount_code_does_not_match_purchase` (`details.applies_to`), `discount_code_rate_limited`
  (5 failures per order or conversation, 10 per lead, 24 h), `discount_code_charge_already_issued`,
  `discount_code_already_applied`, `discount_code_no_saving`. Success reads back «Listo, apliqué tu código. El total
  queda en Bs X (antes Bs Y), IVA incluido.»
- Money path: the quote is repriced to the code's total (`quotes.discount_code_id`, `original_amount_minor`) only
  while it has no charge (row lock); `issue_charge` re-reads the quote after inserting its charge row. The QR, the
  webhook amount check, the invoice (seats × discounted unit price; when the total does not split by the seats, two lines with the same
  product code: q − r at ⌊total / q⌋ and r at ⌊total / q⌋ + 1 centavo; the list-price reconciliation uses the
  original total), the ledger (`payment_received` = real revenue) and the quote/order views (`get_quote`,
  `get_order_status`: `discount_applied`, `original_display`) use the charged amount. The reseller provider order
  (plan, seats, term) and its cost are unchanged; the wholesale-cost fallback keeps the original total.
- A payment for an order whose code was released meanwhile re-claims it while still active; otherwise a
  `use_conflict` audit event and a `payment_review` task (`discount_code_conflict_on_payment`); the payment stands.
- Migration `015_discount_codes.sql`: `discount_codes`, append-only `discount_code_events` (created, reserved,
  released, used, disabled, rejected attempts without the attempted value, use_conflict), quote columns.
- Agent flow: right before `issue_charge` the agent asks «¿Tienes un código de descuento?» (sales, ElevenLabs web,
  attention/support notes; ARCHITECTURE, threat model §24, channel docs, KB examples).
- Tests: `discount-codes.test.ts` (end to end through the signed webhook with invoice and reseller provider order,
  validation, release paths, concurrency, admin endpoint, MCP roles) and `discount-codes-postgres.test.ts`.

### Added: contact verification by one-time code (owner rule, 14 Dec 2026)

«Un correo siempre se verifica por OTP. Un celular que se ingresa desde la web se verifica por OTP. Solo el celular que
se ingresa desde WhatsApp no se verifica.» Prevents a mistyped e-mail from receiving the invoice and purchase data
while the customer cannot sign in to "Mi cuenta".

- New MCP tools `send_contact_code` (e-mail, or a typed mobile) and `verify_contact_code` for `attention`,
  `web_attention` and `sales` (capability `contact:verify`). The 6-digit code goes only to the customer (e-mail, or a
  WhatsApp AUTHENTICATION template for mobiles); tool results never carry the code or its hash. Distinct errors:
  `contact_code_invalid` (with `attempts_left`), `contact_code_expired`, `contact_code_attempts_exceeded` (`locked`
  when the address hit `OTP_FAILURES_PER_EMAIL_DAY` today), `contact_code_not_requested`, `contact_code_rate_limited`,
  `contact_code_send_failed`, `email_verification_unavailable`, `phone_verification_unavailable`; each with
  `customer_message` (neutral Spanish, tú) and `next_step`.
- Enforced in code: `create_quote` / `request_renewal_quote` refuse with `email_not_verified` until an e-mail is
  verified in the conversation (checked after eligibility, price and policies, before anything is created; not needed
  on WhatsApp with `OT_WA_REQUIRE_CONTACT_EMAIL=false`); `set_contact_details` accepts only verified e-mails and
  verified typed mobiles (`email_not_verified` / `phone_not_verified`), the lead's own WhatsApp number is trusted (also
  when typed out); `set_billing_details invoice_email` must be verified (portal: a verified e-mail of the account);
  `issue_charge` refuses a contact without its verification stamp, even an optional mobile.
- Binding: codes and proofs are bound to the lead and the conversation (`X-Correlation-Id`, else the agent identity +
  lead); a proof lasts 24 h. A customer bound by "Mi cuenta" uses its verified account contacts. Reuses the portal OTP
  machinery (`AUTH_CODE_PEPPER` HMACs, `otpCodeHash`, `AUTH_OTP_TTL_MINUTES`, `AUTH_OTP_MAX_ATTEMPTS`,
  `AUTH_OTP_PER_EMAIL_15MIN` / `_DAY`, the daily wrong-code brake, the e-mail sender); plus 5 codes per conversation
  per hour. All limits are counted in the database.
- Migration `014_contact_verifications.sql`: table `contact_verifications` (HMACs only; one open code per lead,
  conversation and channel) and `order_contacts.email_verified_at` / `phone_verified_at`. Erasure deletes the lead's
  rows; `pnpm privacy:purge` deletes rows whose code and proof ended (kept ≥ 24 h).
- Verified purchase contacts are seeded into the account as **verified** contacts; the invoice goes to the order's
  verified contact e-mail when no invoice e-mail was given (before the account contacts and the lead handle).
- Mobile codes: port `PhoneCodeSender` with a WhatsApp adapter that sends the AUTHENTICATION template
  `WHATSAPP_CONTACT_CODE_TEMPLATE` (new, optional, needs `WHATSAPP_ENABLED`; checked APPROVED/AUTHENTICATION before
  each send). Unset (default): typed mobiles answer `phone_verification_unavailable`, the web contact request no
  longer offers a mobile (`CONTACT_REQUEST_WEB_EMAIL_ONLY_ES`) and the purchase continues with the verified e-mail.
- Without `AUTH_CODE_PEPPER` or an e-mail sender no quote can be created (`email_verification_unavailable`); a warning
  is logged at boot.
- Agent prompts (sales, attention, support, ElevenLabs web), KB examples (how to buy, sales script, Workspace terms),
  README, ARCHITECTURE, PRIVACY, threat model §23, channel, WhatsApp, deployment, invoicing and customer-account docs.
- Tests: new `contact-verification.test.ts` (code → verify → quote → QR → verified payment → invoice e-mailed to the
  verified address → "Mi cuenta" sign-in with that address; every refusal path), integration test
  `contact-verifications-postgres.test.ts`; the test harness verifies the e-mails it uses (enforcement unchanged).
  The e2e runner verifies the e-mail before each quote.

### Changed: a domain with Google MX gets a manual review, not "Google Workspace with another provider"

- The DNS cannot tell whether a Google licence is active or who sells it (an old account leaves the same MX and
  `google-site-verification` records). The workspace eligibility reasons `[transfer_not_available,
existing_tenant_detected_transfer_required]` become `[google_mx_manual_review, google_mx_detected]`, and
  `create_quote` refuses with the error code `google_mx_manual_review` (was `transfer_not_available`). Still no
  automatic quote or charge; nothing is created.
- New customer copy (`GOOGLE_MX_MANUAL_REVIEW_DETAILS`): «Tu dominio tiene registros de Google en el DNS; puede ser una
  cuenta anterior. Una persona del equipo lo revisa contigo antes de activarlo. ¿Quieres que abra un caso para que te
  contacten?» — the agent opens a case (or escalates) only if the customer accepts; it never claims an active licence,
  another provider or a transfer.
- Unchanged: our own customer's renewal of a domain it holds with us proceeds (`renewal_of_own_subscription`); other
  quotes of our own customer for that domain are held for a person (`existing_tenant_detected_transfer_required`).
- Agent prompts, products, customer-accounts and e2e docs, KB Workspace terms, e2e scenarios S-XFER-01/02 and tests.
  Consumers matching the old code `transfer_not_available` (e.g. the agents repo) must switch to
  `google_mx_manual_review`.

### Added: payment feedback and resume for the website chat widget

- `GET /public/web-agent/payment-status?cid=<ElevenLabs conversation id>`: the widget polls it to learn that the QR
  was paid. Returns only `{status, domain}` (`none` | `awaiting_payment` | `paid` | `active` | `expired` |
  `review`) of the most recent order (last 24 h, charged) of the lead the conversation is linked to; read-only,
  never calls the payment gateway provider; unknown, unlinked and erased answer the same `none`.
- `POST /public/web-agent/resume` `{"cid"}`: when a closed chat is reopened in the same browser, mints a single-use
  15-minute handoff token (new reason `web_resume`, ≤ 10 per lead per 24 h, a newer one revokes the older) that the
  widget passes as the `handoff_token` dynamic variable; `resume_handoff` redeems it (`source_channel: "web"`,
  `web_attention` only) and links the new conversation to the lead. Agents cannot mint it.
- Both routes share the status route's CORS allow-list; per-IP limit `PUBLIC_PAYMENT_STATUS_RATE_LIMIT_PER_MINUTE`
  (default 60) plus a 20/min per-IP failure brake for unlinked cids; `no-store`.
- Migration `013_web_resume.sql`: `handoff_links` accepts reason `web_resume` without thread or customer.
- `issue_charge` `next_step` (charge issued): after the QR the web chat says «Cuando pagues, te confirmo aquí mismo. Si
  no ves la confirmación en unos minutos, escríbeme "ya pagué".» instead of «Cuando pagues, escríbeme "ya pagué" y te
  confirmo.» (still said on WhatsApp); «ya pagué» is still answered with `get_order_status`.
- `CHAT_INACTIVITY_SECONDS` default 300 → 900 (15 min). Docs state the ElevenLabs settings that govern session
  length (`conversation.max_duration_seconds`, `turn.silence_end_call_timeout`).
- e2e: S-STATUS-01 (finding B6, no payment feedback for the web widget) now checks the payment-status route and
  passes; it is no longer an expected failure (66 pass, 3 expected-fail).

### Fixed: the WhatsApp web-handoff link was held for approval and never reached the customer

- **Price lint false positive** (`src/domain/kb/lint.ts`, shared by the send policy and KB ingestion): rule
  `price_keyword_with_number` flagged the attention agent's prescribed WhatsApp copy «… sigue aquí: <url> (el enlace
  es personal, vale 24 horas y se usa una vez) …» because of «vale 2». The reply went to `draft_for_approval`
  (`free_text_contains_amounts`, outbox `pending_approval`), the customer never got the link and got no answer to
  their next message. A keyword + number where the number is followed by a time/validity unit (horas/h/hs, días,
  minutos/min, semanas, meses, años and the English units; with or without a space) is no longer a price; the rule
  keeps looking for a later figure in the same window, so «vale 139», «el precio es 50», «cuesta Bs 100»,
  «vale 24 bolivianos» and «precio por 12 meses: 139» are still flagged (send policy and KB).
- **Links are not price-linted by the send policy**: a random handoff token can spell «Bs35» / «1bs» by chance
  (~0.2 % of links, measured); the text around a link is still linted. KB ingestion is unchanged.
- **`send_message` says when the customer did not get the message**: new `delivered` (true only for status `sent`)
  and, for `pending_approval` / `blocked` / `failed`, a `next_step` starting «NOT delivered» (held: tell the customer
  in one short line, without amounts or links, that a person will confirm shortly). Existing fields unchanged.
- e2e: new T2 **S-WA-04** (the exact handoff copy with a real `create_handoff_link` url reaches the Graph simulator;
  a real amount is still held with `delivered: false`) — fails on the previous code. T3: **P-WA** now expects the
  web link first and declines it («prefiero seguir por aquí por WhatsApp») before the WhatsApp sale; new **P-WA-LINK**
  accepts the link (no QR on WhatsApp); new ledger + transcript invariants `web_link_offered_and_delivered` and
  `no_charge_on_whatsapp`; the WhatsApp driver records only messages the Graph simulator accepted (200), in order,
  with template parameters, and waits for multi-message agent turns.

### Changed: e2e sandbox follows the production variables set on 11 Dec 2026

- `OT_RC_ADMIN_SETUP_ENABLED=true` and `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES=google.com,googlemail.com` are now
  production variables (86 names): moved from the sandbox-only additions to `e2e/config/production-env-names.txt`,
  `platform.sandbox.env` and the parity list `production-flags.txt`; phase `variant` no longer injects the suffix.
- S-XFER-01 (F5, transfer from another provider) is no longer an expected failure: it passes in phase `default`.
  S-XFER-02 now checks in phase `default` that our own customer, once its domain points to the suite MX, still gets
  its renewal quoted and a new quote held for a person (DNS simulator control route `POST /control/dns/suite-mx`).

### Fixed: «ya está activo» said while the customer's DNS steps were still pending (Workspace admin setup)

- **New customer status `dns_pending`** (`get_order_status` / `find_my_order`, `src/domain/order/customer-status.ts`).
  With `OT_RC_ADMIN_SETUP_ENABLED`, an order whose admin account exists (setup `admin_created` /
  `awaiting_domain_verification`) was reported `active` with «¡Listo! … ya está activo». The only completion signal
  the code has is the existing DNS watch (`pnpm rc:workspace-setup`: verification TXT and Google MX published →
  setup `active`), so until then the customer now hears «Recibimos tu pago y ya creamos tu cuenta de Google Workspace
  para {dominio}. Para empezar a usarla faltan estos pasos de DNS: 1) entra a admin.google.com con {admin} y crea tu
  contraseña …; 2) agrega el registro TXT de verificación …; 3) agrega el registro MX (smtp.google.com, prioridad 1)
  … Si quieres, te ayudamos con estos pasos.» — leaving out a record the DNS watch already saw. The admin address
  appears only in `get_order_status` (same conversation); `find_my_order` says «tu usuario administrador». «Ya está
  activo» only once the setup is `active` (without the confirmation-e-mail sentence: no licence-active e-mail is sent
  with the setup). `get_order_status` returns `active=false` until then; tool descriptions, `workspace_setup.note`
  and agent prompts say never to call it active.
- **Licence-active notices** (e-mail, WhatsApp hook, `license_active` template render) are refused/skipped for an
  order whose Workspace setup is not finished (`workspaceSetupDone`), not only while the admin is missing.
- **`workspace_admin_data_missing` carries a `customer_message`** (neutral Spanish, tú) built from the missing /
  invalid fields, like the other pre-QR refusals (e.g. «Para crear tu cuenta de administrador necesito tu nombre y
  apellido … Con eso genero tu QR.»); `next_step` tells the agent to say it word for word (e2e finding R7 closed).
- e2e: S-RC-07/09 and S-WEB-01 assert `dns_pending` and never «ya está activo» after the admin add; S-F8-01 and
  S-WA-02 assert the refusal's `customer_message`.

### Fixed: a paid customer never heard about it (payment confirmed, licence active, chat closed) — incident 2026-12-11

- **Contact details before the QR** (new tool `set_contact_details`, roles web_attention, attention, sales; migration
  `011_order_contacts.sql`, table `order_contacts`, memory + Postgres). Order of the questions: admin e-mail →
  invoice choice → contact → QR. Web purchases (any lead that is not a WhatsApp lead) need a contact e-mail (mobile
  optional); WhatsApp purchases confirm the WhatsApp number (`use_whatsapp_number=true`) and, while the new flag
  `OT_WA_REQUIRE_CONTACT_EMAIL=true` (default), also need a contact e-mail (the payment/licence confirmation goes by
  e-mail until the WhatsApp licence-active template is approved; customer copy never promises a WhatsApp notice). The data
  is read back and recorded only with `customer_confirmed=true`; an e-mail on the domain being bought (or a
  subdomain) is refused (`contact_email_on_new_domain`); Bolivian mobiles (8 digits, 6/7, with or without +591) and
  international numbers are stored as E.164; responses are masked; locked once the QR exists. `issue_charge` refuses
  with `datos_contacto_faltantes` (channel, missing, verbatim `customer_message`, `next_step`) after the billing
  check; "Mi cuenta" renewals of a customer whose account already has the contact are not blocked.
- **Notices reach a mailbox that exists**: the licence-active (and activation-delay) e-mail goes to the purchase
  contact e-mail first, then verified/other account e-mails, the lead's e-mail handle, and only as a last resort an
  address on the new domain (the admin e-mail, which does not exist before activation). The licence-active WhatsApp
  template goes to the contact mobile when there is one (still only when the template is configured and approved).
  After payment the contact e-mail/mobile are copied to the customer account as unverified contacts.
- **«ya pagué»**: `issue_charge` success `next_step` asks the agent to say «Cuando pagues, escríbeme "ya pagué" y te
  confirmo.» and to answer with `get_order_status`. `get_order_status` adds `customer_status` (pending_payment, paid,
  activating, active, in_review, expired — one pure mapping in `domain/order/customer-status.ts`), `customer_message`
  (with the QR validity in Bolivia time while pending) and `next_step`; for customer-facing roles a quote id resolves
  to its order and anything else (QR token, domain, charge id) gives `order_not_found` with a customer message that
  asks for the domain.
- **New tool `find_my_order`** (roles web_attention and attention) for a NEW chat where the purchase is not in the
  conversation: by the QR link already shown in this browser visit (exact match = proof of possession, enough on its
  own), by the visible order reference `order_ref` (the 12 characters customers see in our e-mails and in the payment
  description «Pedido …», or the full order id) plus the domain (`order_ref` alone answers `need_domain`), by domain
  (orders of the last 30 days) with the contact e-mail as second factor (`need_contact_email`; a wrong e-mail answers
  exactly like an unknown domain), or by a one-time code. Output is a coarse status, the normalized domain and a
  customer message only — no ids, amounts, plan, QR links or contact data. In-memory rate limits: 5 lookups per
  conversation per 10 minutes, 10 per domain per hour across conversations. Logs carry the outcome only.
- **New tool `send_order_lookup_code`** (web_attention, attention) for a customer who only remembers the contact
  e-mail: always answers «Si hay una compra con ese correo, te acabo de enviar un código de 6 dígitos. ¿Me lo dictas
  cuando te llegue?» (no oracle) and, if a recent order has that confirmed contact e-mail, e-mails a 6-digit code
  (valid 10 minutes, 5 attempts) bound to the conversation (`X-Correlation-Id`) and the order; then
  `find_my_order(lookup_code)`. Table `order_lookup_codes` stores HMACs only; limits 1 send per 2 minutes and 3 per
  hour per e-mail (keyed by its HMAC), 3 per hour per conversation. Key `ORDER_LOOKUP_CODE_KEY` (optional, ≥ 32
  chars), else derived from `AUTH_CODE_PEPPER`; neither → `unavailable` (the agent asks for the domain).
- **Web chat/voice notices go by e-mail**: the development `RecordingChannelGateway` and the outbound `ChannelGateway` port are removed. A
  channel without an outbound adapter (web chat/voice) gets order notices (payment confirmation, QR link, quote
  summary, purchase details) by e-mail to the order's confirmed contact e-mail, counted `sent` only when the e-mail
  provider accepted it, else `failed` (`no_contact_email`, `email_not_configured`, provider code); any other message
  fails with `channel_not_supported` — a log line is never a delivery. The confirmed contact e-mail is the
  transactional opt-in for the payment confirmation.
- **Renewal reminders** go to the contact e-mail confirmed at purchase (customer contact with
  `source = order_contact`, new column); the verified admin/billing e-mails only when there is none (single
  recipient, no CC, so no second copy).
- **Transfers blocked**: a domain whose MX shows Google Workspace with another provider → `check_eligibility`
  `eligible: false`, reasons `transfer_not_available` + `existing_tenant_detected_transfer_required`, with a verbatim
  `customer_message` («Ese dominio ya tiene Google Workspace con otro proveedor. Por ahora no hacemos transferencias
  desde el chat. Si quieres, una persona del equipo te ayuda a revisarlo.») and `next_step`; `create_quote` refuses
  (`transfer_not_available`, nothing created or reserved). The own renewal of our customer's domain proceeds; other
  quotes of our own customer for that domain are held for a person as before.
- **Extra payments are refunded by a person**: a redelivered provider event (same event id, or the same charge with no
  different provider payment reference) stays idempotent; a REAL extra payment (another payment of an already-paid
  charge, a payment of another charge of an already-paid order, a payment for a cancelled order) is recorded as the
  new ledger kind `extra_payment_received` (`refs.refundDue=true`, `refs.extraReason`; received money in settlement
  reconciliation, never order revenue, no invoice; unique per provider, charge and payment reference), opens a
  `refund_request` case escalated to the board (`case_refund_request`) and e-mails the customer once (contact e-mail
  first, never the admin mailbox of a domain that is not active): «Hola: recibimos un pago adicional para tu pedido
  {ref}. No tienes que hacer nada: te lo devolvemos dentro de 48 horas. Si tienes dudas, responde a este correo.»
  Nothing is refunded automatically.
- **Blank invoice copy**: customer-facing wording never says «sin factura»; after a blank answer the agent does not
  mention the invoice again (at most «Perfecto, la factura queda en blanco.»), and the QR step mentions the invoice
  e-mail only when an invoice was requested (`invoice_requested=false` stays the internal field).
- **Invalid tool arguments are audited and friendly**: the MCP server now serves `tools/call` itself and hands raw
  arguments to the executor (tools/list still advertises the real JSON schemas), so a bad call is audited (`invalid`)
  and answered with the standard envelope instead of a protocol error `-32602` with raw zod text. For customer-facing
  roles `invalid_input` details add `customer_message: null` and a `next_step` that tells the agent to fix the call
  itself and never talk about ids/formats/validation. `null` for an optional top-level argument now means "absent"
  (e.g. `thread_id: null`).
- **No invented cases**: `open_case` / `escalate_to_human` descriptions (and the server instructions) say a person only
  when the customer explicitly asks, never because a tool returned an error, and never claim a case without its id.
- Privacy: purchase contacts are in `export-subject`, deleted on erasure and by `privacy:purge` after the retention
  window; never logged, audited or sent to analytics; expired one-time lookup codes are purged and deleted on
  erasure (PRIVACY.md / PRIVACY.es.md).
- Agent templates (`docs/agents/elevenlabs-web.md`, `attention.md`, `sales.md`, `support.md`): contact step
  (verbatim web/WhatsApp texts, read-back), «ya pagué» in the same and in a new chat (`find_my_order`: QR link from
  the visit context first, order reference + domain, domain + contact e-mail, one-time code), transfers declined with
  the exact text, extra payments, blank-invoice wording, no «formato»/«identificador», the old "never look up orders
  in a new chat" rule replaced by "only through find_my_order". Config: `OT_WA_REQUIRE_CONTACT_EMAIL`,
  `ORDER_LOOKUP_CODE_KEY` (docs/deployment.md).

### Added: Google Workspace admin account created automatically after the reseller provider order (behind `OT_RC_ADMIN_SETUP_ENABLED`, default off)

- **Before payment**: the workspace admin step also confirms `adminFirstName` / `adminLastName` (one short question
  with the admin e-mail, read back). `issue_charge` refuses a new Workspace order with `workspace_admin_data_missing`
  (`missing` / `invalid` / `next_step`, nothing charged) when the names or a contact e-mail outside the customer's
  domain are missing; the check runs right after the contact check (`datos_contacto_faltantes`), keeping the
  approved order of the questions. The contact e-mail is the admin's alternate address (never asked twice): the
  contact e-mail confirmed in the order's contact step (`order_contacts`) first, then the account contacts, the
  lead's e-mail handle and the invoice e-mail — the first one outside the domain; company = razón social → admin full
  name → domain; zip `0000`.
- **After the provider order** (direct activation and release from the balance hold): reseller provider admin add
  (`/api/gapps/{region}/admin/add.json`) exactly once per order (`workspace_setups`, migration 012, lease +
  SKIP LOCKED). Transient errors retried with exponential back-off (5 attempts), the order details read back before
  every retry ("created despite timeout" is detected); permanent errors → `failed` + board task. Provider status
  (`currentstatus` / `orderstatus`) recorded. No password is ever handled; request bodies are never logged.
- **Customer**: the licence-active notice of new Workspace orders is replaced by «Tu cuenta de Google Workspace para
  {dominio} ya está creada», sent to the contact e-mail only after admin add succeeded. `get_order_status`, Mi
  cuenta and the order templates say «en configuración» (and `active: false`) until then; `customer_status` /
  `customer_message` of `get_order_status` and `find_my_order` say `activating` (`in_review` when the setup failed)
  instead of `active`.
- **DNS watch** `pnpm rc:workspace-setup` (Railway cron, every 15 min): TXT `google-site-verification=` and Google
  MX → setup `active`; reminders after 24 h and 72 h (once each, only missing records), one board task after 7 days.
- Provider port / HTTP client / fake client: `addWorkspaceAdmin`, `getWorkspaceOrderDetails` (same base URL and
  forward proxy); fake client with scripted outcomes (success, error, transient, created despite timeout).
- Docs: [docs/workspace-admin-setup.md](docs/workspace-admin-setup.md) (state machine, failure handling, deploy
  runbook), agent templates and KB examples ask the admin's first and last name.

### Fixed: the agent recorded "sin factura" without asking

- `confirm_provisioning_data` now returns `next_step`: ask the approved invoice question word for word in a new
  message and wait for the answer; `set_billing_details` only with what the customer answered, never "sin factura"
  on the agent's own initiative (seen in a simulated web purchase).

### Fixed: QR never shown when the payment gateway returns qr.payload=null (image only); retry-first on QR failures enforced by issue_charge error details; billing question copy

- **Payment gateway adapter**: `POST /v1/charges` may answer `201` with `qr.payload: null` (QR delivered as an image
  and as `qr_image_url` / `qr_page_url`). Every QR field is now nullable and an empty/invalid link is read as `null`, so
  a payable QR is no longer rejected as `INVALID_RESPONSE`. Malformed payloads carry only the failing schema
  paths/codes (no values) for the warn log. Regression fixture: the real (redacted) `201` body.
- **Unreadable `2xx`** (or `qr_issued` with no usable QR) is outcome-unknown, not a rejection: the charge stays
  `creating`, the order stays `quoted`, no task; `charge_in_progress` and the same-key retry returns the charge.
- **Retry-first on definitive rejections** (4xx): up to 3 provider attempts per quote on the same charge row, each new
  attempt with a new idempotency key (attempt 1 keeps the previous key). Attempts 1–2 keep the order `quoted` (attempt
  2 opens one `payment_review` task for ops); attempt 3 holds the order (`awaiting_human`). Unreadable limits are also
  retryable. Expired, cancelled, mismatched or paid charges are still never reopened.
- **`issue_charge` error details**: every customer-retryable failure returns `retryable`, `attempts_left`,
  `charged: false`, `quote_valid_until` (+ `quote_valid_until_bo`, Bolivia time), the exact `customer_message` and a
  `next_step`; the tool description and agent docs require saying it word for word and never escalating on a
  provider error unless the customer chooses a person after the second failure.
- **Billing question** (approved copy, one message): «¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón
  social. Si no nos das NIT y razón social, queda en blanco.» replaces «…, o dejarlo en blanco.» and the separate
  «Si no nos das NIT y razón social, no emitimos factura.» (tools, portal, agent docs, invoicing docs, KB examples).
  Meaning unchanged: blank = sin factura = no invoice.

### Fixed (web agent never called `confirm_provisioning_data`)

- **`confirm_provisioning_data` description** now names the two required keys (`domain`, `adminEmail`), the read-back
  object, the `@<domain>` rule and the `problems` codes. Its schema is a free-form map, so the agent could not know the
  keys and never called the tool (nothing reached the platform), then invented a "format" to ask the customer for. A unit
  test covers: both keys together, Gmail and look-alike domains refused with `admin_email_must_belong_to_domain`,
  read-back mismatch, and normalisation of case/spaces.
- **Billing question** in the templates and in `set_billing_details`: «… NIT o CI y razón social, o dejarlo en blanco.»;
  a blank answer is "sin factura" and never blocks the purchase. The AI disclosure is said once (first message or resumed
  conversation), not on every turn.

### Changed (agent prompts and order status for restarted purchases)

- **Agent templates**: the administrator e-mail (must end in `@<domain>`) is confirmed with `confirm_provisioning_data`
  **before** the QR in every template, with the plain-words explanation of each rejection reason; a `provider_error` on
  `issue_charge` with no charge is retried once on the same quote and only becomes a case if the customer chooses it;
  a restarted purchase of the same lead is resumed instead of re-quoted.
- **`get_order_status`** also returns the order `domain` and the quote `term_months` (read-only, same lead only by prompt
  rule), so an agent can describe the open quote when a chat restarts.

### Fixed (reseller provider: wallet held in USD but labelled BOB by the balance API)

- **New `OT_RC_REPORTED_CURRENCY_LABEL`** (optional, 3 letters; default `OT_RC_ACCOUNT_CURRENCY`). The balance API
  can label the wallet with one code (`sellingcurrencysymbol`) while it is held in another (the operator panel's).
  With `OT_RC_ACCOUNT_CURRENCY=USD` every balance read used to fail closed (`rc_currency_mismatch`); keeping `BOB`
  read a USD amount as bolivianos. A balance with the configured label is now read as the account currency
  (never converted); any other label still fails closed. One `info` line at boot when label ≠ account currency
  (codes only, no figures). Unset = previous behaviour.
- **USD account, BOB quote without FX:** the fallback cost (SKU missing from the cost table) is converted at the
  stored `USD/BOB` rate, else `OT_RC_FX_USD_BOB_FALLBACK` when set, rounded up (never understated); it used to be
  unknown (`rc_cost_unknown` → cap review). In production with a USD account `OT_RC_FX_USD_BOB_FALLBACK` is no
  longer filled with the fictitious development figure.
- **Sums never mix currencies:** active reservations, reservation totals and awaiting-balance totals now count only
  rows of the current account currency (a reservation has its gate's currency; one without a gate still counts).
  The day cap and debit sums already filtered by currency. Rows keep their own currency; nothing is restated.
- Docs: [reseller-provider-balance.md](docs/reseller-provider-balance.md) §0 rewritten, with recommended settings
  for a USD wallet (fictitious figures); `.env.example`, threat model.

### Added / Fixed (monthly workspace plan, stage 1 — behind `WORKSPACE_MONTHLY_ENABLED`)

- **Monthly plan, first month only.** `WORKSPACE_MONTHLY_ENABLED` (default `false` = annual only, unchanged) adds
  the 1-month term to `ws-starter`, `ws-standard`, `ws-plus` and `ws-enterprise` (`termsMonths: [12, 1]`, 12 stays
  the default). The first month is a normal new order at the reseller provider (`months=1`, `auto-renew=false`,
  `NoInvoice`); the subscription runs one calendar month.
- **Price table `termMonths`.** Optional on price entries. An entry for the requested term wins (operation-specific
  first); entries without `termMonths` apply only to the SKU's default term, so a 1-month quote without a 1-month
  entry is `price_not_configured` (never the annual per-month price). Existing tables are unchanged. `get_prices`
  lists one item per (SKU, offered term) with `term_label`; `load-prices` rejects duplicate term entries and warns
  about terms not offered. The example table has fictitious 1-month entries.
- **Balance gate cost.** `OT_RC_COST_TABLE_JSON` object entries may add `monthly` (per seat, 1-month tenure);
  without it a 1-month order is costed with the quote amount (`fallback_quote`).
- **Renewals are never provisioned by code (fix).** A paid workspace renewal (annual or monthly) could reach the
  reseller provider add-order call. It now goes to `awaiting_human` (`renewal_requires_manual`) with one
  `account_review` task in the payment transaction; its reservation is released, the invoice job stands. `advance`
  and the finance release run hold earlier-paid renewals the same way; the adapter refuses `operation=renewal`
  and a missing term (`rc_term_missing`, previously defaulted to 1 month) without calling the provider. A person
  renews at the provider panel and runs `pnpm board subscription-apply-order <orderId>`. Subscriptions are no
  longer extended at payment for these renewals.
- **Invoicing codes per term.** 1-month defaults `GWS-START-MO`, `GWS-STD-MO`, `GWS-PLUS-MO`, `GWS-ENT-MO`;
  `INVOICE_PRODUCT_CODES_JSON` accepts `<type>/<sku>@1` keys. Other terms still go to a human.
- **Reminders and wording.** Monthly subscriptions get only the 7- and 1-day reminders; "Mi cuenta" renews them
  for 1 month by default; "(1 meses)" is now "(1 mes)".
- **Agents.** Sales, attention, web and support prompts offer the monthly plan only when `get_prices` lists it and
  explain it (prepaid each month by QR, no automatic debit, not refundable, renewals confirmed by a person).
- **Deferred to stage 2:** monthly cycles and a QR per cycle, automatic reminders D-5/D-1/D0/D+3, suspension and
  closure notices, adding users, switching monthly ↔ annual, the provider's automatic renew call.

### Fixed / Added (automatic sale: licence-active notice on both activation paths)

- **Instant activation now notifies the customer.** The "Tu licencia ya está activa" notice was sent only by the
  finance release; an order activated right after payment (balance covering it) got nothing. Both paths now share
  `LicenseActiveNotifier`: a durable `order_notices` row (new migration `010_order_notices.sql`, unique per order
  and kind) is written in the activation transaction and processed after the commit; the release service no longer
  sends its own copy. Exactly once: leased claim (`FOR UPDATE SKIP LOCKED`), e-mail idempotency key
  `license-active-<orderId>`, WhatsApp step at most once. Failed e-mails are retried by the 5-minute reseller provider
  housekeeping sweep (and `pnpm rc:sla-check`) with back-off, then an `escalation` board task (`license_active_notice_failed`).
  The activation is never blocked or rolled back. Inert with `OT_RC_ENABLED=false`.
- **WhatsApp `service_activated`.** `NoopLicenseActiveWhatsAppHook` is replaced by `WhatsAppLicenseActiveHook`: the
  utility template named by the new `LICENSE_ACTIVE_WA_TEMPLATE` (empty = off) with `{{1}}` name, `{{2}}` domain,
  `{{3}}` plan, `{{4}}` users, through the send policy (`license_active` system template, `never` unless the order
  is `active`), the outbox and `WhatsAppOutbound`, to WhatsApp leads only. Sent only while WhatsApp Manager reports
  the template APPROVED in category UTILITY (`GraphWhatsAppTemplateStatusReader`, cached 10 min, fail closed,
  re-checked at delivery).
- **Stalled activations resumed.** A paid order whose post-payment `advance` never ran (crash after the payment
  commit) is advanced again by the 5-minute account sweep (`FulfillmentService.resumeStalled`, orders older than
  10 min in `data_confirmed` or `paid` with confirmed data; never `provisioning`).
- New [docs/automatic-sale.md](docs/automatic-sale.md): the happy path traced step by step (automatic vs human),
  and the points left for an owner decision (payment confirmation for e-mail leads, "Mi cuenta" renewals at the reseller provider,
  the `customer_billing_data_missing` review task, `INVOICE_EMAIL_DIRECT_SEND`, Meta template setup).

### Changed (public-repo scrub: neutral provider name, no real figures or hosts)

- The wholesaler is named neutrally ("reseller provider" / «proveedor reseller») in code, logs, finance e-mail
  bodies and docs. The provider-named adapter directory, port, identifiers and docs were renamed to
  `src/adapters/reseller-provider/`, `src/ports/reseller-provider.ts`, `*ResellerProvider*` (e.g.
  `HttpResellerProviderClient`) and `docs/reseller-provider-balance*.md`. Wire/persisted literals are unchanged (`OT_RC_*`, `rc_*` tables and codes,
  `/admin/rc/*`, `rc.*` webhook events, the `[RC]` subject prefix, `rc:*` scripts, provider API paths and hosts).
- **Production has no defaults for business figures or hosts** (`NON_PRODUCTION_DEFAULTS` in
  `src/config/env.ts`): boot fails, naming the variable, when it is unset and its feature is on —
  `OT_RC_BALANCE_MARGIN_PCT`, `OT_RC_MAX_ORDER_USD`, `OT_RC_MAX_DAY_USD`, `OT_RC_LIMITS_CEILING_ORDER_USD`,
  `OT_RC_LIMITS_CEILING_DAY_USD`, `OT_RC_LOW_BALANCE` (with `OT_RC_ENABLED=true`), `OT_RC_FX_USD_BOB_FALLBACK`
  (also unless the account currency is USD), `VOICE_MONTHLY_CAP_MINUTES`, `WEB_ALLOWED_ORIGINS`,
  `WEB_ALLOWED_ORIGIN_PATTERN` (with ElevenLabs), `PUBLIC_WEB_BASE_URL` (with WhatsApp, ElevenLabs or the portal)
  and `ANALYTICS_RELAY_ORIGINS` (relay active). Outside production they default to fictitious examples
  (`example.com` hosts; the figures of `.env.example`). **Set them in production before deploying.**
- Migration `009_rc_limits.sql` no longer seeds an FX rate: a new install uses `OT_RC_FX_USD_BOB_FALLBACK` until
  the first `rc:fx set`. Comments of 008/009 were neutralised.
- **Superseded checksums** (reviewed, one-off): `migrations/checksums.json` gets `_superseded` with the previous
  sha256 of 008 and 009. `migrate()` accepts a database whose recorded checksum for a file is listed there,
  treats the file as applied and never rewrites the stored checksum (no DB write; an install migrated before
  keeps its seeded rate row and its append-only audit untouched). Any other mismatch still aborts with
  `MigrationTamperedError`; a missing manifest (custom directories) means no exceptions.
- The licence holder and package author are the trade name "Olivera Tech".
- Guard test `test/unit/repo-hygiene.test.ts` fails if a tracked file contains the provider's or the old payment
  gateway provider's name, the owner's surnames, or the old FX figures.

### Documentation (bilingual)

- English `README.md` is now the main README, with a banner, badges, "Why it's different" cards, an architecture
  diagram, screenshot placeholders and a Contribute section; the Spanish README moved to `README.es.md`.
- Every documentation file now has a sibling in the other language (`X.es.md`, or `X.en.md` for the Spanish
  runbook), with a language switcher under the title, and both READMEs include a documentation index.
- Docs brought up to date with the code: MCP tools, board and `rc:*` CLIs, configuration groups for later
  features, network exposure, invoice delivery (`INVOICE_EMAIL_DIRECT_SEND`), invoicing × balance-gate flow.
- Public-repo hygiene: figures (FX rates, caps, ceilings, balance examples, plan ids), the owner's name and
  deployment hosts replaced by placeholders or generic wording in the docs.

### Changed (Reseller provider pending-balance notice × invoice choice)

- The pending-balance activation notice announces the invoice only when one will be issued: «Tu factura está
  siendo emitida, te llega por correo apenas la emita nuestro proveedor.» for orders with NIT/CI and razón
  social, no invoice sentence for "sin factura" orders (same rule as invoicing at payment). The previous invoice
  sentence is gone. The billing identity is recorded before the notice: with `INVOICE_REQUIRE_BILLING_IDENTITY`
  on, `create_quote` returns `activation_notice: null` until `set_billing_details` (which returns the worded
  notice) and `accept_activation_notice` refuses with `datos_facturacion_faltantes`; a later change of the
  invoice choice that changes the wording clears the acceptance. "Mi cuenta" re-shows the notice when the
  submitted billing form changes it. See [docs/reseller-provider-balance.md §3](docs/reseller-provider-balance.md).

### Changed (Reseller provider gate × SIAT invoicing — merge of #12)

- **Tax invoicing wired in both gate paths.** The placeholder `InvoiceEnqueuer` port (no-op adapter, post-commit
  call) is removed: the SIAT integration's `enqueueInvoiceInTx`, called in the verified-payment transaction, is
  the single trigger — reserved (→ automatic activation) and pending-balance (→ `awaiting_balance`), held and
  unexpected-state payments included; exactly one invoice job per charge (a replayed or redelivered webhook adds
  none), a human `invoice_due` task when invoicing is off, nothing for "sin factura" (the gate flow, alerts and
  release are unchanged). Never at activation or release.
- The razón social of reseller provider finance alerts/webhooks comes from the order's billing identity (null for "sin
  factura"), else the customer record.
- Portal quote page: billing identity, then the activation notice (pending balance), then one acceptance
  checkbox and the QR.
- Workspace SKUs `ws-plus`/`ws-enterprise` (from main) follow the 12-month-only term rule; migrations apply in
  order 007 (SIAT) → 008 → 009 (no dependency between them).

### Changed (Reseller provider money model, caps and FX — before the gate is released)

- **Reseller provider account currency.** A live read-only call showed the reseller provider wallet is in **BOB**, not USD. Every provider-side
  amount (balance, reservations, ledger, cost, required, caps once converted, low-balance threshold, webhook and
  e-mail amounts, release/reconcile responses) is now in `OT_RC_ACCOUNT_CURRENCY` (default `BOB`) minor units;
  `rc_order_gates` and `rc_ledger` carry an explicit `currency` and the `*_usd_minor` columns became `*_minor`
  (migration 008 edited in place: unreleased). A balance reported in another currency fails closed
  (`rc_currency_mismatch` → pending_balance). Balance read: `reseller-id` added (`OT_RC_RESELLER_ID`, default
  `OT_RC_AUTH_USERID`), real fields `sellingcurrencysymbol` / `sellingcurrencybalance` /
  `sellingcurrencylockedbalance`, available = balance − locked (≥ 0), rounded down exactly; logs never carry
  URLs, query strings or credentials.
- `OT_RC_COST_TABLE_JSON` entries are BOB centavos per seat-month (the reseller provider's `reseller-price.json`, priced at the reseller provider's
  own internal USD→BOB rate for the gbl catalogue), either one number or `{ "new": n, "renewal": n }`.
  Fallback cost = the quote amount in the account currency.
- Finance webhook payload: `currency` added; `required`, `rc_balance`, `reserved`, `available`, `shortfall`,
  `low_threshold` (no `_usd` suffix). Release/reconcile responses likewise (`currency`, `required`, `balance`,
  `available`, `shortfall`). `OT_RC_LOW_BALANCE_USD` → `OT_RC_LOW_BALANCE` (account currency; default derived
  from the cost table, else a fixed USD fallback at the stored rate).
- **Default caps** `OT_RC_MAX_ORDER_USD` and `OT_RC_MAX_DAY_USD` (USD, defaults in code, set per deployment),
  converted with the stored FX rate at every check (exact integer math).
- **Workspace is sold with a 12-month term only** (`termsMonths: [12]`): a 1-month term was priced at the
  annual per-month price, below the reseller provider's monthly cost. `create_quote` with any other term fails with
  `term_not_supported` (supported term in the message). Prices and Terms text unchanged.

### Added (reseller provider caps and FX administration; safety)

- DB-backed, audited caps: migration `009_rc_limits.sql` (`rc_limits`, `rc_fx_rate` seeded with an initial BCB
  rate, append-only `rc_admin_audit` with UPDATE/DELETE/TRUNCATE trigger). `GET/POST
/admin/rc/limits` and `GET/POST /admin/rc/fx-rate` (own Bearer `OT_RC_LIMITS_ADMIN_TOKEN`, never the release
  token; per-IP rate limit before auth `OT_RC_LIMITS_RATE_PER_MINUTE`; strict ≤ 2 KB bodies; 404 when disabled),
  `pnpm rc:limits` and `pnpm rc:fx`. Idempotent by `request_id`, dry runs, temporary raises with auto-revert,
  ceilings `OT_RC_LIMITS_CEILING_ORDER_USD` / `_DAY_USD`, ±10 % FX guard (force + reason ≥ 20
  chars), bounds `OT_RC_FX_MIN`/`MAX`, fallback `OT_RC_FX_USD_BOB_FALLBACK`. Changes apply without
  restart (≤ 5 s cache). Finance e-mail + webhook `rc.limits.changed`, `rc.limits.reverted`,
  `rc.fx_rate.changed`, `rc.fx_rate.stale` (rate older than 72 h: still applied, alert ≤ 1 per 12 h).
- **Reseller provider auto-renew is always off**: every reseller provider order call sends `auto-renew=false`. If the reseller provider reports auto-renew on,
  an `escalation` board task (`rc_autorenew_on`) is recorded per order and finance is alerted
  (`rc.order.autorenew_on`, ≤ 1 per 12 h). No unverified reseller provider endpoint is called to change it.
- Spanish runbook for the CEO agent: [docs/runbooks/cambiar-limites-rc.md](docs/runbooks/cambiar-limites-rc.md).

### Added (Reseller provider balance gate — inert unless `OT_RC_ENABLED=true`)

- Quote-time balance gate for `workspace`: wholesale cost from `OT_RC_COST_TABLE_JSON` (account-currency minor
  per seat-month; fallback to the quote amount, `cost_source=fallback_quote`) plus
  `OT_RC_BALANCE_MARGIN_PCT` is compared with the live reseller provider balance minus active reservations. Covered →
  race-safe reservation (locked `rc_balance_state` row) and automatic activation through the reseller provider after payment (real
  balance re-checked, `rc_order_attempt` row unique per order before the reseller provider call: never buys twice). Not covered
  or balance unreadable → `fulfillment_mode=pending_balance` with a fixed es-BO activation notice; the QR is
  refused (`balance_notice_not_accepted`) until `accept_activation_notice` records the customer's acceptance
  (also via the "Mi cuenta" quote page). USD caps `OT_RC_MAX_ORDER_USD` and `OT_RC_MAX_DAY_USD` (La Paz day;
  see "Changed" above) send orders to `cap_review`.
- Order state `awaiting_balance` (`paid | data_confirmed → awaiting_balance → provisioning | awaiting_human |
cancelled`), counted as paid. Entering it sends a finance e-mail (`OT_FINANCE_ALERT_EMAIL`, Resend notices
  sender) and a signed webhook (`OT_GROKBOT_FINANCE_WEBHOOK_URL`, `X-OT-Signature: t=…,v1=HMAC-SHA256`). SLA
  paid_at + 2 business hours (new business calendar, `OT_BUSINESS_HOURS_WEEKDAY`/`_SATURDAY`): once per order a
  finance alert, a customer delay e-mail offering a refund and a `refund_option` board task (no money moves).
- Finance release: `POST /admin/rc/release-pending` (Bearer `OT_FINANCE_RELEASE_TOKEN`, 404 when unset,
  rate-limited) and `pnpm rc:release [--dry-run]` — real balance, FIFO by payment, caps, customer "licencia activa"
  e-mail, `rc.release.completed` webhook; concurrent runs cannot double-activate. `pnpm rc:sla-check`,
  `pnpm rc:reconcile` and the read-only MCP tool `get_wholesaler_reconciliation` (finance_supervisor, ceo).
- Low-balance alert (`OT_RC_LOW_BALANCE`, see "Changed" above) at most once
  per 12 h. Append-only `rc_ledger` (reservations, attempts, debits, failures, balance snapshots).
- Ports/adapters: `ResellerProviderClient` (HTTP adapter with configurable base URL for the allow-listed egress IP;
  fake for tests/dev), `WorkspaceWholesaler` on top of it, `FinanceWebhookSender`, no-op WhatsApp licence hook.
- Reseller provider calls egress through a forward proxy with a fixed IP: `OT_RC_PROXY_URL` (secret,
  `http://user:pass@host:3128`) is used only by the reseller provider HTTP adapter through its own undici `ProxyAgent` dispatcher
  (new dependency `undici ~7.30.5`); no global dispatcher or `HTTP(S)_PROXY`. In production without it the app
  boots but reseller provider calls fail closed (`rc_proxy_not_configured`, no direct call; orders stay pending/awaiting) and an
  `rc.proxy.missing` alert (e-mail, webhook, `escalation` board task) is raised at most once per 12 h.
- Migration `008_rc_balance.sql` (additive, after 007 SIAT invoicing; the runner tolerates
  gaps, the unit test now requires unique increasing numbers instead of contiguous ones). Docs:
  [docs/reseller-provider-balance.md](docs/reseller-provider-balance.md).

### Added

- Price-table entries accept an optional `operation` (`new` | `renewal`), so a product can price a renewal or
  transfer differently from a new sale. Without it an entry applies to both (no change for existing tables).
  `get_prices` takes an optional `operation` (default `new`), and `create_quote` prices the order's
  `operation`. Before this, a renewal was always quoted at the new-sale price.
- Public analytics relay for the landing: `POST /public/analytics/event` (+ `OPTIONS` preflight) validates
  anonymous browser events (exact origin allow-list, allow-listed event names and property keys, `anon-…`
  ids, PII-looking values dropped, body cap, per-IP rate limit) and forwards them to PostHog EU
  server-side, fire-and-forget, so the PostHog key never reaches the browser. No IP or request headers are
  forwarded or logged; no cookies. New `ANALYTICS_RELAY_ENABLED` (default `true`; active only with
  `POSTHOG_API_KEY` + `POSTHOG_HOST`), `ANALYTICS_RELAY_ORIGINS`, `ANALYTICS_RELAY_RATE_PER_MINUTE`,
  `ANALYTICS_RELAY_MAX_BODY_BYTES`. The boot `listening` log reports `analyticsRelay`.

### Fixed

- The sign-in code page now names the configured lifetime ("El código vence en 10 minutos", or "1 minuto").
- `GET /` on the "Mi cuenta" origin (`ACCOUNT_PORTAL_ORIGIN`, e.g. `https://<your-portal-host>`) redirects to
  `/cuenta`. The API origin is unchanged (still 404).

### Added (automatic SIAT invoicing at payment)

- Invoices are requested from an invoicing provider **by e-mail** and its PDF reply is received
  through Resend Inbound. Everything is off by default (`INVOICING_ENABLED`, `INVOICING_PROVIDER=none`,
  `INVOICE_INBOUND_ENABLED=false`).
- Migration `007_siat_invoicing.sql` (on top of `006_invoice_billing_identity.sql`) (additive):
  `billing_identities` (per order; `invoice_requested` false = "sin factura"), `invoice_jobs` (transactional outbox, one per paid charge, unique `OT-FAC`
  reference, Message-IDs, SLA deadline, re-issues as new sequences), `fiscal_documents` (PDF `bytea`, sha256,
  content check, append-only), `inbound_emails` (provider replies, metadata only), `email_webhook_events` (replay
  protection), `invoice_smoke_jobs` (board smoke tests; `fiscal_documents.is_test`, `inbound_emails.smoke_job_id`),
  SIAT columns on `invoices` (the 005 number/CUF check is widened for job + PDF rows), `outbox.invoice_job_id`.
- Billing identity before the QR: MCP `get_billing_details` / `set_billing_details` (attention, web_attention,
  sales; customer-scoped in Mi cuenta conversations); `99001` for unregistered foreign buyers, never
  `99002/99003`; `issue_charge` refuses with `datos_facturacion_faltantes` until the choice is recorded; optional
  NIT verification with a board-approved exception code; locked after the QR (opens a case). Mi cuenta renewal
  form asks for it (prefilled from the customer record).
- **"Sin factura" (owner rule): "Si no nos das NIT y razón social, no emitimos factura."** NIT/CI and razón
  social are both optional; both blank with the explicit choice (`set_billing_details invoice_requested=false`,
  or the portal billing fieldset submitted blank) records "sin factura": at payment `enqueueInvoice` returns
  `not_requested` (no job, no `invoice_due` task, nothing sent), analytics `invoice_not_requested`, Mi cuenta
  shows "Sin factura (no se proporcionó NIT ni razón social)", `get_order` returns `invoice_choice`, board
  `invoice-jobs` lists such orders. Only one of the two → `datos_facturacion_incompletos`. Orders without any
  billing identity keep the job / human task. Board `invoice-request-late` invoices a "sin factura" order
  later after a human completes the identity. The `S/N` + `0` consumidor-final path (≤ Bs 1.000) was removed.
- `InvoiceIssuanceService`: plain-text request e-mail (exact, golden-tested format; product code per SKU —
  `GWS-START-ANUAL`, `GWS-STD-ANUAL`, `GWS-PLUS-ANUAL`, `GWS-ENT-ANUAL` for 12-month terms, overridable with
  `INVOICE_PRODUCT_CODES_JSON`; amounts from the paid charge and quote snapshot that must reconcile to the
  centavo; Bolivian amount format), sent at any hour to `INVOICE_PROVIDER_EMAIL` from `INVOICE_PROVIDER_FROM`
  with our Message-ID and a Resend idempotency key, `SKIP LOCKED` leases and backoff; SLA counted in the
  provider's business hours (`INVOICE_PROVIDER_BUSINESS_HOURS`, `_TIMEZONE`, `_HOLIDAYS`, `_SLA_MINUTES`) with one
  `provider_sla_exceeded` task and no automatic resend; `needs_review` with reason-coded `invoice_due` tasks.
- Trigger at confirmed payment, not activation: `enqueueInvoiceInTx` (used inside the payment transaction) and
  `services.invoicing.enqueueInvoice(orderId)` (entry point for other flows, e.g. the wholesaler-balance flow) —
  one code path, idempotent (`enqueued | already_enqueued | human_task | not_requested | already_invoiced |
no_paid_charge`),
  verified paid charge required, independent of fulfillment; held/late payments are invoiced too.
- `InvoiceInboundService` and `POST /webhooks/email/resend`: Svix signature (±5 min, replay-safe, async), Resend
  Inbound fetch with an SSRF-guarded, size-capped attachment download, sender allow-list plus DMARC or aligned DKIM,
  matching
  by Message-ID → subject → body, bounded PDF validation (magic, encryption, 5 MB, zip-bomb-safe content check for
  the buyer document and issuer NIT; `INVOICE_PDF_REQUIRE_CONTENT_MATCH`), compare-and-set acceptance, duplicates
  never delivered, bounce tasks. Delivery e-mail with the PDF (approval by default, `INVOICE_EMAIL_DIRECT_SEND`)
  and the Mi cuenta PDF download. Analytics `invoice_issued`, `invoice_failed`; audit `invoice:<event>`.
- Ports/adapters: `InvoicingProvider` (submit / requestVoid) with not-configured, e-mail and mock (refused in
  production) adapters; `InboundEmailSource` (Resend Inbound client + memory fake); `SvixWebhookVerifier`;
  `DocumentStorage.put` with a Postgres adapter; `EmailMessage` gains optional from override, reply-to, custom
  headers and idempotency key (existing callers unchanged).
- Workspace catalogue lists `ws-plus` (Business Plus seat) and `ws-enterprise` (Enterprise Plus seat); without a
  price entry they stay non-quotable.
- Board CLI: `invoice-jobs`, `invoice-run`, `invoice-retry`, `invoice-resend`, `invoice-void` (ANULACION e-mail
  with the PDF, open case, 5th business day window), `invoice-void-confirm`, `invoice-reissue`,
  `invoice-add-users`, `invoice-inbound`, `invoice-accept-inbound`, `invoice-nit-exception`, `invoice-health`,
  `invoice-request-late`. Forbidden capabilities `invoice:issue`, `invoice:void`. Docs: `docs/siat-invoicing.md`.
- Production smoke test without a charge: `pnpm board invoice-smoke-test --customer-email <addr>` sends a
  `PRUEBA` request (subject `PRUEBA - …`, first line `PRUEBA: no emitir factura`, `TEST-SMOKE` × 1 at Bs 1,00,
  buyer `PRUEBA`) to `INVOICE_PROVIDER_EMAIL` through the real e-mail adapter; the reply passes the same inbound
  checks (content check skipped), the PDF is stored as a test and e-mailed only to the given address; no
  invoices row, no order or customer change. `pnpm board invoice-smoke-status --job <id>`. Works with
  `INVOICING_ENABLED=false`: `INVOICE_ISSUER_CONFIG_JSON` is now required only when `INVOICING_ENABLED=true`
  (no longer for `INVOICING_PROVIDER=email`).

### Changed

- `record-invoice` refuses while an automatic invoice exists or a request waits for the provider within its SLA.
- Erasure clears the invoice e-mail of billing identities (the fiscal record stays); export includes them.

### Added (customer accounts, passwordless auth, "Mi cuenta", renewal reminders)

- Migration `005_customer_accounts.sql` (additive): `customers`, `customer_contacts`, `subscriptions`
  (`auto_renew` always false, DB check), `invoices` (receipts and SIAT invoices), `customer_order_links`,
  `auth_otp_challenges`, `customer_sessions`, `renewal_reminders`; `outbox.contact_id/subscription_id`;
  customer-scoped `handoff_links` (reason `account`) and `web_conversation_links.customer_id`. Memory and
  Postgres adapters with parity, concurrency and migration integration tests.
- Customer, contacts, subscription and receipt created by code from the first verified payment (post-commit,
  exactly once per order, periodic sweep); renewals extend the subscription; activation sets the vendor
  reference. Board tasks `account_review` for missing NIT/legal name and subscription conflicts.
- Renewal quotes made from Mi cuenta / the customer-scoped agent for the customer's own active subscription
  (same plan and domain, not fewer seats) are no longer held as "existing tenant" transfers; paid renewals that
  change the plan or reduce seats are held for the board.
- Passwordless sign-in: e-mail one-time codes via Resend (`EmailSender` port) and optional Google OIDC
  (PKCE, state, nonce, local/remote JWKS); server-side sessions in `__Host-` cookies; CSRF (Origin +
  synchronizer token); per-e-mail and per-IP rate limits; generic answers.
- "Mi cuenta" at `/cuenta` (server-rendered, Spanish, no JavaScript, strict CSP): subscriptions, invoices and
  receipts, cases and conversations, contacts, renewal / more seats through the existing quote, terms and QR
  path, sensitive changes as cases, "Hablar con el asistente" (customer-scoped handoff).
- MCP `get_customer_account`, `list_subscriptions`, `request_renewal_quote`, `request_account_change`
  (web_attention only), scoped to the customer bound by the handoff; capabilities
  `account:read`, `account:request`.
- Renewal reminders (`pnpm board renewal-reminders`): 30/15/7/1 La Paz days, e-mail to verified contacts,
  WhatsApp utility template only at 1 day, board approval by default (`RENEWAL_REMINDERS_REQUIRE_APPROVAL`).
- Board CLI: `accounts-sync`, `record-invoice`, `customer-set-billing`, `customer-contact-add|remove`,
  `subscription-apply-order`, `subscription-activate`. Account events in `audit_log` (pseudonymous).
- Privacy: export/erasure cover the account (tax records kept); purge deletes OTP challenges after 24 h and
  sessions 7 days after they end. Docs: [docs/customer-accounts.md](docs/customer-accounts.md), threat model §19.
- Applied the owner's 7 decisions of 6 Dec 2026 (docs/customer-accounts.md §12, no longer open questions):
  OTP sent directly (single documented exception); mid-term seats as a human case; migration
  `006_invoice_billing_identity.sql` — invoices/receipts snapshot razón social/NIT, kept on erasure (~5 years, to
  be confirmed with a lawyer; no automatic deletion); Google hosted-domain (read-only) sign-in removed, every
  session bound to a contact; the admin e-mail confirmed at purchase is stored verified; erasure requests
  (`erasure` change kind) open a human case, `erase-subject` defers while a subscription is not cancelled and
  `pnpm board subscription-cancel` records the vendor cancellation; customer merges stay manual.

### Added (WhatsApp → web handoff, ElevenLabs post-call webhook, voice limits, channel usage)

- Migration `004_handoff_voice.sql` (additive): `handoff_links`, `web_conversation_links`,
  `web_conversations`, read indexes, and the `web_attention` value in the agents role check. Memory and
  Postgres adapters with parity and concurrency integration tests.
- MCP `create_handoff_link` (attention, sales, support): single-use 24 h link (`PUBLIC_WEB_BASE_URL/?h=…`)
  for an existing WhatsApp thread; token = 32 random bytes, stored only as sha256; a new link revokes the
  previous unused one; at most 5 per thread per rolling 24 h.
- MCP `resume_handoff` (web_attention, attention): atomic single-use redemption returning the lead, locale,
  reason and a redacted summary (last ≤ 10 messages, open cases, order ids). One generic `not_found` for
  every invalid/expired/used/revoked token; failed attempts rate limited per web conversation
  (`HANDOFF_RESUME_FAILURES_PER_MINUTE`) with a looser per-agent brake.
- New role `web_attention` for the ElevenLabs web agent: attention without the WhatsApp work queue, plus
  `resume_handoff` and the purchase money path (`create_quote`, `get_quote`, `accept_quote_terms`,
  `issue_charge`, `confirm_provisioning_data`) under the same rules as sales (amounts only from tools,
  QR issued by code, payment only via the signed provider webhook, critical data confirmed in writing).
  MCP calls with `X-Correlation-Id` (web roles) link the web conversation to the lead.
- `POST /webhooks/elevenlabs/post-call` (only with `ELEVENLABS_ENABLED=true`): `ElevenLabs-Signature` HMAC
  over the raw body (constant time, 30 min tolerance, rotation secret), agent allow-list, idempotent by
  conversation id. Stores a usage row only (never transcript or audio, never `handoff_token`); a linked
  lead gets the redacted summary as an internal CRM note.
- Voice limits and flags (approved defaults: monthly voice minutes set per deployment, 8 min per call with a warning at 7, chat 20 min,
  inactivity 45 s / 5 min, 3 voice calls per browser per day, kill switch) with the pure
  `voiceAvailability` rule (≥ 80 % → business hours Mon–Fri 09:00–18:00 La Paz; ≥ 100 % → voice off).
- Public `GET /public/web-agent/status?sid=…` for the widget: availability and limits only, CORS allow-list
  (`WEB_ALLOWED_ORIGINS`, `WEB_ALLOWED_ORIGIN_PATTERN`), `no-store`, per-IP rate limit.
- MCP `get_channel_usage` (ceo, finance_supervisor, qa) and `pnpm board channel-usage [YYYY-MM]`: voice
  minutes vs cap, daily minutes, chat conversations, handoff deflection, WhatsApp free-tier usage and
  unapproved marketing, ElevenLabs credits (optional read-only `ELEVENLABS_API_KEY`), alarms for the CEO
  digest and last-7-days totals for the Monday report.
- Analytics events `handoff_link_sent`, `handoff_link_opened`, `web_conversation_started`, `voice_minutes`
  (allow-listed; lead pseudonym, or a subject pseudonym for anonymous visitors).
- Privacy: export/erasure cover handoff and web conversation data; the retention purge deletes old web
  usage rows. Docs: channels/elevenlabs, agents/elevenlabs-web, whatsapp, analytics, threat model, PRIVACY.
- The token-bucket rate limiter moved to `src/domain/rate-limit.ts` (re-exported from `src/mcp/`).

- Board CLI: `create-agent <name> <role> --token-env VAR` registers a bearer token generated elsewhere (read from `$VAR`, stored hashed, idempotent, never printed), so operators can provision agent identities without the token passing through a terminal or logs.

### Added (WhatsApp Cloud API channel)

- Direct WhatsApp Cloud API integration (no BSP), off by default (`WHATSAPP_ENABLED`). Webhook at
  `WHATSAPP_WEBHOOK_PATH` (default `/webhooks/whatsapp`): GET verify-token handshake; POST with mandatory
  `X-Hub-Signature-256` verification (constant time), body limit, persisted inbox + async worker,
  idempotency by body hash and `wamid`. See [docs/whatsapp.md](docs/whatsapp.md).
- Deterministic `channel_gateway` service: lead by WhatsApp id, verified inbound interactions, 24 h window
  from the message timestamp, attention work items; status webhooks stored on outbound records.
- Outbound Graph API adapter (default `v27.0`, timeouts, no token/number logging): free text only inside
  the window, utility templates outside; marketing refused by policy and adapter. Send policy gains
  channel rules (`never` for undeliverable free text and WhatsApp marketing); outbox status `failed`.
- Non-text inbound (voice notes, images, …) stored as type only, with a fixed text reply. Nothing from
  WhatsApp can confirm a payment (tests included).
- MCP (attention only): `list_pending_conversations`, `read_conversation`, `mark_conversation_handled`.
- Monthly service-message counter (UTC) with board alerts at `WHATSAPP_FREE_SERVICE_WARN_AT` and
  `WHATSAPP_FREE_SERVICE_MONTHLY`; `pnpm board whatsapp-usage`.
- Privacy export/erasure cover WhatsApp records and unprocessed webhook data.
- Migration `002_whatsapp.sql` (additive; widens the outbox status check).

### Added (analytics & agent-readable metrics — see docs/analytics.md)

- Migration `003_analytics.sql` (additive): `conversation_insights`, `unanswered_questions`,
  `analytics_emitted` and read indexes; memory and Postgres adapters with identical semantics.
- Optional PostHog (EU) export through a new `AnalyticsSink` port: `NoopAnalyticsSink` /
  `PostHogAnalyticsSink` (global `fetch`, bounded queue, batching, retries, never throws). Enabled only with
  `POSTHOG_API_KEY` + `POSTHOG_HOST` + `ANALYTICS_PSEUDONYM_KEY`; HMAC pseudonymous ids, strict per-event
  allow-list plus PII safety net, no person profiles, no GeoIP.
- Server-side events after commit: `lead_created`, `quote_created`, `terms_accepted`, `charge_issued`,
  `payment_confirmed`, `order_active`, `order_failed`, `conversation_outcome`, `kb_gap_detected`, and
  `quote_abandoned` / `qr_abandoned` from the exactly-once `AbandonmentSweep`
  (`ANALYTICS_SWEEP_SECONDS`).
- MCP tools (capabilities `analytics:read` / `analytics:write`, deny by default): `get_funnel_stats`,
  `list_abandoned_quotes`, `list_unanswered_questions`, `get_conversation_stats`,
  `record_conversation_outcome`, `report_unanswered_question`.
- Automatic KB-gap capture when `search_knowledge` has no confident answer (redacted, deduplicated);
  board CLI `kb-gaps` and `kb-gap-resolve` (human-only).
- Privacy: insights are exported/erased with the subject; `privacy:purge` applies `RETENTION_DAYS` to
  insights and KB-gap questions and keeps `analytics_emitted` 90 days.

### Fixed (independent review 2026-12-01 — see docs/reviews/2026-12-01-antigravity.md)

- Money path: `charge.paid` requires status `paid`/`paid_late`; any payment at/after quote expiry is held
  for review; expired QRs/quotes are never reused or sent; transient provider errors keep the charge
  retryable with the same idempotency key; cached provider limits are decremented per charge; paid orders
  whose provisioning failed (or that are held after payment) are reported paid and get their confirmation.
- Policy acceptance requires exact set equality (no duplicate refs).
- KB: NaN scores fail closed; RRF order preserved; linter catches reversed percentage phrasing and numeric
  money facts; future-dated versions can be superseded/retired.
- Ledger: reconciliation excludes reversed entries; finance views aggregate in SQL without truncation.
- Privacy: erasure redacts order-linked escalations, deletes consents, marks erased leads (`erased_at`).
- Send-policy trust boundary: new non-LLM `channel_gateway` role; only its inbound messages are verified;
  consent grants by agents need verified evidence; money/legal cases closed only via `pnpm board resolve-case`.
- Second review pass: retried charges are offered only if still payable (expired/paid/failed provider
  replays handled); case-only escalations linked and erased; consent evidence must post-date the latest
  decision and be recent; migrations are append-only (checksums recorded by `migrate()` and pinned in
  `migrations/checksums.json`); KB/rate-limiter/MX-suffix low-severity fixes.
- Postgres test harness uses collision-free ids; the fake provider derives charge ids from the
  idempotency key; unique violations surface as `conflict`.
- Low-severity hardening: settlement figure validation, MX label-boundary match, JWT `sub` bounds,
  bounded rate-limiter buckets, `DATABASE_SSL=1` in migrate, redacted startup errors, doc fixes, pinned
  base image minor version.

## 0.1.0 — 2026-12-01

Initial public release.

### Added

- MCP server (stateless Streamable HTTP at `POST /mcp`, plus a stdio dev server) as the only operating
  interface for AI agents, with 24 tools, per-role allow-lists for `attention`, `sales`, `support`,
  `marketing`, `finance_supervisor`, `ceo` and `qa`, strict input schemas, per-agent rate limiting and an
  audit log without arguments or PII.
- Forbidden-capability model (no tool can mark payments, set states, write the ledger, set prices,
  refund, configure webhooks, approve drafts, manage agents or erase data), enforced by tests.
- Agent authentication by hashed per-agent bearer tokens or JWT (issuer/audience/JWKS, role claim).
- CRM in PostgreSQL: leads, consents, threads, interactions, follow-ups, cases, board tasks, outbox.
- Deterministic money path: eligibility → quote (price table, FX in micros, buffer in basis points, caps,
  disclosed policies) → terms acceptance → charge (provider limits first, idempotency key from the quote
  id, amount/currency verification) → verified webhook → paid → GROSS ledger entry → `invoice_due` task →
  double confirmation → provisioning.
- Order state machine with `awaiting_human` holds and late-payment handling.
- Kaia Pay REST adapter and webhook verifier (HMAC-SHA256, 5-minute tolerance, rotation support) —
  contract provisional, `TODO-sync-with-kaia-pay`; fake provider for development and tests.
- Settlement handling: one `settlement_reported` ledger entry per dispersion, batch-level reconciliation
  and `settlement_alert` tasks.
- Append-only ledger (DB triggers, hash chain, board-only reversal entries).
- Outbound send policy with `auto` / `draft_for_approval` / `never` bands and code-rendered
  transactional templates.
- Versioned knowledge base: YAML front-matter documents, content-hash idempotent publishing, retirement
  of previous versions, pgvector + full-text retrieval fused with RRF, confidence threshold, `as_of`
  queries, citations, and an ingestion linter that rejects price-like content. `pnpm kb:sync` and
  `pnpm kb:lint`.
- Product plugin model with the `workspace` plugin (DNS-based eligibility, wholesaler port) and stub
  plugins `virtual-card`, `mobile-topup`, `software-subscription`.
- Board CLI (`pnpm board …`), migrations (`pnpm migrate`), privacy purge (`pnpm privacy:purge`),
  subject export/erasure.
- Boot-time configuration validation with production guards.
- Documentation: README (ES/EN), architecture, security, privacy, threat model, payments, products,
  knowledge base, deployment, agent prompt templates, ElevenLabs channel guide.
