#!/usr/bin/env bash
# Verify a DeepSeek userToken and (optionally) run one live humanized browser turn
# against the running TEST environment (port 11556). Never touches data/store.json.
#
#   bash scripts/diagnostics/verify-deepseek-token.sh <userToken>
#
# Requirements: the test gateway is running (`npm run start:test` with
# WMADAPTER_BROWSER_EXECUTABLE=/usr/bin/google-chrome for the live turn).
set -euo pipefail

TOKEN_VALUE="${1:?usage: verify-deepseek-token.sh <userToken>}"
API="${WMADAPTER_URL:-http://127.0.0.1:11556}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ADMIN="${WMADAPTER_ADMIN_TOKEN:-}"

if [[ -z "$ADMIN" ]]; then
  status="$(curl -s "$API/api/auth/status")"
  echo "Auth status: $status"
  echo "Set WMADAPTER_ADMIN_TOKEN (from 'wmadapter login' or the dashboard) to import the token." >&2
  exit 0
fi

echo "1) Validate token against DeepSeek's account service"
printf '%s' "$TOKEN_VALUE" | WMADAPTER_URL="$API" WMADAPTER_ADMIN_TOKEN="$ADMIN" \
  node "$ROOT/bin/wmadapter.mjs" validate deepseek_web --stdin

echo "2) Validate the token actually saved in the test store"
printf '{"sessionToken":"","checkOnly":true}' > /tmp/wm-validate-saved.json
WMADAPTER_URL="$API" WMADAPTER_ADMIN_TOKEN="$ADMIN" \
  node "$ROOT/bin/wmadapter.mjs" request POST /admin/providers/deepseek_web/storage-state /tmp/wm-validate-saved.json

echo "3) Save the token to the test store (encrypted)"
printf '%s' "$TOKEN_VALUE" | WMADAPTER_URL="$API" WMADAPTER_ADMIN_TOKEN="$ADMIN" \
  node "$ROOT/bin/wmadapter.mjs" save-session deepseek_web --stdin

echo "4) One live browser turn through the gateway chat test"
WMADAPTER_URL="$API" WMADAPTER_ADMIN_TOKEN="$ADMIN" \
  node "$ROOT/bin/wmadapter.mjs" test-chat deepseek_web

echo "5) One OpenAI-style request through /v1"
curl -s -X POST "$API/v1/chat/completions" \
  -H 'Content-Type: application/json' \
  ${WMADAPTER_API_KEY:+-H "Authorization: Bearer $WMADAPTER_API_KEY"} \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"Reply with OK"}],"stream":false}'
echo