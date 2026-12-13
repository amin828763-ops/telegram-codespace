#!/usr/bin/env bash
# =============================================================================
# deploy-worker.sh — deploy worker.js with the Cloudflare Versions API.
#
# Every value comes from the environment, so this script is safe to run from
# CI or from the installer. Secret values are written to a 0600 temp file and
# removed on exit; they are never printed.
#
# Required:
#   CF_ACCOUNT_ID CF_API_TOKEN WORKER_NAME DB_ID
#   ADMIN_CHAT_ID GITHUB_REPO GITHUB_OWNER CODESPACE_NAME WORKER_URL
#   TELEGRAM_BOT_TOKEN WEBHOOK_SECRET BRIDGE_SECRET AGENT_SECRET
# Optional:
#   GITHUB_PAT CF_API_KEY CF_API_EMAIL CF_API_TOKEN_FOR_WORKER BRIDGE_SECRET_PREV
#   TELEGRAM_DRY_RUN C2_WORKSPACE
#
# Usage:  bash scripts/deploy-worker.sh
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

require() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    echo "deploy-worker: $name is required" >&2
    exit 2
  fi
}
for v in CF_ACCOUNT_ID CF_API_TOKEN WORKER_NAME DB_ID ADMIN_CHAT_ID \
         GITHUB_REPO GITHUB_OWNER CODESPACE_NAME WORKER_URL \
         TELEGRAM_BOT_TOKEN WEBHOOK_SECRET BRIDGE_SECRET AGENT_SECRET; do
  require "$v"
done

META="$(mktemp /tmp/c2-meta.XXXXXX.json)"
trap 'rm -f "$META"' EXIT
chmod 600 "$META"

python3 - "$META" <<'PY'
import json, os, sys

out = sys.argv[1]
bindings = []

def plain(name, value):
    if value:
        bindings.append({"type": "plain_text", "name": name, "text": str(value)})

def secret(name, value):
    if value:
        bindings.append({"type": "secret_text", "name": name, "text": str(value)})

# --- non-secret configuration ------------------------------------------------
plain("ADMIN_CHAT_ID",    os.environ["ADMIN_CHAT_ID"])
plain("ALLOWED_CHAT_ID",  os.environ.get("ALLOWED_CHAT_ID") or os.environ["ADMIN_CHAT_ID"])
plain("GITHUB_REPO",      os.environ["GITHUB_REPO"])
plain("GITHUB_OWNER",     os.environ["GITHUB_OWNER"])
plain("CODESPACE_NAME",   os.environ["CODESPACE_NAME"])
plain("WORKER_NAME",      os.environ["WORKER_NAME"])
plain("WORKER_URL",       os.environ["WORKER_URL"].rstrip("/"))
plain("CF_ACCOUNT_ID",    os.environ["CF_ACCOUNT_ID"])
plain("TELEGRAM_DRY_RUN", os.environ.get("TELEGRAM_DRY_RUN") or "0")
plain("C2_WORKSPACE",     os.environ.get("C2_WORKSPACE"))
plain("TELEGRAM_API_ROOT", os.environ.get("TELEGRAM_API_ROOT"))

# --- D1 ----------------------------------------------------------------------
bindings.append({"type": "d1", "name": "DB", "id": os.environ["DB_ID"]})

# --- secrets -----------------------------------------------------------------
secret("TELEGRAM_BOT_TOKEN", os.environ["TELEGRAM_BOT_TOKEN"])
secret("WEBHOOK_SECRET",     os.environ["WEBHOOK_SECRET"])
secret("BRIDGE_SECRET",      os.environ["BRIDGE_SECRET"])
secret("AGENT_SECRET",       os.environ["AGENT_SECRET"])
secret("GITHUB_PAT",         os.environ.get("GITHUB_PAT"))
secret("BRIDGE_SECRET_PREV", os.environ.get("BRIDGE_SECRET_PREV"))

# Optional: only bind Cloudflare credentials if the operator explicitly supplies
# them. The core bridge does not need them; the account-switcher feature does.
secret("CF_API_KEY",   os.environ.get("CF_API_KEY"))
secret("CF_API_EMAIL", os.environ.get("CF_API_EMAIL"))
secret("CF_API_TOKEN", os.environ.get("CF_API_TOKEN_FOR_WORKER"))

