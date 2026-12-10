# Threat model

Scope: the `oliveratech-platform` service (MCP server, webhook endpoint, payment-event worker, board
CLI), its PostgreSQL database and its integrations (payment provider, embeddings provider, channel
gateways). STRIDE categories are noted per threat (S = spoofing, T = tampering, R = repudiation,
I = information disclosure, D = denial of service, E = elevation of privilege).

## Assets

- Money flow integrity: quotes, charges, `paid`/`active` states, ledger.
- Customer data: contact handles, names, conversation summaries, provisioning data.
- Secrets: payment API key, webhook secrets, agent tokens, board credential, DB credentials, handoff tokens,
  `AUTH_CODE_PEPPER`, Resend key, Google client secret, customer session tokens and sign-in codes.
- Customer accounts: who may see/renew a customer's subscriptions and documents.
- Knowledge base: the policies customers accept.
- Availability of sales and support channels.

## Trust boundaries

```mermaid
flowchart LR
  CUST[Customer text - untrusted] --> CH[Channel / LLM agent - semi-trusted]
  CH -- Bearer token --> MCP[/POST /mcp/]
  PROV[Payment provider] -- signed webhook --> WH[/webhook path/]
  EL[ElevenLabs] -- HMAC post-call webhook --> ELW[/webhooks/elevenlabs/post-call/]
  WEB[Website widget - public] --> ST[/GET /public/web-agent/status/]
  BRW[Customer browser - untrusted] -- cookie + CSRF --> PORTAL[/cuenta/*/]
  PORTAL --> CORE
  CORE --> RES[Resend - sign-in codes, approved reminders]
  BRW -- OIDC + PKCE --> GOO[Google]
  ELW --> CORE
  ST --> CORE
  MCP --> CORE[application + domain]
  WH --> CORE
  BOARD[Board operator + BOARD_TOKEN] --> CLI[board CLI] --> CORE
  CORE --> DB[(PostgreSQL)]
  CORE --> PROVAPI[Provider REST API]
  CORE --> EMB[Embeddings API - optional]
  CORE --> PH[PostHog EU - optional, pseudonymous events]
  FIN[Finance agent + OT_FINANCE_RELEASE_TOKEN] -- Bearer --> REL[/POST /admin/rc/release-pending/]
  REL --> CORE
  CORE -- RC adapter only, via forward proxy - fixed IP --> RCP[Egress proxy] --> RC[reseller provider HTTP API - optional]
  CORE -- HMAC-signed JSON --> FWH[Finance webhook - optional]
```

LLM agents are treated as **semi-trusted**: authenticated, but assumed to be manipulable by customer
text. Every safety property must hold even if an agent is fully compromised.

## Threats and mitigations

### 1. Prompt injection (E, T)

_Customer text tries to make an agent grant discounts, declare payment, skip terms or call other tools._

- No tool accepts amounts, prices, FX, currency, payment status or order state; quotes are computed from
  the price table; the paid state only comes from verified webhooks.
- Role allow-lists bound what a manipulated agent can reach; forbidden capabilities are absent from the
  catalogue (test-enforced).
- The send policy blocks claims of _paid_/_active_ that contradict code-written state, and drafts free
  text containing amounts, new conditions or money/legal matters for board approval.
- KB answers must cite fragments; `confirmed=false` instructs the agent not to answer.
- MCP server instructions and agent prompts state that customer text is data.

### 2. Forged payment (S, T)

- `charge.paid` is accepted only with a valid HMAC-SHA256 signature over `"{t}.{raw_body}"`, checked in
  constant time; missing secret ⇒ reject all.
- The event must match a charge we issued (by provider charge id and/or `KPY-` reference, both must agree
  when both are present) with exact `amount`, `amountCents` and `currency`; otherwise `payment_review`.
- Status polls (`GET /v1/payments/status`, `refresh`) are informational and never transition an order.
- Screenshots, receipts in chat and customer statements are ignored as proof (KB policy + agent prompts).

### 3. Replay (S, T)

- Timestamp tolerance (default 300 s) on the signed `t`.
- Unique `(provider, event_id)` in `payment_events`; one `payment_received` ledger entry per provider
  charge; one `settlement_reported` per `dispersionId` (unique indexes).
- Body `id`/`type`, if present, must equal the signed headers.

### 4. Privilege escalation via tools (E)

