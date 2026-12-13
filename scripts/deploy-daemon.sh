#!/usr/bin/env bash
# =============================================================================
# deploy-daemon.sh — push codespace_daemon.py to a running node and restart it
# under guardian.py supervision, then confirm the new build was promoted.
#
# Required:
#   GH_TOKEN              GitHub token with the `codespace` scope
#   CODESPACE_NAME        target Codespace
# Optional:
#   C2_REMOTE_WORKSPACE   remote workspace path (default /workspaces/<repo>)
#   C2_REMOTE_REPO        owner/repo used only to derive the default path
#
# Usage:  GH_TOKEN=... CODESPACE_NAME=... bash scripts/deploy-daemon.sh
# =============================================================================
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

: "${GH_TOKEN:?GH_TOKEN is required}"
: "${CODESPACE_NAME:?CODESPACE_NAME is required}"
export GH_TOKEN

REPO="${C2_REMOTE_REPO:-$(git remote get-url origin 2>/dev/null | sed -E 's#^.*github.com[:/]##; s#\.git$##')}"
WS="${C2_REMOTE_WORKSPACE:-/workspaces/$(basename "${REPO:-my-ai-codespace}")}"
LOCAL="$ROOT/codespace_daemon.py"

command -v gh >/dev/null 2>&1 || { echo "deploy-daemon: gh CLI is required" >&2; exit 2; }

state="$(gh api "user/codespaces/$CODESPACE_NAME" --jq '.state' 2>/dev/null || true)"
if [ "$state" != "Available" ]; then
  echo "node is '${state:-unknown}' — starting it"
  gh api -X POST "user/codespaces/$CODESPACE_NAME/start" >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do
    sleep 8
    state="$(gh api "user/codespaces/$CODESPACE_NAME" --jq '.state' 2>/dev/null || true)"
    [ "$state" = "Available" ] && break
  done
  [ "$state" = "Available" ] || { echo "node did not start ($state)" >&2; exit 1; }
  sleep 30
fi

cssh() {
  gh codespace ssh -c "$CODESPACE_NAME" -- "$@" 2>&1 \
    | grep -v 'WARNING\|UNPROTECTED\|private key\|Load key\|bad permissions\|Permission denied (publickey)' || true
}

LOCAL_SHA="$(sha256sum "$LOCAL" | cut -c1-12)"
echo "local sha ${LOCAL_SHA}"

# Transfer as base64 so UTF-8 content is not mangled by the SSH channel.
B64="$(base64 -w0 "$LOCAL")"
printf '%s' "$B64" | cssh "cat > /tmp/daemon.b64"
cssh "base64 -d /tmp/daemon.b64 > /tmp/daemon.new && rm -f /tmp/daemon.b64"
REMOTE_SHA="$(cssh "sha256sum /tmp/daemon.new | cut -c1-12" | tr -d '[:space:]')"
[ "$REMOTE_SHA" = "$LOCAL_SHA" ] || { echo "transfer mismatch ($REMOTE_SHA != $LOCAL_SHA)" >&2; exit 1; }

cssh "python3 -c \"import ast;ast.parse(open('/tmp/daemon.new').read())\" && \
      cp /tmp/daemon.new '$WS/codespace_daemon.py' && rm -f /tmp/daemon.new && \
      sha256sum '$WS/codespace_daemon.py' | cut -c1-12"
echo "staged and syntax-checked"

# Restart only the daemon child; never kill the guardian.
cssh "python3 - <<'PY'
import os, signal
me = os.getpid()
killed = []
for p in os.listdir('/proc'):
    if not p.isdigit() or int(p) == me:
        continue
    try:
        parts = [x for x in open(f'/proc/{p}/cmdline','rb').read().decode('utf-8','replace').split('\\x00') if x]
    except Exception:
        continue
    if 'guardian.py' in ' '.join(parts):
        continue
    if any(x.endswith('codespace_daemon.py') for x in parts):
        try:
            os.kill(int(p), signal.SIGTERM); killed.append(p)
        except Exception:
            pass
print('restarted pids:', killed or 'none')
PY"

echo "waiting for guardian promotion…"
PROMOTED=""
for _ in $(seq 1 30); do
  sleep 6
  TAIL="$(cssh "tail -6 /tmp/bridge/guardian.out 2>/dev/null")"
  if printf '%s' "$TAIL" | grep -q "\"sha\": \"$LOCAL_SHA\""; then
    PROMOTED="$(printf '%s' "$TAIL" | grep "\"sha\": \"$LOCAL_SHA\"" | tail -1)"
    break
  fi
done
if [ -n "$PROMOTED" ]; then
  echo "promoted: $PROMOTED"
else
  echo "no promotion event for $LOCAL_SHA yet; last events:" >&2
  cssh "tail -4 /tmp/bridge/guardian.out 2>/dev/null" >&2
  exit 1
fi
