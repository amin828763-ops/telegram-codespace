#!/usr/bin/env bash
# =============================================================================
# setup-ouc.sh — install/update opencode + opencode-unlimited (ouc).
#
# Called by BOTH setup.sh (postCreate) and start-services.sh (postStart), so
# every new Codespace creation AND every boot refreshes to the latest upstream
# while staying a no-op when nothing changed. Idempotent and non-fatal: a
# network failure here must never stop the VPS or the C2 bridge from coming up.
#
# Design notes from Stage 1 live profiling (disposable Codespace, 2026-11-19):
#
#   * ouc auto-selects PROXY mode in a Codespace (no TUN): warp-cli in SOCKS5
#     mode on 127.0.0.1:40000, with `ouc bridge` presenting an HTTP proxy on
#     127.0.0.1:8080. HTTPS_PROXY never changes; the backend is swapped
#     underneath it. Verified: egress 2a09:bac5:cbbe:3228::4ff:5, and after
#     `ouc hop`, 2a09:bac5:cbbb:119::1c:34d (15.0s, block 3228 blacklisted).
#
#   * ouc is Python 3.8+ stdlib-only, so there is nothing to pip install. It
#     DOES need libpython3.x-stdlib to be present — the devcontainers base
#     image ships python3-minimal and `import json` fails, which makes ouc die
#     with "ModuleNotFoundError: No module named 'json'". We check for that
#     explicitly rather than assume.
# =============================================================================
set -uo pipefail

OUC_REPO="${OUC_REPO:-https://github.com/aminmozaffari23-cmyk/opencode-unlimited.git}"
OUC_DIR="${OUC_DIR:-/opt/opencode-unlimited}"
OUC_STATE_DIR="/tmp/ouc-setup"
mkdir -p "$OUC_STATE_DIR"

log() { printf '[ouc] %s\n' "$*"; }

# -----------------------------------------------------------------------------
# 0. Python stdlib sanity. Without this, ouc cannot even start.
# -----------------------------------------------------------------------------
if ! python3 -c 'import json, urllib.request, select, pty' 2>/dev/null; then
  log "python3 stdlib incomplete (known devcontainers base-image defect) — repairing"
  apt-get update -qq >/dev/null 2>&1 || true
  PYVER="$(python3 -c 'import sys;print(f"{sys.version_info[0]}.{sys.version_info[1]}")' 2>/dev/null || echo 3.12)"
  DEBIAN_FRONTEND=noninteractive apt-get install -y --reinstall -qq \
    "libpython${PYVER}-stdlib" >/dev/null 2>&1 || true
  if python3 -c 'import json' 2>/dev/null; then
    log "stdlib repaired"
  else
    log "WARN: stdlib still incomplete; ouc will not run"
  fi
fi

# -----------------------------------------------------------------------------
# 1. opencode — latest, guarded, retried (deterministic no-op when present).
#    --update forces the release channel check on boot without reinstalling a
#    working binary; setup.sh handles the first install.
# -----------------------------------------------------------------------------
# Install whenever the binary is MISSING, whoever called us. Previously only
# setup.sh passed --install-opencode, so a boot that found opencode gone (a
# rebuild, a wiped home, or a first boot after an interrupted postCreate) would
# never reinstall it and AI Mode would fail with "opencode: not found".
OC_BIN="/root/.opencode/bin/opencode"
[ -x "$OC_BIN" ] || set -- --install-opencode ${1:+$1}
if [ "${1:-}" = "--install-opencode" ] && [ ! -x "$OC_BIN" ]; then
  log "installing opencode..."
  for i in 1 2 3; do
    curl -fsSL --connect-timeout 20 --max-time 180 -o /tmp/oc-inst.sh https://opencode.ai/install \
      && bash /tmp/oc-inst.sh >/tmp/oc-inst.log 2>&1 && [ -x "$OC_BIN" ] && break
    log "  attempt $i failed; retrying"; sleep $((i*3))
  done
fi
[ -x "$OC_BIN" ] && ln -sfn "$OC_BIN" /usr/local/bin/opencode
if [ -x "$OC_BIN" ]; then
  log "opencode: $("$OC_BIN" --version 2>/dev/null || echo unknown)"
else
  log "WARN: opencode binary missing"
fi

# -----------------------------------------------------------------------------
# 2. opencode-unlimited — clone once, then `git pull --ff-only` on every run.
#    Shallow (--depth 1) because the repo is 25 MB and we only need HEAD.
# -----------------------------------------------------------------------------
if [ -d "$OUC_DIR/.git" ]; then
  BEFORE="$(git -C "$OUC_DIR" rev-parse --short HEAD 2>/dev/null || echo none)"
  if git -C "$OUC_DIR" fetch --depth 1 -q origin main 2>/dev/null; then
    git -C "$OUC_DIR" reset --hard -q origin/main 2>/dev/null \
      || git -C "$OUC_DIR" pull --ff-only -q 2>/dev/null \
      || log "WARN: git update failed, keeping $BEFORE"
  else
    log "WARN: fetch failed, keeping $BEFORE"
  fi
  AFTER="$(git -C "$OUC_DIR" rev-parse --short HEAD 2>/dev/null || echo none)"
  if [ "$BEFORE" = "$AFTER" ]; then
    log "ouc repo unchanged @ $AFTER"
  else
    log "ouc repo updated $BEFORE -> $AFTER"
  fi
