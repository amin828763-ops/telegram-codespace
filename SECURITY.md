# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Use GitHub's private vulnerability reporting on this repository
(**Security → Advisories → Report a vulnerability**) with:

- a description of the issue and its impact;
- the affected file(s) and, if possible, a minimal reproducer;
- the version/commit you tested.

You can expect an acknowledgement within a few days. Please allow time for a fix
before public disclosure.

## Scope

This project intentionally gives a Telegram chat **root** control of a GitHub
Codespace. The following are deployment responsibilities, not vulnerabilities in
the project itself:

- choosing a weak bot token or exposing it;
- adding other people to the controlling Telegram chat;
- exposing `.bridge_secret`, `.env` or a Cloudflare/GitHub token;
- running the template in a public repository with personal identifiers;
- granting the GitHub PAT more scopes than necessary.

Reports that are in scope include authentication bypasses in the Worker,
command injection that crosses the intended operator boundary, secret leakage in
logs/output, and guardian rollback failures.

See [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) for the full model.
