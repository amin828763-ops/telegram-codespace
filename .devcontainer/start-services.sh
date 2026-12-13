#!/usr/bin/env bash
# =============================================================================
# start-services.sh — postStartCommand (runs on EVERY Codespace boot).
#
# Based on the upstream vps-codespace-test devcontainer, with the central defect
# fixed: the original was
#
#     systemctl start nginx 2>/dev/null || service nginx start 2>/dev/null || true
#
# Because the Microsoft systemctl stub exits 0 while doing nothing, the `||`
# fallback never fired, `2>/dev/null` hid every error, and `|| true` made the
# script unfailable. It ended by printing "Ultimate VPS Environment is active!"
# while nginx, cron and port 80 were all dead. That is what we remove here.
#
# Now: the shim is explicitly verified before use, every action is reported,
# and the script exits non-zero if a required service did not actually come up.
#
# Runs as root (the devcontainer sets remoteUser=root).
# =============================================================================
set -uo pipefail

# ---------------------------------------------------------------------------
# Phase 8: install the operator-facing file sender.
#
# Kept in .devcontainer/ so a Codespace rebuild restores it, installed to
# /usr/local/bin so the AI agent can call `tg-send <path>` with no path
# gymnastics. Idempotent.
# ---------------------------------------------------------------------------
if [ -f "$(dirname "$0")/tg-send" ]; then
  install -m 0755 "$(dirname "$0")/tg-send" /usr/local/bin/tg-send 2>/dev/null || true
fi

log() { printf '[VPS Boot] %s\n' "$*"; }
err() { printf '[VPS Boot] ERROR: %s\n' "$*" >&2; }

FAILED=0
fail() { FAILED=$((FAILED+1)); err "$*"; }

cd "$(dirname "$0")/.." 2>/dev/null || cd / || true

# -----------------------------------------------------------------------------
# 0. Verify we are the intelligent shim, not the Microsoft no-op stub.
#    DEFECT 1 / DEFECT 3: never trust `systemctl` blindly again.
# -----------------------------------------------------------------------------
SHIM_IS_INTELLIGENT=0
if head -5 /usr/local/bin/systemctl 2>/dev/null | grep -q 'Intelligent systemctl shim'; then
  SHIM_IS_INTELLIGENT=1
  log "systemctl shim: intelligent (verified)"
else
  log "systemctl shim: NOT intelligent — will use 'service' directly"
  # Self-heal: if the shim source is in the workspace, reinstall it right now.
  if [ -f .devcontainer/systemctl-shim.sh ]; then
    install -m 0755 .devcontainer/systemctl-shim.sh /usr/local/bin/systemctl 2>/dev/null \
      && SHIM_IS_INTELLIGENT=1 \
      && log "systemctl shim: reinstalled from .devcontainer/systemctl-shim.sh"
  fi
fi

# start_service <name> — deliberately explicit about which path it took.
start_service() {
  local name="$1"
  if [ "$SHIM_IS_INTELLIGENT" -eq 1 ]; then
    if systemctl start "$name" 2>&1; then
      log "$name: started via systemctl shim"
      return 0
    fi
    log "$name: systemctl path failed, falling back to service(8)"
  fi
  if service "$name" start 2>&1; then
    log "$name: started via service(8)"
    return 0
  fi
  err "$name: failed to start via both paths"
  return 1
}

# -----------------------------------------------------------------------------
# 1. /dev/net/tun — WireGuard / OpenVPN / Tailscale / WARP prerequisite.
# -----------------------------------------------------------------------------
if [ ! -c /dev/net/tun ]; then
  log "creating /dev/net/tun..."
  mkdir -p /dev/net
  if mknod /dev/net/tun c 10 200; then
    log "/dev/net/tun created"
  else
    fail "/dev/net/tun could not be created (needs CAP_MKNOD / privileged)"
  fi
fi
[ -c /dev/net/tun ] && chmod 0666 /dev/net/tun 2>/dev/null
[ -c /dev/net/tun ] && log "/dev/net/tun OK" || fail "/dev/net/tun missing"

# -----------------------------------------------------------------------------
# 2. /dev/fuse — rclone, sshfs, AppImage.
# -----------------------------------------------------------------------------
if [ -c /dev/fuse ]; then
  chmod 0666 /dev/fuse 2>/dev/null || true
  log "/dev/fuse OK"
else
  fail "/dev/fuse missing"
fi

# -----------------------------------------------------------------------------
# 3. IP forwarding.
# -----------------------------------------------------------------------------
if sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1; then
  if [ "$(cat /proc/sys/net/ipv4/ip_forward)" = "1" ]; then
    log "ip_forward = 1 (verified)"
  else
    fail "ip_forward did not stick"
  fi
else
  fail "sysctl net.ipv4.ip_forward=1 failed"
fi

# -----------------------------------------------------------------------------
# 4. Firewall rules. Non-fatal by design: a bad iptables run must never block
#    the bridge from coming up. But we now SAY so instead of hiding it.
# -----------------------------------------------------------------------------
if [ -f .devcontainer/init-firewall.sh ]; then
  if bash .devcontainer/init-firewall.sh; then
    log "firewall rules applied ($(iptables -S 2>/dev/null | wc -l) rules)"
  else
    log "WARN: init-firewall.sh returned non-zero (non-fatal, bridge unaffected)"
  fi
else
  log "WARN: init-firewall.sh not found — skipping firewall"
fi

