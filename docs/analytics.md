# Analytics, abandonment and agent-readable metrics

[English](analytics.md) · [Español](analytics.es.md)

This document covers what the platform measures, what (little) leaves the service, how the website
must load PostHog, and how agents and humans use the metrics. The **platform database is the source of
truth**; PostHog is an optional, trend-level view.

## 1. Architecture

```mermaid
flowchart LR
  WEB[Landing - ot-analytics.js, no cookies, no key] -- anonymous events --> RL
  subgraph platform
    RL[Landing relay - POST /public/analytics/event: origin + allow-lists] --> PH
    SV[application services] -- after commit --> EM[AnalyticsEmitter: allow-list + HMAC pseudonym]
    SW[AbandonmentSweep - every ANALYTICS_SWEEP_SECONDS] --> EM
    EM --> SINK[AnalyticsSink port]
    SINK --> NOOP[NoopAnalyticsSink]
    SINK --> PHS[PostHogAnalyticsSink - fetch /batch/]
    SV --> DB[(PostgreSQL: conversation_insights, unanswered_questions, analytics_emitted)]
    MCP[read-only MCP tools] --> DB
  end
  PHS --> PH
```

- `src/ports/analytics.ts` — outbound port `AnalyticsSink` (`capture`, `flush`, `shutdown`).
- `src/adapters/analytics/index.ts` — `NoopAnalyticsSink` and `PostHogAnalyticsSink` (global `fetch`, no
  SDK dependency; bounded queue of 1000 events, oldest dropped; batches of ≤ 50 every 5 s; 5 s request
  timeout; 3 retries with exponential backoff for 5xx/429/network errors, then the batch is dropped;
  timers are `unref()`'d; final flush on graceful shutdown).
- `src/domain/analytics.ts` — event catalogue (strict zod schema per event), the PII safety net,
  abandonment rules, insight enums.
- `src/application/analytics.ts` — `AnalyticsEmitter` (sanitize → pseudonymize → fire-and-forget) and
  question normalization/redaction.
- `src/application/analytics-service.ts` — metrics, KB-gap list, conversation outcomes, and the
  `AbandonmentSweep` use case.

Guarantees:

- Events are emitted **after** the business transaction committed. `emit()` is synchronous, never
  awaits I/O and never throws; a failing or slow PostHog can never change a quote, charge, payment or
  provisioning outcome, nor slow an MCP call.
- Every event passes the allow-list: unknown event names, unknown keys or out-of-range values are
  dropped; any string value that looks like an e-mail, a phone/NIT-like number (≥ 7 digits), or a URL
  is dropped. Drops are counted and only the event name is logged.
- Each event carries `$lib: "oliveratech-platform"`, `$process_person_profile: false` (no person
  profiles) and `$geoip_disable: true` (no IP geolocation).

## 2. Configuration

| Variable                          | Default                                | Notes                                                                                                                               |
| --------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `POSTHOG_API_KEY`                 | —                                      | project API key `phc_…`. Set **together** with `POSTHOG_HOST`; only one of the two = boot error                                     |
| `POSTHOG_HOST`                    | —                                      | https only, e.g. `https://eu.i.posthog.com`                                                                                         |
| `ANALYTICS_PSEUDONYM_KEY`         | —                                      | secret, ≥ 32 chars, HMAC key for pseudonymous ids. If PostHog is configured without it, analytics stays **off** (1 warning at boot) |
| `ANALYTICS_SWEEP_SECONDS`         | `300`                                  | abandonment sweep interval (30–86400); the sweep runs only while analytics is enabled                                               |
| `ANALYTICS_RELAY_ENABLED`         | `true`                                 | landing relay (§6); active only when `POSTHOG_API_KEY` + `POSTHOG_HOST` are set (does **not** need the pseudonym key)               |
| `ANALYTICS_RELAY_ORIGINS`         | the public site's apex + `www` origins | exact bare https origins allowed to call the relay (no pattern, independent of `WEB_ALLOWED_ORIGINS`)                               |
| `ANALYTICS_RELAY_RATE_PER_MINUTE` | `120`                                  | per client IP (1–10000); the IP is an in-memory limiter key only                                                                    |
| `ANALYTICS_RELAY_MAX_BODY_BYTES`  | `4096`                                 | request body cap (256–65536); larger = 413                                                                                          |

**Disable:** unset `POSTHOG_API_KEY` and `POSTHOG_HOST` (empty values count as unset). The platform then
uses the no-op sink: no network, no errors. Conversation insights, the KB-gap list and all MCP metrics
keep working — they are database features and do not depend on PostHog.

Generate the pseudonym key with e.g. `openssl rand -base64 48` and keep it in the secret store. Key
values are never logged.

## 3. Pseudonymous ids

`distinct_id = "u_" + first 24 hex chars of HMAC-SHA256(ANALYTICS_PSEUDONYM_KEY, lead_id)`.

Events about a person use this id; events that are not about a person (`kb_gap_detected`) use the fixed
id `srv_platform`. Web-agent events about a visitor who is not linked to a lead use a **subject pseudonym**:
`"s_" + first 24 hex chars of HMAC-SHA256(ANALYTICS_PSEUDONYM_KEY, "subject:" + subject_key)`, where
`subject_key` is itself `HMAC-SHA256(WEB_SUBJECT_PEPPER, "ot_sid:" + <opaque browser id>)`; the browser id is
never stored or sent. Lead and subject pseudonyms are not linkable to each other. Lead ids, contact handles, names, e-mails, phones, NITs, message text, product facts,
QR payloads and provider references are **never** sent. Order/quote ids are not sent either (the database
answers per-order questions).

## 4. Event catalogue

All properties are bounded enums, integers, booleans or short slugs. `channel` ∈ `whatsapp`, `web_chat`,
`web_voice`, `email`, `phone`, `other`, `unknown`.

| Event                      | Emitted when (after commit)                                                   | Properties                                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `lead_created`             | `CrmService.upsertLead` creates a lead                                        | `channel`                                                                                                                                     |
| `quote_created`            | `QuoteService.createQuote` (also when held for review)                        | `product_type`, `sku`, `operation` (new/renewal), `quantity`, `amount_minor`, `currency`, `channel`, `held`                                   |
| `terms_accepted`           | `QuoteService.acceptTerms`                                                    | `product_type`                                                                                                                                |
| `charge_issued`            | a new QR is generated (`ChargeService`, not on reuse) — "QR generated"        | `product_type`, `provider`, `amount_minor`, `currency`                                                                                        |
| `payment_confirmed`        | verified `charge.paid` processed (`PaymentEventService`)                      | `product_type`, `amount_minor`, `currency`, `late`, `held` (held for review, e.g. paid after expiry)                                          |
| `order_active`             | provisioning succeeded (`FulfillmentService`)                                 | `product_type`                                                                                                                                |
| `order_failed`             | provisioning failed                                                           | `product_type`                                                                                                                                |
| `quote_abandoned`          | sweep: quote validity ended unpaid while waiting for the customer (once)      | `product_type`, `stage` (`quoted_only` / `qr_issued`)                                                                                         |
| `qr_abandoned`             | sweep: an issued QR expired unpaid (once)                                     | `product_type`, `provider`                                                                                                                    |
| `conversation_outcome`     | `record_conversation_outcome` (not on idempotent repeats)                     | `intent`, `outcome`, `channel`, `kb_gap`                                                                                                      |
| `kb_gap_detected`          | KB search without a confident answer, or `report_unanswered_question`         | `intent` (or `unknown`), `locale`, `channel` (or `unknown`), `source` (`auto` / `agent`) — never the question text                            |
| `handoff_link_sent`        | a WhatsApp → web link (`create_handoff_link`) or a "Mi cuenta" → web link     | `reason` (`quote`/`purchase`/`long_support`/`voice_note`/`other`/`account`), `source_channel` (`whatsapp`/`account`) — never the token or url |
| `handoff_link_opened`      | `resume_handoff` redeemed a link                                              | `reason`, `minutes_since_sent` bucket (`lt_15m`, `15m_1h`, `1h_6h`, `6h_24h`, `gt_24h`)                                                       |
| `web_conversation_started` | ElevenLabs post-call webhook (first delivery); timestamp = conversation start | `channel` (`web_voice`/`web_chat`), `via_handoff`                                                                                             |
| `invoice_issued`           | a provider reply was accepted as the charge's invoice (SIAT invoicing)        | `product_type`                                                                                                                                |
| `invoice_failed`           | an automatic invoice did not get validated                                    | `product_type`, `reason` (`rejected`/`needs_review`/`max_attempts`/`provider_sla_exceeded`) — codes only                                      |
| `invoice_not_requested`    | verified payment of an order recorded "sin factura" (no NIT, no razón social) | `product_type`                                                                                                                                |
| `voice_minutes`            | same webhook, voice conversations only                                        | `minutes` (one decimal, 0–600), `over_limit` (duration > `VOICE_MAX_CALL_SECONDS`)                                                            |

The handoff events use the lead pseudonym; the two web-conversation events use the lead pseudonym when the
conversation is linked to a lead, otherwise the subject pseudonym (or `srv_platform` without a browser id).

### Abandonment rules (shared by both adapters, `src/domain/analytics.ts`)

- **Quote abandoned:** `valid_until` passed, the order is still `quoted`, `charge_issued` or `expired`
  (never paid, not held by the board, not cancelled) and no verified payment exists. Stage `qr_issued`
  if a QR was generated (charge `qr_issued`/`expired`), else `quoted_only`.
- **QR abandoned:** a QR (`qr_issued`/`expired`) whose `expires_at` passed while the order was still
  `charge_issued` or `expired`.
- The sweep looks back 30 days, handles at most 200 rows of each kind per run, records each emission in
  `analytics_emitted (kind, ref_id)` **before** sending (exactly-once), logs and continues on DB errors,
  and never changes order/quote/charge state. A late payment after an abandonment event is still a
  payment (`payment_confirmed` with `held=true`); the earlier event is not retracted.

## 5. Funnel definition

| Step | Source                    | PostHog event         |
| ---- | ------------------------- | --------------------- |
| 1    | website visit (anonymous) | `$pageview` (website) |
| 2    | quote                     | `quote_created`       |
| 3    | terms accepted            | `terms_accepted`      |
| 4    | QR generated              | `charge_issued`       |
| 5    | payment                   | `payment_confirmed`   |
| 6    | active                    | `order_active`        |

**Building it in PostHog:** _Product analytics → New insight → Funnel_, steps `$pageview` →
`quote_created` → `charge_issued` → `payment_confirmed`, aggregation "Unique users" or "Total" and a
conversion window of e.g. 7 days. Because the website visitor is an anonymous, cookieless browser and
the later steps are server events keyed by `u_<hmac>` (no `identify()`, no person profiles), PostHog
cannot join step 1 to step 2 for the same person. Treat the visit step as **trend-level** (compare
volumes over time); the server-side steps 2–6 are consistent among themselves. For exact numbers use
`get_funnel_stats` (database).

## 6. Website: landing relay

The static landing (oliveratech.com, `ot-analytics.js`) does **not** load posthog-js and never sees the
PostHog key. It posts anonymous events to the platform, which validates them and forwards them to
PostHog EU server-side (`src/http/analytics-relay.ts`):

- `POST /public/analytics/event` (and `OPTIONS` preflight → 204). Body is JSON regardless of
  `Content-Type` (`navigator.sendBeacon` sends `text/plain`):
  `{"event": "...", "distinct_id": "anon-…", "properties": {...}}`.
- `Origin` must be present and exactly one of `ANALYTICS_RELAY_ORIGINS`, else 403 (no CORS headers).
  No credentials, no cookies are ever set.
- Events: `page_view`, `cta_chat_opened`, `cta_plans_clicked`, `cta_whatsapp_clicked`,
  `cta_email_clicked`, `cta_account_clicked`, `faq_opened`, `quote_started`, `quote_created`,
  `charge_qr_issued`, `payment_confirmed`; anything else → 400, nothing forwarded.
- `distinct_id` must match `^anon-[a-z0-9]{8,48}$` (random per page load, generated by the browser).
- Properties: only `path`, `lang`, `app_version`, `page_type`, `referrer_host`, `cta_location`,
  `navigates_to`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`; string values
  ≤ 100 chars; values that look like an e-mail, a 7+ digit number or a URL are dropped; at most 16 keys
  are considered; everything else is dropped silently.
- Forwarded to `<POSTHOG_HOST>/i/v0/e/` with the server clock as `timestamp`,
  `$lib: "oliveratech-landing-relay"`, `$process_person_profile: false` and `$geoip_disable: true`. No request
  header (IP, User-Agent, Referer, cookies) is forwarded; the client IP is only an in-memory rate-limit
  key (`ANALYTICS_RELAY_RATE_PER_MINUTE`, last `X-Forwarded-For` entry with `TRUST_PROXY`), never logged
  or stored.
- The relay answers 204 right after validation; the forward is fire-and-forget (3 s timeout) and fails
  silently. Logs carry only the event name and an HTTP status or a short reason (`timeout`, `network`,
  `http_5xx`, `http_4xx`). Turn it off with `ANALYTICS_RELAY_ENABLED=false` (the route then returns 404).

Alternative (not used by the landing): loading posthog-js directly, cookieless:

```html
<script>
  // posthog-js loader snippet from the PostHog docs goes here (pinned version), then:
  const dnt =
    navigator.doNotTrack === '1' || window.doNotTrack === '1' || navigator.globalPrivacyControl === true;
  if (!dnt) {
    posthog.init('phc_REPLACE_ME', {
      api_host: 'https://eu.i.posthog.com',
      persistence: 'memory', // no cookies, no localStorage
      disable_session_recording: true,
      autocapture: false,
      capture_pageview: true,
      capture_pageleave: false,
      person_profiles: 'identified_only', // never call identify() → no profiles
      respect_dnt: true,
      property_denylist: ['$referrer', '$initial_referrer'], // optional: drop referrer URLs
      sanitize_properties: (props) => {
        // Strip query strings (could carry e-mails or campaign ids tied to a person).
        for (const k of ['$current_url', '$pathname'])
          if (props[k]) props[k] = String(props[k]).split('?')[0];
        return props;
      },
    });
  }
</script>
```

Rules for the website: never call `posthog.identify()` or `posthog.people.set()`, never send form
contents, e-mails, phone numbers or names as properties, and never put personal data in URLs. In the
PostHog project settings enable **"Discard client IP data"** and keep session recording disabled.

## 7. MCP tools and roles

Deny by default; every call is audited without arguments or results.

| Tool                          | Kind  | Roles                                    | Notes                                                                                            |
| ----------------------------- | ----- | ---------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `get_funnel_stats`            | read  | ceo, finance_supervisor, marketing       | `days` 1–90 (7), `product_type?`, `channel?`; revenue per currency only for finance/ceo          |
| `list_abandoned_quotes`       | read  | ceo, finance_supervisor, sales           | `days` 1–30 (7), `stage?`, `limit` ≤ 50; no contact data; amount only for roles with `get_quote` |
| `list_unanswered_questions`   | read  | ceo, marketing, support, qa              | `question_status` (open), `days?` 1–365, `min_occurrences`, `limit` ≤ 50                         |
| `get_conversation_stats`      | read  | ceo, marketing, support, qa              | `days` 1–90 (7), `channel?`, `intent?`                                                           |
| `record_conversation_outcome` | write | sales, support, attention, web_attention | `lead_id`, `thread_id?` (must belong to the lead), `intent`, `outcome`, `kb_gap?`                |
| `report_unanswered_question`  | write | sales, support, attention, web_attention | `question` ≤ 300 chars (redacted before storage), `intent?`, `locale?`, `channel?`               |
| `get_channel_usage`           | read  | ceo, finance_supervisor, qa              | `month?` (`YYYY-MM`, La Paz); voice/chat usage, handoffs, WhatsApp, credits, alarms, last 7 days |

Capabilities: `analytics:read`, `analytics:write`. None of these tools can touch orders, quotes,
charges, the ledger or prices. `channel_gateway` gets nothing new.

Intents: `pricing`, `purchase`, `renewal`, `transfer`, `activation`, `billing_payment`, `support_howto`,
`terms_policy`, `complaint`, `other`. Outcomes: `resolved`, `unresolved`, `escalated`, `abandoned`.
`record_conversation_outcome` is idempotent per (lead, thread, intent, outcome, UTC day).

### Channel usage and alarms (`get_channel_usage`, `pnpm board channel-usage [YYYY-MM]`)

Computed from the database (web conversation usage rows, handoff links, the WhatsApp monthly counter, the
outbox) plus, if `ELEVENLABS_API_KEY` is set, a read-only `GET /v1/user/subscription` (timeout; any failure =
`unknown`, never an error). Months and days are America/La_Paz. Alarms (pure function
`computeChannelAlarms`, `src/domain/web-agent.ts`):

| Code                            | Level    | When                                                                       |
| ------------------------------- | -------- | -------------------------------------------------------------------------- |
| `voice_cap_50`                  | info     | ≥ 50 % of `VOICE_MONTHLY_CAP_MINUTES`                                      |
| `voice_cap_80`                  | warn     | ≥ 80 %: voice only in business hours (Mon–Fri 09:00–18:00 La Paz)          |
| `voice_cap_100`                 | critical | ≥ 100 %: voice off until next month, chat continues                        |
| `voice_daily_spike`             | warn     | today > 3 × the daily average, with ≥ 7 days of history and ≥ 10 min today |
| `elevenlabs_credits_low`        | critical | remaining credits < 20 % (board vote)                                      |
| `whatsapp_free_tier_80`         | warn     | service messages this month ≥ `WHATSAPP_FREE_SERVICE_WARN_AT`              |
| `whatsapp_marketing_unapproved` | critical | any marketing-category message left without a board approval               |

A daily orchestrator job reads the tool and relays the alarms to the CEO digest (never to customers). The
`last_7_days` block (and `weekly_report_due` on Mondays) feeds the weekly Monday report.

## 8. KB-gap workflow

1. An agent calls `search_knowledge`. If no fragment reaches `KB_MIN_CONFIDENCE` (`confirmed=false`) and
   the query is not a price/status question (those are answered by tools, by design), the question is
   recorded automatically in `unanswered_questions` (best-effort: a recording failure never changes the
   search result) and `kb_gap_detected` is emitted.
2. If fragments came back but did not cover the question, the agent calls `report_unanswered_question`.
3. Customer text is data: it is normalized (NFKC, whitespace), passed through the logger redaction and
   stripped of e-mails, phone-like and NIT-like digit runs (≥ 5 digits), URLs and domains, then cut to
   300 chars. If (almost) only placeholders remain, only `[redacted]` and the hash are stored. Repeats
   (same lowercased redacted text + locale) increment `occurrences`.
4. A human reviews: `pnpm board kb-gaps [--status open|added_to_kb|dismissed|all]`.
5. The KB document is written and published with `pnpm kb:sync`.
6. The human marks it: `pnpm board kb-gap-resolve <id> --status added_to_kb` (or `dismissed`). This is a
   board action only — there is no MCP tool for it. If an `added_to_kb` question is asked again without a
   confident answer, it is reopened.

## 9. Privacy notes

- **Retention** (`pnpm privacy:purge`, same `RETENTION_DAYS` window): conversation insights older than the
  window are deleted (and always deleted with their lead on erasure); unanswered questions whose last
  occurrence is older than the window are deleted whatever their status; `analytics_emitted` rows are
  kept 90 days.
- **Erasure / export:** `erase-subject` deletes the subject's `conversation_insights`; `export-subject`
  includes them. `unanswered_questions` hold no person reference and are not part of a subject's data.
- **PostHog and data-subject requests:** events are keyed by an HMAC of the lead id, so the platform
  cannot list them without the key, and PostHog cannot reverse them. To delete one subject's events, the
  controller computes the id offline — `printf %s "<lead_id>" | openssl dgst -sha256 -hmac "$ANALYTICS_PSEUDONYM_KEY"`
  → `u_` + first 24 hex chars — and deletes that `distinct_id` in PostHog (_Persons & groups_ / data
  management "delete events for distinct id", or the PostHog API). Rotating or deleting
  `ANALYTICS_PSEUDONYM_KEY` unlinks all past events from future ones (new ids); keep the old key only as
  long as you may need to answer deletion requests for past events.
- **Web conversations:** usage rows (`web_conversations`) hold no transcript, audio or summary; erasure
  unlinks them from the lead and deletes the subject's handoff links and conversation links.
- Residual risk: the KB-gap text is customer text after automatic redaction; names cannot be detected
  reliably. Agents are instructed not to include names or contact data in `report_unanswered_question`.
