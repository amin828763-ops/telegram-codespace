#!/usr/bin/env bash
# =============================================================================
# install.sh — one-command setup for Telegram Codespace
#
# Creates a D1 database, deploys the Worker, registers the Telegram webhook,
# writes local bridge state, stores Codespaces repository secrets when possible,
# and starts the daemon. Re-runnable: values are reused from .env.
#
# Non-interactive use: export the variables below and run with stdin closed.
#   CF_API_TOKEN TELEGRAM_BOT_TOKEN [TELEGRAM_CHAT_ID] [GITHUB_PAT]
#   [GITHUB_REPO] [CODESPACE_NAME] [WORKER_NAME] [D1_DATABASE_NAME] [WORKER_URL]
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
ENV_FILE="$ROOT/.env"

say()  { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v python3 >/dev/null 2>&1 || die "python3 is required"
command -v curl    >/dev/null 2>&1 || die "curl is required"
command -v git     >/dev/null 2>&1 || warn "git not found; set GITHUB_REPO manually"

if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  set -a; . "$ENV_FILE"; set +a
fi

ask_required() { # VAR label [secret]
  local var="$1" label="$2" mode="${3:-}" cur="${!1:-}" val=""
  [ -n "$cur" ] && return 0
  if [ "$mode" = secret ]; then
    printf '  %s: ' "$label"; IFS= read -rs val || true; printf '\n'
  else
    printf '  %s: ' "$label"; IFS= read -r val || true
  fi
  [ -n "$val" ] || die "$var is required"
  printf -v "$var" '%s' "$val"
}

ask_optional() { # VAR label [default] [secret]
  local var="$1" label="$2" def="${3:-}" mode="${4:-}" cur="${!1:-}" val=""
  [ -n "$cur" ] && return 0
  if [ "$mode" = secret ]; then
    printf '  %s%s: ' "$label" "${def:+ [$def]}"; IFS= read -rs val || true; printf '\n'
  else
    printf '  %s%s: ' "$label" "${def:+ [$def]}"; IFS= read -r val || true
  fi
  [ -z "$val" ] && val="$def"
  printf -v "$var" '%s' "$val"
}

gen_secret() { python3 -c 'import secrets; print(secrets.token_hex(32))'; }

cf() { curl -sS -H "Authorization: Bearer ${CF_API_TOKEN}" -H 'content-type: application/json' "$@"; }

jget() { # dot path; numeric segments index lists
  python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    print(""); raise SystemExit(0)
for key in [k for k in sys.argv[1].strip(".").split(".") if k]:
    if isinstance(d, dict): d = d.get(key)
    elif isinstance(d, list) and key.isdigit(): d = d[int(key)] if int(key) < len(d) else None
    else: d = None
    if d is None: break
print("" if d is None else (json.dumps(d) if isinstance(d, (dict, list)) else d))' "$1"
}

ok_json() { printf '%s' "$1" | jget .success | grep -qx 'True'; }

# ---------------------------------------------------------------------------
# Cloudflare
# ---------------------------------------------------------------------------
say "Cloudflare"
ask_required CF_API_TOKEN "API token (Workers Scripts:Edit, D1:Edit, Account Settings:Read)" secret

CF="https://api.cloudflare.com/client/v4"
ACCOUNTS_JSON="$(cf "$CF/accounts")"
ok_json "$ACCOUNTS_JSON" || die "Cloudflare rejected the token: $(printf '%s' "$ACCOUNTS_JSON" | jget .errors.0.message)"
ACCOUNT_COUNT="$(printf '%s' "$ACCOUNTS_JSON" | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("result") or []))')"
[ "$ACCOUNT_COUNT" -gt 0 ] || die "the token cannot see any Cloudflare account"

if [ -z "${CF_ACCOUNT_ID:-}" ]; then
  if [ "$ACCOUNT_COUNT" -eq 1 ]; then
    CF_ACCOUNT_ID="$(printf '%s' "$ACCOUNTS_JSON" | jget .result.0.id)"
  else
    printf '%s' "$ACCOUNTS_JSON" | python3 -c 'import json,sys
for i,a in enumerate(json.load(sys.stdin).get("result") or [],1):
    print(f"  {i}) {a.get(\"name\")}  {a.get(\"id\")}")'
    ask_required CF_ACCOUNT_ID "Account id (or number)"
    case "$CF_ACCOUNT_ID" in
      *[!0-9]*) ;;
      *) CF_ACCOUNT_ID="$(printf '%s' "$ACCOUNTS_JSON" | python3 -c 'import sys,json
