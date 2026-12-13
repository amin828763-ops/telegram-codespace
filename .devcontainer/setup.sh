#!/usr/bin/env bash
# =============================================================================
# setup.sh — postCreateCommand (runs ONCE per Codespace creation).
#
# Based on the upstream vps-codespace-test devcontainer, hardened per live
# verification findings:
#
#   DEFECT 1  The systemctl shim is re-asserted as the FIRST action, before any
#             network operation. In the original it was step 2, *after* a 215 MB
#             download, so an interrupted postCreate left the Microsoft no-op
#             stub in place and every later `systemctl start` silently no-oped.
#
#   DEFECT 2  The opencode install is guarded and non-fatal. In the original a
#             stalled download aborted the script under `set -e`, so the shim,
#             the SSH keys and everything after it never ran. Now a failed
#             download warns and continues; a re-run is an instant no-op.
#
# The script is idempotent: running it twice changes nothing and takes ~0s.
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSPACE="$(cd "$HERE/.." && pwd)"
SHIM_SRC="$HERE/systemctl-shim.sh"
SHIM_DST="/usr/local/bin/systemctl"

log() { printf '[Setup] %s\n' "$*"; }

# =============================================================================
# STEP 1 (was step 2) — install the intelligent systemctl shim FIRST.
# No network calls above this line, ever.
# =============================================================================
log "1. Installing intelligent systemctl shim (before any network access)..."
if [ -f "$SHIM_SRC" ]; then
  if ! head -5 "$SHIM_DST" 2>/dev/null | grep -q 'Intelligent systemctl shim'; then
    # Preserve the Microsoft stub once, for auditability, then replace it.
    if [ -f "$SHIM_DST" ] && [ ! -f "${SHIM_DST}.ms-stub" ]; then
      cp -a "$SHIM_DST" "${SHIM_DST}.ms-stub" 2>/dev/null || true
      log "   preserved original stub as ${SHIM_DST}.ms-stub"
    fi
    install -m 0755 "$SHIM_SRC" "$SHIM_DST"
    log "   shim installed"
  else
    log "   shim already intelligent (idempotent no-op)"
  fi
else
  log "   WARN: $SHIM_SRC missing — leaving existing $SHIM_DST in place"
fi

# Hard assertion: never let a silent stub through again.
if ! head -5 "$SHIM_DST" 2>/dev/null | grep -q 'Intelligent systemctl shim'; then
  log "   FATAL: $SHIM_DST is not the intelligent shim. Boot will not be reliable."
  exit 1
fi

# =============================================================================
# STEP 2 — opencode (215 MB). Guarded, retried, and NON-FATAL.
# =============================================================================
log "2. Installing OpenCode (idempotent, non-fatal)..."
OPENCODE_BIN="/root/.opencode/bin/opencode"

install_opencode() {
  local attempts=0
  while [ "$attempts" -lt 3 ]; do
    attempts=$((attempts+1))
    log "   attempt $attempts/3: downloading installer..."
    if ! curl -fsSL --connect-timeout 20 --max-time 120 \
           -o /tmp/opencode-install.sh https://opencode.ai/install; then
      log "   attempt $attempts failed (installer download)"
      sleep $((attempts * 3))
      continue
    fi
    if bash /tmp/opencode-install.sh >/tmp/opencode-install.log 2>&1; then
      if [ -x "$OPENCODE_BIN" ]; then
        log "   installed: $("$OPENCODE_BIN" --version 2>/dev/null || echo unknown)"
        return 0
      fi
    fi
    log "   attempt $attempts failed (installer run)"
    sleep $((attempts * 3))
  done
  return 1
}

if [ -x "$OPENCODE_BIN" ]; then
  log "   already installed: $("$OPENCODE_BIN" --version 2>/dev/null || echo unknown) — skipping"
else
  if install_opencode; then
    :
  else
    # DEFECT 2: NOT fatal. Everything below still runs, and a later re-run of
    # this script (or start-services.sh) will pick it up.
    log "   WARN: opencode install failed after 3 attempts — continuing."
    log "         Re-run: bash .devcontainer/setup.sh"
  fi
fi

# Symlink regardless of how it arrived (idempotent, always correct target).
if [ -x "$OPENCODE_BIN" ]; then
  ln -sfn "$OPENCODE_BIN" /usr/local/bin/opencode
  log "   /usr/local/bin/opencode -> $OPENCODE_BIN"
fi

# =============================================================================
# STEP 2b — opencode-unlimited (ouc) + its WARP / Psiphon runtime.
#
# Same script runs on every boot from start-services.sh, so the first pass
# installs and every later pass is a `git pull --ff-only` no-op.
# =============================================================================
log "2b. Installing/updating opencode-unlimited (ouc)..."
if [ -f "$HERE/setup-ouc.sh" ]; then
  bash "$HERE/setup-ouc.sh" --install-opencode || log "   WARN: ouc setup returned non-zero (non-fatal)"
else
  log "   WARN: setup-ouc.sh missing"
fi

# =============================================================================
# STEP 3 — nofile/nproc for anything that missed the profile scripts.
# =============================================================================
log "3. Confirming fd/process limits..."
for f in /etc/security/limits.conf /etc/profile.d/99-vps-limits.sh; do
  if [ -f "$f" ] && grep -q 65535 "$f"; then
    log "   $f ok"
  else
    log "   WARN: $f missing or lacks 65535 (image should have baked it)"
  fi
done

# =============================================================================
# STEP 4 — import GitHub SSH keys for passwordless root SSH.
# =============================================================================
log "4. Importing GitHub SSH keys for root login..."
GH_USER="${C2_GITHUB_USER:-}"
mkdir -p /root/.ssh && chmod 700 /root/.ssh
if [ -n "$GH_USER" ] && curl -fsSL --connect-timeout 15 --max-time 30 \
     "https://github.com/${GH_USER}.keys" -o /tmp/gh_user_keys 2>/dev/null \
   && [ -s /tmp/gh_user_keys ]; then
  touch /root/.ssh/authorized_keys
  chmod 600 /root/.ssh/authorized_keys
  added=0
  while IFS= read -r k; do
    [ -z "$k" ] && continue
    if ! grep -qxF "$k" /root/.ssh/authorized_keys; then
      printf '%s\n' "$k" >> /root/.ssh/authorized_keys
      added=$((added+1))
    fi
  done < /tmp/gh_user_keys
  log "   imported $added key(s) for ${GH_USER}"
else
  log "   no C2_GITHUB_USER configured — skipping GitHub SSH key import (optional)"
fi
rm -f /tmp/gh_user_keys

# =============================================================================
# STEP 5 — workspace hygiene. .gitignore is already correct in the repo, so we
# never append to it (that is what left it permanently " M" on the old box).
# =============================================================================
log "5. Verifying workspace hygiene..."
if [ -d "$WORKSPACE/.git" ]; then
  for pat in '.bridge_secret' '.daemon_known_good.py' '__pycache__/'; do
    if grep -qxF -- "$pat" "$WORKSPACE/.gitignore" 2>/dev/null; then
      log "   .gitignore covers $pat"
    else
      log "   WARN: .gitignore does not cover $pat (fix in the repo, not on the box)"
    fi
  done
else
  log "   WARN: $WORKSPACE is not a git checkout"
fi

# =============================================================================
log "6. Post-start verification..."
if [ -x /usr/local/bin/vps-healthcheck ]; then
  /usr/local/bin/vps-healthcheck || log "   (services are started by start-services.sh in postStart)"
fi

log "Provisioning complete. OpenCode version: $("$OPENCODE_BIN" --version 2>/dev/null || echo 'NOT INSTALLED')"
exit 0
