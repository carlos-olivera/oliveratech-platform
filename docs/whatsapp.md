# Channel: WhatsApp Cloud API (direct)

[English](whatsapp.md) · [Español](whatsapp.es.md)

Direct integration with Meta's **WhatsApp Cloud API**: no Twilio, no BSP. Inbound messages arrive on a
signed webhook, a deterministic bridge (`channel_gateway`, code and not an LLM) records them, and
the attention agent answers through MCP. Every outbound message goes through the send policy.

```mermaid
flowchart LR
  WA[Meta WhatsApp Cloud API] -- signed webhook --> WH[/GET+POST WHATSAPP_WEBHOOK_PATH/]
  WH -- verify X-Hub-Signature-256, store --> EV[(whatsapp_events)]
  EV -- async worker --> GW[ChannelGatewayService<br/>deterministic]
  GW --> CRM[(leads · threads · interactions)]
  GW --> Q[(channel_work_items)]
  AT[attention agent] -- MCP: list_pending_conversations / read_conversation --> Q
  AT -- MCP: send_message --> POL[send policy] --> OUT[WhatsAppOutbound] -- Graph API --> WA
  POL -- draft_for_approval --> BOARD[board CLI]
```

The channel is **off by default** (`WHATSAPP_ENABLED=false`). When it is off, the webhook route does not
exist (404) and nothing is sent over WhatsApp.

## 1. Setup in Meta

1. Create a Meta app of type _Business_ with the **WhatsApp** product, linked to your WhatsApp Business
   Account (WABA). Add the business phone number to the WABA and verify it. A number used with the
   Cloud API cannot be active in the WhatsApp or WhatsApp Business mobile apps.
2. Create a **system user** with a permanent token that has `whatsapp_business_messaging` and
   `whatsapp_business_management` for the WABA. This is `WHATSAPP_ACCESS_TOKEN`.
3. Copy the **phone number id** (`WHATSAPP_PHONE_NUMBER_ID`) and the **WABA id** (`WHATSAPP_WABA_ID`)
   from WhatsApp Manager / the app's _API setup_ page, and the **App Secret** (`WHATSAPP_APP_SECRET`)
   from _App settings → Basic_.
4. Choose a long random **verify token** (`WHATSAPP_VERIFY_TOKEN`, ≥ 16 characters), for example
   `openssl rand -hex 24`.
5. Deploy with the variables below, then under _WhatsApp → Configuration → Webhook_ set:
   - **Callback URL:** `https://<public-host><WHATSAPP_WEBHOOK_PATH>` (default
     `https://<public-host>/webhooks/whatsapp`)
   - **Verify token:** the value of `WHATSAPP_VERIFY_TOKEN`

   Meta calls `GET …?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`. The server echoes the
   challenge (`200 text/plain`) only if the token matches; otherwise it returns `403`.

6. **Subscribe the `messages` field** of the WABA webhook. It carries both inbound messages and
   delivery statuses.
7. Register the **utility** templates in §4 (category _Utility_, never _Marketing_) and wait for approval.
8. Test first with Meta's test number. Use only fictitious numbers in tests, logs and tickets
   (e.g. `+1 555 000 1111`).

## 2. Environment