- Per-agent bearer tokens (256-bit, only SHA-256 stored) or JWT with issuer/audience/JWKS and an allowed
  role claim.
- Tools are filtered per role when the MCP server is built and re-authorized by the executor on each call.
- Strict zod schemas (unknown keys rejected, bounded strings, id prefixes).
- No money-moving, state-setting, webhook, agent-management or erasure tools exist.
- Board operations require `BOARD_TOKEN` matching `BOARD_TOKEN_SHA256` and are not reachable over HTTP.

### 5. PII leak (I)

- Logger redacts sensitive keys and patterns (bearer tokens, JWTs, e-mails, phone numbers) on every
  record; the recording channel gateway logs only message ids.
- `get_lead` never returns the contact handle. The audit log stores who/what/outcome only.
- Payment event payloads are reduced to a minimal projection; masked payer data is dropped (only an
  optional provider transaction id is kept).
- Charge metadata sent to the provider contains only order/quote ids.
- Retention purge and subject erasure: see [PRIVACY.md](../PRIVACY.md).

### 6. Knowledge-base poisoning (T)

- KB is ingested only through `pnpm kb:sync` run by operators from a controlled directory
  (board-controlled sync); there is no agent write path.
- The ingestion linter rejects price-like content; invalid front-matter is rejected; if anything is
  rejected nothing is retired.
- Content hashes and versions make every change visible; quotes pin the exact policy versions and hashes
  the customer accepted.
- Citations (`doc_id`, `version`, `content_hash`) let reviewers trace any answer.

### 7. Supply chain (T, E)

- `pnpm-lock.yaml` committed; installs should be frozen (`pnpm install --frozen-lockfile`).
- `pnpm audit`, Dependabot updates and CodeQL analysis in CI; GitHub Actions pinned to major versions.
- Small dependency set (`@modelcontextprotocol/sdk`, `zod`, `pg`, `jose`, `yaml`); no web framework or ORM.
- `pnpm.onlyBuiltDependencies` limits install scripts.

### 8. Provider amount mismatch (T)

- After `POST /v1/charges`, the returned `amount` (decimal), `amountCents` and `currency` must equal the
  quote; otherwise the charge is `rejected_mismatch`, the QR is never shown, the order goes to
  `awaiting_human` with a `payment_review` task.
- The same exact match is required on `charge.paid`, and an `amountMismatch: true` flag from the provider
  is honoured.

### 9. Idempotency-key reuse (T)

- The key is derived only from the quote id; a quote has at most one charge (unique `quote_id`,
  unique `idempotency_key`).
- `IDEMPOTENCY_IN_PROGRESS` ⇒ bounded retries with backoff and the same key.
- `IDEMPOTENCY_KEY_REUSED` (or any definitive provider error) ⇒ charge `failed`, order `awaiting_human`,
  `payment_review` task. Network errors keep the charge in `creating` so a retry reuses the same key.

### 10. Limits unreadable (D, T)

- `GET /v1/limits` is read before every charge (short cache). Unknown shape or failure ⇒ the charge is
  refused. Exceeding per-charge or window limits ⇒ `awaiting_human` + `cap_review`.

### 11. Late payment on expired quote (T)

- Recorded (ledger GROSS entry, `invoice_due` task) because money was received, then the order is held
  in `awaiting_human` with a `payment_review` task. Never auto-provisioned.

### 12. Settlement discrepancy (T, R)

- Commission/net come only from provider settlements. Batch-level checks (`gross − commission = net`,
  gross and count vs. unsettled verified payments). Discrepancy ⇒ `settlement_alert`; never auto-corrected.
- Binding proof of payout is the provider settlement plus the bank statement.

### 13. Ledger tampering and repudiation (T, R)

- Triggers reject `UPDATE`, `DELETE`, `TRUNCATE`; hash chain makes edits detectable; reversals are new
  entries with the board actor recorded; every tool call is audited with a correlation id.

### 14. Denial of service (D)

- Body limits: `MCP_MAX_BODY_BYTES` (default 256 KiB), `WEBHOOK_MAX_BODY_BYTES` (default 64 KiB).
- Per-agent token-bucket rate limit (`RATE_LIMIT_PER_MINUTE`).
- HTTP `requestTimeout` 30 s, `headersTimeout` 10 s; DB `statement_timeout` 15 s; provider calls time out
  at 10 s.