json.dump({
    "main_module": "worker.js",
    "compatibility_date": "2024-01-01",
    "compatibility_flags": [],
    "bindings": bindings,
}, open(out, "w"), indent=2)
PY

api() {
  curl -sS -H "Authorization: Bearer ${CF_API_TOKEN}" "$@"
}

BASE="https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/workers/scripts/${WORKER_NAME}"

upload_version() {
  api -X POST \
    -F "metadata=@${META};type=application/json" \
    -F "worker.js=@worker.js;type=application/javascript+module" \
    "${BASE}/versions"
}

version_id() {
  python3 -c 'import sys,json; d=json.load(sys.stdin); print(((d.get("result") or {}).get("id") or ""))'
}

echo "==> uploading version for ${WORKER_NAME}…"
RESP="$(upload_version)"
VERSION="$(printf '%s' "$RESP" | version_id)"

if [ -z "$VERSION" ]; then
  # The Versions API needs the script to exist. A brand-new Worker is bootstrapped
  # with the legacy upload endpoint; the version upload then runs again.
  echo "==> no existing script; creating ${WORKER_NAME} with the legacy upload API…"
  CREATE="$(api -X PUT \
    -F "metadata=@${META};type=application/json" \
    -F "worker.js=@worker.js;type=application/javascript+module" \
    "${BASE}")"
  if ! printf '%s' "$CREATE" | python3 -c 'import sys,json; d=json.load(sys.stdin); sys.exit(0 if d.get("success") else 1)'; then
    echo "deploy-worker: upload failed" >&2
    printf '%s\n' "$RESP" | head -c 1200 >&2
    printf '\n' >&2
    printf '%s\n' "$CREATE" | head -c 1200 >&2
    echo >&2
    exit 3
  fi
  RESP="$(upload_version)"
  VERSION="$(printf '%s' "$RESP" | version_id)"
  [ -n "$VERSION" ] || echo "    warning: version promotion unavailable after bootstrap" >&2
fi

if [ -n "$VERSION" ]; then
  echo "    version ${VERSION}"

  echo "==> promoting version to 100%…"
  DEPLOY="$(api -X POST -H 'content-type: application/json' \
    "${BASE}/deployments" \
    -d "{\"strategy\":\"percentage\",\"versions\":[{\"version_id\":\"${VERSION}\",\"percentage\":100}]}")"
  printf '%s' "$DEPLOY" | python3 -c 'import sys,json; d=json.load(sys.stdin); sys.exit(0 if d.get("success") else 1)' \
    || { echo "deploy-worker: deployment rejected" >&2; printf '%s\n' "$DEPLOY" | head -c 1200 >&2; exit 4; }

  echo "==> re-asserting the 5-minute cron…"
  api -X PUT -H 'content-type: application/json' "${BASE}/schedules" \
    -d '[{"cron":"*/5 * * * *"}]' \
    | python3 -c 'import sys,json; d=json.load(sys.stdin); print("    cron_ok:", bool(d.get("success")))'

  echo "==> verifying live version…"
  LIVE=""
  for _ in 1 2 3 4 5 6 7 8; do
    LIVE="$(api "${BASE}/deployments" | python3 -c 'import sys,json; d=json.load(sys.stdin); r=(((d.get("result") or {}).get("deployments") or [{}])[0].get("versions") or [{}])[0]; print(r.get("version_id") or "")')"
    [ "$LIVE" = "$VERSION" ] && break
    sleep 2
  done
  if [ "$LIVE" != "$VERSION" ]; then
    echo "deploy-worker: live deployment is '${LIVE}', expected '${VERSION}'" >&2
    exit 5
  fi
  echo
  echo "deployed ${WORKER_NAME} @ ${WORKER_URL} (version ${VERSION})"
else
  echo "==> re-asserting the 5-minute cron…"
  api -X PUT -H 'content-type: application/json' "${BASE}/schedules" \
    -d '[{"cron":"*/5 * * * *"}]' \
    | python3 -c 'import sys,json; d=json.load(sys.stdin); print("    cron_ok:", bool(d.get("success")))'
  echo
  echo "deployed ${WORKER_NAME} @ ${WORKER_URL} (legacy bootstrap; re-run to promote a version)"
fi
