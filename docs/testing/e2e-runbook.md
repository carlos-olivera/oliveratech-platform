# E2E sandbox — runbook

[English](e2e-runbook.md) · [Español](e2e-runbook.es.md)

Design and rationale: [e2e-sandbox.md](e2e-sandbox.md). This page is the operator checklist.

## Run T1 + T2 (no secrets, ~3 min after the image builds)

```bash
pnpm e2e                    # builds the platform image (repo Dockerfile) and the tools image, runs everything, tears down
pnpm e2e:contract           # T1 only (vitest, no Docker, ~2 s)
```

Useful settings: `E2E_SKIP_BUILD=1` (reuse images), `E2E_KEEP=1` (leave the sandbox up; `bash e2e/run.sh down`
removes it), `E2E_SCENARIOS=S-PAY,S-RC-05` (id prefixes), `E2E_STRICT=1` (an unexpected pass fails the run),
`E2E_DB_SSL=true` (variant with `DATABASE_SSL=true` and the Postgres image's own certificate).

The run re-executes itself in a scrubbed environment (only `E2E_*` settings and tool paths survive), so a
credential exported in your shell never reaches a build or a container. Only the variable names cross the
scrub, and the preflight refuses the run if one of them is a production credential name (or a model,
ElevenLabs or hosting-platform key): unset it, or start the run with `env -i PATH="$PATH" HOME="$HOME" pnpm e2e`.
T3 refuses `RAILWAY_TOKEN` / `RAILWAY_API_TOKEN` in the shell. A non-default Docker endpoint (`DOCKER_HOST`,
`DOCKER_CONFIG`) is passed through to compose.

Two runner phases, the platform restarted in between: `default` (production values, including
`OT_RC_ADMIN_SETUP_ENABLED=true` and `WORKSPACE_EXISTING_TENANT_MX_SUFFIXES=google.com,googlemail.com`, both
production variables since 11 Dec 2026) and `variant` (`OT_WA_REQUIRE_CONTACT_EMAIL=false`).
Admin-setup retries are made due by a recorded DB mutation and then the real `rc-workspace-setup` CLI runs in
the platform image (listed under `mutations` in `report.json`). Expected on `feat/payment-feedback-resume-v2` with the production variables of 11 Dec 2026: 66 pass, 3 expected-fail
(S-WH-06B F6 residual, S-UTM-01 F7, S-PAY-04B R5); S-XFER-01 (F5) and S-STATUS-01 (B6, public payment status)
pass.

Output: `e2e/out/<run-id>/report.md` and `report.json` (gitignored; also `e2e/out/latest/`). Exit code
non-zero on any `fail`, a missing phase, or (with `E2E_STRICT=1`) an `xpass`.

| Result  | Meaning                                                                                     |
| ------- | ------------------------------------------------------------------------------------------- |
| `pass`  | expected behaviour holds                                                                    |
| `xfail` | expected-fail: a known bug or pending owner decision still present (reason in the report)   |
| `xpass` | an expected-fail checkpoint now holds — remove its known-bug mark in `e2e/runner/scenarios` |
| `fail`  | regression or harness problem — read the scenario's checkpoints in `report.json`            |

## Operator overlay (optional, never committed)

`e2e/.local/overlay.env` may set the real non-secret policy figures (caps, quote validity, rate limit,
reseller margins/thresholds, FX fallback). Only those names pass; anything else is dropped and listed in
`out/isolation/secrets-gen.json`.

## T3 — conversations (manual / nightly, costs money)

```bash
pnpm e2e:conversation --dry-run          # offline checks, no keys (also part of the review)
E2E_KEEP=1 pnpm e2e                      # 1. a sandbox to talk to
# 2. in YOUR shell only: ELEVENLABS_API_KEY, ELEVENLABS_LIVE_AGENT_ID, OT_OPENAI_API_KEY
E2E_RUN_DIR=<run dir printed by step 1> pnpm e2e:conversation --personas P-HAPPY,P-XFER --runs 3
bash e2e/run.sh down
```

What it does: reads the live web agent (read-only), creates `ot-e2e-…` copies (agent + MCP server entry;
anything else is refused), exposes only `POST /mcp` of the sandbox through a quick tunnel and the MCP gate,
drives text-only conversations (scripted turns, then an LLM persona through the llm-gateway), evaluates
invariants on the tool ledger, and deletes the copies (also on Ctrl-C; orphans of earlier runs are pruned).
On WhatsApp the agent offers the web handoff link first: P-WA declines it and buys on WhatsApp, P-WA-LINK
accepts it (no QR on WhatsApp); both require the link to have reached the customer (`web_link_offered_and_delivered`).
The «ya pagué» personas first create a paid order over MCP inside the sandbox
(`e2e/runner/precondition.ts`). After `E2E_KEEP=1 pnpm e2e` the sandbox runs with the `variant` values
(WhatsApp contact e-mail optional; transfer detection is on in both phases, as in production). Check the ElevenLabs endpoint paths against the current API reference before the first real run.
Caps: llm-gateway USD cap (`E2E_LLM_USD_CAP`, default 2), orchestrator budgets, ElevenLabs credit floor
(`E2E_EL_MIN_CREDITS`). Tracing is off in the worker. The text driver does not exercise voice recognition.
The web persona's LLM calls go from the host through the llm-gateway's unix socket in the run directory
(`sockets/llm/llm.sock`, TLS checked against the run CA); nothing on the host dials a sandbox-only address.

### Hosts whose Docker bridges have no route out

On some hosts only `network_mode: host` containers reach the internet. `E2E_COMPOSE_EXTRA=<file>` adds one more
compose file to every T3 compose call; keep that file outside the repository (it is host-specific). Example
that moves the two internet-facing T3 services to host networking (the sandbox namespace is unchanged; both
services keep talking to the sandbox through their unix sockets only):

```yaml
# e.g. ~/ot-e2e/compose.hostnet.yaml — never committed
services:
  llm-gateway:
    networks: !reset []
    network_mode: host
  tunnel:
    networks: !reset []
    network_mode: host
```

```bash
E2E_COMPOSE_EXTRA=$HOME/ot-e2e/compose.hostnet.yaml E2E_RUN_DIR=<run dir> pnpm e2e:conversation --personas P-HAPPY --runs 1
```

### When the quick tunnel is refused

The account-less trycloudflare quick tunnel is rate limited; the driver stops with
`quick tunnel refused: trycloudflare.com rate limit (HTTP 429)` instead of waiting. Options:

1. wait and retry later;
2. a **named Cloudflare tunnel** (free, but an owner-approved Cloudflare account action is needed to create it):
   route its public hostname to the MCP gate socket, run it from your `E2E_COMPOSE_EXTRA` file (tunnel service
   command `tunnel --no-autoupdate run`, environment `TUNNEL_TOKEN: ${E2E_CF_TUNNEL_TOKEN}`; that variable
   survives the scrub and is passed to compose only when set), and set
   `E2E_TUNNEL_URL=https://<that hostname>` so the driver uses it instead of reading the quick-tunnel log;
3. run T3 from a regular Docker host or a CI runner whose bridges reach the internet.

## When the sandbox itself breaks

- `out/logs/compose-up.log`, `out/logs/<service>.log`, `out/isolation/*.json` in the run directory.
- A guard refusal (`out/guard/egress-violations.jsonl`) means some code tried to reach a non-sandbox host:
  treat it as a finding, never widen the allow list.
- Some Docker hosts drop container-to-container bridge traffic; the sandbox therefore uses one loopback-only
  network namespace for all services (design §4), which works the same on every host.