else
  log "cloning $OUC_REPO -> $OUC_DIR"
  rm -rf "$OUC_DIR"
  if git clone -q --depth 1 "$OUC_REPO" "$OUC_DIR" 2>/dev/null; then
    log "ouc repo cloned @ $(git -C "$OUC_DIR" rev-parse --short HEAD)"
  else
    log "ERROR: clone failed; ouc unavailable this boot"
  fi
fi

# -----------------------------------------------------------------------------
# 3. Link /usr/local/bin/ouc.
# -----------------------------------------------------------------------------
if [ -f "$OUC_DIR/ouc.py" ]; then
  printf '#!/bin/sh\nexec python3 %s/ouc.py "$@"\n' "$OUC_DIR" > /usr/local/bin/ouc
  chmod 0755 /usr/local/bin/ouc
  log "linked /usr/local/bin/ouc -> $OUC_DIR/ouc.py"
else
  log "WARN: $OUC_DIR/ouc.py missing"
fi

# -----------------------------------------------------------------------------
# 3b. Re-apply the Phase 7.1 patches to ouc.py.
#
#     Step 2 runs `git reset --hard origin/main`, which is correct for tracking
#     upstream and destructive for a patched file: it silently reverted BOTH
#     Phase 7.1 fixes on every Codespace start. Nothing errored -- the boot log
#     looked clean. What actually broke was (a) a resumed turn losing
#     `--format json`, so the answer to the turn after a quota-wall rotation was
#     empty, and (b) OUC_BACKEND_MODE never being read back from ouc.env, so
#     "Force Psiphon" engaged the tunnel and then the supervisor reverted to
#     WARP on its own schedule.
#
#     So the patch is part of provisioning, not a manual step someone remembers
#     after a redeploy. patch_ouc.py is idempotent (it detects its own marker)
#     and exits non-zero with the offending label if upstream moves the code it
#     patches -- which is precisely what we want reported at boot.
# -----------------------------------------------------------------------------
PATCH_SRC=""
for cand in "$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/patch_ouc.py"; do
  [ -f "$cand" ] && { PATCH_SRC="$cand"; break; }
done
if [ -f "$OUC_DIR/ouc.py" ]; then
  if [ -n "$PATCH_SRC" ]; then
    if POUT="$(OUC_PY="$OUC_DIR/ouc.py" python3 "$PATCH_SRC" 2>&1)"; then
      log "ouc patch: $POUT"
    else
      log "ERROR: ouc patch FAILED — $POUT"
    fi
    # Verify by marker rather than trusting the exit code. "The patcher said ok"
    # is not the same claim as "the running ouc.py carries the fix", and the
    # gap between those two is what made this defect invisible.
    if grep -q "Phase 7.1" "$OUC_DIR/ouc.py" 2>/dev/null; then
      log "ouc patch VERIFIED in $OUC_DIR/ouc.py"
    else
      log "ERROR: $OUC_DIR/ouc.py has NO Phase 7.1 marker after patching — resumed turns will lose --format json and OUC_BACKEND_MODE will not persist"
    fi
    # Phase 9 is verified separately, because it is applied separately: a node
    # already carrying Phase 7.1 short-circuits the patcher, and the reasoning
    # flags would never be added to it. Without this a post-rotation resume drops
    # --thinking and every recovered turn silently loses its 💭 bubbles.
    if grep -q "Phase 9" "$OUC_DIR/ouc.py" 2>/dev/null; then
      log "ouc patch Phase 9 (--thinking on resume) VERIFIED in $OUC_DIR/ouc.py"
    else
      log "ERROR: $OUC_DIR/ouc.py has NO Phase 9 marker after patching — resumed turns will lose --thinking and emit no reasoning events"
    fi
  else
    log "ERROR: patch_ouc.py not found — ouc will run UNPATCHED"
  fi
fi