i=int(sys.argv[1])-1; r=json.load(sys.stdin).get("result") or []
print(r[i]["id"] if 0 <= i < len(r) else "")' "$CF_ACCOUNT_ID")" ;;
    esac
    [ -n "$CF_ACCOUNT_ID" ] || die "invalid account selection"
  fi
fi
echo "  account: $CF_ACCOUNT_ID"

WORKER_NAME="${WORKER_NAME:-telegram-codespace}"
D1_DATABASE_NAME="${D1_DATABASE_NAME:-$WORKER_NAME}"
if [ -z "${WORKER_URL:-}" ]; then
  SUBDOMAIN="$(cf "$CF/accounts/$CF_ACCOUNT_ID/workers/subdomain" | jget .result.subdomain)"
  [ -n "$SUBDOMAIN" ] || die "no workers.dev subdomain; enable it in the dashboard or set WORKER_URL"
  WORKER_URL="https://${WORKER_NAME}.${SUBDOMAIN}.workers.dev"
fi
WORKER_URL="${WORKER_URL%/}"
echo "  worker: $WORKER_URL"

# ---------------------------------------------------------------------------
# Telegram
# ---------------------------------------------------------------------------
say "Telegram"
ask_required TELEGRAM_BOT_TOKEN "Bot token from @BotFather" secret

TG="https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}"
ME_JSON="$(curl -sS "$TG/getMe")"
[ "$(printf '%s' "$ME_JSON" | jget .ok)" = "True" ] \
  || die "Telegram rejected the bot token: $(printf '%s' "$ME_JSON" | jget .description)"
BOT_USERNAME="$(printf '%s' "$ME_JSON" | jget .result.username)"
echo "  bot: @$BOT_USERNAME"

if [ -z "${TELEGRAM_CHAT_ID:-}" ]; then
  EXISTING_HOOK="$(curl -sS "$TG/getWebhookInfo" | jget .result.url)"
  if [ -n "$EXISTING_HOOK" ] && [ "${DROP_WEBHOOK:-0}" != "1" ]; then
    die "a webhook is already set ($EXISTING_HOOK). Set TELEGRAM_CHAT_ID, or re-run with DROP_WEBHOOK=1 for a test bot."
  fi
  [ "${DROP_WEBHOOK:-0}" = "1" ] && curl -sS "$TG/deleteWebhook?drop_pending_updates=false" >/dev/null || true
  say "Open https://t.me/$BOT_USERNAME and send any message (waiting up to 60s)…"
  for _ in $(seq 1 30); do
    UPD="$(curl -sS "$TG/getUpdates?timeout=0")"
    TELEGRAM_CHAT_ID="$(printf '%s' "$UPD" | python3 -c 'import sys,json
try: d=json.load(sys.stdin)
except Exception: raise SystemExit(0)
for u in reversed(d.get("result") or []):
    m=u.get("message") or u.get("edited_message") or u.get("channel_post") or {}
    c=(m.get("chat") or {}).get("id")
    if c is not None: print(c); break')"
    [ -n "$TELEGRAM_CHAT_ID" ] && break
    sleep 2
  done
  [ -n "$TELEGRAM_CHAT_ID" ] || die "no message received; set TELEGRAM_CHAT_ID manually"
fi
echo "  chat id: $TELEGRAM_CHAT_ID"

# ---------------------------------------------------------------------------
# Repository and node
# ---------------------------------------------------------------------------
say "Repository and node"
if [ -z "${GITHUB_REPO:-}" ]; then
  for candidate in "${GITHUB_REPOSITORY:-}" "${CODESPACE_REPOSITORY:-}"; do
    [ -n "$candidate" ] && GITHUB_REPO="$candidate" && break
  done
