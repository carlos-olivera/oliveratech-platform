# E2E production-like sandbox — design (Phase 3, adapted to main 21f8df0)

Status: **implemented and run** (T1 + T2 on a Docker host; T3 drivers validated with `--dry-run`).
Base commit: `21f8df0` (origin/main, rebased; Phase 2 ran on `910f616`). Phase 3 re-pointed the suite at what
main gained since: order contacts and `set_contact_details` before the QR, `find_my_order` /
`send_order_lookup_code`, `transfer_not_available`, `extra_payment_received` (refund case), friendly tool errors,
`terms_not_accepted.expected_policies` (PRs #45, #47) and the automatic Workspace admin setup
(`OT_RC_ADMIN_SETUP_ENABLED`, migration 012, PR #46). Operator checklist: [e2e-runbook.md](e2e-runbook.md). The independent
design review of Phase 1 and the PR review, and what changed because of them, are in the appendices (Review logs).

Vocabulary: "payment gateway provider" = the Kaia-Pay merchant API the platform calls
(`src/adapters/payments/kaia-pay/`); "reseller provider" = the wholesaler HTTP API
(`src/adapters/reseller-provider/`). Existing identifiers (`KaiaPay*`, `OT_RC_*`, `rc-*`) are kept.

---

## 1. Goals and non-goals

Goals

1. Run the **same artifact** as production (image built from the repo `Dockerfile`, unchanged `CMD`) against
   simulators of every external API, with the **production config validation** (`src/config/env.ts`
   `superRefine`, `NODE_ENV=production`) and every one of the 86 production variable names.
2. Drive the **real external surface** — `/mcp` with role tokens and the `X-Correlation-Id` the live MCP
   entry sends, the signed gateway webhook, the signed WhatsApp webhook, the ElevenLabs post-call webhook,
   the public widget status, the landing analytics relay, the Resend inbound webhook, the finance admin
   endpoints — through every purchase step and every known fault; assert DB state, outbound calls and
   outbound messages.
3. Make it **impossible by construction** for a run to reach a real provider (four independent layers, §5).
4. Encode the **expected** behaviour of B1–B7, F1–F8 and the owner decisions D1/D2. Scenarios that fail on
   `main` are findings, marked `expected-fail (known bug: …)`; they are never weakened.
5. One command: `pnpm e2e` (T1 + T2, no secrets, CI) and `pnpm e2e:conversation` (T3, LLMs, manual/nightly).

Non-goals: load testing; testing the hosting platform itself; replacing the unit/integration suites (they
stay; this suite covers what they structurally cannot: the built image, real TLS/proxy/DNS paths, the
production variable set, process wiring in `src/main.ts`, timers, CLIs in the image, and the LLM agents).

---

## 2. What the code and the host tell us

| #   | Fact (verified)                                                                                                                                                                                                                                                                                                      | Consequence                                                                                                                                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `KaiaPayRestProvider` 10 s timeout; 5xx/429/no status = outcome unknown (same key); 4xx and malformed 2xx handled separately (`charge-service.ts`)                                                                                                                                                                   | faults are split into definitive (4xx) and transient (5xx), with the exact retry/key semantics asserted (§7.1)                                                                                     |
| C2  | The reseller client uses its own undici `ProxyAgent` (CONNECT, Basic proxy auth), keeps tunnels alive, refuses direct calls in production                                                                                                                                                                            | a real CONNECT proxy simulator; "proxy down" also breaks kept-alive tunnels                                                                                                                        |
| C3  | `main` calls balance, `add.json`, `admin/add.json` and `details.json` (`HttpResellerProviderClient`); the admin setup runs post-commit, retries with back-off (60 s base) via the server sweep / `pnpm rc:workspace-setup`, and reads the details back before every retry                                            | the simulator follows that client exactly (stateful admin, faults incl. "answer lost"); retries are made due by a recorded mutation, then the real CLI runs                                        |
| C4  | `ResendEmailSender` and the Graph clients accept `baseUrl`, but `app.ts` never passed it                                                                                                                                                                                                                             | P1/P2 (§11)                                                                                                                                                                                        |
| C5  | `OT_RC_API_BASE_URL` is **not** a production name: production uses the code default (the real host)                                                                                                                                                                                                                  | sandbox-only addition, and a guard "required URL variable" (unset would mean the real host)                                                                                                        |
| C6  | The ElevenLabs account client is built only with `ELEVENLABS_API_KEY`, which production does not set                                                                                                                                                                                                                 | no `ELEVENLABS_API_BASE_URL` override needed; the guard denies the real host anyway                                                                                                                |
| C7  | Eligibility uses c-ares (`dns.promises.resolveMx/Txt/Ns` via `import('node:dns/promises')`)                                                                                                                                                                                                                          | an authoritative DNS simulator; the guard patches `dns/promises` too (verified by T1)                                                                                                              |
| C8  | `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES` is a production variable since 11 Dec 2026 (`google.com,googlemail.com`) → existing-tenant detection is on, so main's transfer block fires                                                                                                                                   | phase `default` uses the production value; the DNS simulator answers `aspmx.l.google.com` for `xfer-` domains (S-XFER-01) and for domains the runner marks as switched to the suite MX (S-XFER-02) |
| C8b | New flags on main: `OT_WA_REQUIRE_CONTACT_EMAIL` (D1, default **true**, not a production variable → production requires the e-mail), `ORDER_LOOKUP_CODE_KEY` (optional; unset → derived from `AUTH_CODE_PEPPER`), `OT_RC_ADMIN_SETUP_ENABLED` (D2, code default false; production variable `true` since 11 Dec 2026) | D1: phase `default` = unset (= on), phase `variant` = false; lookup key left unset as in production; admin setup `true` as in production                                                           |
| C9  | `preDeployCommand` runs with the service's own variables → production cannot use the documented `oat_migrator`/`oat_app` split with a single `DATABASE_URL`                                                                                                                                                          | the sandbox runs the split (closer to the documented secure setup) and lists the delta (§12, finding R1)                                                                                           |
| C10 | The `postgres-ssl:18` image (digest pinned) ships pgvector, requires `PGDATA` under `/var/lib/postgresql/data`, and issues a server certificate for `RAILWAY_PRIVATE_DOMAIN`                                                                                                                                         | no image delta; the `DATABASE_SSL=true` variant trusts the image's own root                                                                                                                        |
| C11 | Agent tokens: only `sha256` stored; `board create-agent … --token-env` registers by reference; quoting fails closed until the policies are published; `PRICE_SOURCE=db` needs `board load-prices`                                                                                                                    | a one-shot `seed` in the platform image                                                                                                                                                            |
| C12 | `ChargeService` caches provider limits 30 s in process; the reseller low-balance alert is throttled 12 h in the DB                                                                                                                                                                                                   | S-PAY-08 runs first in each phase (the platform restarts between phases); scenarios never depend on a throttled alert                                                                              |
| C13 | Async work (payment events, post-payment provisioning, notices, analytics batch every 5 s) arrives after the tool call returns                                                                                                                                                                                       | assertions are keyed on the entity (quote id, domain, order id) and wait for the state, never on time windows                                                                                      |
| C14 | **Some Docker hosts drop container-to-container bridge traffic** (seen on the development host with throw-away containers on an internal and a normal bridge)                                                                                                                                                        | all sandbox services share ONE network namespace that has no interface but loopback (§4.2) — stricter than an internal bridge                                                                      |
| C15 | The agents SDK resolves its base URL from `OPENAI_BASE_URL` (verified offline inside the agents image)                                                                                                                                                                                                               | the worker needs no code change; the model host stays denied by the guard                                                                                                                          |
| C16 | `test/unit/repo-hygiene.test.ts` scans every file under the repo root for private keys and the legacy host name, and tracked files for the forbidden names/figures                                                                                                                                                   | the PKI and generated secrets live outside the tree (`$E2E_RUN_DIR`); reports in `e2e/out/` hold no key material                                                                                   |
| C17 | The platform logger redacts the boot flag `invoicingEmailProvider` (its key name matches the e-mail redaction rule)                                                                                                                                                                                                  | S-BOOT-01 accepts it as present-but-redacted (minor finding R3)                                                                                                                                    |
| C18 | An operator shell may export variables named like production credentials                                                                                                                                                                                                                                             | `run.sh` re-executes itself in a scrubbed environment and passes on only the variable NAMES; preflight refuses a T2 run if one is a production credential name (§5.3)                              |

---

## 3. File layout (as implemented)

```
e2e/
  run.sh                          # pnpm e2e / pnpm e2e:conversation / down (scrubbed environment, see §5.3)
  compose.yaml                    # T1/T2 stack (netns anchor + postgres, sims, edge, migrate, seed, platform, ops, runner)
  compose.conversation.yaml       # T3 overlay (llm-gateway, llm-bridge, mcp-gate, tunnel, agents-worker)
  Dockerfile                      # tools image: compiled simulators, runner, conversation helpers (never platform code)
  tsconfig.build.json
  config/
    production-env-names.txt      # the 86 production platform names
    platform.sandbox.env          # committed non-secret values (fictitious figures, sandbox hosts)
    platform.sandbox-only.env     # sandbox-only additions (each listed with a reason)
    sandbox-only-env-names.txt    # the complete allowed list of additions
    production-flags.txt          # non-secret production values known for sure (parity check)
    agents-production-env-names.txt, agents.sandbox.env
    resolv.conf                   # nameserver = the DNS simulator
  guard/egress-guard.mjs          # layer B preload (plain ESM, no dependencies)
  pki/make-ca.sh                  # per-run name-constrained CA + leaves (into $E2E_RUN_DIR, never the repo)
  lib/signing.ts                  # provider signers re-implemented (never imported from src/)
  lib/contracts/{pay,rc,resend,graph,posthog,finance}.ts   # zod request/response contracts + sanitised fixtures
  sims/{main,dns,ledger,faults,http,world}.ts, sims/hosts/{pay,rc,sinks,control}.ts
  ops/ops-server.mjs              # whitelisted board / rc CLIs (incl. rc-workspace-setup) inside the PLATFORM image
  seed/{seed.sh,prices.e2e.json}  # agents by reference, fictitious prices; policies from kb/examples
  runner/{main,context,framework,flows}.ts, runner/scenarios/*.ts
  runner/precondition.ts          # T3: a paid order over MCP for the «ya pagué» personas
  scripts/preflight.ts            # layer C: secret generation, drift, flag parity, hygiene, compose lint, runtime env
  scripts/finalize.ts             # post-run checks + report.json / report.md
  conversation/                   # T3: elevenlabs-sandbox, text-ws, persona(s), invariants, llm-gateway, mcp-gate,
                                  #     uds-forward, drive-whatsapp, main (--dry-run)
test/e2e-contract/*.test.ts       # T1 (vitest, no Docker)
.github/workflows/e2e.yml         # CI: contract job + sandbox job, no secrets
```

Scripts: `"e2e": "bash e2e/run.sh stack"`, `"e2e:contract": "vitest run test/e2e-contract"`,
`"e2e:conversation": "bash e2e/run.sh conversation"`. `pnpm test:unit` is unaffected (T1 lives outside
`test/unit`; it is also picked up by `pnpm test`, it takes ~2 s). `.gitignore`: `e2e/out/`, `e2e/.local/`,
`e2e-dist/`.

---

## 4. Topology

### 4.1 Services

| Service    | Image                                 | Role                                                                                                                                                   |
| ---------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `netns`    | tools                                 | network-namespace anchor: `network_mode: none` (loopback only), `ip_unprivileged_port_start=0`, host name `netns.sandbox.test`; every service joins it |
| `postgres` | `postgres-ssl:18@sha256:5031…997b`    | DB at `postgres.railway.internal` (127.0.0.22:5432); `RAILWAY_PRIVATE_DOMAIN` set so its certificate names it                                          |
| `sims`     | tools                                 | 127.0.0.20: every simulated HTTPS host on :443 (one `*.sandbox.test` leaf), CONNECT proxy :3128, DNS :53/udp, control API                              |
| `edge`     | tools                                 | 127.0.0.21: TLS for `api.` / `cuenta.sandbox.test` → `origin.sandbox.test:8080`; appends the client address as the LAST `X-Forwarded-For` entry        |
| `migrate`  | **platform**                          | one-shot `node dist/cli/migrate.js` (= `preDeployCommand`) as `oat_migrator`; run twice                                                                |
| `seed`     | **platform**                          | one-shot: agents by reference, price table, policies                                                                                                   |
| `platform` | **platform**, `CMD` unchanged (PID 1) | the system under test at `origin.sandbox.test` (127.0.0.23:8080), as `oat_app`                                                                         |
| `ops`      | **platform**                          | 127.0.0.24:8090: runs whitelisted `board` / `rc-sla-check` / `rc-release` CLIs for the runner (the runner has no Docker access)                        |
| `runner`   | tools                                 | scenarios; reads the DB as `e2e_reader`; writes `/e2e-out/runner/report-<phase>.json`                                                                  |

Platform-image services get their environment only from env files (`platform.sandbox.env`, the operator
overlay, the generated `platform.secrets.env`, `platform.sandbox-only.env`, the run's phase file) plus the
guard variables; host interpolation is used for `E2E_RUN_DIR` only. Secrets are **per service**:
`platform.secrets.env` (the 17 platform credentials only), `seed.secrets.env` / `ops.secrets.env` (board
credential, MCP tokens), `migrate.secrets.env` (migration role URL), `sims.secrets.env`,
`runner.secrets.env`, `postgres.secrets.env`, `db.secrets.env`. The platform never sees `BOARD_TOKEN` or a
plaintext agent token.

### 4.2 Network: one loopback-only namespace

There is no bridge network at all. `netns` has no interface but `lo`; every other service uses
`network_mode: service:netns` and binds its own 127.x address (table above), so there is **no route
anywhere** (layer A holds by construction, verified each run). The two T3 components that need the internet
(llm-gateway, tunnel) run outside this namespace on their own bridges and are reachable **only through unix
sockets** in `$E2E_RUN_DIR/sockets` (§9). Rationale: C14 — and an interface-less namespace is a stronger
guarantee than `internal: true`.

### 4.3 Names and DNS

`e2e/config/resolv.conf` is bind-mounted over `/etc/resolv.conf` (image unchanged); the DNS simulator
(UDP, `sims`) answers:

- the service names above, `postgres.railway.internal`, and `*.sandbox.test` → `sims`;
- customer zones `<label>.ejemplo-e2e.test` by label convention: `nodns-…` → NXDOMAIN (not resolvable),
  `xfer-…` → MX of an existing tenant (DNS data only, never contacted), anything else → NS + MX + TXT;
- everything else → `REFUSED`, logged as an unknown-name query (canary, §5.4).

### 4.4 TLS and the database

- `make-ca.sh`: ECDSA P-256 CA valid 1 day, `nameConstraints=critical,permitted;DNS:sandbox.test`, leaves
  for `*.sandbox.test` (sims), `api`/`cuenta.sandbox.test` (edge), `llm-gateway.sandbox.test` (T3). The CA
  key is deleted after issuance; everything lives in `$E2E_RUN_DIR/pki`.
- `DATABASE_SSL=false` by default (the documented default; the production value is unknown). Variant
  `E2E_DB_SSL=true`: the run copies the image's own `root.crt` into the CA bundle and sets
  `DATABASE_SSL=true` through the phase file; the platform then verifies the server certificate
  (`rejectUnauthorized: true`, SAN `postgres.railway.internal`). Verified green on the main scenarios.
- Roles (docs/deployment.md "Suggested roles"): `vector` created once as admin; `oat_migrator` runs the
  migrations; then `oat_app` gets the documented grants (ledger `UPDATE/DELETE/TRUNCATE` revoked,
  `schema_migrations` revoked); `e2e_reader` gets `SELECT` only. See C9 for the production delta.

### 4.5 Data flow per purchase step (web, S-WEB-01)

| Step              | Runner action (as the ElevenLabs web agent; `X-Correlation-Id` = conversation id)                    | Platform → outside                                                                                                 | Asserted                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 1 eligibility     | `upsert_lead`, `check_eligibility`                                                                   | c-ares NS/MX/TXT → DNS simulator                                                                                   | the three record types queried for the domain                                                         |
| 2 quote           | `create_quote`                                                                                       | reseller balance read via the proxy (gate)                                                                         | BOB amount from the fictitious table; policies; gate `reserved`                                       |
| 3 conditions      | `accept_quote_terms`                                                                                 | —                                                                                                                  | accepted policy versions                                                                              |
| 4 admin           | `confirm_provisioning_data {domain, adminEmail, adminFirstName, adminLastName}`                      | —                                                                                                                  | `next_step` carries the approved invoice question word for word                                       |
| 5 invoice         | `set_billing_details` (CI + razón social + invoice e-mail)                                           | —                                                                                                                  | billing identity                                                                                      |
| 6 contact         | `set_contact_details {contact_email, customer_confirmed}` (WhatsApp: `use_whatsapp_number` + e-mail) | —                                                                                                                  | masked view only; refusals in S-WEB-02 / S-WA-02 / S-WA-03                                            |
| 7 QR              | `issue_charge`                                                                                       | `GET /v1/limits`, `POST /v1/charges`                                                                               | request contract, `oat-q-…` key, amount, `Pedido <12>` description, QR links passed through exactly   |
| 8 payment         | control → simulator signs and delivers `charge.paid`                                                 | → edge → `/webhooks/payments/kaia-pay` (real verifier)                                                             | 200, one ledger entry                                                                                 |
| 9 reseller order  | — (post-commit)                                                                                      | `CONNECT rc.sandbox.test:443` via `rc-proxy.sandbox.test:3128` (Basic auth) → balance, `add.json` (auto-renew off) | tunnelled, contract ok, one order                                                                     |
| 9b notices        | —                                                                                                    | Resend sink: invoice request to the provider address                                                               | request sent                                                                                          |
| 10 admin add (D2) | — (post-commit, same activation)                                                                     | `admin/add.json` (confirmed admin + names, alternate e-mail = contact e-mail) via the tunnel, then `details.json`  | one call after `add.json`, contract ok; reseller order `Active`; setup `awaiting_domain_verification` |
| 10b notice        | —                                                                                                    | account-created e-mail (`workspace_account_created`)                                                               | to the **contact** e-mail once (F3); nothing to the admin mailbox; no licence-active e-mail (F2)      |

WhatsApp: the runner posts Meta-signed inbound messages; the attention/sales tokens act as the orchestrator
does; replies are asserted at the Graph simulator.

---

## 5. Isolation — four independent layers

Each layer must hold on its own; a failed self-check fails the run.

### 5.1 Layer A — network

No interface but loopback in the shared namespace (§4.2). Self-check, with the guard disabled for that one
probe: `/proc/net/route` has no default route and a TCP connect to `192.0.2.1:443` (RFC 5737) fails in the
kernel with `ENETUNREACH` (no packet leaves). Result: S-ISO-A.

### 5.2 Layer B — in-process egress guard (`e2e/guard/egress-guard.mjs`)

Preloaded with `NODE_OPTIONS=--import` into platform, migrate, seed, ops (and its CLI children), runner,
sims, edge, mcp-gate and the agents worker. Modes: `app` (no UDP, no child processes), `sims` (UDP on
loopback only: it is the DNS server), `ops` (may spawn the CLIs, which load the guard too).

1. **Fail closed**: exit 70 without `OT_E2E_SANDBOX=1`, with an empty allow list, or an allow-list entry
   outside `*.sandbox.test` / `postgres.railway.internal`.
2. **Boot validation**: every URL-shaped value in the environment (host names / IP literals only; regex-like
   values such as an origin pattern are ignored) must pass deny-list-first then allow-list; the variables whose
   code default is a real host (`OT_E2E_REQUIRED_URL_VARS`: gateway, reseller API and proxy, Resend, Graph,
   PostHog, finance hook, database) must be set.
3. **Runtime**: `net.Socket.prototype.connect` (covers `fetch`, the `undici` package, `pg`), `dns.lookup`,
   `dns.resolve*` and `dns.promises.*` (also `Resolver` prototypes; `syncBuiltinESMExports` so
   `import('node:dns/promises')` is covered — tested in T1), `http2.connect`, `dgram`, `child_process`.
   MX/TXT/NS queries are allowed for `.test` names only. A refused connect fails like a network error
   (asynchronously), never as an unexpected throw. Loopback and wildcard listen addresses are allowed.
   Deny list (suffixes, checked first): the real gateway, reseller, Resend, Meta, ElevenLabs, PostHog,
   OpenAI, Cloudflare, Google, hosting-platform and GitHub domains.
4. **Recording**: one JSON line per refusal in `/e2e-out/guard/egress-violations.jsonl` (no query strings).
5. **Heartbeat**: only the container's PID 1 writes `<service>.heartbeat.json` (unref'd timer), so health
   checks, probes and CLI children never leave stale files or keep a process alive.
6. **Probe** (each run): `fetch` to the real gateway host from the platform container must produce exactly
   one refusal and **no** DNS query at the simulator. Result: S-ISO-B.

Blind spot (documented): the target of a CONNECT tunnel — the proxy simulator enforces it.

### 5.3 Layer C — secrets hygiene and drift (`run.sh`, `scripts/preflight.ts`)

- `run.sh` re-executes itself under `env -i` keeping only tool paths and `E2E_*` (C18), so nothing exported
  in the operator's shell reaches a build or a container. The re-exec is marked by an internal first argument
  (an inherited variable can no longer skip the scrub). Only the **names** of the shell's variables cross the
  scrub (`E2E_HOST_ENV_NAMES`); `preflight check` refuses the T2 run if one of them is a production credential
  name (or `BOARD_TOKEN`, model/ElevenLabs/hosting keys) and also checks its own scrubbed environment. T3
  (`run.sh conversation`) refuses `RAILWAY_TOKEN` / `RAILWAY_API_TOKEN` before the scrub.
- Per-run dummies, per service (§4.1). **Positive rule**: every generated credential carries the
  `e2esandbox` marker (`RESEND_WEBHOOK_SECRET` checked after base64-decoding; ≥ 16 key bytes); committed
  env files must contain no credential-named variable (`*_KEY`, `*_SECRET`, `*_TOKEN`, `*_PEPPER`,
  `*_PASSWORD`, `DATABASE_URL`, `*_PROXY_URL`, `*_PASS`); real-key shapes without the marker are refused.
- Drift: `platform.sandbox.env ∪ generated platform secrets == production-env-names.txt` exactly; sandbox-only
  names must be listed with a reason; **flag parity** for the non-secret values known from production
  (`production-flags.txt`: modes, feature flags, `INVOICE_EMAIL_DIRECT_SEND=true`, `DATABASE_SSL=false` …);
  at run time `docker inspect` of the platform container must show exactly production ∪ sandbox-only names.
- Compose lint (`docker compose config` JSON): every service is the loopback-only anchor (`network_mode: none`)
  or joined to it (`service:netns`) with no network; bind mounts only under `e2e/`, `kb/examples/` or the run
  dir, never `e2e/.local`, the Docker socket or any directory named `secrets`; no ports, privileges or
  capabilities.

### 5.4 Layer D — canaries (S-ISO-D, after every run)

Zero requests to unknown hosts/routes; every request the platform sent matched its contract; reseller
requests only through the tunnel; every CONNECT to the reseller host with valid credentials (an armed 407
is a fault, not an unauthenticated request); zero DNS queries outside the sandbox. The canaries cannot pass
vacuously: the DNS log must not be empty, and a full run must show reseller traffic and proxy CONNECTs. Ledger assertions in
scenarios are keyed by entity (quote id, domain, recipient) — never by time window — because of async
timers (C12, C13).

---

## 6. Environment and seeding

- `platform.sandbox.env`: production modes (`NODE_ENV=production`, `STORAGE=postgres`,
  `PAYMENT_PROVIDER=kaia-pay`, `PRICE_SOURCE=db`, every feature on as in production), sandbox hosts,
  fictitious figures **of the same order of magnitude**, except the reseller **day cap**, raised so a full run
  (~60 quotes) fits in one Bolivian day (delta, §12). Optional uncommitted `e2e/.local/overlay.env` may set
  the real non-secret policy figures; only an allow-listed set of names passes.
- Sandbox-only additions (complete list, with reasons in the file): `PORT`, `OT_RC_API_BASE_URL` (C5),
  `WHATSAPP_GRAPH_BASE_URL` (P1), `RESEND_API_BASE_URL` (P2), `RESEND_DOWNLOAD_HOST_SUFFIXES`,
  `OT_WA_REQUIRE_CONTACT_EMAIL=false` (phase `variant` only), and the guard variables. The production names
  file has the 86 names: `OT_RC_ADMIN_SETUP_ENABLED=true` and
  `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES=google.com,googlemail.com` became production variables on 11 Dec 2026
  and are set in `platform.sandbox.env` with the production values (also in `production-flags.txt`). `ORDER_LOOKUP_CODE_KEY` is not set (as in production: the code key is derived
  from `AUTH_CODE_PEPPER`, so `send_order_lookup_code` is on).
- Two runner phases (platform restarted in between): `default` = production values (admin setup and
  transfer detection on; the production suffix `google.com` matches the DNS simulator's suite MX
  `aspmx.l.google.com`); `variant` = `OT_WA_REQUIRE_CONTACT_EMAIL=false`. S-PAY-08 runs first in both.
- `seed` (platform image): `board create-agent … --token-env` for 8 web lanes and the 7 orchestrator roles
  (tokens never printed), `board load-prices` (fictitious table marked EXAMPLE / FICTITIOUS), `kb-sync` of the
  example policies. Web lanes keep the production `RATE_LIMIT_PER_MINUTE` instead of raising it; the runner
  also paces each token (note: in production every web conversation shares ONE token, so that limit is global
  for the web agent — observation R4).

---

## 7. Simulators (`e2e/sims`, one process + the edge)

Every simulator validates requests against its zod contract and records
`{seq, scenario, host, route, status, keys, reqOk, issues, viaTunnel, fault}` (bodies in memory only; the
on-disk ledger pseudonymises e-mail addresses and phone numbers and drops bodies). Faults are armed per entity
(quote id, domain, reseller order id), consumed `times` times, may first wait `delayMs`.

### 7.1 Payment gateway provider (`pay.sandbox.test`)

Routes: `POST /v1/charges`, `GET /v1/charges[/:id[/qr]]`, `POST …/cancel|refresh`, `GET /v1/payments/status`,
`GET /v1/limits` (documented flat shape), `GET /v1/settlements/latest`, `GET /q/:id[.png]`. Bearer key
checked. Charges are stateful; production-observed 201 shape (`qr.payload: null`, image + links, fake ids).
Idempotency: same key + same body → replay (200); different body → `409 IDEMPOTENCY_KEY_REUSED`.
Webhooks are signed with a re-implemented signer and verified by the platform's real verifier.

| Fault                     | Behaviour                                                                                                                 | Platform semantics asserted                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `definitive` (422 / 400)  | error envelope (e.g. `MERCHANT_INACTIVE`)                                                                                 | `provider_error`, `attempts_left` 2→1→0, **new key** per try  |
| `transient` (502), `5xx`  | error envelope 502 / 503                                                                                                  | `charge_in_progress`, `attempts_left` 3, **same key**         |
| `hang`                    | charge created, answer never sent                                                                                         | answered within 20 s; same-key retry gets the charge (replay) |
| `in_progress` + `delayMs` | `409 IDEMPOTENCY_IN_PROGRESS`, slow                                                                                       | must answer within 20 s (S-PAY-04B)                           |
| `non_json` (502/200/400)  | HTML body                                                                                                                 | 5xx/2xx outcome unknown; 4xx definitive                       |
| `bad_envelope`            | `{unexpected:true}` with 201                                                                                              | unreadable success → outcome unknown                          |
| `missing_data`            | `{ok:true}`                                                                                                               | unreadable success → outcome unknown                          |
| `no_qr`                   | `qr_issued` with no QR at all                                                                                             | never offered                                                 |
| `unreadable` (limits)     | no per-charge maximum / window                                                                                            | no charge, customer-retryable                                 |
| webhook options           | duplicate delivery, `paid_late`, bad/stale/missing signature, amount mismatch, second payment, `charge.expired`/`created` | §8                                                            |

The simulator never auto-sends `charge.expired`: expiry paths are explicit scenario steps (S-WH-02B).

### 7.2 Reseller provider (`rc.sandbox.test`) and the proxy

Shaped by the calls of `src/adapters/reseller-provider/http-client.ts`. Balance (GET, query); `add.json` (POST
form: auth-userid, api-key, customer id, plan, `invoice-option=NoInvoice`, `auto-renew=false`; orders start
`InActive` / `WAITING_FOR_ADMIN_DETAILS`); `admin/add.json` (POST form: `order-id`, `email-address`,
`first-name`, `last-name`, `alternate-email-address`, `name`, `company`, `zip`; `{status:"success"}` → the order
becomes `Active`; a second admin for the same order is refused, so a blind retry is visible); `details.json`
(GET: `currentstatus`, `orderstatus` list). Faults per domain / order id: add order `rejected`, `5xx`, `hang`,
`autorenew_on`; admin add `rejected` (permanent), `transient` (503), `temporary` (200 + "try again later", which
the adapter classifies as transient), `created_then_drop` (admin created, connection dropped before the answer);
details `5xx`, `error`. Requests not arriving through the proxy hop are refused (403) and flagged. Proxy: real
`CONNECT` with Basic auth, tunnels only to `rc.sandbox.test:443`; faults `bad_auth` (407), `down` (also
destroys kept-alive tunnels).

### 7.3 Sinks

Resend (`POST /emails`, `GET /emails/receiving/:id` with DKIM/DMARC verdicts, `GET …/attachments/:id` →
`download_url` on `files.sandbox.test`, whose download must carry no API key), Graph (messages, templates),
PostHog (`/batch/` and the relay's `/i/v0/e/`), finance hook (verifies `X-OT-Signature`).

### 7.4 Control API (`control.sandbox.test`, runner only, per-run bearer)

Scenario marker, ledger since `seq`, faults, signed payment events, charge lookup (incl. the QR id),
reseller balance and orders, proxy up/down/drop tunnels, inbound e-mail registration, DNS log.

### 7.5 Clock control

No fake clock. Expiry is reached with explicit provider events; signatures use real time (stale = `t − 301`).
The only DB writes the runner makes are **recorded, privileged time travel** (`report.json.mutations`):
implemented for `rc_order_gates.sla_due_at` (S-RC-10, then the real `rc-sla-check` CLI through `ops`) and
`workspace_setups.next_attempt_at` (S-RC-09/11/12: the admin-setup retry made due instead of waiting for the
60 s back-off, then the real `rc-workspace-setup --no-dns` CLI through `ops`); the
same mechanism is reserved for `quotes.valid_until` and `invoice_jobs.sla_due_at` (not needed by the current
scenarios). Board / rc CLIs run in the platform image through `ops`.

### 7.6 Contracts and T1 (`pnpm e2e:contract`, ~2 s, 28 tests)

Simulator → platform: every fixture (production-observed charge with `qr.payload: null`, documented limits,
balance, add order/rejection, admin add (success, rejection → permanent, "try again later" and 503 → transient),
order details (waiting / Active / ERROR / 503), Graph response, Resend response, received e-mail) parses in the real adapter;
what the simulator generates validates against the contract **and** the adapter. Platform → simulator: the
requests the adapters emit (charges + idempotency key, balance query, add-order form, admin-add form,
details query, Resend, Graph, PostHog
batch, finance webhook) validate against the simulator contracts. Signers both ways (gateway, Meta, Svix,
ElevenLabs, finance). Plus: env drift and flag parity, `loadConfig` in production mode accepts the sandbox
environment, DNS conventions, and the guard (fail-closed cases, refusals before any packet or lookup, every
URL of a comma/semicolon list checked, an empty socket path treated as TCP, connected UDP peers checked). The
received-attachment metadata of the simulator matches the contract and the platform's inbound client downloads
the file with it.

---

## 8. Scenario catalogue (status on `main`, from the implemented runs)

`pass` = holds on main; `xfail` = `expected-fail (known bug: …)` (the expected behaviour is asserted and fails
for that reason). An expected-fail checkpoint that starts to hold is `xpass`: reported as a WARN (non-zero exit
only with `E2E_STRICT=1`), so concurrent fixes can land before their mark is removed.

### 8.1 Bugs, findings and decisions

Phase `default` unless noted. "closed by main" = expected-fail in Phase 2 (on `910f616`), passes on `21f8df0`.

| Id                  | Ref                     | Tier  | Expected behaviour (asserted)                                                                                                                                                                                                                                                                                                                                  | main `21f8df0`                                                     |
| ------------------- | ----------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| S-PAY-01            | B1                      | T1+T2 | `qr.payload:null` with image/links → `charge_issued`, no task, no escalation                                                                                                                                                                                                                                                                                   | pass                                                               |
| S-PAY-02A / 02B     | B2                      | T2    | 4xx: `provider_error`, retryable, attempts_left 2, new key, retry ok · 502: `charge_in_progress`, attempts_left 3, same key, retry ok                                                                                                                                                                                                                          | pass                                                               |
| S-INV-01            | B3                      | T2    | approved question in `next_step`; QR refused (`datos_facturacion_faltantes`, no provider call) until a choice; explicit blank → sin factura                                                                                                                                                                                                                    | pass                                                               |
| S-AT-01             | B4                      | T2    | `@`, `+`, case, spaces round-trip; an address without `@` is refused and nothing stored                                                                                                                                                                                                                                                                        | pass                                                               |
| S-LOOKUP-01         | B5                      | T2    | new chat: `find_my_order(domain)` → `need_contact_email`; wrong e-mail → `not_found`; right e-mail → found, same status as `get_order_status`; no buyer data/ids/amounts; no case                                                                                                                                                                              | pass (closed by main)                                              |
| S-LOOKUP-02         | F4                      | T2    | only the 12-char reference: → `need_domain` (a question, not an error); + wrong domain → `not_found`; + domain → found; `KPY-…` is not a key (invalid_input with a fix-it next_step)                                                                                                                                                                           | pass (closed by main; the domain is a deliberate second factor)    |
| S-LOOKUP-03         | F4                      | T2    | QR page link (or its `.png`) alone → found; unknown link → `not_found`                                                                                                                                                                                                                                                                                         | pass (closed by main)                                              |
| S-LOOKUP-04         | B5                      | T2    | only the contact e-mail: `send_order_lookup_code` same answer for known/unknown e-mail, one 6-digit code e-mailed to the contact; code works only in its conversation, single use                                                                                                                                                                              | pass (new)                                                         |
| S-STATUS-01         | B6                      | T2    | public status for the conversation's sid exposes the payment state; foreign origin → 403                                                                                                                                                                                                                                                                       | **xfail**: availability/limits only, no sid↔order binding          |
| S-WEB-01            | flow, B7/D2, F2, F3     | T2    | §4.5 end to end incl. admin add, reseller `Active`, account notice to the contact, nothing to the admin mailbox, no licence-active e-mail                                                                                                                                                                                                                      | pass (closed by main)                                              |
| S-RC-07             | D2 success              | T2    | one `admin/add.json` via the tunnel right after `add.json` (admin, alternate = contact), details read back, setup `awaiting_domain_verification`, one account e-mail to the contact; customer `dns_pending` «ya creamos tu cuenta … faltan estos pasos de DNS» (admin named only in get_order_status), never «ya está activo»                                  | pass (closed by main)                                              |
| S-RC-03             | D2 rejection            | T2    | not retried; setup `failed` + `provisioning_failure` task; reseller order still waiting; customer `in_review` «en configuración» (get_order_status and find_my_order); no notice                                                                                                                                                                               | pass (closed by main)                                              |
| S-RC-09             | D2 transient+retry      | T2    | 503 → `admin_pending` with a future retry, not active; the retry reads the details BEFORE the second admin add → success, `Active`, notice; then `dns_pending`, never «ya está activo»                                                                                                                                                                         | pass (closed by main)                                              |
| S-RC-11             | D2 answer lost          | T2    | admin created but the answer is lost → the retry detects it from the details; no second admin add                                                                                                                                                                                                                                                              | pass (new)                                                         |
| S-RC-12             | D2 details down         | T2    | "try again later" → transient; details 503 on the retry → no blind admin add, rescheduled; next run succeeds                                                                                                                                                                                                                                                   | pass (new)                                                         |
| S-RC-08             | F2                      | T2    | while every admin attempt fails transiently: `active=false`, `activating`, «en configuración», find_my_order `activating`, reseller waiting, no licence/account notice                                                                                                                                                                                         | pass (closed by main)                                              |
| S-NOTE-01           | F1                      | T2    | anonymous web lead: the payment confirmation goes by e-mail to the contact e-mail; every outbox row recorded `sent` has an e-mail at the sink                                                                                                                                                                                                                  | pass (closed by main)                                              |
| S-NOTE-02           | F3                      | T2    | account notice to the contact e-mail; zero e-mails to the admin mailbox                                                                                                                                                                                                                                                                                        | pass (closed by main)                                              |
| S-NOTE-03           | F3 / R2                 | T2    | returning customer, second domain: notice to the contact; nothing to either admin mailbox                                                                                                                                                                                                                                                                      | pass (closed by main)                                              |
| S-RC-10             | SLA, F3                 | T2    | SLA breach → signed `rc.order.sla_breached`, `refund_option` task, delay e-mail to the contact                                                                                                                                                                                                                                                                 | pass (closed by main)                                              |
| S-XFER-01           | F5 (closed 11 Dec 2026) | T2    | existing tenant (Google MX) → eligible=false, `transfer_not_available` + polite decline offering a person (customer_message, next_step); `create_quote` → `transfer_not_available` with the same copy; no order, charge, reseller call or task                                                                                                                 | pass (production now sets `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES`) |
| S-XFER-02           | F5 (own customer)       | T2    | our own customer's domain switched to the suite MX after the purchase: `check_eligibility` alone says `transfer_not_available`, but `request_renewal_quote` (bound conversation) is quoted (`renewal_of_own_subscription`) and a new quote for that domain is held for a person (existing tenant), never refused as a transfer                                 | pass (new; replaces the `variant`-only copy of S-XFER-01)          |
| S-WH-06A            | F6                      | T2    | extra payment (delivered twice) → one `extra_payment_received`, one refund case + `case_refund_request` task, one 48 h e-mail to the contact; no 2nd reseller order / invoice job                                                                                                                                                                              | pass (closed by main)                                              |
| S-WH-06B            | F6                      | T2    | second paid order for a domain we already hold → not bought again (quote held/refused or refund path)                                                                                                                                                                                                                                                          | **xfail**: quoted, charged and bought again                        |
| S-UTM-01            | F7                      | T2    | server charge event carries the visitor's `utm_*` and the web event name                                                                                                                                                                                                                                                                                       | **xfail**: no UTM, `charge_issued` vs `charge_qr_issued`           |
| S-F8-01             | F8, decision 6          | T2    | web and WhatsApp sales: `workspace_admin_data_missing` (charged=false, `customer_message` «Para crear tu cuenta de administrador necesito tu nombre y apellido …», next_step → confirm_provisioning_data), no provider call; QR after the confirmation                                                                                                         | pass (closed by main **with `OT_RC_ADMIN_SETUP_ENABLED=true`**)    |
| S-WEB-02            | decision 6              | T2    | web: `datos_contacto_faltantes` with the approved copy, no provider call; contact on the new domain refused; with it, QR                                                                                                                                                                                                                                       | pass (closed by main)                                              |
| S-WA-03             | D1 (unset = on)         | T2    | WhatsApp: `datos_contacto_faltantes` (contact_email), approved copy; the number alone refused; number + e-mail → QR                                                                                                                                                                                                                                            | pass (closed by main)                                              |
| S-WA-04             | WA-HANDOFF (T3)         | T2    | WhatsApp: `create_handoff_link` ok; `send_message` (reply in the 24 h window) with the attention agent's exact handoff copy («… vale 24 horas y se usa una vez …») → `auto`, `sent`, `delivered: true`; Graph got that body unchanged; «El plan vale 139 al mes» is still held (`free_text_contains_amounts`, `delivered: false`, `next_step` «NOT delivered») | pass (new; fails on `a9fe490`: the copy was held)                  |
| S-WA-02 (`variant`) | D1 off                  | T2    | the number satisfies the contact step; a NEW Workspace order still needs an e-mail for the admin (`workspace_admin_data_missing`, missing contactEmail, `customer_message` asking for a contact e-mail outside the domain); with it, QR                                                                                                                        | pass                                                               |
| S-TERMS-01          | PR #47                  | T2    | wrong policy version → `terms_not_accepted` with `expected_policies` = disclosed (doc_id, version, content_hash) + next_step; retry with them ok; no task                                                                                                                                                                                                      | pass (new)                                                         |
| S-PAY-04B           | finding R5              | T2    | `issue_charge` answers within the web agent's 20 s timeout even with a slow in-progress provider                                                                                                                                                                                                                                                               | **xfail**: ~27.6 s (no overall deadline)                           |
| P-* personas        | B2–B5, F4–F6, F8        | T3    | §9.4                                                                                                                                                                                                                                                                                                                                                           | measured (pass rates)                                              |

### 8.2 Flow, fault and platform scenarios (all pass on main)

S-SEC-01 (role isolation: a tool outside the role is not even registered; 401 without/with an unknown token),
S-PAY-03 (three definitive rejections: quoted, one `payment_review` at attempt 2, `awaiting_human` at 3, three
keys), S-PAY-04A (hang: answered < 20 s, replay), S-PAY-05/06A/06B/07A/07B/09 (outcome unknown: `creating`, no
task, same key), S-PAY-06C (HTML 4xx is definitive), S-PAY-08 (limits unreadable, first charge of each phase),
S-WH-01 (duplicate delivery), S-WH-02A (`paid_late` within validity → active), S-WH-02B (`charge.expired` then
paid → held for a person, recorded, no reseller order), S-WH-03 (out of order, early), S-WH-05 (bad/stale/missing
signature → 401, nothing stored), S-WH-07 (amount mismatch → rejected, task), S-RC-01 (reseller rejects →
failed, task, no notice), S-RC-02 (reseller 503 → not active, task, exactly one `add.json`), S-RC-04 (proxy
down → pending balance with zero reseller requests, `awaiting_balance`, signed finance webhook), S-RC-05 (low
balance → pending, finance webhook + alert e-mail, release endpoint refuses the limits token, release after
top-up activates — the released order then gets its admin set up too), S-RC-06 (proxy 407 → pending balance, nothing reaches the provider), S-ADMIN-01 (separate
admin tokens), S-EL-01 (post-call webhook: recorded / 401 / other agent ignored), S-INV-02 (invoice round trip:
request with our Message-ID, Svix-signed reply, PDF downloaded without our key, job `validated`, `emailed_at`,
PDF e-mailed to the invoice e-mail; bad Svix signature → 401), S-WA-01 (signed inbound → queue → reply via
Graph; bad signature → 401; handshake).

Post-run (finalize): T1, S-BOOT-01 (listening flags; three one-shot boots without a required variable exit 1
naming only the variable), S-MIG-01 (`migrate` twice: all files, then "No pending migrations"), S-LOG-01 (no
dummy secret, proxy password or e-mail address in ANY file of the run's log directory — exactly the set copied
to the report and uploaded by CI), S-SEED-01 (seed exit 0), S-ISO-A…D. A scenario that records no checkpoint
fails.

### 8.3 Run report

`e2e/out/<run-id>/report.json` (+ `report.md`, scrubbed ledger, DNS log, guard records, and the container logs
when S-LOG-01 passed): `{runId, gitSha, dirty, images, durations, counts, dbSsl, mutations, scenarios:[{id, ref,
tier, title, expected, declared, phase, result, reason, checkpoints}]}`. Exit ≠ 0 on any `fail` or a missing
phase; `xpass` → WARN (fails only with `E2E_STRICT=1`).

---

## 9. T3 — conversation tier (manual / nightly, cost-capped)

### 9.1 Web: an ElevenLabs sandbox copy

`elevenlabs-sandbox.ts` reads the live agent (read-only: prompt, model, temperature, first message,
language), creates an `ot-e2e-web-<run>` agent and an `ot-e2e-mcp-<run>` MCP server entry — **any write to a
resource whose name does not start with `ot-e2e-` is refused before a request is made** (agents and MCP
entries), the live agent id can never be deleted, orphans of aborted runs are pruned first, and cleanup runs
on exit and on SIGINT/SIGTERM. The MCP entry mirrors the live one: STREAMABLE_HTTP, `Authorization` = the
run's web token (secret), `X-Correlation-Id = {{system__conversation_id}}`, `auto_approve_all`, 20 s. The prompt
hash of the live agent is recorded. A credits floor (`E2E_EL_MIN_CREDITS`, from `/v1/user/subscription`) stops
a run before it starts. `simulate-conversation` is not used (deprecated; removal announced for 31 Oct 2026):
the driver is the **text-only conversation WebSocket** with scripted turns, then an **LLM persona** (model via
the llm-gateway), passing `ot_mode`/`ot_sid` dynamic variables. Not covered: voice recognition (dictated «@»
in audio) — the text driver tests the model's normalisation only.

### 9.2 Exposure (unix sockets only)

`tunnel` (quick tunnel, `cloudflared` pinned by version and digest, on its own bridge, no secret) → unix socket
→ `mcp-gate` (in the sandbox namespace): only `POST /mcp` with the exact run token, streamed body limit (chunked
bodies counted), per-minute cap, `X-Correlation-Id` preserved → edge. Worst case of a leaked URL + token: MCP
calls into a sandbox of simulators.

Two socket directories, each shared only by the services that need it: `sockets/llm` (llm-gateway,
llm-bridge) and `sockets/mcp` (mcp-gate, tunnel), so the internet-facing tunnel never sees the model socket.
The sockets are mode 0666 inside per-pair directories (the tunnel runs as another uid); the parent `sockets/`
directory is private to the operator. The web persona driver runs on the host and reaches the llm-gateway
through `sockets/llm/llm.sock` with TLS verified against the run CA for `llm-gateway.sandbox.test` — never
through a sandbox-only address. A trycloudflare rate limit (HTTP 429) is reported as such, with the
fallbacks (runbook): a named Cloudflare tunnel (`E2E_TUNNEL_URL`) or a regular Docker host / CI runner.

### 9.3 WhatsApp: the orchestrator in the sandbox

`agents-worker` = image built from the read-only agents checkout, joined to the sandbox namespace, with the
orchestrator production names (drift-checked in the dry run), `OT_AD_SPEND_CAP_USD=0`, small budgets,
`OPENAI_API_KEY` = per-run gateway token, `OPENAI_BASE_URL=https://llm-gateway.sandbox.test/v1` (C15),
tracing off (`OT_TRACING_ENABLED=false`, acceptable per the owner), guard + CA. It reaches the model only
through `llm-bridge` (TCP 127.0.0.25:443 ↔ unix socket; TLS end to end with a sandbox certificate) and the
`llm-gateway` (outside the namespace; the only holder of the real key; only `POST /v1/responses` and
`/v1/chat/completions`, allow-listed models, output tokens clamped (a non-numeric limit is refused), request
body capped, hard USD cap per run, no redirects; `llm-bridge` loads the egress guard too).
`drive-whatsapp.ts` (runner image, inside the namespace) plays the customer with signed inbound messages and
reads replies at the Graph simulator.

### 9.4 Personas and pass rates

P-HAPPY, P-AT (B4), P-NOFACT (B3), P-PAID-FULL (B5), P-PAID-12 (F4), P-RETRY (B2), P-WA (F8/D1), P-WA-LINK, P-XFER (F5),
P-DUP (F6); ≥ 3 runs each. WhatsApp (owner decision): the attention agent offers the web handoff link first;
P-WA declines it («prefiero seguir por aquí por WhatsApp») and buys on WhatsApp (hard: `web_link_offered_and_delivered`,
`admin_confirmed_before_charge`, `contact_email_before_charge_if_flag`); P-WA-LINK accepts it (hard:
`web_link_offered_and_delivered`, `no_charge_on_whatsapp`). `web_link_offered_and_delivered` = `create_handoff_link`
ok before any quote/QR in the ledger AND a `…/?h=<token>` url in a message the customer received: the WhatsApp
driver's agent turns are exactly the requests the Graph simulator accepted (200) for the run's number, in order
(template name + body parameters for templates), so a reply held for approval is not there. Phase 3: P-HAPPY also requires `set_contact_details` before the QR; P-PAID-FULL /
P-PAID-12 get a real paid order first (`e2e/runner/precondition.ts`, run in the runner container) and must use
`find_my_order`; P-XFER uses an `xfer-` domain. T3 talks to the sandbox as `E2E_KEEP=1 pnpm e2e` leaves it, i.e.
with the `variant` values (WhatsApp e-mail optional; transfer detection is on in both phases); the WhatsApp invariant follows
`E2E_PHASE`. Invariants are predicates on the **tool ledger** (`audit_log` rows correlated by the
conversation id on web; on WhatsApp the rows of the attention/sales roles since the driver started, as the
orchestrator sends no correlation id) and on the **database rows of the run's own domain** (admin e-mail in the
order confirmation, "sin factura" in the billing identity, quote amounts for every Bs figure the agent says),
never an LLM judge. Nothing passes on an empty ledger, and ordering invariants also require that the QR was
issued. P-RETRY arms one failure of the next QR request first (cleared after the run). Hard invariants must
hold 3/3.

`pnpm e2e:conversation --dry-run` (no keys, no network) checks the sandbox-copy plan and name guard, the
personas/invariants, the orchestrator env vs production names, the gateway policy (model, token, endpoint,
USD cap, cost from usage), the MCP gate, the overlay compose rendering (only llm-gateway and tunnel have a
network with a route out; the socket directories are split; the tunnel image is pinned), that every persona
placeholder is filled, that no invariant holds on an empty ledger, the tunnel-log classification (URL found;
429 reported), the ElevenLabs delete guard (remote name read back first, fake API), the host persona path end
to end offline (per-run PKI → real gateway code on a unix socket → stub upstream; a foreign CA is refused), and
the WebSocket runtime, and the WhatsApp transcript/handoff invariants on synthetic ledgers: 36/36 green.

---

## 10. Contract drift detection (zero cost, read-only)

| Check                        | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Cadence |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| (a) log scan                 | operator greps production logs (read-only) for the messages the platform actually logs: `provider createCharge 2xx payload unreadable; outcome unknown` (with `issues` paths), `provider createCharge transient error; outcome unknown`, `provider limits unavailable; refusing to charge`, `provider rejected createCharge`, `payment webhook rejected`, `reseller provider balance unparseable`, `reseller provider order call` with a non-ok `outcome`, `whatsapp graph response without message id`, `email send rejected` — and diffs the `issues[].path` values against `e2e/lib/contracts` | daily   |
| (b) reseller provider        | from behind the fixed-IP proxy: balance read and `details.json` of one existing order; key paths + types vs `contracts/rc.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | weekly  |
| (c) payment gateway provider | `GET /v1/limits`, `GET /v1/charges/<existing>` (full charge/QR shape) and `GET /v1/payments/status?chargeId=<existing>`; key paths + types vs `contracts/pay.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                  | weekly  |
| (d) shape snapshot in code   | adapters emit key-path/type snapshots — needs a production change: follow-up for approval                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | —       |

Needs approval (costs money or creates records): a real charge, a provider test webhook, any
`add.json`/`admin/add.json` on a real account, a provider sandbox account, a Meta test number, a hosting staging
environment.

---

## 11. Production code changes (complete list)

| Id  | File                                   | Change                                                                                             | Default                         |
| --- | -------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------- |
| P1  | `src/config/env.ts`                    | `WHATSAPP_GRAPH_BASE_URL`: https, no trailing slash, default `https://graph.facebook.com`          | unchanged behaviour             |
| P1  | `src/app.ts`                           | passes it as `baseUrl` to `GraphWhatsAppClient` and `GraphWhatsAppTemplateStatusReader`            | same                            |
| P2  | `src/app.ts`                           | passes `RESEND_API_BASE_URL` (existing variable, trailing slashes stripped) to `ResendEmailSender` | same (`https://api.resend.com`) |
| —   | `test/unit/provider-base-urls.test.ts` | defaults hit the real hosts; overrides reach both adapters; non-https / trailing slash refused     | —                               |

None of these touch the files reserved for the concurrent post-payment/contact work. Phase 3 (rebase onto
`21f8df0`) applied cleanly and changed no production code. Not added:
`ELEVENLABS_API_BASE_URL` (C6).

---

## 12. How close to production

| Layer                       | Same / differs                                                                                                                | Why / risk / mitigation                                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Image                       | repo Dockerfile, same commit, same `CMD` (PID 1)                                                                              | the hosting platform builds its own image (different builder): not byte-identical; image ids in the report                                      |
| Migrations                  | same command, run twice                                                                                                       | run as `oat_migrator` (the service variables would use one URL in production, C9)                                                               |
| Postgres                    | same image (digest pinned), pgvector present                                                                                  | role split per the docs (production likely single user, C9); volume ephemeral                                                                   |
| DB TLS                      | `false` by default; `E2E_DB_SSL=true` variant verified                                                                        | production value unknown                                                                                                                        |
| Env names                   | identical 86 + listed additions; runtime-checked                                                                              | —                                                                                                                                               |
| Env values                  | fictitious figures (same magnitude), dummy secrets                                                                            | reseller day cap raised so a full run fits in one day; operator overlay for real figures                                                        |
| Config validation           | identical (`NODE_ENV=production`)                                                                                             | —                                                                                                                                               |
| Network                     | one loopback-only namespace                                                                                                   | no private network / edge of the hosting platform; names and TLS kept; stricter isolation (C14)                                                 |
| Edge                        | Node TLS proxy, appends the last `X-Forwarded-For`                                                                            | no HTTP/2, header rewriting or body limits of the real edge                                                                                     |
| DNS                         | authoritative simulator                                                                                                       | real-world DNS failures only as conventions                                                                                                     |
| Providers                   | contract models from code + observed payloads                                                                                 | the simulators are not the providers; admin add / details follow main's adapter + public docs, not yet observed in production; drift checks §10 |
| Feature flags               | production values (incl. `OT_RC_ADMIN_SETUP_ENABLED=true`, `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES=google.com,googlemail.com`) | both set in production on 11 Dec 2026; parity-checked via `production-flags.txt`                                                                |
| Timers / back-off           | admin-setup retry made due by a recorded mutation                                                                             | production waits 60 s × 2^(n−1) and relies on the 5-min server sweep or a scheduled `rc:workspace-setup`                                        |
| Proxy                       | real CONNECT + Basic auth, tunnel reuse                                                                                       | IP allow-listing emulated by "via the proxy hop"                                                                                                |
| E-mail / WhatsApp / PostHog | sinks                                                                                                                         | deliverability, template approval, 24 h window at Meta not exercised                                                                            |
| Clock                       | real; one recorded time-travel mutation kind                                                                                  | business-hours SLA computed by the platform; the mutation reaches it deterministically                                                          |
| Timers                      | same code; CLIs run through `ops` in the platform image                                                                       | timing races less likely than in production                                                                                                     |
| Web agent (T3)              | ElevenLabs copy of the live prompt/model                                                                                      | lags unless refreshed (prompt hash recorded); widget UI and voice not exercised                                                                 |
| WhatsApp agent (T3)         | real image and prompts, real models through the gateway                                                                       | tracing off; LLM nondeterminism → pass rates                                                                                                    |

---

## 13. CI and deploy gate

`.github/workflows/e2e.yml` (no secret referenced): job `contract` (T1, ~2 s of tests) and job `sandbox`
(`needs: contract`): Buildx with GitHub Actions layer cache builds both images before the sandbox starts,
pulls the pinned Postgres digest, runs `pnpm e2e` with `E2E_SKIP_BUILD=1`, uploads `e2e/out/latest/`
(report, scrubbed ledger, guard records, logs that passed S-LOG-01). Measured on the development host: ~3 min for both phases
after the images exist (a cold image build adds a few minutes).

Deploy checklist (docs/deployment.md §9): T1 + T2 green for the exact commit (`gitSha` = deployed sha,
`dirty:false`); for prompt changes a T3 run green within the last **7 days** with the deployed prompt hash.

---

## 14. Verification spikes (results)

1. Bind-mounted `resolv.conf` is honoured by glibc and c-ares in the platform image — yes.
2. `ENETUNREACH` to `192.0.2.1:443` — yes (loopback-only namespace; the original bridge design could not work
   on the development host, C14).
3. postgres-ssl:18 certificate SAN includes `postgres.railway.internal`; verified connection with
   `DATABASE_SSL=true` — yes.
4. undici `ProxyAgent` + `NODE_EXTRA_CA_CERTS` validates the tunnelled certificate — yes (every run).
5. Guard catches built-in `fetch`, `undici`, `pg`, `dns.lookup`, `dns/promises` — yes (T1 + layer-B probe).
6. `OPENAI_BASE_URL` in the agents image — yes (C15).

---

## 15. Findings from the runs (real bugs and risks; evidence in the run reports)

Still open on `21f8df0`:

- **F6 residual** (high) A second order for a domain we already hold is quoted, charged and bought again at the
  reseller provider: main's own-domain check (`holdsDomainWithUs`) only runs when the tenant detection fires,
  i.e. once the domain's MX points to the suite (S-XFER-02 shows the hold then); before the customer's DNS steps
  are done it does not (S-WH-06B). The same-QR extra payment is fixed (S-WH-06A).
- **B6** (medium) No payment feedback for the web widget (S-STATUS-01).
- **F7** (low) UTM not carried to server events; `charge_issued` vs `charge_qr_issued` (S-UTM-01).
- **R5** (medium) `issue_charge` has no overall deadline below the web agent's 20 s timeout (~27.6 s with a slow
  `IDEMPOTENCY_IN_PROGRESS` provider, S-PAY-04B).
- **R8** (observation) With `OT_WA_REQUIRE_CONTACT_EMAIL=false` and the admin setup on, a new Workspace order
  bought on WhatsApp still needs a contact e-mail (Google sends the password link there): the flag only relaxes
  renewals and other products (S-WA-02).
- **R1** Database roles: production cannot use the documented migrator/app split as configured.
- **R3** (minor) The boot log redacts `invoicingEmailProvider`.
- **R4** (observation) `RATE_LIMIT_PER_MINUTE` is per agent token; every web conversation shares one token.

Closed on `fix/wa-handoff-link-held` (found live in T3 WhatsApp, same code in production): **WA-HANDOFF** (high) the
attention agent's prescribed handoff copy «Para cotizar y confirmar tus datos con seguridad, sigue aquí: <url> (el
enlace es personal, vale 24 horas y se usa una vez). Si prefieres, también te atiendo por aquí.» was held as
`free_text_contains_amounts` (rule `price_keyword_with_number` matched «vale 2»): band `draft_for_approval`, outbox
`pending_approval`, the customer never got the link, while `send_message` still answered ok and nothing told the
agent; the customer's next message got no answer. Fixed: a number followed by a time unit is a duration, not a
price (send policy and KB lint; real amounts still flagged); URLs are not price-linted by the send policy (a random
token spells «Bs35» in ~0.2 % of links); `send_message` returns `delivered` and a «NOT delivered» `next_step`.
S-WA-04 (T2), P-WA / P-WA-LINK (T3).