- Webhook processing is asynchronous so the endpoint answers quickly.
- Front the service with a reverse proxy / WAF for IP-level rate limiting.

### 15. Forged or replayed WhatsApp webhooks; channel misuse (S, T, I)

- `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the app secret) is verified in constant time
  before JSON is parsed; missing/invalid → 401. No development bypass. The GET handshake compares the
  verify token in constant time.
- Replays: deliveries are deduplicated by body hash and messages by `wamid`; statuses are monotonic.
- Only the deterministic bridge (not an LLM) writes verified inbound messages, so only real customer
  messages open the 24 h window; agents cannot forge it.
- No WhatsApp content (image, screenshot, text) can mark anything paid; a static test guards the
  WhatsApp code paths.
- Free text outside the window, and any marketing, is blocked by policy and by the adapter (utility
  templates only); a message billed as marketing raises a board alert.
- The access token and recipients' numbers are never logged; `wamid`s (which encode the number) are not
  logged either.

### 16. Analytics egress and metrics tools (I, E)

_New outbound egress to PostHog (EU) and new MCP metrics tools._ Details: [analytics.md](analytics.md).

- Egress happens only when `POSTHOG_API_KEY`, `POSTHOG_HOST` (https) and `ANALYTICS_PSEUDONYM_KEY` are all
  set; otherwise the no-op sink makes no network calls. Exception: the landing relay (below) needs only key
  and host. Half-configured PostHog fails at boot; a missing
  pseudonym key disables analytics (fail closed on privacy).
- PII leak mitigations: strict per-event allow-list schemas (bounded enums/ints/booleans/slugs), a final
  regex safety net that drops events with e-mail-, phone/NIT- or URL-like strings, HMAC pseudonymous ids
  (never the lead id), no person profiles, no GeoIP, no free text, facts, QR data or provider references.
  Unit tests push phone/e-mail/name/NIT fixtures through the whole money path and assert none reaches the
  serialized payload.
- Availability/integrity: capture is fire-and-forget after commit, bounded queue, ≤ 5 s timeouts and
  bounded retries; analytics failures cannot change business outcomes or block MCP calls/the money path.
- Metrics tools are deny-by-default per role; none can mutate orders, quotes, charges, the ledger or
  prices (capability test); the two write tools store only codes or redacted text. Abandoned-quote
  listings return ids, stage and consent flag only — never contact data. Marking KB gaps resolved is a
  board CLI action, not an MCP tool.
- Landing relay `POST /public/analytics/event` is public and unauthenticated (spam into PostHog, key
  exposure, PII/IP leak, resource exhaustion). Mitigations: exact origin allow-list
  (`ANALYTICS_RELAY_ORIGINS`, no pattern; missing Origin = 403), body cap (413), per-IP in-memory rate
  limit (429), allow-listed event names and property keys, `anon-…` ids only, PII-looking values dropped,
  no IP/User-Agent/Referer/cookies forwarded or logged, no cookies set, the key stays server-side;
  fire-and-forget forward with a 3 s timeout, so PostHog failures never affect the response. Off with
  `ANALYTICS_RELAY_ENABLED=false`.
- KB-gap text is customer text: stored only after redaction, never interpreted, not linked to a person.

### 17. WhatsApp → web handoff tokens (S, I, E)

_A bearer link (`https://<site>/?h=<token>`) gives the web agent one lead's context._

- **Token strength and storage:** 32 random bytes (base64url); only sha256(token) is stored. The token is
  never logged, audited (the audit holds no arguments/results), sent to analytics or stored by the
  post-call webhook (the `handoff_token` dynamic variable is ignored).
- **Token in the URL / outbox:** the agent sends the url once through `send_message`, so the token is in
  the outbound message body (`outbox`) and in the customer's WhatsApp chat. Mitigations: single use, 24 h
  expiry, a newer link revokes the older unused one, the website strips `h` from the address bar after
  reading it, handoff urls are replaced by `[enlace]` in the summaries returned by `resume_handoff`, and the
  outbox is erased with the subject. Residual: whoever reads the customer's chat before them can redeem the
  link first (the customer then gets a generic error and can ask for a new one).
- **Guessing:** 256-bit tokens; strict charset/length validation; every invalid, expired, used or revoked
  token returns the same `not_found` (no oracle); failed attempts are rate limited per web conversation (the client's correlation id;
  `HANDOFF_RESUME_FAILURES_PER_MINUTE`, in-process) and, 30× looser, per agent identity. One visitor can only
  block their own conversation; a coordinated flood across many conversations can still temporarily block
  redemption for the shared web identity (availability, not confidentiality). Malformed tokens get the same
  generic error.
