#!/usr/bin/env bash
# =============================================================================
# start-daemon.sh — boot the C2 daemon under guardian.py supervision, as root.
#
# Rewritten for Phase 3. Changes from the Phase 2 version:
#
#   ROOT       Runs as root (uid=0) because the container sets remoteUser=root.
#              Explicitly asserts uid=0 and re-execs if it is not, so every
#              command the Telegram bot sends lands in a real root shell.
#
#   SECRET     The bridge secret is still read from the untracked, 0600 file
#              $WORKSPACE/.bridge_secret. It is NEVER echoed,
#              logged, or committed — only its SHA-256 prefix is logged.
#
#   HYGIENE    No longer appends '.bridge_secret' to .gitignore. The repo's
#              .gitignore already covers it, and appending on boot left the
#              working tree permanently modified (" M .gitignore"). Now we only
#              VERIFY the entry exists and warn if it does not.
#
#   LIMITS     Seeds RLIMIT_NOFILE=65535 into the environment so the daemon's
#              PersistentPTY inherits it even though it spawns bash --norc.
#
#   IDEMPOTENT Safe to run repeatedly; kills previously-tracked pids only.
# =============================================================================
set -uo pipefail

WORKSPACE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SECRET_FILE="$WORKSPACE/.bridge_secret"
STATE="/tmp/bridge"

# opencode's tool permissions live outside the repo (/root/.config), so a rebuild
# silently lost them -- and without them opencode AUTO-REJECTS every write and
# bash call while still returning a confident summary, which looks exactly like
# success until you check the filesystem. Re-provision on every boot.
OC_CFG_DIR="/root/.config/opencode"
OC_CFG="$OC_CFG_DIR/opencode.json"
OC_SRC="$WORKSPACE/.devcontainer/opencode/opencode.json"
if [ -f "$OC_SRC" ]; then
  mkdir -p "$OC_CFG_DIR"
  if ! cmp -s "$OC_SRC" "$OC_CFG" 2>/dev/null; then
    cp "$OC_SRC" "$OC_CFG" && chmod 0644 "$OC_CFG"
    echo "opencode config installed: $OC_CFG"
  fi
fi

LOG="$STATE/start-daemon.log"

mkdir -p "$STATE"
exec >>"$LOG" 2>&1
echo "===== start-daemon.sh $(date -Is) pid=$$ uid=$(id -u) ====="

# =============================================================================
# 0. Must be root. Re-exec via sudo if not (belt and braces; remoteUser=root
#    should make this a no-op).
# =============================================================================
if [ "$(id -u)" -ne 0 ]; then
  echo "not root (uid=$(id -u)) — re-executing under sudo"
  exec sudo -n bash "$0" "$@"
fi

cd "$WORKSPACE" || { echo "FATAL: $WORKSPACE missing"; exit 1; }

# =============================================================================
# 1. Secret preflight. Never print the secret itself.
# =============================================================================
# ---- ZERO-TOUCH BOOTSTRAP (Phase 5) ---------------------------------------
# A Codespace created from Telegram has never been touched by a human, so
# .bridge_secret cannot be assumed to exist. Recover it automatically, trying
# three sources in order of preference:
#
#   1. $BRIDGE_SECRET / $CODESPACES_BRIDGE_SECRET in the environment. This only
#      works if something exported it; a Codespaces repository secret is NOT put
#      into the process environment on its own.
#
#   2. /workspaces/.codespaces/shared/.user-secrets.json -- this is where the
#      codespace agent really writes repository secrets. They arrive as a JSON
#      list of {type,name,value}. This is the path that actually works for a box
#      nobody has touched, and it is why the earlier "inject via remoteEnv"
#      attempt failed: remoteEnv resolves ${localEnv:...} against the CLIENT's
#      environment, so it can never carry a repository secret into the
#      container.
#
#   3. Nothing. Failing loudly with instructions beats booting a daemon that
#      silently 401s forever.
#
# The value is written 0600 and never echoed; only its digest is logged.
SECRETS_JSON="/workspaces/.codespaces/shared/.user-secrets.json"

