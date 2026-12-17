# Threat model

[English](threat-model.md) · [Español](threat-model.es.md)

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
- Fiscal documents (SIAT invoices): one per paid charge, correct buyer and amounts, PDF integrity, delivered to
  the right customer only.
- Knowledge base: the policies customers accept.
- Availability of sales and support channels.

## Trust boundaries

```mermaid
flowchart LR
  CUST[Customer text - untrusted] --> CH[Channel / LLM agent - semi-trusted]
  CH -- Bearer token --> MCP[/POST /mcp/]
  PROV[Payment provider] -- signed webhook --> WH[/webhook path/]
  EL[ElevenLabs] -- HMAC post-call webhook --> ELW[/webhooks/elevenlabs/post-call/]
  WEB[Website widget - public] --> ST[/GET /public/web-agent/status, payment-status; POST resume/]
  BRW[Customer browser - untrusted] -- cookie + CSRF --> PORTAL[/cuenta/*/]
  PORTAL --> CORE
  CORE --> RES[Resend - sign-in codes, invoice and notice e-mails, approved reminders]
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
  CORE -- reseller provider adapter only, via forward proxy - fixed IP --> RCP[Egress proxy] --> RESP[Reseller provider HTTP API - optional]
  CORE -- HMAC-signed JSON --> FWH[Finance webhook - optional]
  CORE --> INV[Invoicing provider - e-mail via Resend, fixed address]
  RIN[Resend Inbound - provider replies] -- Svix-signed webhook --> EIW[/webhooks/email/resend/]
  EIW --> CORE
  CORE -- fetch reply + PDF, allow-listed hosts --> RIN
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
  record; outbound delivery logs only message ids and reason codes.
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
- Small dependency set (`@modelcontextprotocol/sdk`, `zod`, `pg`, `jose`, `yaml`, and `undici` only for the
  reseller provider proxy dispatcher); no web framework or ORM.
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
  while a subscription is not cancelled (the human cancels at the reseller provider first), so a takeover cannot cut a
  running service. The admin e-mail confirmed in writing at purchase (double confirmation) counts as verified;
  the lead's own handle does not.
- **Money path:** renewals use the same quote/terms/charge services; no amount, price or state is accepted from
  the browser or tools; acceptance is refused if a policy changed after the quote.
- **Outbound:** sign-in codes are sent directly (user-initiated, security-only, no marketing; approved by the
  owner on 6 Dec 2026 as a documented exception, `AUTH_OTP_DIRECT_SEND`); the other direct sends are fixed,
  code-rendered e-mails described in §20 (invoice requests to the provider and, with
  `INVOICE_EMAIL_DIRECT_SEND=true`, invoice delivery) and §21 (reseller provider licence-active and activation-delay
  notices); reminders are outbox items approved by the board by default and re-checked as stale at delivery.

### 20. SIAT invoicing by e-mail: double issuance, wrong customer, amounts, webhooks, SSRF, PDFs (S, T, R, I, E, D)

_Egress of invoice requests to an invoicing provider by e-mail; ingress of its replies through Resend Inbound;
fiscal documents delivered by e-mail and in "Mi cuenta"._ Details: [siat-invoicing.md](siat-invoicing.md).

- **Outbound-approval exception (provider address only):** invoice requests (and REENVÍO/ANULACION, which are
  board-initiated) are sent without board approval, at any hour, but **only** to the single configured
  `INVOICE_PROVIDER_EMAIL`, from `INVOICE_PROVIDER_FROM`, with a fixed code-rendered plain-text format (one field
  per line, control characters stripped), and only for a verified paid charge. No agent can send to it or change
  it. Customer-facing e-mails keep the approval rule, except the invoice delivery (the code default
  `INVOICE_EMAIL_DIRECT_SEND=false` waits for approval; production sets `true`, owner decision: automatic delivery)
  and the reseller provider notices of §21.
- **Double issuance:** one job per charge and sequence, at most one live job per charge (unique indexes), one
  reference per job; the reference and our Message-ID are stored before the first send and reused, with the same
  Resend idempotency key, on every retry and after a crashed worker (`SKIP LOCKED` lease) — the provider receives
  one request; resends are board-only and say "REENVÍO (misma solicitud, no emitir dos veces)". Accepting a reply is
  a compare-and-set on the job status: a second reply (or a concurrent worker) becomes `duplicate`, is never
  delivered and raises a task (integration test: two workers, two replies, one acceptance). `record-invoice` is
  refused while a request waits within its SLA. Residual: the provider must honour "one invoice per Referencia".
- **Delivery to the wrong customer:** a reply only becomes a job's invoice through its own Message-ID, or its
  reference (6 random Crockford characters) in subject/body; any other reference in the subject or body makes it a
  conflict for a human; the PDF is
  checked for the buyer's document number and issuer NIT (`INVOICE_PDF_REQUIRE_CONTENT_MATCH=true` makes a miss a
  human matter); the recipient is resolved from the job's order (billing e-mail or verified contact) at delivery;
  approval mode lets the board look first. Residual: a provider that attaches another customer's PDF under the
  right reference with content check off.
- **Amount tampering:** no tool accepts amounts; lines are re-derived from the paid charge and the quote snapshot
  and must reconcile to the centavo, otherwise nothing is sent. The only human-typed amount
  (`invoice-add-users --amount-bs`) must equal the verified charge exactly and is not used to build the line.
- **Webhook forgery / replay:** Svix HMAC over the raw body with the `whsec_` key, constant-time, ±5 min; svix
  ids and received e-mail ids are unique in the database, recorded in the same transaction as the work (a failure
  records nothing, so the retry is processed); the route answers fast and processing is idempotent; inbound rows
  are finished only while the worker holds their lease (compare-and-set); route absent unless enabled and the
  secret is set.
- **Unknown send outcome:** a timeout/5xx after the e-mail service may have accepted a request is marked; once the
  service's ~24 h idempotency window may have passed, the board can only repeat it as a REENVÍO, never as a second
  plain request, and `record-invoice` refuses while the retries are running.
- **Sender spoofing:** the reply is fetched from Resend (not trusted from the webhook body); its From must be on the
  allow-list **and** its domain must be authenticated: DMARC pass, or DKIM pass with a signing domain aligned with
  the From domain (a DKIM signature of an attacker's own domain is not accepted); otherwise nothing is downloaded and only a hash of the address is
  kept. Residual: a compromised provider mailbox (DKIM-valid) — mitigated by matching and the content check.
- **SSRF on attachment downloads:** only https, default port, no credentials, host equal to or under an
  allow-listed suffix (`resend.app`, `resend.com`), no IP literals, redirects refused, our API key never sent to
  the download host, 5 MB streamed cap, timeouts.
- **Malicious PDF:** never rendered, parsed or forwarded beyond: magic bytes, `%%EOF`, `/Encrypt` refusal, size,
  sha256, and a bounded FlateDecode inflate (20 MB total output, stops on overflow — zip bombs) to search digits.
  The PDF goes to the customer as received (they open it with their own reader).
- **Inbound content as instructions:** never: only the reference, Message-IDs and an invoice number are read;
  provider error texts are not interpreted ("reply without PDF" → human); void answers always need a human.
- **Void abuse / repudiation:** no MCP path; board CLI only, open case of the same customer, SIN window, actor and
  reason audited; the void is marked only after `invoice-void-confirm`; customer notice is a draft.
- **Secrets and logs:** `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` from the secret manager; logs and tasks carry
  ids and reason codes only (no NIT/CI, names, addresses, subjects, bodies; redaction tests).
- **Document integrity and IDOR:** PDFs stored with sha256 in an append-only table, opaque refs, size-bounded;
  `/cuenta/documentos/<inv>` checks ownership first (other ids → 404; HTTP test).
- **E-mail misdelivery to the customer:** recipient = billing e-mail given by the buyer or a verified contact;
  never stored in the outbox; delivered once. Residual: a typo in the buyer's invoice e-mail.
- **Availability:** Resend or provider outages → retries and SLA tasks in the provider's business hours; bounces
  → task; nothing is lost silently (the job and the inbound row are durable).

### 21. Wholesaler balance gate: reseller provider key, release endpoint, double-buy, races, alerts (S, T, I, E, D)

Only with `OT_RC_ENABLED=true` (details: [reseller-provider-balance.md](reseller-provider-balance.md)).

- **Money moved by agents**: impossible by construction. No tool takes amounts or balances; the reseller provider cost comes
  from deployment config (`OT_RC_COST_TABLE_JSON`) or the quote; buying happens only in code after a verified
  payment, inside caps per order/day (USD policy converted to the wallet's account currency with the stored FX rate);
  there is no top-up or refund code path. The new MCP tools are
  `accept_activation_notice` (records a customer acceptance, sales/web_attention) and the read-only
  `get_wholesaler_reconciliation` (finance_supervisor/ceo); the forbidden-name list still holds.
- **Double buy** (redelivered webhook, repeated advance, concurrent release runs, replicas): order transitions
  are guarded (`data_confirmed`/`awaiting_balance → provisioning` succeeds once) and an `rc_order_attempt` ledger
  row with a unique index per order is written in the same transaction BEFORE calling the reseller provider. An order that already
  has an attempt is never bought again automatically (held for humans). A reseller provider timeout is treated as "may exist"
  (board task), never retried.
- **Reservation races**: every reservation, activation claim and release run locks the single
  `rc_balance_state` row (`SELECT … FOR UPDATE`) and computes `available = balance − active reservations` under
  it; awaiting orders are additionally locked `FOR UPDATE SKIP LOCKED`. Tested with two service instances on one
  database. The balance itself is read before the lock (a reseller provider call is never made while holding it); a stale read
  can only make the gate more conservative relative to newer reservations, and the real balance is re-read right
  before every reseller provider order.
- **Release endpoint** (S, E, D): disabled (404) without `OT_FINANCE_RELEASE_TOKEN` (≥ 32 chars) or with the gate
  off; constant-time comparison of sha256 digests; per-IP rate limit before authentication; 1 KiB strict body.
  A stolen token can only trigger what finance may do anyway — activate paid orders that the real balance and the
  caps cover; it cannot choose orders, amounts or recipients. Responses contain order ids and account-currency
  figures only. It does not open the caps/FX endpoints (separate token, below).
- **Reseller provider API key** (I): secret, redacted by key name and by the `api-key=`/`auth-userid=` value pattern; never
  in error messages; the balance URL carries it as the reseller provider documents, so it is never logged by us; through the
  forward proxy HTTPS is tunnelled (CONNECT), so the proxy sees only `host:443`. The base URL is https-only.
- **Forward proxy** (S, I, D): `OT_RC_PROXY_URL` (with credentials) is a secret: validated at boot without
  echo, redacted by key and URL-credential pattern, never logged (proxy errors are reduced to their name). Only
  the reseller provider adapter has the proxy dispatcher — no global dispatcher or `HTTP(S)_PROXY`, so a compromised or
  logging proxy cannot observe any other provider's traffic (tested). Production without the proxy never falls
  back to a direct call (which the reseller provider would reject from a non-allow-listed IP, and which could leak the key over an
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
  timestamp before any QR; agents are told to read it verbatim. The licence-active and activation-delay e-mails to
  the customer are also fixed code-rendered texts, triggered only by code (activation, SLA breach) and sent directly
  to the customer's e-mail on file, without board approval.
- **Currency confusion** (T): every provider amount carries or implies the account currency
  (`OT_RC_ACCOUNT_CURRENCY`, the currency the wallet is really held in). The balance API's currency label can
  differ from it; only the configured label (`OT_RC_REPORTED_CURRENCY_LABEL`) is accepted and read as the account
  currency, never converted — any other label is never compared (fails closed as unreadable,
  `rc_currency_mismatch`); gates and ledger rows store their currency and sums never mix currencies; caps (USD)
  are converted with exact integer math; a converted fallback cost is rounded up. Real reseller provider costs stay in deployment configuration, never in the repository.
- **Caps / FX admin surface** (S, T, E, R, D): `GET/POST /admin/rc/limits` and `/admin/rc/fx-rate` exist only
  with the gate on and `OT_RC_LIMITS_ADMIN_TOKEN` (≥ 32 chars) set — a **separate** token: the release token is
  refused there and this token is refused by the release endpoint (config rejects equal values). Constant-time
  check, per-IP rate limit before authentication, strict ≤ 2 KB bodies, the token never echoed or logged; the
  CLIs need the board credential. **Blast-radius limiters**: hard ceilings in env (`OT_RC_LIMITS_CEILING_*`;
  changing them needs a redeploy by the owner) refuse larger caps and clamp stored
  ones; order ≤ day; temporary raises last ≤ 30 days and revert automatically; FX changes of more than ±10 %
  need `force` plus a ≥ 20-char reason (recorded `forced = true`) and absolute bounds `OT_RC_FX_MIN/MAX`
  apply even with force. A stolen admin token can therefore at most raise the automatic spend to the ceilings
  (real balance still required, paid orders only) — and every change e-mails finance and fires a signed webhook
  immediately. **Repudiation**: every real change is one row of the append-only `rc_admin_audit` (trigger
  rejects UPDATE/DELETE/TRUNCATE) with requester, reason, request id, actor and old/new values; idempotent by
  request id, concurrent changes serialized under the balance-state lock (tested on Postgres). Policy (runbook):
  the CEO agent changes caps only on the owner's explicit request and updates the FX rate once per business day
  from the BCB's official page only.
- **Stale FX** (T, D): a rate older than 72 h still applies (blocking sales would be worse) and raises a
  throttled `rc.fx_rate.stale` alert; without a stored rate the env fallback applies, and production refuses to
  boot without it (`OT_RC_FX_USD_BOB_FALLBACK`), so the system never starts without one.
- **Reseller provider auto-renew** (T): the reseller provider auto-renews by default and would debit the wallet before expiry without a paid
  order. Every order call sends `auto-renew=false`; an answer reporting it ON creates an `escalation` task per
  order and a throttled finance alert. No unverified reseller provider endpoint is called to change it (gap: switched off by
  hand in the reseller provider panel).
- **Customer notices on activation** (T, I, R): the "licencia activa" notice is code-rendered (no agent input),
  sent only for an order that is `active` (also a `never` rule of the send policy for the WhatsApp template), once
  per order (unique `order_notices` row written in the activation transaction, leased claim, e-mail idempotency
  key; the WhatsApp step is at-most-once) — replays, concurrent releases and replicas cannot spam the customer.
  The e-mail goes without board approval, as the release path already did (same documented status as the other
  transactional notices of the gate); the WhatsApp template passes the normal send policy and is sent only while
  WhatsApp Manager reports it APPROVED / UTILITY (read-only Graph call with the existing token, fail closed,
  nothing logged but reason codes). A crash-recovery sweep re-runs the guarded `advance` for paid orders whose
  activation step never ran; it never touches `provisioning` (possible reseller provider purchase) or held orders.

### 22. Public payment status and web resume: bearer conversation id (S, I, E, D)

_Two unauthenticated routes for the website widget: `GET /public/web-agent/payment-status?cid=` and
`POST /public/web-agent/resume` (details: [channels/elevenlabs.md](channels/elevenlabs.md))._

- **Bearer:** the key is the ElevenLabs conversation id, a high-entropy value known only to the customer's browser
  and ElevenLabs (and sent by the agent as `X-Correlation-Id`). Whoever holds it learns only what the customer
  already sees in that chat.
- **What they reveal:** payment status returns exactly `{status, domain}` (status from code-set order states; the
  domain only when it is a plain hostname) — no ids, amounts, names, e-mails. Resume returns a single-use handoff
  token (reason `web_resume`, 15 min, sha256 stored only, a newer one revokes the older unused one, ≤ 10 per lead
  per 24 h, minted only for a live lead with a non-cancelled/non-expired order of the last 24 h). Redeeming it
  reveals what any handoff does (lead display name, locale, open cases, order ids; no messages) and only to
  `web_attention`. No agent can mint `web_resume` (`create_handoff_link` accepts WhatsApp reasons only). The raw
  token is never stored or logged.
- **No oracle:** unknown cid, unlinked conversation, erased lead and no qualifying order give the same body
  (`{status:'none', domain:null}` / `{status:'none'}`). Malformed cids get `400`.
- **Enumeration and abuse:** strict cid format, per-IP rate limit (`PUBLIC_PAYMENT_STATUS_RATE_LIMIT_PER_MINUTE`,
  default 60, separate buckets per route) plus a 20/min per-IP failure brake on lookups of unlinked cids (in
  process; same `TRUST_PROXY` rule as the status route), CORS limited to the configured origins, `no-store`, 512-byte
  strict JSON body on resume. Residual: a distributed guesser is bounded by the cid entropy, not by the brake.
- **Integrity:** both are read-only with respect to orders and payments; they never call the payment gateway
  provider and reflect only states written by the verified webhook and fulfilment. Resume only writes a handoff
  row (and, on redemption, a conversation → lead link).

### 23. Mistyped or someone else's contact e-mail / mobile (S, I, T)

_Owner rule (14 Dec 2026): an e-mail is always verified by a one-time code; a mobile typed in the web chat too; only the
WhatsApp sender's own number is trusted as is. Code: `ContactVerificationService`, `send_contact_code` /
`verify_contact_code`, migration 014._

- **Threat:** a customer mistypes the e-mail (or an agent records someone else's), pays the QR, cannot sign in to
  "Mi cuenta" (sign-in is by e-mail code) and the invoice, payment confirmation, licence notices and account access
  go to a stranger.
- **Mitigation, enforced in code:** `create_quote` / `request_renewal_quote` refuse (`email_not_verified`) until an
  e-mail is verified in the conversation (after eligibility, before anything is created); `set_contact_details` and
  `set_billing_details invoice_email` accept only verified addresses (`email_not_verified` / `phone_not_verified`);
  `issue_charge` refuses a contact without its verification stamp (`order_contacts.email_verified_at` /
  `phone_verified_at`). A customer bound to the conversation by "Mi cuenta" uses its verified account contacts; the
  portal's invoice e-mail must be one of them. Verified purchase contacts become verified account contacts, and the
  invoice goes to the verified address.
- **Binding:** codes and proofs are bound to the lead AND the conversation (HMAC of the `X-Correlation-Id`, else of
  the agent identity + lead); a code or proof of one conversation does not work in another. Proofs last 24 h.
- **The model never sees the code:** results carry status, masked address and copy only; the code travels by e-mail
  (or WhatsApp authentication template) to the customer. Stored: HMACs only (`AUTH_CODE_PEPPER`), never the address,
  code or conversation id; logs carry outcomes only.
- **Guessing and flooding:** 6 digits, `AUTH_OTP_TTL_MINUTES` (10) and `AUTH_OTP_MAX_ATTEMPTS` (5) per code, attempts
  counted atomically before comparing, single use, a new code supersedes the previous one; at most
  `OTP_FAILURES_PER_EMAIL_DAY` (15) wrong codes per address and day; sends limited per address
  (`AUTH_OTP_PER_EMAIL_15MIN` / `_DAY`) and per conversation (5 per hour), all counted in the database. Distinct
  error codes (invalid, expired, attempts exceeded, rate limited, not requested).
- **Fail closed:** without `AUTH_CODE_PEPPER` or an e-mail sender, no quote can be created
  (`email_verification_unavailable`, warned at boot). Without an approved WhatsApp AUTHENTICATION template
  (`WHATSAPP_CONTACT_CODE_TEMPLATE`) a typed mobile is refused (`phone_verification_unavailable`) and the web purchase
  continues with the verified e-mail only.
- **Residual:** the code e-mail is a direct send (like the sign-in code, no board approval); a customer can still give
  an address they control but rarely read; the admin e-mail on the new domain is not verified by code (that mailbox
  does not exist before activation; it is double-confirmed in writing).

### 24. One-time discount codes: guessing, enumeration, double use, price tampering (S, T, I, E)

_Owner request (16 Dec 2026): single-use alphanumeric codes created by the owner, each bound to one exact purchase and
a fixed final total. Code: `DiscountCodeService`, `apply_discount_code` / `remove_discount_code`, admin endpoint
`/admin/discount-codes`, migration 015._

- **Threat — guessing / enumeration:** a customer (or a prompt-injected agent) tries codes until one works, or uses the
  answers to learn which codes exist. **Mitigation:** unknown, malformed and disabled codes share one error and one
  copy (`discount_code_invalid`); every failure (including "used" and "other purchase") is a `rejected` event counted
  in the database and refused after 5 per order or conversation and 10 per lead in 24 h
  (`discount_code_rate_limited`, also for a valid code); the agent never sees a list of codes and never repeats one.
  Residual: `discount_code_does_not_match_purchase` confirms that a code exists (requested: the customer must learn
  which purchase it is for); it is counted as a failure.
- **Threat — double use / races:** two customers apply the same code, or the same code is paid twice. **Mitigation:**
  every state change is a conditional update (`active → reserved` only from `active`, `→ used` only by the reserved
  order or a still-active code, inside the verified payment transaction); a partial unique index allows one live
  reservation per order; concurrent applies have exactly one winner (unit tests with `Promise.all`, Postgres
  integration test). A code reserved by an open order is refused for any other customer.
- **Threat — price tampering:** an agent passes an amount, or a code is applied after the QR so the paid amount and
  the quote disagree. **Mitigation:** the tool takes a quote id and a code only (no amount); the fixed total comes from
  the admin-created row; the quote is repriced only while it has no charge (row lock + `NOT EXISTS charges`), and
  `issue_charge` re-reads the quote after inserting its charge row, so the QR, the webhook amount check (quote = charge
  = paid), the invoice and the ledger agree. After the QR: `discount_code_charge_already_issued`.
- **Threat — stuck or stolen reservations:** an abandoned quote holds a code forever. **Mitigation:** an order that
  expires, is cancelled or is held after a charge failure releases its code in the same transaction; a sweep every 5
  minutes releases reservations of lapsed quotes/QRs; another quote of the same lead without a QR takes the code over.
  A paid order whose code was released meanwhile re-claims it if still active; otherwise a `use_conflict` event and a
  `payment_review` task (the payment is never refused).
- **Threat — leaking codes:** **Mitigation:** values are stored normalized in `discount_codes` and shown only by the
  token-protected admin endpoint (own token `OT_DISCOUNT_ADMIN_TOKEN`, constant-time check, rate limit before auth,
  strict bodies, values never echoed in errors); never in logs, audit rows, board tasks, analytics or tool results
  (the result reads back amounts, not the code); events store a sha256 of the conversation key and never the
  attempted value. The admin `GET` accepts the id (`dsc_…`) so values need not appear in URLs.
- **Threat — the question is skipped:** an agent (a smaller model following a `next_step` that pointed at
  `issue_charge`) issues the QR without asking «¿Tienes un código de descuento?», so a customer with a code pays the
  full total (seen in a local WhatsApp e2e on 17 Dec 2026). **Mitigation:** the MCP `issue_charge` refuses the first QR
  of a quote without a code with `discount_step_required` (no charge row, no provider call; after the terms, contact,
  billing and admin-data checks) until `apply_discount_code`, `remove_discount_code` or `decline_discount_code` settled
  it (`quotes.discount_step_done_at`, migration 016). The "Mi cuenta" portal renewal (no conversation, no code field)
  is not gated.

## Residual risks and open items

| Item                                                                                                                                                                                                  | Status                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kaia Pay contract is provisional and not verified against the live server                                                                                                                             | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                    |
| `/v1/limits` response shape undocumented (tolerant parser, fails closed)                                                                                                                              | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                    |
| Settlement payload field names/units; webhook body envelope beyond headers                                                                                                                            | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                    |
| Error codes for an inactive merchant; additional ledger fields; any transaction-level join for settlements                                                                                            | TODO-sync-with-kaia-pay                                                                                                                                                                                                                                                                                                                                                    |
| Rate limiter is in-process; several replicas multiply the effective per-agent rate limit (payment events are claimed with `FOR UPDATE SKIP LOCKED`, so the worker is safe across replicas)            | Shared limiter in front if needed                                                                                                                                                                                                                                                                                                                                          |
| An agent fully compromised by prompt injection can still send drafts, open cases and create quotes within its role                                                                                    | Accepted; board reviews drafts and exceptions                                                                                                                                                                                                                                                                                                                              |
| A compromised agent tries to unlock `auto` sends (forge inbound messages, grant consent, close money/legal cases)                                                                                     | Mitigated (review 2026-12-01, M2): only the non-LLM `channel_gateway` identity creates verified inbound messages (customer threads, reply windows); consent grants by LLM agents need a verified inbound message as evidence; money/legal cases are closed only via `pnpm board resolve-case`. Residual: the channel bridge itself must be trusted and its token protected |
| Free-text fields (escalation reasons, board task reasons, case notes) may contain PII written by agents                                                                                               | Mitigated on erasure (cases deleted, escalation reasons redacted); minimise PII in free text                                                                                                                                                                                                                                                                               |
| OTP e-mail is sent without board approval (documented exception to the outbound rule)                                                                                                                 | Accepted: approved by the owner (6 Dec 2026) as a documented exception (user-initiated, security-only, no marketing); `AUTH_OTP_DIRECT_SEND=false` turns it off and disables e-mail sign-in                                                                                                                                                                                |
| Invoice/receipt rows keep razón social and NIT after subject erasure                                                                                                                                  | Accepted: tax records, about 5 years from `issued_on` (`TAX_INVOICE_RETENTION_YEARS`), to be confirmed with a lawyer; no automatic deletion yet (follow-up after legal confirmation)                                                                                                                                                                                       |
| Per-IP limits of the portal are in-process (several replicas multiply them); per-e-mail limits are in the database                                                                                    | Accepted; WAF/proxy rate limiting in front                                                                                                                                                                                                                                                                                                                                 |
| Public, unauthenticated landing analytics relay (`POST /public/analytics/event`): non-browser clients can forge an allowed Origin and send fake allow-listed events                                   | Accepted (trend data only, no business effect); mitigated by origin allow-list, body cap, per-IP rate limit (in-process), allow-listed event names/properties, no PII/IP forwarded, fire-and-forget forward                                                                                                                                                                |
| `/healthz` is a liveness check only (does not test the DB)                                                                                                                                            | Accepted                                                                                                                                                                                                                                                                                                                                                                   |
| KB-gap question text may still contain a customer name or an unusual identifier format after automatic redaction                                                                                      | Accepted; not linked to a person, purged by retention, agents instructed not to include names                                                                                                                                                                                                                                                                              |
| The redaction patterns may not recognise every provider-specific secret format                                                                                                                        | Keep secrets out of log fields; extend patterns as needed                                                                                                                                                                                                                                                                                                                  |
| The invoicing provider is reached by e-mail (no API): no provider-side idempotency key; replies are matched by request reference and Message-ID                                                       | Mitigated: one job per charge, retries reuse the same Message-ID, never an automatic resend; unmatched or invalid replies go to a human (docs/siat-invoicing.md §5, §11); validate with the smoke test (§16) before `INVOICING_ENABLED=true`                                                                                                                               |
| Billing tools in an unbound attention/web conversation accept any order id (like the other order tools): a manipulated agent that knows another order's id could set its invoice e-mail before the QR | Accepted (order ids are random UUIDs; only before the QR; approval mode shows the recipient to the board). Option: restrict to the conversation's lead                                                                                                                                                                                                                     |
| Invoice e-mail sent directly (`INVOICE_EMAIL_DIRECT_SEND=true`) is another exception to outbound approval                                                                                             | Accepted: the owner decided invoice delivery is automatic in production (`true`); the code default `false` keeps board approval. Fixed template, the customer's own fiscal document, no marketing                                                                                                                                                                          |
| Reseller provider customer notices (licence active, activation delay) are sent directly without board approval                                                                                        | Fixed code-rendered text, only to the customer's e-mail on file, triggered only by code (activation, SLA breach once per order), no marketing; only with `OT_RC_ENABLED=true`                                                                                                                                                                                              |
| Reseller provider response formats are unverified; the balance read carries the API key in its URL (as documented by the reseller provider)                                                           | Verify with a first call from the allow-listed IP before enabling; the forward proxy tunnels HTTPS (CONNECT) and must not log request lines (docs/reseller-provider-balance.md §9a, §10)                                                                                                                                                                                   |
| Finance release token is a static bearer secret                                                                                                                                                       | Rotate via config; endpoint rate-limited and limited to what the real balance and caps allow                                                                                                                                                                                                                                                                               |
