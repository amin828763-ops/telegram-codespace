#!/usr/bin/env bash
# =============================================================================
# init-firewall.sh — additive iptables rules for the unified VPS.
#
# Ported from the upstream vps-codespace-test devcontainer. Two changes:
#
#   1. IDEMPOTENT. The original used bare `iptables -A`, so every Codespace
#      boot appended another identical set of rules. postStart runs on *every*
#      start, so the list grew without bound. Each rule is now guarded with
#      `iptables -C` and only added when absent.
#
#   2. No default DROP policy is set anywhere. This script can only ever add
#      ACCEPT rules, so it cannot lock the bridge out of the network — which
#      matters because a firewall mistake here would cut the C2 daemon off
#      from the Worker and there would be no way back in.
# =============================================================================
set -uo pipefail

echo "[Firewall] Configuring iptables rules..."

add_rule() {
  # add_rule <chain> <rule...> — append only if not already present
  local chain="$1"; shift
  if iptables -C "$chain" "$@" 2>/dev/null; then
    return 0   # already there
  fi
  iptables -A "$chain" "$@" 2>/dev/null
}

# 1. Loopback — essential for the Codespaces internal proxy and VS Code IPC.
add_rule INPUT  -i lo -j ACCEPT
add_rule OUTPUT -o lo -j ACCEPT

# 2. Established/related, so outbound requests keep working.
add_rule INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

# 3. Service ports.
for p in 2222 80 443 3000 8080; do
  add_rule INPUT -p tcp --dport "$p" -j ACCEPT
done

echo "[Firewall] ${#} rules evaluated; current rule count: $(iptables -S 2>/dev/null | wc -l)"

# Print the live table only when asked (it is noisy at boot).
if [ "${FIREWALL_VERBOSE:-0}" = "1" ]; then
  iptables -L -n -v
fi