read_user_secret() { # $1 = secret name, prints value or nothing
  python3 - "$1" "$SECRETS_JSON" <<'PYEOF' 2>/dev/null
import json, sys
name, path = sys.argv[1], sys.argv[2]
try:
    data = json.load(open(path))
except Exception:
    sys.exit(0)
if not isinstance(data, list):
    sys.exit(0)
for item in data:
    if isinstance(item, dict) and item.get("name") == name:
        val = item.get("value")
        if isinstance(val, str) and val:
            sys.stdout.write(val)
        break
PYEOF
}

if [ ! -f "$SECRET_FILE" ]; then
  WORKER_URL="${WORKER_URL:-}"
  CANDIDATE="${BRIDGE_SECRET:-${CODESPACES_BRIDGE_SECRET:-}}"
  SOURCE="environment"
  if [ -z "$CANDIDATE" ]; then
    CANDIDATE="$(read_user_secret BRIDGE_SECRET)"
    SOURCE="codespaces repository secret"
  fi
  if [ -z "$WORKER_URL" ]; then
    WORKER_URL="$(read_user_secret WORKER_URL)"
  fi
  if [ -n "$CANDIDATE" ]; then
    printf '%s' "$CANDIDATE" > "$SECRET_FILE"
    chmod 600 "$SECRET_FILE"
    echo "bootstrap: .bridge_secret materialised from the $SOURCE"
    echo "bootstrap: digest=$(printf '%s' "$CANDIDATE" | sha256sum | cut -c1-12)"
  else
    echo "bootstrap: no repository secret found (looked in env and $SECRETS_JSON)"
  fi
  if [ -n "$WORKER_URL" ]; then
    echo "bootstrap: worker url = $WORKER_URL"
    # Persist it for the daemon. The daemon reads WORKER_URL from the environment
    # first, so a Cloudflare migration is a repository-secret update rather than a
    # code change. Written 0600 next to the bridge secret (not a credential, but it
    # keeps the workspace tidy) and re-exported for the exec below.
    printf '%s' "$WORKER_URL" > "$WORKSPACE/.worker_url"
    chmod 644 "$WORKSPACE/.worker_url"
    export WORKER_URL
  else
    echo "bootstrap: WARN no WORKER_URL; daemon will use its built-in default"
  fi
fi

# If a previous boot persisted the URL, honour it even when the secret lookup was
# skipped (the SECRET_FILE already existed and the block above did not run).
if [ -z "${WORKER_URL:-}" ] && [ -f "$WORKSPACE/.worker_url" ]; then
  WORKER_URL="$(cat "$WORKSPACE/.worker_url")"
  echo "bootstrap: worker url (persisted) = $WORKER_URL"
  export WORKER_URL
fi

if [ ! -f "$SECRET_FILE" ]; then
  # A fresh clone is expected to be unconfigured. Do not fail postStart: the
  # operator runs scripts/install.sh from inside the Codespace, which writes the
  # secret and restarts this script.
  if [ ! -f "$WORKSPACE/.worker_url" ]; then
    echo "Not configured yet. Run the installer inside this Codespace:"
    echo "  bash scripts/install.sh"
    exit 0
  fi
  echo "FATAL: $SECRET_FILE missing and no way to bootstrap it."
  echo "Set the Codespaces repository secret BRIDGE_SECRET, or create the file:"
  echo "  printf '%s' '<bridge-secret>' > $SECRET_FILE && chmod 600 $SECRET_FILE"
  exit 78
fi
chmod 600 "$SECRET_FILE" 2>/dev/null || true

if [ "$(stat -c '%a' "$SECRET_FILE" 2>/dev/null)" != "600" ]; then
  echo "WARN: $SECRET_FILE is not mode 0600 (it is $(stat -c '%a' "$SECRET_FILE" 2>/dev/null))"
fi
SECRET_SHA="$(sha256sum "$SECRET_FILE" | cut -c1-12)"
echo "bridge secret present: sha256:${SECRET_SHA}… (value never logged)"

# =============================================================================
# 2. Hygiene: verify, never modify. (This is what used to dirty the tree.)
# =============================================================================
if grep -qxF '.bridge_secret' "$WORKSPACE/.gitignore" 2>/dev/null; then
  echo "gitignore: .bridge_secret is ignored (ok)"
else
  echo "WARN: .bridge_secret is NOT in .gitignore — fix the repo, do not patch the box"
fi

