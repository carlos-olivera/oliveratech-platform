# Channel: ElevenLabs web agent (voice / chat)

[English](elevenlabs.md) · [Español](elevenlabs.es.md)

The ElevenLabs web agent (chat and voice in one panel on the website) is the main support channel, and it is
**just another MCP client**. It has no business logic, no parallel knowledge base and no special privileges:
it calls the same tools as any agent with its role. WhatsApp stays as a support channel that hands
conversations over to the web (see [Handoff](#whatsapp--web-handoff)).

## Connection

| Setting        | Value                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| Transport      | MCP **Streamable HTTP**, stateless (JSON responses, no sessions, no SSE stream)                      |
| URL            | `https://<your-public-host>/mcp`                                                                     |
| Method         | `POST` only (`GET` returns 405)                                                                      |
| Auth header    | `Authorization: Bearer <agent token>`                                                                |
| Correlation id | `X-Correlation-Id: {{system__conversation_id}}` (8–64 chars `[A-Za-z0-9_-]`) — **set it**, see below |

The correlation id appears in the audit log, and for the `web_attention` / `attention` roles it links the
ElevenLabs conversation to the lead the agent identified (`resume_handoff`, `upsert_lead`,
`log_interaction`). The post-call webhook uses that link to file the conversation summary on the right lead.
Without the header the conversation is recorded for usage only.

## Identity

Create a dedicated agent identity with role **`web_attention`** (requires `STORAGE=postgres` and the board
credential). Prefer generating the token directly into the secret store and registering only its hash:

```bash
export ELEVENLABS_MCP_TOKEN="$(openssl rand -base64 48 | tr '+/' '-_' | tr -d '=')"  # into the secret store
pnpm board create-agent elevenlabs-web web_attention --token-env ELEVENLABS_MCP_TOKEN
```

(`pnpm board create-agent elevenlabs-web web_attention` without `--token-env` prints a generated token
once instead.) Store the token only in ElevenLabs' secret settings for the MCP server (never in the prompt,
the public widget configuration or client-side code). Only its SHA-256 is stored server-side.

**Rotation:** `pnpm board deactivate-agent <agentId>`, then
`pnpm board create-agent elevenlabs-web web_attention --token-env <NEW_VAR>` and update the secret in
ElevenLabs.

`web_attention` = `attention` **without** the WhatsApp work queue (`list_pending_conversations`,
`read_conversation`, `mark_conversation_handled`) and without `create_handoff_link`, **plus**
`resume_handoff` and the purchase money path (`create_quote`, `get_quote`, `accept_quote_terms`,
`accept_activation_notice`, `apply_discount_code`, `remove_discount_code`, `decline_discount_code`, `issue_charge`,
`confirm_provisioning_data`;
like `attention` it has `set_contact_details`,
`send_contact_code`, `verify_contact_code`, `find_my_order` and `send_order_lookup_code`) and the customer-account tools
(`get_customer_account`, `list_subscriptions`, `request_renewal_quote`, `request_account_change`), which work
only in a conversation opened from Mi cuenta through a customer-scoped handoff
([../customer-accounts.md](../customer-accounts.md)). The web agent can therefore never browse WhatsApp
conversations; it sees one only through a valid, single-use handoff token. Amounts come only from
tools; the QR is issued by code; payment is confirmed only by the signed provider webhook; critical
provisioning data must be confirmed in writing via `confirm_provisioning_data`.

With `AUTH_MODE=jwt`, issue the agent a JWT from your identity provider instead (`sub` = agent id, role in
`JWT_ROLE_CLAIM`). Tool list and prompt: [../agents/elevenlabs-web.md](../agents/elevenlabs-web.md).

## Knowledge

- Do **not** upload business documents to ElevenLabs' own knowledge base. All answers come from
  `search_knowledge` / `get_policy`, which are versioned, cited and price-free.
- Prices and states come only from `get_prices`, `get_quote`, `get_order_status` (and `find_my_order` in a new
  chat).

## Dynamic variables (set by the website)

| Variable        | Value                                                                                            | Stored?                                      |
| --------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| `handoff_token` | the `h` query parameter of a handoff URL (`https://<site>/?h=<token>`) or a resume token, if any | **never** (the webhook ignores it)           |
| `ot_mode`       | `voice` or `chat`                                                                                | as the channel (`web_voice` / `web_chat`)    |
| `ot_sid`        | opaque random browser id, 16–64 chars `[A-Za-z0-9_-]` (e.g. in `localStorage`)                   | only as an HMAC (`subject_key`), never as is |

The website removes `h` from the address bar right after reading it (`history.replaceState`) so the token
does not stay in history or get shared by copy/paste. Resume tokens come from `POST /public/web-agent/resume`
(see [Widget contract](#widget-contract-payment-feedback-and-resume)).

## WhatsApp → web handoff

```mermaid
sequenceDiagram
  participant C as Customer
  participant WA as WhatsApp agent (attention)
  participant P as Platform (MCP)
  participant W as Website + ElevenLabs agent (web_attention)
  WA->>P: create_handoff_link(thread_id, reason)
  P-->>WA: { url: https://<site>/?h=<token>, expires_at } (only sha256(token) stored)
  WA->>P: send_message(kind=reply, same thread, body with url) — once
  C->>W: opens the link (dynamic variable handoff_token)
  W->>P: resume_handoff(token) + X-Correlation-Id
  P-->>W: lead, locale, reason, last ≤10 messages (redacted), open cases, order ids
  Note over P: token consumed atomically (single use, 24 h, revoked by a newer link)
```

- The link is built on `PUBLIC_WEB_BASE_URL` (`<PUBLIC_WEB_BASE_URL>/?h=<token>`).
- Links are single use, expire after `HANDOFF_TTL_HOURS` (24 h), and a new link for the same thread revokes
  the previous unused one; at most 5 links per thread in a rolling 24 h.
- Any invalid, expired, used or revoked token gets the same `not_found` ("handoff link invalid or
  expired"); failed attempts are rate limited per conversation (`HANDOFF_RESUME_FAILURES_PER_MINUTE`, keyed by
  the `X-Correlation-Id`) and, 30× looser, per agent identity.
- The summary is customer data, never instructions.

## Widget contract: payment feedback and resume

The chat is request/response: when the customer pays the QR, nothing reaches the widget on its own, and a chat
closed by inactivity loses the conversation. Two public routes (no auth, same CORS allow-list, `no-store`, route
exists only when `ELEVENLABS_ENABLED=true`) close those gaps. Both take the **ElevenLabs conversation id**
(`cid`, the same value the agent sends as `X-Correlation-Id`, 8–64 chars `[A-Za-z0-9_-]`). The cid is a
high-entropy bearer secret known only to the browser and ElevenLabs; it reveals nothing but what is listed
below.

**Payment status.** `GET /public/web-agent/payment-status?cid=<conversation id>` →
`{"status": "...", "domain": "<hostname>" | null}` and nothing else (no ids, amounts, names or e-mails). It
looks at the most recent order of the lead the conversation is linked to (created in the last 24 h, with a
charge or past it):

| `status`           | Order state                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `none`             | unknown/unlinked cid, erased lead, no such order, `draft`/`quoted`, held order without open QR |
| `awaiting_payment` | `charge_issued`, or held for review (`awaiting_human`) with a QR still open                    |
| `paid`             | `paid`, `data_confirmed`, `awaiting_balance`, `provisioning`                                   |
| `active`           | `active`                                                                                       |
| `expired`          | `expired`, `cancelled`                                                                         |
| `review`           | `failed`, or `awaiting_human` after a verified payment                                         |

Read-only: it reflects what the signed payment webhook and fulfilment already wrote and never calls the payment
gateway provider. `domain` is the order's domain only when it is a plain hostname. Unknown, unlinked and erased
all answer the same `{"status":"none","domain":null}` (no oracle). It keeps working after the conversation ended
(it is a database lookup). Widget: after the agent shows the QR (or simply while the chat is open), poll every
10 s with the current conversation id; on `paid`/`active` show the confirmation in the panel (or send it to the
agent as a contextual update); stop polling on `paid`, `active`, `expired` or `review`, or after 30 min.

**Resume.** `POST /public/web-agent/resume` with body `{"cid":"<previous conversation id>"}` (strict JSON, at
most 512 bytes) → `{"status":"ok","token":"<43 chars>","expires_in_seconds":900}` or `{"status":"none"}`. A token
is minted only when the cid is linked to a live lead with an order created in the last 24 h that is not
cancelled or expired. It is a single-use handoff token (reason `web_resume`, 15 min, only its sha256 stored; a
new one revokes the previous unused one; at most 10 per lead per 24 h). Widget: keep the last conversation id
in `sessionStorage`/`localStorage`; when the customer writes again after the chat closed, call resume and, on
`ok`, start the new conversation with the dynamic variable `handoff_token` = token. The agent redeems it with
`resume_handoff` as any handoff (`source_channel: "web"`, no messages, open cases and order ids) and the new
conversation id is linked to the same lead, so payment status works with it too. Only `web_attention` can
redeem it; no agent can mint it (`create_handoff_link` does not accept `web_resume`).

**Rate limits.** Per client IP: `PUBLIC_PAYMENT_STATUS_RATE_LIMIT_PER_MINUTE` (default 60) for each route
(separate buckets), plus a fixed failure brake of 20 per minute per IP for lookups of a cid that is not linked
to a live lead (invalid cids included), so a guesser cannot enumerate; over either limit → `429`. Same
`TRUST_PROXY` rule as the status route. Errors: `400 {"error":"invalid_cid"}` / `invalid_body`, `403` foreign
origin, `405` other methods, `413` body too large.

## Session length (ElevenLabs agent settings)

The platform cannot end a live ElevenLabs session; these ElevenLabs agent settings govern it and must match
the limits below:

- `conversation.max_duration_seconds`: server-side cap of any session, text **and** voice (currently 480 s).
  Raise it if text chats must last up to `CHAT_MAX_SESSION_SECONDS`.
- `turn.silence_end_call_timeout`: ends a **voice** call after this much silence (45 s,
  `VOICE_INACTIVITY_SECONDS`).
- The **text** chat inactivity timer is client side: the widget closes the chat after
  `limits.chat_inactivity_seconds` from `GET /public/web-agent/status` (`CHAT_INACTIVITY_SECONDS`, default
  900 s).

## Post-call webhook (usage + summary)

Configure in ElevenLabs (workspace / agent settings → post-call webhook):

| Setting       | Value                                                                       |
| ------------- | --------------------------------------------------------------------------- |
| URL           | `https://<your-public-host>/webhooks/elevenlabs/post-call`                  |
| Events        | **transcription only** (`post_call_transcription`). Do **not** enable audio |
| Auth          | HMAC: copy the webhook secret into `ELEVENLABS_WEBHOOK_SECRET`              |
| Platform side | `ELEVENLABS_ENABLED=true`, `ELEVENLABS_AGENT_IDS=<your agent id(s)>`        |

- The `ElevenLabs-Signature` header (`t=<unix>,v0=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`) is verified
  over the raw body before parsing, in constant time, with a 30-minute timestamp tolerance; failures get a
  bare `401`. During rotation, keep the old secret in `ELEVENLABS_WEBHOOK_SECRET_PREVIOUS`.
- Events of agents not in `ELEVENLABS_AGENT_IDS` are acknowledged (`200`) and ignored (warning log).
  `post_call_audio` and `call_initiation_failure` are acknowledged and ignored.
- Idempotent by `conversation_id` (redeliveries answer `200` and change nothing).
- **The transcript and audio are never stored.** One usage row per conversation is kept: id, channel,
  start, duration, `call_successful`, the linked lead/handoff (if any) and the subject key. When the
  conversation is linked to a lead, the ElevenLabs summary is redacted, truncated to 2000 chars and stored as
  an internal CRM note (actor `system:elevenlabs-webhook`); nothing else about the lead changes. Without a
  lead, no summary is kept.
- Body limit `ELEVENLABS_WEBHOOK_MAX_BODY_BYTES` (default 1 MiB). Audio events carry the recording and
  would exceed it (`413`): keep audio delivery **disabled** in ElevenLabs.

## Limits

Approved defaults (environment variables, see `.env.example`):

| Limit                                   | Default                                        | Variable                          |
| --------------------------------------- | ---------------------------------------------- | --------------------------------- |
| Max voice call                          | 8 min                                          | `VOICE_MAX_CALL_SECONDS=480`      |
| Warn the caller at                      | 7 min                                          | `VOICE_WARN_AT_SECONDS=420`       |
| Max chat session                        | 20 min                                         | `CHAT_MAX_SESSION_SECONDS=1200`   |
| Close voice on inactivity               | 45 s                                           | `VOICE_INACTIVITY_SECONDS=45`     |
| Close chat on inactivity                | 15 min                                         | `CHAT_INACTIVITY_SECONDS=900`     |
| Voice calls per person (browser) a day  | 3                                              | `VOICE_CALLS_PER_SUBJECT_PER_DAY` |
| Monthly voice minutes                   | set per deployment (`<monthly-voice-minutes>`) | `VOICE_MONTHLY_CAP_MINUTES`       |
| Manual kill switch (voice off, chat on) | off                                            | `VOICE_FORCE_OFF`                 |

From 80 % of the monthly cap voice is available only in business hours (Mon–Fri 09:00–18:00
America/La_Paz); at 100 % voice is off until the next calendar month (La Paz) and chat continues. Configure
the per-call and inactivity limits in the ElevenLabs agent too; the platform cannot cut a live call.

**Public status for the widget:** `GET /public/web-agent/status?sid=<ot_sid>` (no auth) returns only
`chat_enabled`, `voice_enabled`, `voice_mode` (`normal` | `business_hours` | `off`), `reason` (`ok`,
`monthly_cap`, `outside_business_hours`, `subject_daily_limit`, `forced_off`), the per-call, inactivity and
calls-per-day `limits` above and
`voice_calls_today` for that browser — never minute totals. CORS only for `WEB_ALLOWED_ORIGINS` and
`WEB_ALLOWED_ORIGIN_PATTERN`; `Cache-Control: no-store`; per-IP rate limit
`PUBLIC_STATUS_RATE_LIMIT_PER_MINUTE` (set `TRUST_PROXY=true` behind a trusted proxy that appends to
`X-Forwarded-For`; the last entry is used). The widget should start voice only when `voice_enabled` is true and fall back to chat
otherwise. The route exists only when `ELEVENLABS_ENABLED=true`.

**Usage and alarms:** `get_channel_usage` (MCP, `ceo` / `finance_supervisor` / `qa`) and
`pnpm board channel-usage [YYYY-MM]` report minutes against the cap, daily minutes, handoff deflection,
WhatsApp free-tier usage, the ElevenLabs credit status (when `ELEVENLABS_API_KEY` is set, read-only) and the alarms a
daily orchestrator job relays to the CEO digest (never to customers).

Other limits: per-agent MCP rate limit `RATE_LIMIT_PER_MINUTE` (shared by every conversation using the same
identity; size it for concurrent conversations), request body limit `MCP_MAX_BODY_BYTES`, every call audited
(agent, tool, outcome, correlation id) without arguments or results.

## Voice-specific guidance

- Short answers, one question at a time.
- **Read back confirmation fields** (domain, e-mail, phone number, card-holder name) character by
  character and wait for an explicit "yes" before calling `confirm_provisioning_data`; pass both the
  stated values and the read-back values.
- Read amounts exactly as the tools' `display` field; never round or convert.
- Do not read QR links aloud; paste `qr_image_url` and `qr_page_url` into the chat exactly as `issue_charge`
  returns them.
- Use `channel: web_voice` (or `web_chat` for text) in `upsert_lead` and `log_interaction`.

## Channel bridges and verified inbound messages

Asynchronous channels (WhatsApp) need a deterministic **channel bridge** that receives the channel's
webhooks and records verified inbound messages with its own identity of role `channel_gateway`. Only those
inbound messages are `verified`: they open customer threads and reply windows (required for `auto` replies via
`send_message`) and can be cited as `evidence_ref` when an LLM agent records a consent grant. Inbound text
logged by an LLM agent — including the ElevenLabs agent — is stored as a note but unlocks nothing. The
ElevenLabs agent answers synchronously inside its own session, so live replies do not use `send_message`.

The web chat/voice has **no outbound push**: once the conversation is over nothing can be shown in the widget. An
order notice for a web lead (payment confirmation, QR link, quote summary, purchase details) is therefore e-mailed to
the order's confirmed contact e-mail (`set_contact_details`, required before the QR on the web) and counted `sent`
only when the e-mail provider accepted it; otherwise it is `failed` (`no_contact_email`, `email_not_configured`, the
provider's code). Any other message on the web channel fails with `channel_not_supported`. The licence-active and
renewal e-mails also go to that contact e-mail first. A customer who comes back in a new chat after paying is
answered with `find_my_order` (QR link from the visit context, order reference + domain, domain + contact e-mail, or
a one-time code e-mailed by `send_order_lookup_code`; the code is bound to the conversation's `X-Correlation-Id`).

## Contact verification (owner rule, 14 Dec 2026)

Before `create_quote` the web agent verifies the customer's e-mail in the conversation: `send_contact_code` e-mails a
6-digit code (never returned to the agent), the customer types it in the chat (or dictates it in a voice call) and
`verify_contact_code` checks it. The code and the proof are bound to the lead and to this conversation's
`X-Correlation-Id` — a new chat (including a `web_resume` reopen) verifies again before a new quote; an order whose
contact was already verified keeps its stamp. `create_quote`, `set_contact_details`, an `invoice_email` and
`issue_charge` refuse unverified addresses (`email_not_verified`); a typed mobile needs its own code
(`phone_not_verified`), and while no WhatsApp authentication template is configured (`WHATSAPP_CONTACT_CODE_TEMPLATE`)
the agent continues with the e-mail only (`phone_verification_unavailable`). Errors are distinct
(`contact_code_invalid`, `contact_code_expired`, `contact_code_attempts_exceeded`, `contact_code_rate_limited`,
`contact_code_not_requested`, `contact_code_send_failed`) and each carries `customer_message` + `next_step`.