- **Replay:** consumption is one conditional `UPDATE … WHERE consumed_at IS NULL AND revoked_at IS NULL AND
expires_at > now` (integration test: concurrent consumers, exactly one wins).
- **Scope:** only `attention`, `sales` and `support` can issue links, only for existing WhatsApp threads
  (max 5 per thread per rolling 24 h, serialized by a lead row lock so races cannot exceed it or leave two
  open links); only `attention` and `web_attention` can redeem. `web_attention` has no
  WhatsApp work-queue tools, so orders, cases and WhatsApp messages reach the web agent only through a
  valid token. The summary is redacted, truncated and labelled as customer data (prompt injection).

### 18. ElevenLabs post-call webhook spoofing; public status endpoint (S, T, I, D)

- `ElevenLabs-Signature` (`t=…,v0=HMAC-SHA256(secret, "<t>.<raw body>")`) is verified in constant time over
  the raw body before parsing; 30-minute timestamp tolerance; previous secret accepted during rotation;
  missing secret → boot fails (enabled) or the route does not exist (disabled). Failures get a bare `401`.
- Replays/redeliveries are idempotent by `conversation_id`; events from agents outside
  `ELEVENLABS_AGENT_IDS` are ignored.
- Erasure and the webhook both lock the lead row, so a webhook racing an erasure cannot re-attach a summary
  or link to an erased subject.
- A forged event could at most add a usage row or a CRM note; both require the secret. A note is written
  only when the conversation id was linked to a lead by an authenticated web/attention agent call.
- No transcript or audio is stored; the summary is redacted and capped (2000 chars) and stored only for a
  linked lead. Subject keys are HMACs of the opaque browser id.
- The public status endpoint returns availability and configured limits only (no totals); CORS is limited to
  the configured origins, responses are `no-store`, and there is a per-IP rate limit (behind a proxy with `TRUST_PROXY=true` the
  key is the last `X-Forwarded-For` entry, which the proxy appends; earlier entries are client-controlled). The browser id is a
  self-chosen opaque value: a visitor can rotate it to get more voice calls per day, which the monthly cap,
  per-call limit and business-hours rule still bound (accepted).

### 19. Customer accounts: sign-in, portal, customer-scoped agent (S, T, I, E, D)

_New public surface `/cuenta` and passwordless sign-in. Details: [customer-accounts.md](customer-accounts.md)._

- **OTP brute force:** 6 digits, 10 min, 5 attempts per challenge counted atomically before comparing (one
  conditional UPDATE; integration test with concurrent guesses), a new challenge invalidates the old one, ≤ 3
  codes / 15 min and 10 / day per e-mail, per-IP limits on requests and wrong codes. Worst case ≈ 50 guesses per
  e-mail per day over 10⁶ codes; additionally at most 15 wrong codes per e-mail per day across challenges (then
  locked for the day), IPv6 limited per /64. Residual: spraying many e-mails from many addresses (per-IP limits
  are in-process); an attacker can also lock a victim's e-mail sign-in for a day (availability). Codes stored as
  HMAC with a server pepper, compared in constant time, single use.
- **Enumeration:** identical answer and page for known and unknown e-mails; per-e-mail limits are silent;
  the e-mail is sent without awaiting the provider and "send me a code" has a 400 ms response-time floor.
- **Session theft:** 256-bit token in a `__Host-` cookie (HttpOnly, Secure, SameSite=Lax, Path=/); only sha256
  stored; 12 h absolute, 30 min idle; rotated at login and account switch; logout revokes; every request
  re-checks the contact/customer entitlement (a removed contact is out on its next request); every session is
  bound to a contact (a contact-less session is revoked; DB check on new rows, migration 006).
- **CSRF:** POST only; Origin (or Referer) must be `ACCOUNT_PORTAL_ORIGIN`; synchronizer token bound to the
  session or the pre-login nonce; SameSite=Lax. Login CSRF covered by the nonce token. No JavaScript, strict CSP,
  `frame-ancestors 'none'` (clickjacking).
- **Portal origin:** `ACCOUNT_PORTAL_ORIGIN` must differ from the public website and widget origins (boot
  check), so website scripts (widgets, analytics, an XSS) cannot read CSRF tokens or post same-origin.