# -----------------------------------------------------------------------------
# 5. Services: sshd (:2222), cron, nginx (:80).
# -----------------------------------------------------------------------------
start_service ssh  || fail "sshd did not start"
start_service cron || fail "cron did not start"
if command -v nginx >/dev/null 2>&1; then
  start_service nginx || fail "nginx did not start"
else
  fail "nginx not installed"
fi

# -----------------------------------------------------------------------------
# 6. Docker-in-Docker.
# -----------------------------------------------------------------------------
if docker info >/dev/null 2>&1; then
  log "dockerd running ($(docker info --format '{{.ServerVersion}}' 2>/dev/null))"
else
  log "dockerd not up yet — starting via the dind init script"
  if [ -x /usr/local/share/docker-init.sh ]; then
    nohup /usr/local/share/docker-init.sh >/tmp/docker-init.log 2>&1 &
  fi
  for _ in $(seq 1 30); do
    docker info >/dev/null 2>&1 && break
    sleep 1
  done
  if docker info >/dev/null 2>&1; then
    log "dockerd started ($(docker info --format '{{.ServerVersion}}' 2>/dev/null))"
  else
    fail "dockerd did not come up within 30s"
  fi
fi

# -----------------------------------------------------------------------------
# 6b. opencode-unlimited: refresh from upstream, then bring the egress up.
#
# AUTO-UPDATE: setup-ouc.sh does `git pull --ff-only` against origin/main, so a
# plain Codespace restart is enough to pick up a new ouc release. It is a no-op
# when nothing changed.
#
# BOOTSTRAP: `ouc start` brings up the WARP SOCKS5 listener plus the HTTP bridge
# on 127.0.0.1:8080, which is the mode Stage 1 proved works in this container
# (no TUN needed). The daemon points opencode at that bridge via HTTPS_PROXY.
# -----------------------------------------------------------------------------
if [ -f .devcontainer/setup-ouc.sh ]; then
  bash .devcontainer/setup-ouc.sh || log "WARN: ouc refresh returned non-zero (non-fatal)"
fi

if command -v ouc >/dev/null 2>&1; then
  if ouc status --json 2>/dev/null | grep -q '"bridge_open": true'; then
    log "ouc: bridge already up on 127.0.0.1:8080"
  else
    log "ouc: starting supervisor (proxy mode)..."
    ouc start >/tmp/ouc-start.log 2>&1 || log "WARN: 'ouc start' returned non-zero"
    # Wait for the bridge to accept connections; give it up to 45s.
    for _ in $(seq 1 45); do
      if ouc status --json 2>/dev/null | grep -q '"bridge_open": true'; then break; fi
      sleep 1
    done
  fi

  OUC_JSON="$(ouc status --json 2>/dev/null || echo '{}')"
  if echo "$OUC_JSON" | grep -q '"bridge_open": true'; then
    OUC_EGRESS="$(echo "$OUC_JSON" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("egress",""))' 2>/dev/null)"
    OUC_BACKEND="$(echo "$OUC_JSON" | python3 -c 'import sys,json;print(json.load(sys.stdin)["backends"]["active"])' 2>/dev/null)"
    log "ouc: bridge up · backend=$OUC_BACKEND · egress=${OUC_EGRESS:-unknown}"
  else
    # Non-fatal on purpose: a dead tunnel must not take the C2 bridge with it.
    log "WARN: ouc bridge not up — opencode will use direct egress"
  fi
else
  log "WARN: ouc not installed yet (postCreate may still be running)"
fi

# -----------------------------------------------------------------------------
# 8. Honest assertions. No unconditional success message.
# -----------------------------------------------------------------------------
sleep 1
log "--- verification ---"

ss -lnt 2>/dev/null | grep -q ':2222' \
  && log "sshd :2222 LISTENING" \
  || fail "sshd NOT listening on :2222"

pgrep -x cron >/dev/null 2>&1 \
  && log "cron RUNNING (pid $(pgrep -x cron | head -1))" \
  || fail "cron NOT running"

code=$(curl -fsS -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1/ 2>/dev/null || echo 000)
[ "$code" = "200" ] \
  && log "nginx HTTP 200 on 127.0.0.1:80" \
  || fail "nginx NOT serving (http_code=$code)"

[ -c /dev/net/tun ] && log "TUN present" || fail "TUN missing"
[ -c /dev/fuse ]    && log "FUSE present" || fail "FUSE missing"

shm=$(df -h /dev/shm 2>/dev/null | awk 'NR==2{print $2}')
log "/dev/shm = ${shm:-unknown}"

sn=$(ulimit -Sn); hn=$(ulimit -Hn)
if [ "$sn" = "65535" ] && [ "$hn" = "65535" ]; then
  log "nofile soft/hard = $sn/$hn"
else
  log "WARN: nofile soft/hard = $sn/$hn (expected 65535/65535)"
fi

if command -v opencode >/dev/null 2>&1; then
  log "opencode: $(opencode --version 2>/dev/null || echo present)"
else
  log "WARN: opencode not on PATH — re-run: bash .devcontainer/setup.sh"
fi

# -----------------------------------------------------------------------------
# 9. Final word — conditional, and it tells the truth.
# -----------------------------------------------------------------------------
echo
if [ "$FAILED" -eq 0 ]; then
  log "All required VPS services verified: sshd:2222, cron, nginx:80, dockerd, TUN, FUSE."
  exit 0
else
  err "$FAILED required check(s) FAILED — box is NOT fully healthy."
  err "Run /usr/local/bin/vps-healthcheck for the full picture."
  exit 1
fi
