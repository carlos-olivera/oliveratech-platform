#!/bin/sh
# One-shot seed in the PLATFORM image (same environment as the service, plus the board credential and the
# MCP agent tokens): registers the agents by reference (tokens never printed), loads the fictitious price
# table and publishes the example policies (refunds, quote-validity, workspace-terms).
set -eu
for var in $(env | sed -n 's/^\(OT_MCP_TOKEN_[A-Z0-9_]*\)=.*/\1/p' | sort); do
  suffix=${var#OT_MCP_TOKEN_}
  case "$suffix" in
    WEB_*) role=web_attention ;;
    FINANCE_SUPERVISOR) role=finance_supervisor ;;
    *) role=$(echo "$suffix" | tr 'A-Z' 'a-z') ;;
  esac
  name=e2e-$(echo "$suffix" | tr 'A-Z_' 'a-z-')
  node dist/cli/board.js create-agent "$name" "$role" --token-env "$var" > /dev/null
done
node dist/cli/board.js load-prices /e2e/seed/prices.e2e.json > /dev/null
node dist/cli/kb-sync.js --dir /e2e/kb --source private > /dev/null
echo "seed ok"