- **Staff data:** internal notes and post-call summaries are never shown in the portal (channel and date only).
- **IDOR across customers:** every lookup by id is checked against the signed-in customer (other ids → 404);
  agent tools take no customer id and act only on the customer bound to the conversation; tests cover quotes,
  documents, subscriptions and tools.
- **Token in URL:** the customer-scoped agent link is single use, 15 min, hashed, revokes the previous one and is
  only minted for a signed-in customer (POST + CSRF); the website strips `h`; `Referrer-Policy: same-origin`.
  The binding (conversation id → customer) lasts 2 h, is created and used only by `web_attention` (WhatsApp or
  support runtimes may reuse correlation ids) and is never rebound to another customer. Residual: it relies on
  the ElevenLabs conversation id (sent as `X-Correlation-Id` by the platform, not by the model) being unguessable.
- **Google `hd` spoofing / stale addresses:** `hd` is trusted only inside a signature-verified Google ID token
  (iss, aud, exp, nonce, `email_verified`); consumer accounts have no `hd`. The `hd` claim alone never entitles
  anyone (owner decision, 6 Dec 2026: no domain-wide or read-only access): Google sign-in requires a **verified**
  contact e-mail of a customer with an active subscription, accepted only where Google is authoritative
  (`@gmail.com` or the token's own `hd`), and the session is bound to that contact.
- **Renewal exemption abuse:** the "existing tenant" hold is dropped only for renewals created by
  `AccountService` for the customer's active subscription with the same SKU/domain and not fewer seats; paid
  renewals that change the plan or reduce seats are held for the board.
- **E-mail account takeover:** whoever controls a contact mailbox controls the portal for that customer, but can
  only renew (paying) or read; changing admin e-mail, contacts, roles, legal data or domain, and closing the
  account / erasing data, only opens a case for a human who verifies out of band. Erasure itself never runs
  while a subscription is not cancelled (the human cancels at reseller provider first), so a takeover cannot cut a
  running service. The admin e-mail confirmed in writing at purchase (double confirmation) counts as verified;
  the lead's own handle does not.
- **Money path:** renewals use the same quote/terms/charge services; no amount, price or state is accepted from
  the browser or tools; acceptance is refused if a policy changed after the quote.
- **Outbound:** sign-in codes are the only direct sends (user-initiated, security-only, no marketing; approved by
  the owner on 6 Dec 2026 as the single documented exception, `AUTH_OTP_DIRECT_SEND`); reminders are outbox items
  approved by the board by default and re-checked as stale at delivery.

### 20. Wholesaler balance gate: reseller provider key, release endpoint, double-buy, races, alerts (S, T, I, E, D)

Only with `OT_RC_ENABLED=true` (details: [reseller-provider-balance.md](reseller-provider-balance.md)).

- **Money moved by agents**: impossible by construction. No tool takes amounts or balances; the RC cost comes
  from deployment config (`OT_RC_COST_TABLE_JSON`) or the quote; buying happens only in code after a verified
  payment, inside caps per order/day (USD policy converted to the BOB wallet currency with the stored FX rate);
  there is no top-up or refund code path. The new MCP tools are
  `accept_activation_notice` (records a customer acceptance, sales/web_attention) and the read-only
  `get_wholesaler_reconciliation` (finance_supervisor/ceo); the forbidden-name list still holds.
- **Double buy** (redelivered webhook, repeated advance, concurrent release runs, replicas): order transitions
  are guarded (`data_confirmed`/`awaiting_balance → provisioning` succeeds once) and an `rc_order_attempt` ledger
  row with a unique index per order is written in the same transaction BEFORE calling RC. An order that already
  has an attempt is never bought again automatically (held for humans). An RC timeout is treated as "may exist"
  (board task), never retried.
- **Reservation races**: every reservation, activation claim and release run locks the single
  `rc_balance_state` row (`SELECT … FOR UPDATE`) and computes `available = balance − active reservations` under
  it; awaiting orders are additionally locked `FOR UPDATE SKIP LOCKED`. Tested with two service instances on one
  database. The balance itself is read before the lock (an RC call is never made while holding it); a stale read
  can only make the gate more conservative relative to newer reservations, and the real balance is re-read right
  before every RC order.
- **Release endpoint** (S, E, D): disabled (404) without `OT_FINANCE_RELEASE_TOKEN` (≥ 32 chars) or with the gate
  off; constant-time comparison of sha256 digests; per-IP rate limit before authentication; 1 KiB strict body.
  A stolen token can only trigger what finance may do anyway — activate paid orders that the real balance and the
  caps cover; it cannot choose orders, amounts or recipients. Responses contain order ids and account-currency
  figures only. It does not open the caps/FX endpoints (separate token, below).
- **RC API key** (I): secret, redacted by key name and by the `api-key=`/`auth-userid=` value pattern; never
  in error messages; the balance URL carries it as RC documents, so it is never logged by us; through the
  forward proxy HTTPS is tunnelled (CONNECT), so the proxy sees only `host:443`. The base URL is https-only.
- **Forward proxy** (S, I, D): `OT_RC_PROXY_URL` (with credentials) is a secret: validated at boot without
  echo, redacted by key and URL-credential pattern, never logged (proxy errors are reduced to their name). Only
  the RC adapter has the proxy dispatcher — no global dispatcher or `HTTP(S)_PROXY`, so a compromised or
  logging proxy cannot observe any other provider's traffic (tested). Production without the proxy never falls
  back to a direct call (which RC would reject from a non-allow-listed IP, and which could leak the key over an
  unexpected path): calls fail closed (`rc_proxy_not_configured`), orders stay pending/awaiting, and
  `rc.proxy.missing` alerts (e-mail, webhook, board task) are throttled to once per 12 h.
- **Finance webhook** (S, T, I): HMAC-SHA256 over `"<t>.<raw body>"` with a ≥ 32-char secret; payload limited to
  order ref, SKU, quantity, term, account-currency figures (and, for caps/FX events, the old/new values,
  requester, reason and request id) and the razón social — never a token or key; one retry at most, 5 s timeout, detached from
  the money path. Receivers must check the timestamp and dedupe by delivery id (replay).
- **Alert spam / mail bombing** (D): low-balance alerts at most once per 12 h (atomic DB claim); SLA alerts and
  customer delay notices once per order (atomic `sla_breached_at`); awaiting alerts once per entry into the
  state; recipients come from config (finance) or the customer's own e-mail on file.
- **Customer-facing promise** (T, R): the notice text is fixed in code (es-BO) and its acceptance is stored with a
  timestamp before any QR; agents are told to read it verbatim.
- **Currency confusion** (T): the RC wallet is in BOB. Every RC amount carries or implies the account currency;
  a balance reported in another currency is never compared (fails closed as unreadable,
  `rc_currency_mismatch`); gates and ledger rows store their currency; caps (USD) are converted with exact
  integer math. Real RC costs stay in deployment configuration, never in the repository.
- **Caps / FX admin surface** (S, T, E, R, D): `GET/POST /admin/rc/limits` and `/admin/rc/fx-rate` exist only
  with the gate on and `OT_RC_LIMITS_ADMIN_TOKEN` (≥ 32 chars) set — a **separate** token: the release token is
  refused there and this token is refused by the release endpoint (config rejects equal values). Constant-time
  check, per-IP rate limit before authentication, strict ≤ 2 KB bodies, the token never echoed or logged; the
  CLIs need the board credential. **Blast-radius limiters**: hard ceilings in env (`OT_RC_LIMITS_CEILING_*`,
  default USD 2,000 / 5,000 — changing them needs a redeploy by the owner) refuse larger caps and clamp stored
  ones; order ≤ day; temporary raises last ≤ 30 days and revert automatically; FX changes of more than ±10 %
  need `force` plus a ≥ 20-char reason (recorded `forced = true`) and absolute bounds `OT_RC_FX_MIN/MAX` (3–20)
  apply even with force. A stolen admin token can therefore at most raise the automatic spend to the ceilings
  (real balance still required, paid orders only) — and every change e-mails finance and fires a signed webhook
  immediately. **Repudiation**: every real change is one row of the append-only `rc_admin_audit` (trigger
  rejects UPDATE/DELETE/TRUNCATE) with requester, reason, request id, actor and old/new values; idempotent by
  request id, concurrent changes serialized under the balance-state lock (tested on Postgres). Policy (runbook):
  the CEO agent changes caps only on the owner's explicit request and updates the FX rate once per business day
  from the BCB's official page only.
- **Stale FX** (T, D): a rate older than 72 h still applies (blocking sales would be worse) and raises a
  throttled `rc.fx_rate.stale` alert; the migration seeds the BCB rate so the system never starts without one.
- **RC auto-renew** (T): RC auto-renews by default and would debit the wallet before expiry without a paid
  order. Every order call sends `auto-renew=false`; an answer reporting it ON creates an `escalation` task per
  order and a throttled finance alert. No unverified RC endpoint is called to change it (gap: switched off by
  hand in the RC panel).

## Residual risks and open items

| Item                                                                                                                                                                                       | Status                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kaia Pay contract is provisional and not verified against the live server                                                                                                                  | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                    |
| `/v1/limits` response shape undocumented (tolerant parser, fails closed)                                                                                                                   | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                    |
| Settlement payload field names/units; webhook body envelope beyond headers                                                                                                                 | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                    |
| Error codes for an inactive merchant; additional ledger fields; any transaction-level join for settlements                                                                                 | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                    |
| Rate limiter is in-process; several replicas multiply the effective per-agent rate limit (payment events are claimed with `FOR UPDATE SKIP LOCKED`, so the worker is safe across replicas) | Shared limiter in front if needed                                                                                                                                                                                                                                                                                                                                          |
| An agent fully compromised by prompt injection can still send drafts, open cases and create quotes within its role                                                                         | Accepted; board reviews drafts and exceptions                                                                                                                                                                                                                                                                                                                              |
| A compromised agent tries to unlock `auto` sends (forge inbound messages, grant consent, close money/legal cases)                                                                          | Mitigated (review 2026-12-01, M2): only the non-LLM `channel_gateway` identity creates verified inbound messages (customer threads, reply windows); consent grants by LLM agents need a verified inbound message as evidence; money/legal cases are closed only via `pnpm board resolve-case`. Residual: the channel bridge itself must be trusted and its token protected |
| Free-text fields (escalation reasons, board task reasons, case notes) may contain PII written by agents                                                                                    | Mitigated on erasure (cases deleted, escalation reasons redacted); minimise PII in free text                                                                                                                                                                                                                                                                               |
| OTP e-mail is sent without board approval (single exception to the outbound rule)                                                                                                          | Accepted: approved by the owner (6 Dec 2026) as the single documented exception (user-initiated, security-only, no marketing); `AUTH_OTP_DIRECT_SEND=false` turns it off and disables e-mail sign-in                                                                                                                                                                       |
| Invoice/receipt rows keep razón social and NIT after subject erasure                                                                                                                       | Accepted: tax records, about 5 years from `issued_on` (`TAX_INVOICE_RETENTION_YEARS`), to be confirmed with a lawyer; no automatic deletion yet (follow-up after legal confirmation)                                                                                                                                                                                       |
| Per-IP limits of the portal are in-process (several replicas multiply them); per-e-mail limits are in the database                                                                         | Accepted; WAF/proxy rate limiting in front                                                                                                                                                                                                                                                                                                                                 |
| Public, unauthenticated landing analytics relay (`POST /public/analytics/event`): non-browser clients can forge an allowed Origin and send fake allow-listed events                        | Accepted (trend data only, no business effect); mitigated by origin allow-list, body cap, per-IP rate limit (in-process), allow-listed event names/properties, no PII/IP forwarded, fire-and-forget forward                                                                                                                                                                |
| `/healthz` is a liveness check only (does not test the DB)                                                                                                                                 | Accepted                                                                                                                                                                                                                                                                                                                                                                   |
| KB-gap question text may still contain a customer name or an unusual identifier format after automatic redaction                                                                           | Accepted; not linked to a person, purged by retention, agents instructed not to include names                                                                                                                                                                                                                                                                              |
| reseller provider response formats are unverified; the balance read carries the API key in its URL (as documented by RC)                                                                        | Verify with a first call from the allow-listed IP before enabling; the forward proxy tunnels HTTPS (CONNECT) and must not log request lines (docs/reseller-provider-balance.md §9a, §10)                                                                                                                                                                                        |
| Finance release token is a static bearer secret                                                                                                                                            | Rotate via config; endpoint rate-limited and limited to what the real balance and caps allow                                                                                                                                                                                                                                                                               |
| The redaction patterns may not recognise every provider-specific secret format                                                                                                             | Keep secrets out of log fields; extend patterns as needed                                                                                                                                                                                                                                                                                                                  |