| Variable                        | Default              | Notes                                                                    |
| ------------------------------- | -------------------- | ------------------------------------------------------------------------ |
| `WHATSAPP_ENABLED`              | `false`              | `true` requires every secret/id below; boot fails if one is missing      |
| `WHATSAPP_WEBHOOK_PATH`         | `/webhooks/whatsapp` | must differ from `/mcp`, `/healthz` and `WEBHOOK_PATH`                   |
| `WHATSAPP_VERIFY_TOKEN`         | —                    | secret, ≥ 16 chars, GET handshake                                        |
| `WHATSAPP_APP_SECRET`           | —                    | secret, HMAC key for `X-Hub-Signature-256`                               |
| `WHATSAPP_ACCESS_TOKEN`         | —                    | secret, system-user token for the Graph API                              |
| `WHATSAPP_PHONE_NUMBER_ID`      | —                    | numeric; batches for other numbers are ignored                           |
| `WHATSAPP_WABA_ID`              | —                    | numeric; also used to read the licence-active template's approval status |
| `WHATSAPP_GRAPH_VERSION`        | `v27.0`              | Graph API version (`vNN.0`); v27.0 was current on 2026-12-05             |
| `WHATSAPP_GRAPH_TIMEOUT_MS`     | `10000`              | per request, 1000–30000                                                  |
| `WHATSAPP_TEMPLATE_LANGUAGE`    | `es`                 | language code of the registered templates                                |
| `WHATSAPP_MAX_BODY_BYTES`       | `262144`             | webhook body limit (413 above it)                                        |
| `WHATSAPP_FREE_SERVICE_MONTHLY` | `1000`               | free service messages per calendar month                                 |
| `WHATSAPP_FREE_SERVICE_WARN_AT` | `800`                | warning threshold (≤ monthly)                                            |
| `LICENSE_ACTIVE_WA_TEMPLATE`    | empty                | licence-active utility template name (e.g. `service_activated`); see §4  |

Keep secrets in the host's secret store. The token and the recipients' numbers are never logged.

## 3. Inbound processing

- **Signature first.** `POST` reads the raw body (bounded), verifies
  `X-Hub-Signature-256: sha256=<HMAC-SHA256(app secret, raw body)>` in constant time and returns `401`
  if the header is missing or wrong. JSON is parsed only after that. There is no bypass, even in
  development.
- **Persist, then process.** The verified delivery is minimized (WhatsApp id, message id, type,
  timestamp, text for text-like types; no profile name, captions or media ids) and stored in
  `whatsapp_events` (`event_key` = sha256 of the body, so Meta retries are acknowledged with `200` and
  not stored twice) **before** the `200` response. An in-process worker drains the table (kicked on each
  event and every 30 s), so a crash after the `200` does not lose the event. Once processed (or failed
  5 times, with a `channel_alert` board task) the stored data is cleared.
- **Per message (deduplicated by `wamid`):** the bridge finds or creates the lead by WhatsApp id
  (stored as an E.164 handle, PII), reuses or opens the customer-initiated WhatsApp thread, records a
  **verified** inbound interaction, moves the thread's `last_inbound_at` forward to the message's own
  timestamp (this opens or refreshes the 24 h window) and opens or refreshes the thread's work item for
  the attention agent.
- **Non-text messages** (voice notes/audio, image, video, document, sticker, location, contacts, …) are
  recorded as their type only; media is not downloaded. The bridge replies with the fixed text
  `UNSUPPORTED_INBOUND_REPLY` (`src/domain/whatsapp.ts`), at most once per thread every 10 minutes:

  > Por ahora solo leemos texto; para hablar por voz usa el chat de la web.

  Reactions and system notices are recorded silently. They get no reply and no work item, and they do
  not open the window.

- **Nothing from WhatsApp can confirm a payment.** A screenshot, image or text such as "ya pagué" is
  stored as conversation data only. Orders become paid only through the verified payment-provider
  webhook. A test asserts this, and a static test asserts that the WhatsApp code never touches order
  state, charges, payment events or the ledger. On «ya pagué» the agent calls `get_order_status` (an order of
  this lead) or `find_my_order` (a purchase made on the web or from another number: order reference + domain,
  domain + contact e-mail, or a one-time code e-mailed by `send_order_lookup_code`) and says its
  `customer_message` word for word; it never escalates on its own.
