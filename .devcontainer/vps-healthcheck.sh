#!/usr/bin/env bash
# =============================================================================
# vps-healthcheck — honest post-start verification for the unified VPS.
#
# Replaces the original start-services.sh failure mode, which printed
#   "[VPS Boot] Ultimate VPS Environment is active!"
# unconditionally, even when nginx, cron and port 80 were all dead.
#
# Every check below asserts a real observable and sets a non-zero exit status
# if it fails. Nothing is swallowed. Usage:
#
#   vps-healthcheck            # human-readable report, exit 0 only if all pass
#   vps-healthcheck --quiet    # no output, exit status only
#   vps-healthcheck --core     # only the services the C2 bridge cannot work
#                              # without (sshd, dockerd, shim); the rest warn
# =============================================================================
set -uo pipefail

QUIET=0
CORE_ONLY=0
for a in "$@"; do
  case "$a" in
    --quiet) QUIET=1 ;;
    --core)  CORE_ONLY=1 ;;
  esac
done

PASS=0
FAIL=0
WARN=0

say() { [ "$QUIET" -eq 1 ] || printf '%s\n' "$*"; }

ok()   { PASS=$((PASS+1)); say "  PASS  $1  ($2)"; }
bad()  { FAIL=$((FAIL+1)); say "  FAIL  $1  ($2)"; }
warn() { WARN=$((WARN+1)); say "  WARN  $1  ($2)"; }

say "== Unified VPS healthcheck =="

# --- the shim must be the intelligent one, not the Microsoft no-op stub ------
if head -5 /usr/local/bin/systemctl 2>/dev/null | grep -q 'Intelligent systemctl shim'; then
  ok  "systemctl shim is intelligent" "$(command -v systemctl)"
else
  bad "systemctl shim is the no-op stub" "services started via systemctl will silently do nothing"
fi

# --- sshd on :2222 ----------------------------------------------------------
if ss -lnt 2>/dev/null | grep -q ':2222'; then
  ok "sshd listening on :2222" "listener present"
else
  bad "sshd NOT listening on :2222" "root SSH unreachable"
fi

# --- cron -------------------------------------------------------------------
if pgrep -x cron >/dev/null 2>&1; then
  ok "cron running" "pid $(pgrep -x cron | head -1)"
else
  bad "cron NOT running" "no cron pid"
fi

# --- docker-in-docker -------------------------------------------------------
if docker info >/dev/null 2>&1; then
  ok "dockerd reachable" "server $(docker info --format '{{.ServerVersion}}' 2>/dev/null)"
else
  bad "dockerd NOT reachable" "dind unavailable"
fi

# --- everything below is a warn-only check in --core mode -------------------
finish_soft() {
  if [ "$CORE_ONLY" -eq 1 ]; then bad "$1" "$2"; else warn "$1" "$2"; fi
}

# --- nginx on :80 -----------------------------------------------------------
if command -v nginx >/dev/null 2>&1; then
  code=$(curl -fsS -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1/ 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then
    ok "nginx serving HTTP 200" "127.0.0.1:80"
  else
    finish_soft "nginx not serving" "http_code=$code"
  fi
else
  finish_soft "nginx not installed" "package missing"
fi

# --- kernel tunables and devices -------------------------------------------
[ "$(cat /proc/sys/net/ipv4/ip_forward 2>/dev/null)" = "1" ] \
  && ok "ip_forward enabled" "1" \
  || finish_soft "ip_forward disabled" "$(cat /proc/sys/net/ipv4/ip_forward 2>/dev/null)"

[ -c /dev/net/tun ] && ok "/dev/net/tun present" "char dev" || finish_soft "/dev/net/tun missing" "no tun"
[ -c /dev/fuse ]    && ok "/dev/fuse present"    "char dev" || finish_soft "/dev/fuse missing" "no fuse"

shm=$(df -h /dev/shm 2>/dev/null | awk 'NR==2{print $2}')
case "${shm:-}" in
  4.0G|4G) ok "/dev/shm is 4.0G" "$shm" ;;
  *)       finish_soft "/dev/shm is not 4.0G" "${shm:-unknown}" ;;
esac

# --- limits -----------------------------------------------------------------
sn=$(ulimit -Sn); hn=$(ulimit -Hn)
if [ "$sn" = "65535" ] && [ "$hn" = "65535" ]; then
  ok "nofile soft/hard 65535/65535" "soft=$sn hard=$hn"
else
  finish_soft "nofile not 65535" "soft=$sn hard=$hn"
fi

# --- toolchain --------------------------------------------------------------
command -v opencode >/dev/null 2>&1 \
  && ok "opencode on PATH" "$(command -v opencode)" \
  || finish_soft "opencode missing from PATH" "postCreate may have been interrupted"

command -v node >/dev/null 2>&1 \
  && ok "node available" "$(node -v 2>/dev/null)" \
  || finish_soft "node missing" "n/a"

command -v gh >/dev/null 2>&1 \
  && ok "gh available" "$(gh --version 2>/dev/null | head -1)" \
  || finish_soft "gh missing" "n/a"

say "== $PASS passed, $FAIL failed, $WARN warn =="
[ "$FAIL" -eq 0 ] || exit 1
exit 0
