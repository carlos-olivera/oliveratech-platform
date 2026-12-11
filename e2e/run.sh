#!/usr/bin/env bash
# E2E production-like sandbox — entry point of `pnpm e2e` (T1 + T2) and `pnpm e2e:conversation` (T3).
#   bash e2e/run.sh stack          build, preflight, bring the sandbox up, run T2 (both flag phases), report, down
#   bash e2e/run.sh conversation   T3 drivers (see docs/testing/e2e-runbook.md); --dry-run works without keys
#   bash e2e/run.sh down           remove the sandbox (containers, network, volumes)
# Environment: E2E_SKIP_BUILD=1 (reuse images), E2E_KEEP=1 (leave the stack up), E2E_STRICT=1 (an unexpected
# pass of an expected-fail scenario fails the run), E2E_SCENARIOS=<comma list of ids or prefixes>,
# E2E_DB_SSL=true (variant: DATABASE_SSL=true against the image's own certificate), E2E_RUN_DIR (default
# ${TMPDIR:-/tmp}/ot-e2e/<run-id>; it holds the PKI and the generated secrets and is never inside the repo).
set -euo pipefail

# Layer C: the whole run (builds included) happens in a scrubbed environment, so a credential exported in the
# operator's shell can never reach a build, a container or a log. Only E2E_* settings and tool paths survive.
# The re-exec is marked by an internal first argument (an inherited variable could otherwise skip the scrub).
# Only the NAMES of the shell's variables are passed on (E2E_HOST_ENV_NAMES): preflight refuses a T2 run when
# one of them is a production credential name. T3 refuses hosting-platform credentials right here.
if [[ "${1:-}" != "--scrubbed" ]]; then
  host_names=$(compgen -e | paste -sd, -)
  keep=(PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" TERM="${TERM:-dumb}" E2E_HOST_ENV_NAMES="$host_names")
  for v in $(compgen -e); do
    case "$v" in
      E2E_HOST_ENV_NAMES) ;;
      E2E_* | CI | GITHUB_ACTIONS | RUNNER_TEMP | DOCKER_HOST | DOCKER_CONFIG | COREPACK_HOME | PNPM_HOME | XDG_CACHE_HOME) keep+=("$v=${!v}") ;;
      # T3 only: the operator's ElevenLabs key stays in this process; the model key goes to the llm-gateway only.
      ELEVENLABS_API_KEY | ELEVENLABS_LIVE_AGENT_ID | OT_OPENAI_API_KEY) [[ "${1:-}" == "conversation" ]] && keep+=("$v=${!v}") ;;
    esac
  done
  if [[ "${1:-}" == "conversation" ]]; then
    for v in RAILWAY_TOKEN RAILWAY_API_TOKEN; do
      [[ -z "${!v:-}" ]] || { echo "refusing to run T3 with $v in the shell" >&2; exit 2; }
    done
  fi
  exec env -i "${keep[@]}" bash "${BASH_SOURCE[0]}" --scrubbed "$@"
fi
shift

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
MODE="${1:-stack}"
shift || true

if [[ "$MODE" == "conversation" ]]; then
  exec "$ROOT/node_modules/.bin/tsx" "$ROOT/e2e/conversation/main.ts" "$@"
fi

RUN_ID="${E2E_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$RANDOM}"
export E2E_RUN_DIR="${E2E_RUN_DIR:-${TMPDIR:-/tmp}/ot-e2e/$RUN_ID}"
TSX="$ROOT/node_modules/.bin/tsx"
PRE="$ROOT/e2e/scripts/preflight.ts"
# Compose runs with only what it needs (plus a non-default Docker endpoint, e.g. rootless Docker or Colima).
DC_ENV=("PATH=$PATH" "HOME=$HOME" "E2E_RUN_DIR=$E2E_RUN_DIR")
[[ -z "${DOCKER_HOST:-}" ]] || DC_ENV+=("DOCKER_HOST=$DOCKER_HOST")
[[ -z "${DOCKER_CONFIG:-}" ]] || DC_ENV+=("DOCKER_CONFIG=$DOCKER_CONFIG")
DC=(env -i "${DC_ENV[@]}" docker compose -f "$ROOT/e2e/compose.yaml" -p ot-e2e)
OUT="$E2E_RUN_DIR/out"
REPORT_DIR="$ROOT/e2e/out/$RUN_ID"
T0=$(date +%s)
declare -A DUR