- **Contact details before the QR.** After the invoice choice the agent confirms the WhatsApp number as the
  contact mobile (`set_contact_details` with `use_whatsapp_number=true`; the agent never types the number) and,
  while `OT_WA_REQUIRE_CONTACT_EMAIL=true` (default), also asks for a contact e-mail the customer already uses
  (never one on the domain being bought): «Te enviaremos por correo la confirmación del pago y de tu licencia.
  ¿Usamos este número de WhatsApp como celular de contacto? Y pásame tu correo, por favor.» With the flag off:
  «¿Usamos este número de WhatsApp como celular de contacto? Si quieres, también puedes dejarme un correo.» The
  data is read back («Anoto: correo {correo}[, celular {celular}]. ¿Es correcto?») and recorded with
  `customer_confirmed=true`; until then `issue_charge` refuses with `datos_contacto_faltantes` (its
  `details.customer_message` is the channel text; never escalated). Customer copy never promises a WhatsApp
  notice: the payment and licence confirmation go by e-mail while the licence-active template is not approved.

## 4. Sending

Agents reply with `send_message` (`kind: reply`, `thread_id`). The send policy decides first, then
`WhatsAppOutbound` enforces the channel rules again at delivery time:

| Situation                                                     | Result                                                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Reply inside the 24 h window, customer thread, nothing risky  | `auto`, sent as free text                                                                   |
| Free text when the window is closed (or there is no inbound)  | `never` (`channel_free_text_outside_service_window`), no API call                           |
| Transactional template (`template_id`), inside or outside     | `auto` as a WhatsApp utility template if the thread is customer-initiated or opted in       |
| Free text with amounts, money/legal matters, new conditions … | `draft_for_approval` → `pnpm board approve-draft` (re-checked: window still has to be open) |
| Any `marketing` message                                       | `never` (`channel_marketing_not_allowed`)                                                   |

The 24 h window is Meta's customer service window, counted from the timestamp of the customer's
latest message (`window_open` / `window_expires_at` in the MCP tools). There are **no marketing
templates**. The adapter refuses any template whose category is not `utility`, and a status webhook
billed as `marketing` (Meta recategorized a template) opens a `channel_alert` board task.

Templates (register them in WhatsApp Manager with these names, category **Utility**, language
`WHATSAPP_TEMPLATE_LANGUAGE`). Body parameters are filled by code, in this order:

| Template            | `{{1}}`  | `{{2}}`            | `{{3}}`         | `{{4}}`     | `{{5}}`  |
| ------------------- | -------- | ------------------ | --------------- | ----------- | -------- |
| `quote_summary`     | quote id | product × quantity | total (by code) | valid until | policies |
| `charge_qr_link`    | amount   | QR link (provider) | reference       | expires at  |          |
| `quote_reminder`    | quote id | valid until        |                 |             |          |
| `payment_confirmed` | order id |                    |                 |             |          |
| `purchase_details`  | order id | product × quantity | order state     |             |          |
| renewal reminder¹   | domain   | expiry date        | Mi cuenta link  |             |          |
| licence active²     | name     | domain             | plan title      | users       |          |

¹ Name configured in `RENEWAL_REMINDER_WA_TEMPLATE` (utility), sent only by the reminder job at 1 day before
expiry and, by default, only after board approval ([customer-accounts.md](customer-accounts.md)).

² Name configured in `LICENSE_ACTIVE_WA_TEMPLATE` (register it as `service_activated`, category **Utility**,
language `WHATSAPP_TEMPLATE_LANGUAGE`). Sent by code only — once per order, when the order becomes `active`
(instant activation after payment or finance release; [automatic-sale.md](automatic-sale.md)) — never by agents.
`{{1}}` is the order's billing razón social, else the customer's legal name, else the lead's name, else
`cliente`; `{{2}}` the domain (`tu dominio` if missing); `{{3}}` the plan title; `{{4}}` the number of users.
Example body: «Hola EMPRESA FICTICIA S.R.L.: tu servicio Starter seat para example.bo (2 usuarios) ya está
activo.» Gating, all fail closed:

