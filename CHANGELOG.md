# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-13

### Added

- Public distribution of the Telegram ↔ Codespace bridge.
- One-command installer: D1 creation, schema, Worker deploy, Telegram webhook,
  local bridge state, Codespaces secrets, daemon start and smoke test.
- Cloudflare Worker control plane: webhook validation, command/outbox queues,
  HTML replies, node lifecycle, keep-alive, quota telemetry and file vault.
- Persistent root PTY daemon with interactive stdin, cancellation, peeking,
  file transfer, sessions and optional AI mode.
- `guardian.py` with preflight, probation, quarantine and rollback.
- Privileged devcontainer: Docker-in-Docker, TUN/TAP, FUSE, nginx, sshd,
  systemctl shim and raised descriptor limits.
- Documentation and CI checks.