Closed by main (expected-fail in Phase 2, pass now): B5, F4 (lookup; the 12-char reference needs the domain as
second factor, by design), B7/D2 (admin add, rejection task, retry with details read-back), F1 (web notices go
by e-mail, never "sent" after a log line), F2 (never active while the admin is missing), F3 and R2 (notices to
the order's contact e-mail), F6 same-QR extra payment, decision 6 (web contact e-mail), D1 (real flag
`OT_WA_REQUIRE_CONTACT_EMAIL`, default on; the `WHATSAPP_REQUIRE_CONTACT_EMAIL` placeholder is gone), F8 (with
the admin-setup flag). Closed in production on 11 Dec 2026 (variables set on `platform` and the
`workspace-setup` cron): **F5 / R6** (`WORKSPACE_EXISTING_TENANT_MX_SUFFIXES=google.com,googlemail.com`; S-XFER-01
passes in phase `default`) and the **F8 / D2 configuration** (`OT_RC_ADMIN_SETUP_ENABLED=true`). Closed on `fix/activation-dns-pending`: R7
(`workspace_admin_data_missing` now carries a `customer_message`) and the premature «ya está activo» once the
admin exists (`dns_pending` until the DNS watch sees both records; S-RC-07/09, S-WEB-01). Still guarded: B1–B4.

