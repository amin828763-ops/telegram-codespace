
<div align="center">

# Telegram Codespace

**A persistent root Linux box you control from Telegram — running inside a GitHub Codespace.**

[![CI](https://github.com/amin828763-ops/telegram-codespace/actions/workflows/ci.yml/badge.svg)](https://github.com/amin828763-ops/telegram-codespace/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/python-3.10%2B-blue.svg)](https://www.python.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-orange.svg)](https://workers.cloudflare.com/)

</div>

Telegram Codespace turns a disposable GitHub Codespace into a long-lived root
VPS with a chat interface. The Codespace makes **only outbound connections** —
there is no inbound port, no public IP, and no SSH required. You message a bot;
the bot runs commands in a persistent PTY as `root`.

It is built for the small, useful things a phone is bad at: checking a deploy,
installing a package, tailing a log, running an AI agent, or keeping a dev box
warm while you are away from a laptop.

---

## Why this exists

A Codespace is a free, disposable Linux container with 2 cores, 8 GB RAM and
32 GB of disk. It normally sleeps when you close the editor. This project adds
the missing pieces to use one as a real remote machine:

- **Reachability without exposure.** Cloudflare Workers + D1 act as the message
  bus, so the Codespace never accepts an inbound connection.
- **Persistence.** A PTY-backed shell survives commands, interactive programs,
  and the bot's own restarts. The guardian rolls back a broken daemon.
- **An actual control surface.** Buttons, file upload/download, node lifecycle,
  keep-alive, quota telemetry and an optional AI mode — all inside Telegram.
- **A reproducible image.** The devcontainer bakes in root, Docker-in-Docker,
  TUN/TAP, FUSE, nginx, sshd and the service shims, so the box is the same every
  time.

---

## Architecture

```mermaid
flowchart LR
    U[Telegram chat] <-- webhook --> W[Cloudflare Worker]
    W <-- Bot API --> U
    W <--> DB[(D1 queue)]
    D[Codespace daemon] -- long-poll --> W
    D --> G[guardian.py]
    G --> P[Persistent root PTY]
    P --> S[apt · docker · sshd · nginx · opencode]
```

1. Telegram delivers an update to the Worker's `/webhook`.
2. The Worker validates the webhook secret and stores the command in D1.
3. `codespace_daemon.py` long-polls `/poll`, claims the command and runs it in a
   persistent root PTY.
4. Output is posted back through the Worker as Telegram HTML.
5. `guardian.py` supervises the daemon and restores the last known-good build if
   a change breaks it.

Because the daemon polls outward, the Codespace works from behind NAT, needs no
port forwarding, and stays reachable while the editor is closed.

---

## Features

| Area | What you get |
|---|---|
| **Shell** | Persistent root PTY, adaptive polling (400 ms hot / 2.5 s idle), inline fast-path for short commands, interactive stdin, `/send`, `/cancel`, `/kill`, `/peek`, `/key`, stall watchdog. |
| **Telegram UX** | HTML replies with copyable output, long-output splitting, two-message delivery (ack + result), inline keyboards, command progress. |
| **Files** | `tg-send <path>` installs a real file into the chat; outbound files are indexed in a Cloud Vault by Telegram `file_id` so they can be re-delivered while the node is offline. Directories are archived automatically. |
| **AI mode** | Optional `opencode` agent runs through `opencode-unlimited` (WARP / Psiphon egress), with model picker, session catalogue and streamed reasoning bubbles. |
| **Nodes** | Start, stop, wake and inspect Codespaces from chat; keep-alive scheduling; core-hour/quota telemetry. |
| **Accounts** | Switch the GitHub account (and provision `<login>/<repo>`) or Cloudflare credentials from the bot. |
| **VPS** | Debian/Ubuntu toolchain, `/dev/net/tun`, `/dev/fuse`, 4 GB `/dev/shm`, `nofile=65535`, Docker-in-Docker, sshd on `:2222`, nginx on `:80`, cron. |
| **Resilience** | Guardian preflight, probation, capped backoff, quarantine and rollback; honest post-start assertions instead of unconditional "success". |
| **Security** | One allowlisted chat, `BRIDGE_SECRET` bearer auth, Telegram webhook secret, secret redaction, no credentials in git. |

---

## Quick start

### 0. Prerequisites

| Requirement | Notes |
|---|---|
| GitHub account with Codespaces | 2-core machine, 8 GB RAM, 32 GB disk. The free tier includes 120 core-hours/month; a 2-core box burns 2 core-hours per wall-clock hour. |
| Telegram bot | Create one with [@BotFather](https://t.me/BotFather) and keep the token. |
| Cloudflare account | Free Workers + D1 is enough. Create an API token with **Workers Scripts:Edit**, **D1:Edit** and **Account Settings:Read**. |
| GitHub PAT | Recommended. Classic token with `repo` and `codespace` scopes. The Worker uses it to manage nodes, and the installer uses it to set Codespaces secrets. |

### 1. Create your repository

Use this repository as a template (or fork it). **Private is recommended** if
you intend to customise it with your own account or infrastructure names.

### 2. Open it in a Codespace

Create a Codespace from your copy. The devcontainer builds a privileged root
container and starts the VPS services automatically. On the first boot the
bridge is intentionally **not** configured yet.

### 3. Run the installer

In the Codespace terminal:

```bash
bash scripts/install.sh
```

The wizard:

- creates a D1 database and applies the schema;
- deploys the Worker with your Telegram/GitHub configuration;
- sets the Telegram webhook (with a secret token);
- writes `.bridge_secret` and `.worker_url` locally;
- stores `BRIDGE_SECRET` and `WORKER_URL` as Codespaces secrets for future
  zero-touch boots;
- starts the daemon and verifies the round trip.

You can re-run it with new values at any time. Everything it needs is also
documented in [docs/SETUP.md](docs/SETUP.md) if you prefer to deploy manually.

### 4. Talk to your bot

Open the bot link printed by the installer, send `/start`, and use the buttons.
Any plain text message is executed as a shell command.

> **Warning:** this is a root shell reachable from a chat app. Keep the bot
> private, keep `ADMIN_CHAT_ID`/`ALLOWED_CHAT_ID` pinned to your own account, and
> never share the bridge secret. See [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).

---

## Configuration

The Worker receives configuration through Cloudflare bindings. The installer
sets them; manual deployments can set the same values in `wrangler.toml`.

| Binding | Kind | Purpose |
|---|---|---|
| `DB` | D1 | Command queue, outbox, telemetry, file vault, UI state. |
| `TELEGRAM_BOT_TOKEN` | secret | Bot API authentication. |
| `WEBHOOK_SECRET` | secret | Validates `X-Telegram-Bot-Api-Secret-Token`. |
| `BRIDGE_SECRET` | secret | Bearer token for the daemon ↔ Worker bridge and file uploads. |
| `AGENT_SECRET` | secret | Internal/agent API authentication. |
| `GITHUB_PAT` | secret | Codespace lifecycle, repo provisioning, contents/secrets. |
| `ADMIN_CHAT_ID` | var | The only chat allowed to command the bot. |
| `ALLOWED_CHAT_ID` | var | Alias kept for deployments that separate the two. |
| `GITHUB_OWNER`, `GITHUB_REPO` | var | Repository this deployment manages. |
| `CODESPACE_NAME` | var | Default node for `/status`, start/stop and keep-alive. |
| `WORKER_NAME`, `WORKER_URL` | var | Worker identity and public base URL. |
| `CF_ACCOUNT_ID` | var | Account used by node/quota helpers. |
| `C2_WORKSPACE` | var (optional) | Overrides the Codespace workspace path (defaults to `/workspaces/<repo>`). |
| `CF_API_EMAIL`, `CF_API_KEY`, `CF_API_TOKEN` | secret (optional) | Only for the Cloudflare account-switcher feature. |

The daemon reads `BRIDGE_SECRET` and `WORKER_URL` from the environment, from
`/workspaces/.codespaces/shared/.user-secrets.json` (repository secrets), or from
`.bridge_secret` / `.worker_url` in the workspace, in that order.

---

## Day-to-day usage

| Action | How |
|---|---|
| Run a command | Send it as a plain message. |
| Interrupt | `/cancel` (Ctrl+C) or `/kill` (kill the process group and restart the PTY). |
| Inspect | `/peek` shows the live terminal screen. |
| Send input | Send plain text while a command runs, or `/send <text>`. |
| Send keys | `/key ctrl-c`, `/key enter`, … |
| Check node | `/status`, or the **Nodes** card. |
| Stop safely | `/stop` commits and pushes a checkpoint, then stops the Codespace. |
| Send a file | `tg-send /path/to/file` (or a directory — it is archived). |
| AI mode | Open the mode keyboard and switch to **AI**; the agent runs through `opencode`. |

See [docs/OPERATIONS.md](docs/OPERATIONS.md) for the full runbook.

---

## Repository layout

```
.devcontainer/        Root VPS image, service boot, daemon launch, shims
codespace_daemon.py   Long-poll bridge, persistent PTY, AI/file/session logic
guardian.py           Self-healing supervisor with known-good rollback
worker.js             Cloudflare Worker: Telegram webhook, D1 queue, UI, nodes
deploy/schema.sql     D1 schema (idempotent application)
scripts/              Installer and deployment helpers
docs/                 Setup, architecture, operations, security, troubleshooting
```

---

## Documentation

- [docs/SETUP.md](docs/SETUP.md) — step-by-step setup, manual path, secrets.
- [docs/SETUP.fa.md](docs/SETUP.fa.md) — راهنمای گام‌به‌گام فارسی برای شروع از صفر.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — components, data flow, failure model.
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — daily use, updates, recovery, quotas.
- [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) — threat model and hardening.
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — symptoms and fixes.
- [docs/FAQ.md](docs/FAQ.md) — common questions.

---

## Cost and limits

- A Codespace 2-core machine consumes **2 core-hours per wall-clock hour**.
- The free plan includes **120 core-hours/month** (60 wall-clock hours on a
  2-core box). Keep-alive consumes that budget — use it deliberately.
- Codespaces stop after the configured idle timeout (default 240 minutes).
- D1 and Workers free tiers are sufficient for a single operator, but the
  Worker meters D1 reads/writes and reports quota pressure in chat.

This project is a personal control plane, not a hardened multi-tenant service.
Run it on an account you control, with a bot only you can message.

---

## Contributing

Issues and pull requests are welcome. Start with
[CONTRIBUTING.md](CONTRIBUTING.md) and run `bash scripts/check.sh` before
opening a PR. For security reports, please follow [SECURITY.md](SECURITY.md)
instead of opening a public issue.

---

## License

MIT © Telegram Codespace contributors. See [LICENSE](LICENSE).

The devcontainer service pattern is based on the
[`vps-codespace-test`](https://github.com/aminmozaffari23-cmyk/vps-codespace-test)
work; the optional AI egress layer uses
[`opencode-unlimited`](https://github.com/aminmozaffari23-cmyk/opencode-unlimited).
