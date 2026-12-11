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
credential exported in your shell never reaches a build or a container. It still refuses to start if one of
the production credential names is set in the shell.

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
Check the ElevenLabs endpoint paths against the current API reference before the first real run.
Caps: llm-gateway USD cap (`E2E_LLM_USD_CAP`, default 2), orchestrator budgets, ElevenLabs credit floor
(`E2E_EL_MIN_CREDITS`). Tracing is off in the worker. The text driver does not exercise voice recognition.

## When the sandbox itself breaks

- `out/logs/compose-up.log`, `out/logs/<service>.log`, `out/isolation/*.json` in the run directory.
- A guard refusal (`out/guard/egress-violations.jsonl`) means some code tried to reach a non-sandbox host:
  treat it as a finding, never widen the allow list.
- This host drops container-to-container bridge traffic; the sandbox therefore uses one loopback-only
  network namespace for all services (design §4).
