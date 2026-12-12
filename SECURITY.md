# Security Policy

[English](SECURITY.md) · [Español](SECURITY.es.md)

## Reporting a vulnerability

Please report vulnerabilities **privately** through GitHub:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability** (GitHub private vulnerability reporting / security advisories).
3. Describe the issue, affected version/commit, reproduction steps and impact.

Do **not** open public issues, pull requests or discussions for security problems, and do not include
real customer data, secrets or payment credentials in reports. Maintainers will acknowledge the report on
the advisory thread, coordinate a fix and credit you if you wish.

## Supported versions

The project is pre-1.0. Only the **latest 0.x release** receives security fixes.

| Version    | Supported |
| ---------- | --------- |
| latest 0.x | yes       |
| older 0.x  | no        |

## Threat model summary

The system runs AI agents against real money flows, so the main concerns are: prompt injection through
customer text, forged or replayed payment notifications, privilege escalation through MCP tools, PII
leakage, knowledge-base poisoning, supply-chain compromise and denial of service. The full analysis,
mitigations and residual risks are in [docs/threat-model.md](docs/threat-model.md).

Core design answers:

- **Agents cannot move money or change state.** No MCP tool accepts amounts, prices, FX, currency,
  payment status or order state. Forbidden capabilities (`payment:mark_paid`, `order:set_state`,
  `ledger:write`, `refund:issue`, `webhook:configure`, `agent:manage`, `privacy:erase`, …) are enforced by
  a test over the whole tool catalogue.
- **Only verified webhooks mark payments.** See below.
- **Fail closed** on missing secrets, unreadable provider limits, amount/currency mismatches and missing
  policies.

## Secrets handling

- No default secrets exist; every secret comes from the environment and is validated at boot. Error
  messages name variables, never values.
- Secrets in scope: `KAIA_PAY_API_KEY`, `KAIA_PAY_WEBHOOK_SECRET`, `KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`,
  `EMBEDDINGS_API_KEY`, `DATABASE_URL` credentials, agent bearer tokens, `BOARD_TOKEN`, `AUTH_CODE_PEPPER`,
  `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `GOOGLE_OAUTH_CLIENT_SECRET`, `OT_RC_API_KEY` (and `OT_RC_AUTH_USERID`),
  `OT_RC_PROXY_URL`, `OT_GROKBOT_FINANCE_WEBHOOK_SECRET`, `OT_PAYMENT_ALERT_WEBHOOK_TOKEN`, `OT_FINANCE_RELEASE_TOKEN`, `OT_RC_LIMITS_ADMIN_TOKEN` (must
  differ from the release token), `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`,
  `ELEVENLABS_WEBHOOK_SECRET` (and `_PREVIOUS`), `ELEVENLABS_API_KEY`, `WEB_SUBJECT_PEPPER`, `POSTHOG_API_KEY`,
  `ANALYTICS_PSEUDONYM_KEY`. Keep them in a
  secret manager; never commit `.env`, real price tables or the private KB (all git-ignored).
- Agent tokens are 256-bit random values shown once by `pnpm board create-agent`; only their SHA-256 is
  stored. The board credential is checked by comparing SHA-256(`BOARD_TOKEN`) with `BOARD_TOKEN_SHA256` in
  constant time.
- The logger redacts sensitive keys (tokens, secrets, authorization, signatures, contact data, message
  bodies) and patterns (bearer tokens, JWTs, e-mails, phone-like numbers) before writing.

## Webhook verification

- Signature header `t=<unix>,v1=<hex>`; HMAC-SHA256 with the webhook secret over `"{t}.{raw_body}"`
  using the **raw** request body; constant-time comparison; several `v1` values accepted during provider
  rotation; our own previous secret (`KAIA_PAY_WEBHOOK_SECRET_PREVIOUS`) accepted during our rotation.
- Timestamp tolerance `KAIA_PAY_WEBHOOK_TOLERANCE_SECONDS` (default 300 s).
- Event ids (`evt_…`) are deduplicated by a unique DB constraint.
- No secret configured ⇒ every webhook is rejected.
- Only `charge.paid` with exact charge, amount and currency match can mark an order paid. Provider status
  polls never do. Screenshots or customer statements are never proof of payment.

Details: [docs/payments-kaia-pay.md](docs/payments-kaia-pay.md).

Outbound (we sign): the finance webhook (`OT_GROKBOT_FINANCE_WEBHOOK_URL`) carries
`X-OT-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`; receivers must verify it over the raw
body with a timestamp tolerance and deduplicate by `X-OT-Delivery`. The finance release endpoint
`POST /admin/rc/release-pending` exists only with `OT_RC_ENABLED=true` and `OT_FINANCE_RELEASE_TOKEN` set; the
Bearer token is compared in constant time and the route is rate-limited per IP. The caps/FX admin endpoints
`GET/POST /admin/rc/limits` and `GET/POST /admin/rc/fx-rate` exist only with `OT_RC_ENABLED=true` and their own
`OT_RC_LIMITS_ADMIN_TOKEN` (never the release token, and vice versa); same constant-time check and per-IP rate
limit before authentication, strict bodies, audited changes bounded by env ceilings. Reseller provider credentials are never
logged (the reseller provider balance read carries them in the query string: put only a CONNECT-tunnelling egress proxy in
front). See [docs/reseller-provider-balance.md](docs/reseller-provider-balance.md).

## Customer portal ("Mi cuenta")

- No passwords: e-mail one-time codes (HMAC-stored, 10 min, 5 attempts, rate limited, generic answers) and
  optional Google OIDC (PKCE, state, nonce, verified ID token). Sessions: `__Host-` cookie, HttpOnly, Secure,
  SameSite=Lax, sha256 stored, 12 h absolute / 30 min idle, rotated on login.
- Every state change: same-origin check plus a session-bound CSRF token. Strict CSP, no JavaScript, no-store.
- Sensitive account changes are never automatic: they open a case for a human. So does closing the account /
  erasing data: the service is cancelled at the vendor first, and `erase-subject` defers until it is.
- Google sign-in only for a verified contact e-mail (session bound to it); no domain-wide or read-only access.
- Sign-in codes are a documented exception to "outbound needs approval" (owner decision, 6 Dec 2026); the
  SIAT invoicing e-mails are the others (see below).
- Details and threats: [docs/customer-accounts.md](docs/customer-accounts.md), threat model §19.

## Tax invoicing (SIAT)

- Invoices are requested by e-mail from the invoicing provider only by the invoicing worker after a verified
  payment, exactly once per charge (transactional outbox, one live job per charge, a unique `OT-FAC` reference,
  Message-ID and Resend idempotency key reused on retries, `SKIP LOCKED` leases, compare-and-set acceptance of the
  reply). No MCP tool can request, resend, void, accept replies or add lines (`invoice:issue`, `invoice:void`
  forbidden); those are board CLI commands, voids with an open case.
- Invoice requests go automatically only to the single configured provider address (documented exception).
  Delivering the issued invoice to the customer's invoice e-mail is also automatic in production
  (`INVOICE_EMAIL_DIRECT_SEND=true`, owner decision, documented exception); with the code default (`false`) that
  e-mail waits for board approval like other outbound messages.
- Provider replies: Svix-verified, replay-protected webhook; sender allow-list plus DMARC or aligned DKIM; SSRF-guarded,
  size-capped attachment download; bounded PDF checks (never rendered); unmatched/conflicting/duplicate replies go
  to a human, never to a customer.
- Amounts come only from the paid charge and quote and must reconcile to the centavo. Issuer data is runtime
  configuration; buyer data, addresses and secrets are never logged; PDFs are stored with their sha256 in an
  append-only table. The `mock` provider is refused in production.
- Details: [docs/siat-invoicing.md](docs/siat-invoicing.md), threat model §20.

## Webhook verification (Resend)

- `POST /webhooks/email/resend` exists only with `INVOICE_INBOUND_ENABLED=true` and `RESEND_WEBHOOK_SECRET`.
  Svix headers, HMAC-SHA256 over `${svix-id}.${svix-timestamp}.${raw body}`, constant-time, ±5 min; delivery ids
  and received e-mail ids are unique (replays are no-ops); 401 on failure.

## Other webhooks and public endpoints

- **WhatsApp** (`WHATSAPP_ENABLED=true`): `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with
  `WHATSAPP_APP_SECRET`) verified in constant time before parsing; the GET handshake compares the verify token in
  constant time; deliveries and messages are deduplicated. Threat model §15.