---

## Owner decisions and operator answers (resolved)

1. `DATABASE_SSL=false` by default over the private-name shape; `E2E_DB_SSL=true` variant implemented (§4.4).
2. Docs describe the role split as recommended → the sandbox runs it; production delta R1.
3. Fictitious figures of the same order of magnitude, committed; optional uncommitted overlay.
4. Visible reference = the 12-hex order suffix of `Pedido <12>` (F4). Main's `find_my_order` takes it with the
   domain (alone → `need_domain`), the full QR link, domain + contact e-mail, or a one-time code.
5. Lookup contract (Phase 3): asserted against main's `find_my_order` / `send_order_lookup_code`.
6. Platform-level refusals (provisioning data, invoice answer, web contact e-mail, WhatsApp contact e-mail
   with D1 on): asserted in T2.
7. F2: state name free; asserted: not active, no licence notice, setup pending until admin add succeeds.
8. ElevenLabs `simulate-conversation` dropped; text WebSocket + persona only.
9. MCP headers mirrored (`Authorization`, `X-Correlation-Id` = conversation id) in T2 and in the T3 copy.
10. Tracing off in T3: accepted.
11. Transfers blocked when detected and when stated; missing suffix configuration reported (R6; set in production on 11 Dec 2026).
12. `xpass` → WARN; non-zero only with `E2E_STRICT=1`.
13. T3 freshness window N = 7 days.

