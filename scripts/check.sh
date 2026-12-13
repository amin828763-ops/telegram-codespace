#!/usr/bin/env bash
# Local/CI checks: Python syntax, shell syntax, Worker syntax, secret scan.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "==> python"
python3 -m py_compile codespace_daemon.py guardian.py scripts/d1_apply.py

echo "==> shell"
status=0
while IFS= read -r f; do
  bash -n "$f" || status=1
done < <(git ls-files '*.sh'; printf '%s\n' '.devcontainer/tg-send')
[ "$status" -eq 0 ] || exit 1

echo "==> worker"
if command -v node >/dev/null 2>&1; then
  node --input-type=module --check < worker.js
else
  echo "    node not found; skipping worker syntax check"
fi

echo "==> secrets"
bash scripts/check-secrets.sh

echo "all checks passed"