- **ElevenLabs post-call** (`POST /webhooks/elevenlabs/post-call`, only with `ELEVENLABS_ENABLED=true`):
  `ElevenLabs-Signature` HMAC over the raw body, constant-time, timestamp tolerance, previous secret accepted during
  rotation, idempotent by conversation id; events from agents outside `ELEVENLABS_AGENT_IDS` are ignored. The
  public `GET /public/web-agent/status` returns availability and configured limits only, with CORS limited to
  the configured origins and a per-IP rate limit. Threat model §18.
- **Analytics relay** (`POST /public/analytics/event`, active with `POSTHOG_API_KEY` + `POSTHOG_HOST`, off with
  `ANALYTICS_RELAY_ENABLED=false`): allowed origins only, strict allow-listed event schemas, body-size limit and
  per-IP rate limit; the IP is never logged, stored or forwarded, no request header is forwarded and no cookie is
  set. Threat model §16, [docs/analytics.md](docs/analytics.md).

## Least privilege

- **Agents:** per-role tool allow-lists, deny by default; the tool list itself is filtered per role; every
  call is re-authorized, rate-limited per agent and audited (no arguments or results stored).
- **Humans:** privileged operations exist only in the board CLI behind the board credential, plus the
  token-protected `/admin/rc/*` endpoints of the reseller provider balance gate (only with `OT_RC_ENABLED=true`).
- **Database:** run the application with a role that has only `SELECT, INSERT` on `ledger_entries`, and
  run migrations with a separate role ([docs/deployment.md](docs/deployment.md)). The ledger also rejects
  `UPDATE`/`DELETE`/`TRUNCATE` with triggers.
- **Payment provider:** the merchant API key is used only server-side; webhook registration is an
  owner/ops action outside agent reach.

## Hardening checklist for operators

- `NODE_ENV=production` (enables the boot guards: Postgres required, fake payment provider, mock invoicing
  provider and dev bootstrap rejected, example KB rejected, explicit price source required, `DNS_RESOLVER=node` required).
- HTTPS termination in front of the service; expose only `/mcp`, the webhook paths, `/healthz` and, when the
  corresponding feature is enabled, `/cuenta` (portal), `/public/web-agent/status`, `/public/analytics/event` and
  `/admin/rc/*`. Set `TRUST_PROXY=true` only behind a proxy that appends `X-Forwarded-For`.
- Rotate agent tokens (`deactivate-agent` + `create-agent`) and webhook secrets periodically.
- Run `pnpm audit` and keep dependencies current.