# =============================================================================
# 3. PATH + limits for the daemon and every PTY it spawns.
# =============================================================================
export PATH="/root/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
ulimit -Sn 65535 2>/dev/null || true
ulimit -Hn 65535 2>/dev/null || true
echo "limits: nofile soft=$(ulimit -Sn) hard=$(ulimit -Hn); PATH head=${PATH%%:*}"

command -v tmux >/dev/null 2>&1 || echo "WARN: tmux missing (non-fatal)"
git pull --ff-only 2>&1 | tail -3 || echo "WARN: git pull failed (non-fatal)"

# =============================================================================
# 4. Stop any previous run — pidfile first, never pattern-kill ourselves.
#    (pkill -f codespace_daemon.py is a footgun: it matches this very shell.)
# =============================================================================
stop_pidfile() {
  local f="$1"
  [ -f "$f" ] || return 0
  local p; p="$(cat "$f" 2>/dev/null || true)"
  case "$p" in ''|*[!0-9]*) rm -f "$f"; return 0;; esac
  if kill -0 "$p" 2>/dev/null; then
    echo "stopping pid $p (from $f)"
    kill "$p" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$p" 2>/dev/null || break; sleep 0.2; done
    kill -9 "$p" 2>/dev/null || true
  fi
  rm -f "$f"
}
stop_pidfile "$STATE/guardian.pid"
stop_pidfile "$STATE/daemon.pid"

# Sweep strays, excluding our own pid, our parent, and our process group.
MYPGID="$(ps -o pgid= -p $$ 2>/dev/null | tr -d ' ')"
for p in $(pgrep -f 'codespace_daemon\.py' 2>/dev/null); do
  [ "$p" = "$$" ] && continue
  [ "$p" = "$PPID" ] && continue
  ppg="$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')"
  [ -n "$MYPGID" ] && [ "$ppg" = "$MYPGID" ] && continue
  echo "sweeping stray daemon pid $p"
  kill "$p" 2>/dev/null || true
done
sleep 1

# =============================================================================
# 5. Seed the known-good copy that guardian.py rolls back to.
# =============================================================================
C2_WS="$WORKSPACE" python3 - <<'PY'
import os, shutil, py_compile
ws   = os.environ["C2_WS"]
tgt  = os.path.join(ws, "codespace_daemon.py")
good = "/tmp/bridge/last-known-good.py"
os.makedirs("/tmp/bridge", exist_ok=True)
try:
    py_compile.compile(tgt, doraise=True)
    if not os.path.exists(good):
        shutil.copy2(tgt, good)
        print("seeded known-good:", good)
    else:
        print("known-good already present:", good)
except Exception as e:
    print("WARN: deployed daemon does not compile:", e)
PY

# =============================================================================
# 6. Launch guardian.py, which supervises codespace_daemon.py.
# =============================================================================
setsid nohup python3 "$WORKSPACE/guardian.py" --serve \
  --target "$WORKSPACE/codespace_daemon.py" \
  --probation 60 --max-failures 3 --window 120 --max-backoff 60 \
  > "$STATE/guardian.out" 2>&1 < /dev/null &
GPID=$!
echo "$GPID" > "$STATE/guardian.pid"
disown
sleep 4

if kill -0 "$GPID" 2>/dev/null; then
  echo "guardian running (pid $GPID)"
else
  echo "ERROR: guardian exited. Tail:"
  tail -25 "$STATE/guardian.out" 2>/dev/null
  exit 1
fi

# =============================================================================
# 7. Assert the daemon itself came up and is running as root.
# =============================================================================
DAEMON_UP=0
for _ in $(seq 1 20); do
  if pgrep -f 'codespace_daemon\.py' >/dev/null 2>&1; then DAEMON_UP=1; break; fi
  sleep 0.5
done
if [ "$DAEMON_UP" -eq 1 ]; then
  DPID="$(pgrep -f 'codespace_daemon\.py' | head -1)"
  echo "daemon running (pid $DPID, uid=$(ps -o uid= -p "$DPID" 2>/dev/null | tr -d ' '))"
else
  echo "ERROR: daemon not running after 10s. guardian.out tail:"
  tail -25 "$STATE/guardian.out" 2>/dev/null
  exit 1
fi

echo "--- recent guardian events ---"
tail -5 "$STATE/guardian.log" 2>/dev/null
exit 0