- **Approval.** Before creating the message (and again at delivery) code reads the template from WhatsApp
  Manager: `GET https://graph.facebook.com/<WHATSAPP_GRAPH_VERSION>/<WHATSAPP_WABA_ID>/message_templates?name=<name>&fields=name,status,category,language`
  (same token). Only an exact name + language match with `status=APPROVED` and `category=UTILITY` is sent. Answers
  are cached 10 minutes per process; errors are not cached and mean "not approved" (reason code logged:
  `template_not_configured`, `template_not_found`, `template_not_approved`, `template_category_not_utility`,
  `template_status_unavailable`). Unset variable → no Graph call at all.
- **Send policy.** `license_active` is a system template: `never` unless the order is `active`; `auto` in a
  customer-initiated thread or with transactional opt-in; otherwise a board draft, as for every template.
- **Recipient.** The contact mobile the customer confirmed for the order (`set_contact_details`) when there is
  one, else the lead's WhatsApp number; a lead with neither gets the e-mail only.
- **At most once.** The order-notice worker marks the WhatsApp step before sending; a crash mid-send is never
  repeated. A Graph failure is not retried (outbox `failed`, as for every message).

Parameter values are customer-facing Spanish, never empty, and the rendered body reuses the same
strings (only the displayed text changes; stored dates stay ISO / `timestamptz`):

- **Dates** (`valid until`, `expires at`) are in America/La_Paz (UTC−4, no DST), without seconds:
  `7 dic 2026, 23:52 (hora de Bolivia)` (`formatBoliviaDateTime`, `src/domain/time.ts`).
- **Order state** is a Spanish label, never the internal state: `pendiente de pago`, `pagado`,
  `en activación`, … (`ORDER_STATE_LABELS_ES`, `src/domain/customer-copy.ts`); an unexpected value
  is shown as `en proceso`.
- **Policies** are `«title» v«version»` joined with `, `. The title comes from the active KB
  document; if the KB has none, from `POLICY_NAMES_ES` (e.g. `Términos v2`); otherwise the generic
  `Condiciones v«version»`. The doc_id is never shown.
- **`charge_qr_link`**: a missing/blank provider reference is sent as `sin referencia`; a missing
  expiry as `la fecha indicada en el QR` (no date is invented).

The Graph API call is `POST https://graph.facebook.com/<WHATSAPP_GRAPH_VERSION>/<WHATSAPP_PHONE_NUMBER_ID>/messages`
with `Authorization: Bearer <WHATSAPP_ACCESS_TOKEN>` and a timeout. Failures are not retried
automatically. The outbox message becomes `failed` and the delivery record keeps Meta's error code.

## 5. Delivery statuses

Status webhooks (`sent`, `delivered`, `read`, `failed`) update the outbound record in
`whatsapp_messages`: latest status (monotonic; `failed` is terminal), Meta error code/title, pricing
category and billable flag. A `failed` status opens a `channel_alert` board task. Statuses for unknown
message ids are ignored.

## 6. Monthly service-message counter

Every free-form message accepted by the Graph API increments `whatsapp_usage_monthly.service_sent`
for the current calendar month **in UTC** (Meta reports usage in UTC; for America/La_Paz this shifts
the boundary by four hours). Templates are counted separately. When the count reaches
`WHATSAPP_FREE_SERVICE_WARN_AT` (and again at `WHATSAPP_FREE_SERVICE_MONTHLY`), the server logs a
warning and opens a `channel_alert` board task, once per month. The task is visible in
`pnpm board list-tasks` and to the finance supervisor via `list_board_tasks`. Current figures:

```bash
pnpm board whatsapp-usage            # this month
pnpm board whatsapp-usage 2026-12
```

## 7. MCP tools (role `attention`, deny-by-default for every other role)