fi
if [ -z "${GITHUB_REPO:-}" ]; then
  REMOTE="$(git remote get-url origin 2>/dev/null || true)"
  GITHUB_REPO="$(printf '%s' "$REMOTE" | sed -E 's#^https?://github.com/##; s#^git@github.com:##; s#\.git$##')"
fi
case "$GITHUB_REPO" in */*) ;; *) ask_required GITHUB_REPO "Repository (owner/repo)" ;; esac
GITHUB_OWNER="${GITHUB_OWNER:-${GITHUB_REPO%%/*}}"
echo "  repo: $GITHUB_REPO"
[ -n "${CODESPACE_NAME:-}" ] || ask_required CODESPACE_NAME "Codespace name"
if [ -z "${GITHUB_PAT:-}" ]; then
  ask_optional GITHUB_PAT "GitHub PAT with repo+codespace scopes (recommended, Enter to skip)" "" secret
fi

BRIDGE_SECRET="${BRIDGE_SECRET:-$(gen_secret)}"
WEBHOOK_SECRET="${WEBHOOK_SECRET:-$(gen_secret)}"
AGENT_SECRET="${AGENT_SECRET:-$(gen_secret)}"

# ---------------------------------------------------------------------------
# D1
# ---------------------------------------------------------------------------
say "D1"
DB_JSON="$(cf "$CF/accounts/$CF_ACCOUNT_ID/d1/database?name=$D1_DATABASE_NAME")"
D1_DATABASE_ID="$(printf '%s' "$DB_JSON" | jget .result.0.uuid)"
if [ -z "$D1_DATABASE_ID" ]; then
  CREATE_JSON="$(cf -X POST "$CF/accounts/$CF_ACCOUNT_ID/d1/database" -d "{\"name\":\"${D1_DATABASE_NAME}\"}")"
  D1_DATABASE_ID="$(printf '%s' "$CREATE_JSON" | jget .result.uuid)"
  [ -n "$D1_DATABASE_ID" ] || die "could not create D1: $(printf '%s' "$CREATE_JSON" | jget .errors.0.message)"
  echo "  created $D1_DATABASE_NAME"
else
  echo "  found $D1_DATABASE_NAME"
fi
echo "  database: $D1_DATABASE_ID"

CF_ACCOUNT_ID="$CF_ACCOUNT_ID" CF_API_TOKEN="$CF_API_TOKEN" \
D1_DATABASE_ID="$D1_DATABASE_ID" python3 scripts/d1_apply.py deploy/schema.sql

# ---------------------------------------------------------------------------
# Worker
# ---------------------------------------------------------------------------
say "Worker"
export CF_ACCOUNT_ID CF_API_TOKEN WORKER_NAME DB_ID="$D1_DATABASE_ID"
export ADMIN_CHAT_ID="$TELEGRAM_CHAT_ID" ALLOWED_CHAT_ID="$TELEGRAM_CHAT_ID"
export GITHUB_REPO GITHUB_OWNER CODESPACE_NAME WORKER_URL
export TELEGRAM_BOT_TOKEN WEBHOOK_SECRET BRIDGE_SECRET AGENT_SECRET
export GITHUB_PAT="${GITHUB_PAT:-}" TELEGRAM_DRY_RUN="${TELEGRAM_DRY_RUN:-0}"
[ -n "${C2_WORKSPACE:-}" ] && export C2_WORKSPACE
bash scripts/deploy-worker.sh

# ---------------------------------------------------------------------------
# Webhook
# ---------------------------------------------------------------------------
say "Webhook"
HOOK_JSON="$(curl -sS -X POST "$TG/setWebhook" \
  --data-urlencode "url=${WORKER_URL}/webhook" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}")"
[ "$(printf '%s' "$HOOK_JSON" | jget .ok)" = "True" ] \
  || die "setWebhook failed: $(printf '%s' "$HOOK_JSON" | jget .description)"
echo "  registered ${WORKER_URL}/webhook"

# ---------------------------------------------------------------------------
# Local state
# ---------------------------------------------------------------------------
say "Local state"
umask 077
printf '%s' "$BRIDGE_SECRET" > .bridge_secret
chmod 600 .bridge_secret
printf '%s\n' "$WORKER_URL" > .worker_url
chmod 644 .worker_url
{
  printf 'CF_API_TOKEN=%s\n' "$CF_API_TOKEN"
  printf 'CF_ACCOUNT_ID=%s\n' "$CF_ACCOUNT_ID"
  printf 'WORKER_NAME=%s\n' "$WORKER_NAME"
  printf 'D1_DATABASE_NAME=%s\n' "$D1_DATABASE_NAME"
  printf 'D1_DATABASE_ID=%s\n' "$D1_DATABASE_ID"
  printf 'TELEGRAM_BOT_TOKEN=%s\n' "$TELEGRAM_BOT_TOKEN"
  printf 'TELEGRAM_CHAT_ID=%s\n' "$TELEGRAM_CHAT_ID"
  printf 'GITHUB_REPO=%s\n' "$GITHUB_REPO"
  printf 'GITHUB_OWNER=%s\n' "$GITHUB_OWNER"
  printf 'GITHUB_PAT=%s\n' "${GITHUB_PAT:-}"
  printf 'CODESPACE_NAME=%s\n' "$CODESPACE_NAME"
  printf 'BRIDGE_SECRET=%s\n' "$BRIDGE_SECRET"
  printf 'WEBHOOK_SECRET=%s\n' "$WEBHOOK_SECRET"
  printf 'AGENT_SECRET=%s\n' "$AGENT_SECRET"
  printf 'WORKER_URL=%s\n' "$WORKER_URL"
} > .env
chmod 600 .env
echo "  wrote .env, .bridge_secret, .worker_url"

# ---------------------------------------------------------------------------
# Repository secrets
# ---------------------------------------------------------------------------
if [ -n "${GITHUB_PAT:-}" ] && command -v gh >/dev/null 2>&1; then
  say "Codespaces repository secrets"
  if GH_TOKEN="$GITHUB_PAT" gh secret set BRIDGE_SECRET --app codespaces \
       --repo "$GITHUB_REPO" --body "$BRIDGE_SECRET" >/dev/null 2>&1 &&
     GH_TOKEN="$GITHUB_PAT" gh secret set WORKER_URL --app codespaces \
       --repo "$GITHUB_REPO" --body "$WORKER_URL" >/dev/null 2>&1; then
    echo "  set BRIDGE_SECRET and WORKER_URL"
  else
    warn "could not set repository secrets; add them under Settings → Codespaces"
  fi
else
  echo "  skipped (needs a GitHub PAT and gh); add BRIDGE_SECRET and WORKER_URL"
  echo "  under Settings → Codespaces → Secrets for zero-touch boots"
fi

# ---------------------------------------------------------------------------
# Daemon
# ---------------------------------------------------------------------------
say "Daemon"
mkdir -p /tmp/bridge
if [ "$(id -u)" -eq 0 ]; then
  setsid bash .devcontainer/start-daemon.sh >>/tmp/bridge/install-daemon.log 2>&1 < /dev/null &
  sleep 6
else
  warn "not root; run: sudo bash .devcontainer/start-daemon.sh"
fi

say "Verifying"
STATUS=""
for _ in $(seq 1 15); do
  STATUS="$(curl -s -o /tmp/c2-bootstrap.json -w '%{http_code}' \
    -H "Authorization: Bearer ${BRIDGE_SECRET}" "${WORKER_URL}/bootstrap" || true)"
  [ "$STATUS" = "200" ] && break
  sleep 2
done
if [ "$STATUS" = "200" ]; then
  echo "  bootstrap ok"
else
  warn "bootstrap returned ${STATUS:-error}; check /tmp/bridge/install-daemon.log"
fi

cat <<EOF

Ready.
  Bot        https://t.me/${BOT_USERNAME}
  Worker     ${WORKER_URL}
  Node       ${CODESPACE_NAME}
  Workspace  ${ROOT}

Send /start to the bot. Plain text runs in the root shell.
Keep .env, .bridge_secret and .worker_url private.
EOF