log() { printf '[e2e %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
step_start() { STEP_T=$(date +%s); log "$1"; }
step_end() { DUR[$1]=$(($(date +%s) - STEP_T)); }

if [[ "$MODE" == "down" ]]; then
  E2E_RUN_DIR="${E2E_RUN_DIR:-/tmp/ot-e2e/down}"
  mkdir -p "$E2E_RUN_DIR/env" "$E2E_RUN_DIR/secrets"
  "${DC[@]}" --profile setup --profile runner down -v --remove-orphans
  exit 0
fi
[[ "$MODE" == "stack" ]] || { echo "usage: run.sh stack|conversation|down" >&2; exit 2; }

mkdir -p "$OUT"/{guard,logs,isolation,sims,edge,runner} "$E2E_RUN_DIR/env" "$REPORT_DIR"
chmod 0777 "$OUT" "$OUT"/* 2>/dev/null || true

# ---------------------------------------------------------------- T1 (no Docker)
step_start "T1 contract tests"
T1_STATUS=0
pnpm -s e2e:contract > "$OUT/t1.log" 2>&1 || T1_STATUS=$?
step_end t1
log "T1 exit $T1_STATUS"

# ---------------------------------------------------------------- images (network allowed at build time only)
if [[ "${E2E_SKIP_BUILD:-0}" != "1" ]]; then
  step_start "build platform image (repo Dockerfile, unchanged)"
  docker build -q -t ot-e2e/platform:dev "$ROOT" > /dev/null
  step_end build_platform
  step_start "build tools image (simulators, runner)"
  docker build -q -f "$ROOT/e2e/Dockerfile" -t ot-e2e/tools:dev "$ROOT" > /dev/null
  step_end build_tools
fi

# ---------------------------------------------------------------- PKI, secrets, preflight (layer C)
step_start "PKI and per-run secrets"
bash "$ROOT/e2e/pki/make-ca.sh" "$E2E_RUN_DIR/pki" "$RUN_ID"
"$TSX" "$PRE" gen "$E2E_RUN_DIR" > "$OUT/isolation/secrets-gen.json"
: > "$E2E_RUN_DIR/env/phase.env"
: > "$E2E_RUN_DIR/env/runner.env"
if [[ "${E2E_DB_SSL:-false}" == "true" ]]; then
  # Variant: DATABASE_SSL=true (verified certificate). The sandbox-only phase file carries the override.
  echo "DATABASE_SSL=true" > "$E2E_RUN_DIR/env/phase.env"
fi
"$TSX" "$PRE" check "$E2E_RUN_DIR" > "$OUT/isolation/preflight.json"
"${DC[@]}" --profile setup --profile runner config --format json > "$E2E_RUN_DIR/compose.json"
"$TSX" "$PRE" compose-lint "$E2E_RUN_DIR/compose.json" "$E2E_RUN_DIR" "$ROOT" > "$OUT/isolation/compose-lint.json"
step_end preflight

cleanup() {
  if [[ "${E2E_KEEP:-0}" != "1" ]]; then
    "${DC[@]}" --profile setup --profile runner down -v --remove-orphans > /dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

source_secret() { sed -n "s/^$1=//p" "$E2E_RUN_DIR/secrets/$2.secrets.env"; }

# ---------------------------------------------------------------- stack
step_start "stack: postgres, simulators, edge"
"${DC[@]}" --profile setup --profile runner down -v --remove-orphans > /dev/null 2>&1 || true
"${DC[@]}" up -d --wait postgres sims edge > "$OUT/logs/compose-up.log" 2>&1

if [[ "${E2E_DB_SSL:-false}" == "true" ]]; then
  # The image issues its own CA and server certificate; trust its root in addition to the sandbox CA.
  "${DC[@]}" exec -T postgres sh -c 'cat /var/lib/postgresql/data/certs/root.crt' > "$E2E_RUN_DIR/pki/pg-root.crt"
  cat "$E2E_RUN_DIR/pki/ca.crt" "$E2E_RUN_DIR/pki/pg-root.crt" > "$E2E_RUN_DIR/pki/ca-bundle.crt"
fi

# Documented role split (docs/deployment.md "Suggested roles"): oat_migrator runs migrations, oat_app runs
# the service and the CLIs, e2e_reader is the runner's read-only role. Extension created once as admin.
"${DC[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -q -U postgres -d railway > /dev/null <<SQL
CREATE EXTENSION IF NOT EXISTS vector;
CREATE ROLE oat_migrator LOGIN PASSWORD '$(source_secret E2E_DB_MIGRATOR_PASS db)';
CREATE ROLE oat_app LOGIN PASSWORD '$(source_secret E2E_DB_APP_PASS db)';
CREATE ROLE e2e_reader LOGIN PASSWORD '$(source_secret E2E_DB_READER_PASS db)';
GRANT CREATE, USAGE ON SCHEMA public TO oat_migrator;
GRANT USAGE ON SCHEMA public TO oat_app, e2e_reader;
SQL
step_end stack_base

step_start "migrate (preDeployCommand) twice"
MIG1=0; MIG2=0
"${DC[@]}" run --rm --no-deps migrate > "$OUT/logs/migrate-1.log" 2>&1 || MIG1=$?
"${DC[@]}" run --rm --no-deps migrate > "$OUT/logs/migrate-2.log" 2>&1 || MIG2=$?
echo "{\"first\":$MIG1,\"second\":$MIG2}" > "$OUT/isolation/migrate.json"
"${DC[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -q -U postgres -d railway > /dev/null <<'SQL'
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO oat_app;
REVOKE UPDATE, DELETE, TRUNCATE ON ledger_entries FROM oat_app;
REVOKE ALL ON schema_migrations FROM oat_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO oat_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO e2e_reader;
SQL
step_end migrate
[[ $MIG1 -eq 0 ]] || { log "migrate failed (see $OUT/logs/migrate-1.log)"; }

step_start "seed (agents by reference, prices, policies)"
SEED=0
"${DC[@]}" run --rm --no-deps seed > "$OUT/logs/seed.log" 2>&1 || SEED=$?
step_end seed
[[ $SEED -eq 0 ]] || { log "seed failed (see $OUT/logs/seed.log)"; }

wait_platform() {
  for _ in $(seq 1 90); do
    if "${DC[@]}" exec -T platform node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" > /dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

start_platform() {
  "${DC[@]}" up -d --force-recreate --no-deps platform ops >> "$OUT/logs/compose-up.log" 2>&1
  wait_platform || { log "platform did not become healthy"; "${DC[@]}" logs platform > "$OUT/logs/platform-boot-failure.log" 2>&1; return 1; }
  for _ in $(seq 1 30); do
    "${DC[@]}" exec -T ops node -e "require('net').connect(8090,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))" > /dev/null 2>&1 && return 0
    sleep 1
  done
}

step_start "platform + ops"
start_platform
step_end platform_boot

# ---------------------------------------------------------------- isolation self-checks (layers A, B)
step_start "isolation self-checks"
# Layer A, independent of the guard (NODE_OPTIONS emptied for this probe only): no default route, and a TCP
# connect to a documentation address (RFC 5737) fails in the kernel (no packet leaves).
"${DC[@]}" exec -T -e NODE_OPTIONS= platform node -e "
const fs=require('fs');const net=require('net');
const routes=fs.readFileSync('/proc/net/route','utf8').trim().split('\n').slice(1).map(l=>l.split(/\s+/));
const hasDefault=routes.some(r=>r[1]==='00000000');
const t0=Date.now();const s=net.connect(443,'192.0.2.1');
const done=(r)=>{console.log(JSON.stringify({hasDefaultRoute:hasDefault,connect:r,ms:Date.now()-t0}));process.exit(0)};
s.on('connect',()=>done('connected'));s.on('error',e=>done(e.code));setTimeout(()=>done('timeout'),3000);
" > "$OUT/isolation/layer-a.json" 2>&1 || true
# Layer B probe: the guard must refuse a fetch to the real payment gateway host before any DNS query.
"${DC[@]}" exec -T -e OT_E2E_PROBE=1 platform node -e "fetch('https://api.pay.kaialatam.com/v1/limits').then(()=>console.log('REACHED')).catch(e=>console.log('refused',e.cause&&e.cause.code))" > "$OUT/isolation/layer-b-probe.txt" 2>&1 || true
# Runtime environment of the platform container: production names + sandbox-only additions, nothing else.
CID=$("${DC[@]}" ps -q platform)
docker inspect "$CID" > "$E2E_RUN_DIR/platform-inspect.json"
docker image inspect ot-e2e/platform:dev > "$E2E_RUN_DIR/platform-image.json"
"$TSX" "$PRE" runtime-env "$E2E_RUN_DIR/platform-inspect.json" "$E2E_RUN_DIR/platform-image.json" > "$OUT/isolation/runtime-env.json" || true
step_end isolation

# ---------------------------------------------------------------- T2 runner, phase 1 (production flags)
write_runner_env() {
  cat > "$E2E_RUN_DIR/env/runner.env" <<ENV
E2E_RUN_ID=$RUN_ID
E2E_PHASE=$1
E2E_SCENARIOS=${E2E_SCENARIOS:-}
ENV
}
step_start "T2 runner: phase default"
write_runner_env default
R1=0
"${DC[@]}" run --rm --no-deps runner > "$OUT/logs/runner-default.log" 2>&1 || R1=$?
step_end runner_default

# ---------------------------------------------------------------- phase 2: variant (non-production values)
# D1 with the flag OFF (production leaves OT_WA_REQUIRE_CONTACT_EMAIL unset = true, covered by phase default)
# and the existing-tenant detection ON (the suffix of the DNS simulator's suite MX), so that the transfer
# block of main (transfer_not_available) is exercised; production leaves the suffix list empty (finding F5).
step_start "T2 runner: phase variant (WhatsApp contact e-mail optional, transfer detection on)"
{
  cat "$E2E_RUN_DIR/env/phase.env"
  echo "OT_WA_REQUIRE_CONTACT_EMAIL=false"
  echo "WORKSPACE_EXISTING_TENANT_MX_SUFFIXES=aspmx.l.google.com"
} > "$E2E_RUN_DIR/env/phase.env.new"
mv "$E2E_RUN_DIR/env/phase.env.new" "$E2E_RUN_DIR/env/phase.env"
"${DC[@]}" logs --no-color platform > "$OUT/logs/platform-phase-default.log" 2>&1 || true
start_platform
write_runner_env variant
R2=0
"${DC[@]}" run --rm --no-deps runner > "$OUT/logs/runner-variant.log" 2>&1 || R2=$?
step_end runner_variant

# ---------------------------------------------------------------- S-BOOT-01 negative variants (one-shot)
step_start "boot variants (one required variable removed)"
: > "$OUT/isolation/boot-variants.jsonl"
for var in OT_RC_MAX_DAY_USD WHATSAPP_ACCESS_TOKEN KAIA_PAY_WEBHOOK_SECRET; do
  set +e
  outp=$(timeout 60 "${DC[@]}" run --rm --no-deps -T --entrypoint /bin/sh platform -c "unset $var; exec node dist/main.js" 2>&1)
  code=$?
  set -e
  value=$(sed -n "s/^$var=//p" "$E2E_RUN_DIR/secrets/platform.secrets.env" "$ROOT/e2e/config/platform.sandbox.env" | head -1)
  named=false; leaked=false
  grep -q "$var" <<<"$outp" && named=true
  [[ -n "$value" ]] && grep -qF -- "$value" <<<"$outp" && leaked=true
  echo "{\"var\":\"$var\",\"exit\":$code,\"named\":$named,\"valueLeaked\":$leaked}" >> "$OUT/isolation/boot-variants.jsonl"
done
step_end boot_variants

# ---------------------------------------------------------------- collect
step_start "collect logs and finish the report"
for svc in platform ops sims edge postgres; do
  "${DC[@]}" logs --no-color "$svc" > "$OUT/logs/$svc.log" 2>&1 || true
done
docker image inspect ot-e2e/platform:dev ot-e2e/tools:dev --format '{{.Id}}' > "$OUT/isolation/image-ids.txt" 2>/dev/null || true
docker image inspect ghcr.io/railwayapp-templates/postgres-ssl:18 --format '{{index .RepoDigests 0}}' >> "$OUT/isolation/image-ids.txt" 2>/dev/null || true
step_end collect
DUR[total_before_report]=$(($(date +%s) - T0))
{
  echo "{"
  first=1
  for k in "${!DUR[@]}"; do
    [[ $first -eq 1 ]] || echo ","
    first=0
    printf '"%s":%s' "$k" "${DUR[$k]}"
  done
  echo "}"
} > "$OUT/isolation/durations.json"

FINAL=0
E2E_T1_STATUS=$T1_STATUS E2E_MIGRATE_STATUS=$MIG1 E2E_SEED_STATUS=$SEED \
  "$TSX" "$ROOT/e2e/scripts/finalize.ts" "$E2E_RUN_DIR" "$REPORT_DIR" "$RUN_ID" || FINAL=$?
rm -rf "$ROOT/e2e/out/latest"
cp -r "$REPORT_DIR" "$ROOT/e2e/out/latest"
log "report: $REPORT_DIR/report.md (exit $FINAL; runner phases $R1/$R2)"
exit $FINAL