| Tool                         | Purpose                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `list_pending_conversations` | open WhatsApp work items, oldest first, with window status (no phone numbers)                           |
| `read_conversation`          | messages of a thread (customer text is data), delivery status, window status                            |
| `send_message`               | existing tool: reply in the thread (send policy → sent, draft or blocked)                               |
| `mark_conversation_handled`  | close the work item after replying or escalating                                                        |
| `create_handoff_link`        | single-use link that moves the conversation to the web agent (also `sales`, `support`)                  |
| `send_contact_code`          | one-time code to verify an e-mail (or a typed mobile) before it is used (also `sales`, `web_attention`) |
| `verify_contact_code`        | submit the code the customer typed, in the same conversation                                            |

Contact verification (owner rule, 14 Dec 2026): the WhatsApp number of the conversation is trusted as is
(`use_whatsapp_number=true`, no code); every e-mail is verified by a 6-digit code e-mailed to it, and any other
mobile the customer types by a code sent with the AUTHENTICATION template `WHATSAPP_CONTACT_CODE_TEMPLATE` (category
AUTHENTICATION, copy-code button, approved in WhatsApp Manager; checked APPROVED before every send). While it is not
configured or approved, typed mobiles answer `phone_verification_unavailable` and the purchase continues with the
WhatsApp number and the verified e-mail.

The web agent (role `web_attention`) has none of the work-queue tools; it sees a WhatsApp conversation only
through a valid handoff token (`resume_handoff`).

### Handoff to the web (save WhatsApp messages, offer voice)

WhatsApp is the support channel; the web panel (chat + voice) is the main one. Hand the conversation over
when it is a quote or purchase, a long support case, or when the customer sends **voice notes** or wants to
talk (voice notes are not read on WhatsApp):

1. `create_handoff_link { thread_id, reason }` with `reason` ∈ `quote`, `purchase`, `long_support`,
   `voice_note`, `other`. Returns `{ handoff_id, url, expires_at }`.
2. Send the `url` **once** with `send_message { kind: 'reply', lead_id, thread_id, body }` in the same
   thread (inside the 24 h window), unchanged, e.g. "Sigamos por la web, ahí también puedes hablarnos por voz:
   <url>". Do not put the url in notes, escalations or other tools.
3. The link is valid 24 h (`HANDOFF_TTL_HOURS`) and works once. A new link revokes the previous unused one;
   at most 5 per conversation in 24 h (`rate_limited` after that). If the customer lost it, issue a new one.

When the customer opens it, the web agent redeems it with `resume_handoff` and continues with the last
messages (redacted), open cases and order ids. Voice-note rule: after the fixed "solo leemos texto" notice,
offer the handoff link with `reason: voice_note` instead of asking the customer to type everything.

## 8. Privacy and security

- The WhatsApp id/phone is stored only as the lead's contact handle (PII, never logged, never returned
  by MCP tools). The profile name is not stored. Message ids (`wamid`) are not logged because they
  encode the number.
- `pnpm board erase-subject` and the retention purge also delete the subject's `whatsapp_messages`,
  `channel_work_items` and any not-yet-processed `whatsapp_events` mentioning their WhatsApp id;
  `export-subject` includes them. An erasure of a customer whose subscriptions are not all cancelled is
  deferred (a human case, nothing deleted) until the service is cancelled at the vendor.
- Signature verification uses constant-time comparison; the verify token is compared in constant time
  too. Missing configuration → boot fails (enabled) or the route does not exist (disabled).
- See [threat-model.md](threat-model.md) §15 and [../PRIVACY.md](../PRIVACY.md).

## 9. Known limitations / TODO

- No media download or transcription (voice notes get the fixed reply and, from the agent, a handoff link
  to the web voice agent).
- No case-follow-up template for human answers after 24 h yet; use an existing utility template or
  escalate.
- Only the licence-active template is checked against WhatsApp Manager before sending; the other templates are
  sent as configured (Meta rejects an unapproved one and the outbox message becomes `failed`).
- Meta's business-scoped user ids (if a webhook omits `from`) are not handled yet; such messages are
  dropped by the parser.
- A single business phone number per deployment.