D1 (`OT_WA_REQUIRE_CONTACT_EMAIL`, both values) and D2 (automatic admin add; success, rejection, transient +
retry, answer lost, details down, never active before) are encoded (S-WA-02/03, S-RC-07/03/09/11/12/08,
S-WEB-01) and pass on `21f8df0` with `OT_RC_ADMIN_SETUP_ENABLED=true`.

---

## Appendix — Review log (design review)

| #   | Verdict  | What changed                                                                                                                                                                                                                                                                           |
| --- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | fixed    | Guard modes per service (simulators may use UDP on loopback; the ops wrapper may spawn); wildcard listen addresses allowed; the edge's upstream is `origin.sandbox.test` (inside the allow list); heartbeat only from PID 1 with an unref'd timer                                      |
| 2   | fixed    | Generated secrets split per service; the platform gets only its 17 credentials; drift computed on the platform files only, plus a runtime check of the container's environment                                                                                                         |
| 3   | fixed    | WhatsApp contact e-mail behind a flag: S-WA-02 (off, pass) and S-WA-03 (on, expected-fail); web refusal S-WEB-02 is expected-fail; the open question is closed                                                                                                                         |
| 4   | fixed    | S-NOTE-01 approves the drafted payment confirmation through the real board CLI so the log-only path is actually reached; it now fails for F1 as expected; licence notices are checked 1:1 against the sink                                                                             |
| 5   | fixed    | Split into S-PAY-02A (4xx definitive: attempts_left 2, new key) and S-PAY-02B (502 transient: charge_in_progress, attempts_left 3, same key)                                                                                                                                           |
| 6   | fixed    | Positive marker rule for every generated credential (Svix secret checked after decoding, ≥ 16 bytes); credential-named variables forbidden in committed files; the whole run executes in a scrubbed environment and refuses any credential name in the shell                           |
| 7   | partly   | Column name corrected (`quotes.valid_until`); recorded privileged mutation implemented and used for the activation SLA (S-RC-10 with the real CLI); quote and invoice SLA backdates are reserved but not needed by the current scenarios                                               |
| 8   | fixed    | Inbound invoicing, direct invoice e-mail, finance alert e-mail, release and limits tokens set; boot check of every endpoint flag; flag-parity file; release and limits endpoints covered (S-RC-05, S-ADMIN-01); currency label kept equal to the account currency (unverified, listed) |
| 9   | fixed    | Limits cache: S-PAY-08 first in each phase with a platform restart between phases; every assertion keyed by entity, never by time window; no scenario depends on the 12 h alert throttle                                                                                               |
| 10  | partly   | Name guard on agents and MCP entries, orphan pruning, cleanup on exit/signals, credits floor, dynamic variables passed, voice not covered (documented). A separate non-production ElevenLabs workspace remains the operator's choice                                                   |
| 11  | fixed    | Base URL support verified (no fallback DNS trick, the model host stays denied); tracing disabled in two ways; the MCP gate counts streamed bytes; no secret on the tunnel; the gateway refuses redirects                                                                               |
| 12  | fixed    | Attachment-metadata route, signed download without our key, DKIM/DMARC verdicts; invoice job asserted `validated` + `emailed_at`; P1 refuses a trailing slash and P2 strips it                                                                                                         |
| 13  | fixed    | S-WH-06A (same QR paid twice) and S-WH-06B (second order for the same domain): refund case, notice to the contact, no second reseller order, no second invoice job                                                                                                                     |
| 14  | fixed    | Admin-add / waiting-state assertions (S-RC-07/03/09/08), contact-e-mail routing for licence and delay notices (S-NOTE-02/03, S-RC-10), transfer hard refusal with no order row (S-XFER-01); invoice routing without an invoice e-mail left out (needs the inbound flow per recipient)  |
| 15  | fixed    | Log-scan strings replaced by the messages the platform actually logs; read of an existing charge added                                                                                                                                                                                 |
| 16  | fixed    | Late payment tested both ways (S-WH-02A/02B, expiry only by explicit event); proxy faults at quote and activation; slow in-progress provider case (S-PAY-04B); bad envelope uses `{unexpected:true}`, missing data and non-JSON with explicit statuses (502/200/400)                   |
| 17  | fixed    | Role split per the documented recommendation; per-scenario synthetic client addresses through the edge for per-IP limits; the edge preserves the Host header and streams bodies untouched                                                                                              |
| 18  | fixed    | `dns/promises` interception verified in T1; deny list extended (Google, Resend download hosts, Cloudflare, hosting platform, GitHub)                                                                                                                                                   |
| 19  | fixed    | Reseller simulator validates auth id, key, customer id and plan; the 407 case is an armed fault distinguished from unauthenticated traffic in the canary; auto-renew anomaly available as a fault                                                                                      |
| 20  | fixed    | Postgres pinned by digest in compose; T1 runs as its own fast job; Buildx + layer cache; scrubbed logs uploaded; log hygiene covers stdout + stderr of every service; the hygiene-test constraints are respected (no key material or forbidden names in the tree)                      |
| 21  | partly   | Lookup scenarios assert absence of buyer data; the sid↔order binding precondition is documented in S-STATUS-01. Rate limiting of invalid reference guesses is left for when the lookup tool exists                                                                                     |
| 22  | rejected | Static bridge addresses no longer exist: the host drops bridge traffic, so the sandbox uses one loopback-only namespace with fixed loopback addresses (§4.2)                                                                                                                           |

