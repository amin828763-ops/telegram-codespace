# Contributing

Thanks for taking the time to improve Telegram Codespace.

## Development setup

1. Fork the repository and create a Codespace from your fork.
2. The devcontainer provisions the root VPS and the daemon scaffolding.
3. Run the checks before opening a PR:

   ```bash
   bash scripts/check.sh
   ```

4. For runtime work, run the installer against a **test** Cloudflare account and
   a **test** Telegram bot. Never point a development branch at the bot or
   Codespace you rely on.

## What to work on

- Bug reports with a reproducible command and the relevant log lines
  (`/tmp/bridge/guardian.log`, `start-daemon.log`, Worker logs).
- Small, focused pull requests. Avoid mixing refactors with behaviour changes.
- Documentation fixes are welcome; keep examples copy-pasteable.

## Style

- Python: standard library only for the daemon and guardian. Keep it Python 3.10
  compatible.
- Shell: `set -euo pipefail`, quote variables, prefer `printf` over `echo`.
- JavaScript: the Worker is a single module; keep it dependency-free and
  compatible with the Workers runtime.
- Comments explain *why*, not *what*. Preserve the existing operational notes
  when moving code.

## Pull requests

- Describe the failure mode and how you verified the fix.
- Include the output of `bash scripts/check.sh`.
- Do not commit secrets, account ids, chat ids, worker URLs, or personal repo
  names. Use placeholders in examples.
- If a change affects the bridge protocol, update `docs/ARCHITECTURE.md` and the
  configuration table in `README.md`.

## Security

Do not open public issues for vulnerabilities. Follow [SECURITY.md](SECURITY.md).