# -----------------------------------------------------------------------------
# 4. Runtime dependencies: warp-cli (cloudflare-warp) and psiphon-tunnel-core.
#
#    Both are optional to ouc — it degrades to WARP-only, or to a plain direct
#    egress, if they are absent. We install WARP from Cloudflare's own apt repo
#    (that is the only supported source; it is not in Ubuntu) and Psiphon from
#    the project's own installer, which is what upstream install.sh does.
#    Neither step is fatal.
# -----------------------------------------------------------------------------
install_warp() {
  if command -v warp-cli >/dev/null 2>&1; then
    log "warp-cli present: $(warp-cli --version 2>/dev/null | head -1)"
    return 0
  fi
  log "installing cloudflare-warp..."
  local codename; codename="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")"

  # A half-configured dpkg (common after a container build that was cut short)
  # makes every apt install fail with "dpkg was interrupted". Clear it first.
  if ! DEBIAN_FRONTEND=noninteractive dpkg --configure -a >/dev/null 2>&1; then
    log "  dpkg had pending configuration (attempted repair)"
  fi

  curl -fsSL --connect-timeout 20 --max-time 60 https://pkg.cloudflareclient.com/pubkey.gpg \
    | gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg 2>/dev/null || true
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ ${codename} main" \
    > /etc/apt/sources.list.d/cloudflare-client.list
  apt-get update -qq >/dev/null 2>&1 || true
  # NOTE: cloudflare-warp's postinst may report a non-zero exit because of an
  # unrelated package (observed: node-once). That does not mean warp-cli was
  # not installed, so we verify the binary rather than trusting the exit code.
  DEBIAN_FRONTEND=noninteractive apt-get install -y cloudflare-warp >/tmp/warp-install.log 2>&1 || true
  if command -v warp-cli >/dev/null 2>&1; then
    log "warp-cli installed: $(warp-cli --version 2>/dev/null | head -1)"
  else
    log "WARN: warp-cli install failed (direct falls back to direct/Psiphon)"
    log "      see /tmp/warp-install.log"
  fi
}

install_psiphon() {
  command -v psiphon-tunnel-core >/dev/null 2>&1 && { log "psiphon present"; return 0; }
  log "installing psiphon-tunnel-core via upstream installer..."
  if [ -x "$OUC_DIR/install.sh" ] || [ -f "$OUC_DIR/install.sh" ]; then
    ( cd "$OUC_DIR" && chmod +x install.sh 2>/dev/null; \
      timeout 300 bash install.sh --proxy --with-warp >/tmp/ouc-install.log 2>&1 ) || true
  fi
  command -v psiphon-tunnel-core >/dev/null 2>&1 \
    && log "psiphon-tunnel-core installed" \
    || log "WARN: psiphon install failed (WARP-only fallback)"
}

install_warp
install_psiphon

# -----------------------------------------------------------------------------
# 5. Bring the supervisor up once after install so the very first boot already
#    has a working egress. start-services.sh does this on every boot; here we
#    only do it when nothing is listening, to keep re-runs cheap.
# -----------------------------------------------------------------------------
if [ -f /usr/local/bin/ouc ]; then
  # ---- warp-svc does NOT survive a Codespace stop/start -------------------
  # This image has no systemd, so nothing restarts warp-svc on boot. The tunnel
  # then reports "Unable to connect to the CloudflareWARP daemon: Connection
  # refused", the bridge comes up with an empty egress, and every AI turn fails.
  # A cold boot needs this started explicitly, before the supervisor, or ouc
  # enumerates a backend that cannot dial out.
  if command -v warp-svc >/dev/null 2>&1 && ! pgrep -x warp-svc >/dev/null 2>&1; then
    log "starting warp-svc (no systemd on this image)"
    nohup /usr/bin/warp-svc >/var/log/warp-svc-manual.log 2>&1 &
    for _ in $(seq 1 20); do
      pgrep -x warp-svc >/dev/null 2>&1 && break
      sleep 1
    done
  fi

  # WARP needs ~20s after a cold start before its SOCKS listener is usable;
  # starting the supervisor in that window produces an unusable backend.
  if command -v warp-cli >/dev/null 2>&1; then
    for _ in $(seq 1 30); do
      warp-cli --accept-tos status 2>/dev/null | grep -qi "Connected" && break
      sleep 2
    done
    log "warp-cli: $(warp-cli --accept-tos status 2>/dev/null | head -1)"
  fi

  if ouc status --json 2>/dev/null | grep -q '"bridge_open": true'; then
    # The bridge can outlive the tunnel it was built on. Only trust it when it
    # actually carries traffic.
    CUR_EGRESS="$(ouc status --json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin).get("egress",""))' 2>/dev/null)"
    if [ -z "$CUR_EGRESS" ]; then
      log "bridge up but egress dead — restarting the supervisor"
      ouc stop >/dev/null 2>&1 || true
      sleep 2
      timeout 220 ouc start >/tmp/ouc-start.log 2>&1 || log "WARN: ouc start returned non-zero"
    else
      log "ouc bridge already up (egress $CUR_EGRESS)"
    fi
  else
    log "starting ouc supervisor..."
    ouc stop >/dev/null 2>&1 || true   # clear any stale lock
    sleep 1
    timeout 220 ouc start >/tmp/ouc-start.log 2>&1 || log "WARN: ouc start returned non-zero"
  fi
  for _ in $(seq 1 45); do
    ouc status --json 2>/dev/null | grep -q '"bridge_open": true' && break
    sleep 2
  done
  OUC_EGRESS="$(ouc status --json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin).get("egress",""))' 2>/dev/null)"
  OUC_BACKEND="$(ouc status --json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin)["backends"]["active"])' 2>/dev/null)"
  log "ouc: backend=${OUC_BACKEND:-unknown} egress=${OUC_EGRESS:-unreachable}"
fi

log "done: opencode=$([ -x "$OC_BIN" ] && echo ok || echo missing) ouc=$([ -f /usr/local/bin/ouc ] && echo ok || echo missing)"
exit 0