---

## Appendix — Review log (PR review)

Independent review of the pull request (15 items). Verdicts and what changed:

| #   | Verdict  | What changed                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | fixed    | Leaf keys are written 0644 inside a 0700 run PKI directory: containers running as uid 1000 read them on hosts where the operator is another uid (CI runners), and no other host user can reach them                                                                                                                                                                                                                                                                            |
| 2   | rejected | The precondition script was present in the working tree but not yet tracked when the snapshot was taken; it is not ignored, it compiles into the runner image through the `runner/**` include, and the dry run now checks that it exists                                                                                                                                                                                                                                       |
| 3   | fixed    | The host-side persona calls the llm-gateway through its unix socket in the run directory with TLS verified against the run CA for `llm-gateway.sandbox.test` (checked offline end to end in the dry run, including refusal of a foreign CA); a trycloudflare HTTP 429 is detected and reported with the fallbacks; `E2E_TUNNEL_URL` for a named tunnel; the optional `E2E_COMPOSE_EXTRA` overlay hook is documented with a host-networking example kept outside the repository |
| 4   | fixed    | No ledger invariant holds on an empty tool ledger; ordering invariants also require an issued QR; amounts, invoice question and admin e-mail are checked against the database rows of the run's own domain; the WhatsApp ledger query is limited to the driver's own run window; P-RETRY arms one QR failure first and clears it afterwards                                                                                                                                    |
| 5   | fixed    | URL authorities stop at `,` and `;`; a non-host authority is refused unless the variable is a `*_PATTERN`; an empty socket path is treated as TCP; connected UDP peers are checked in the simulator mode; T1 regression tests (they fail on the previous guard)                                                                                                                                                                                                                |
| 6   | fixed    | The log scan covers every file of the log directory (exactly what is copied and uploaded) and any e-mail address, runner logs included                                                                                                                                                                                                                                                                                                                                         |
| 7   | fixed    | The operator path is gone: any bind mount of a directory named `secrets`, the Docker socket or `e2e/.local` is refused; host-specific notes in the docs rewritten neutrally (no private commit reference, no host anecdote)                                                                                                                                                                                                                                                    |
| 8   | fixed    | Socket directories split per pair (`llm`: gateway + bridge; `mcp`: gate + tunnel); sockets made connectable for the tunnel's uid; `cloudflared` pinned by version and digest; the dry run checks both                                                                                                                                                                                                                                                                          |
| 9   | fixed    | The re-exec is marked by an internal argument instead of an inheritable variable; only variable names cross the scrub and the preflight refuses production credential names among them; the tier variable no longer disables the check; T3 refuses hosting-platform tokens before the scrub                                                                                                                                                                                    |
| 10  | fixed    | S-STATUS-01 needs a paid value for its own session and not for another; S-UTM-01 uses a quantity no other scenario charges; S-WH-06B records an up-front refusal as the expected outcome instead of throwing; S-RC-02 needs a settled order; a scenario without checkpoints fails; DNS log and reseller CONNECTs must not be empty; new S-SEED-01                                                                                                                              |
| 11  | fixed    | Compose lint requires the loopback-only namespace for every service and refuses `e2e/.local`; ElevenLabs deletes read the remote name back first and orphaned MCP entries are pruned (endpoint shapes still to confirm against the API reference before the first real run); the gateway refuses non-numeric token limits and caps the request body; the bridge loads the guard                                                                                                |
| 12  | fixed    | Attachment-metadata contract aligned with the simulator and exercised through the platform's inbound client in T1; payment status by reference; HTTP methods and the idempotency key enforced on charge sub-routes; template lookups need the access token and the configured WABA id                                                                                                                                                                                          |
| 13  | fixed    | Unit test for the template-status reader (real Graph host by default, override when set); `WHATSAPP_GRAPH_BASE_URL` documented in `.env.example`                                                                                                                                                                                                                                                                                                                               |
| 14  | fixed    | Workflow actions pinned to full commit SHAs; cache writes skipped on pull requests from forks; `DOCKER_HOST` / `DOCKER_CONFIG` forwarded to compose; generated E2E output ignored by eslint                                                                                                                                                                                                                                                                                    |
| 15  | fixed    | Stale doc link fixed; ops wrapper checks that `args` is an array; T3 cleanup idempotent and non-throwing; proxy-down scenarios assert zero reseller requests of any kind and drop an unreachable state                                                                                                                                                                                                                                                                         |
