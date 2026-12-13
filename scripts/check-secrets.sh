#!/usr/bin/env bash
# Fail if token-shaped material is committed to the repository.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "check-secrets: not a git repository" >&2
  exit 1
fi

# Real token shapes. Placeholders and regex literals do not match.
PATTERN='(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,}|[0-9]{8,12}:[A-Za-z0-9_-]{35}|cfut_[A-Za-z0-9]{40,}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)'

if git grep -nEI "$PATTERN" -- . >/tmp/c2-secret-hits 2>/dev/null; then
  echo "Possible committed credential(s):" >&2
  cat /tmp/c2-secret-hits >&2
  rm -f /tmp/c2-secret-hits
  exit 1
fi
rm -f /tmp/c2-secret-hits

for f in .env .bridge_secret .worker_url; do
  if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then
    echo "refusing to continue: $f is tracked" >&2
    exit 1
  fi
done

echo "no credential patterns found"
