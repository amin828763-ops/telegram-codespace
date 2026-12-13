# Architecture

Telegram Codespace is a three-part bridge: a Cloudflare Worker (the control
plane), a D1 database (queue and shared state), and a Python daemon inside a
Codespace (the runtime). Every connection is outbound from the Codespace.

## Overview

```text
Telegram ──webhook──▶ Worker ──▶ D1 (commands, outbox, vault, state)
                        ▲                    │
                        │  GET /poll         │
                        ▼                    ▼
                  codespace_daemon.py ──▶ persistent root PTY
                        ▲
                        │ supervise / rollback
                     guardian.py
```

The Worker is the only component with a public ingress. The daemon polls it, so
the Codespace needs no inbound ports. D1 is the queue, so a stopped Codespace
does not lose commands.

## Components

### Worker (`worker.js`)

A single dependency-free module Worker bound to D1 as `DB`. Responsibilities:

- validate Telegram's `X-Telegram-Bot-Api-Secret-Token` and the chat allowlist;
- accept commands, store them in `commands`, and hand them out via `/poll`;
- receive results and outbox messages, deduplicate them, and send them to the
  Bot API;
- register and re-deliver files through a `file_id` vault;
- expose `/agent/*` management routes protected by `AGENT_SECRET`;
- provide `/bootstrap` for zero-touch secret discovery;
- run a five-minute cron for outbox draining, wake-ups and cleanup.

Key routes:

| Route | Auth | Purpose |
|---|---|---|
| `POST /webhook` | webhook secret + chat id | Telegram ingress. |
| `GET /poll` | `BRIDGE_SECRET` | Claim the next command. |
| `POST /ack` | `BRIDGE_SECRET` | Mark a command complete. |
| `POST /upload` | `BRIDGE_SECRET` | Send a file from the node. |
| `GET /file/download` | `BRIDGE_SECRET` | Re-deliver a vaulted file. |
| `GET /bootstrap` | `BRIDGE_SECRET` | Return Worker URL and bridge secret. |
| `POST /agent/*` | `AGENT_SECRET` | Health, quota, outbox, node control. |
| `GET /keepalive` | cron | Keep-alive and housekeeping. |

### D1 schema (`deploy/schema.sql`)

| Table | Purpose |
|---|---|
| `commands` | Inbound queue with `priority`, `status`, `claimed_at`, `scenario`. |
| `bot_outbox` | Outbound Telegram calls (`method`, `payload`, `entities`, status). |
| `file_vault` | Telegram file ids by unique id and direction. |
| `ui_state` | Active mode, model, session, Codespace target, keep-alive state. |
| `quota_ledger` | Monthly Codespace core-second accounting. |
| `telemetry` | Egress IP, backend, session and wall-clock metrics. |
| `d1_meter` | Read/write counters used to report quota pressure. |
| `scenarios` | Named task runs with status and timing. |
| `_cf_KV` | Reserved compatibility table. |

Schema application is idempotent (`CREATE TABLE IF NOT EXISTS`), and every
`ALTER TABLE` in `scripts/d1_apply.py` tolerates a duplicate column error.

### Daemon (`codespace_daemon.py`)

Runs as root inside the Codespace. It:

1. Loads `BRIDGE_SECRET` and `WORKER_URL` (environment, Codespaces user
   secrets, or `.bridge_secret` / `.worker_url`).
2. Long-polls `/poll` with adaptive delays (fast while work is flowing, slower
   when idle).
3. Runs the command in a persistent PTY, with a live scrollback buffer.
4. Posts output to the Worker, which renders and sends it to Telegram.
5. Handles interactive input, cancellation, terminal snapshots and file
   transfers.
6. Optionally routes an AI mode through `opencode` / `opencode-unlimited`.
7. Persists enough state to survive a daemon restart without losing the shell.

### Guardian (`guardian.py`)

A supervisor that protects against bad deploys:

- compiles the daemon before launching it;
- runs new versions on probation and promotes only after they survive;
- keeps `/tmp/bridge/last-known-good.py` as the rollback target;
- quarantines repeatedly failing versions;
- backs off exponentially, with a cap, so a broken node does not spin.

`start-daemon.sh` seeds the known-good copy before the first launch.

### Devcontainer (`.devcontainer/`)

A privileged Ubuntu container that behaves like a small VPS:

- root user, TUN/TAP, FUSE, Docker-in-Docker, 65k file descriptors;
- sshd on `:2222`, nginx on `:80`, cron;
- a systemctl shim for scripts that expect systemd;
- `tg-send` installed on `PATH`;
- `postCreate` provisions tooling; `postStart` boots services, then the
  daemon.

The devcontainer also installs the optional `opencode` CLI and the
`opencode-unlimited` wrapper. AI mode is optional; the bridge works without it.

## Message flow

### Command

1. Telegram calls `POST /webhook`.
2. The Worker verifies the secret, checks the chat id, inserts into `commands`,
   and returns `200` immediately.
3. The daemon calls `GET /poll` and atomically claims the oldest pending row.
4. The daemon writes the command to the PTY and streams output.
5. The Worker queues rendered messages in `bot_outbox` and sends them. The
   daemon calls `/ack`.

### File

1. The daemon sends bytes to `POST /upload` with the bridge bearer token.
2. The Worker calls `sendDocument`, stores the `file_id` in `file_vault`, and
   returns the message id.
3. `GET /file/download?id=…` re-sends the file without the node being online.

### Zero-touch boot

A Codespace created by the Worker receives `BRIDGE_SECRET` and `WORKER_URL` as
repository secrets. `start-daemon.sh` reads
`/workspaces/.codespaces/shared/.user-secrets.json`, materialises
`.bridge_secret` (0600), and starts the guardian. If the secret is not
propagated yet, the daemon retries; `/bootstrap` is the fallback.

## Authentication

| Caller | Credential | Compared |
|---|---|---|
| Telegram | `X-Telegram-Bot-Api-Secret-Token` | timing-safe |
| Daemon | `Authorization: Bearer <BRIDGE_SECRET>` | timing-safe |
| Agent clients | `Authorization: Bearer <AGENT_SECRET>` | timing-safe |
| Operator | Telegram chat id | string equality against allowlist |

`BRIDGE_SECRET_PREV` is accepted during rotation so a running daemon can be
updated without downtime.

## Failure model

- **Daemon crash:** guardian restarts it; the PTY is recreated.
- **Bad daemon update:** probation fails, guardian restores the known-good copy.
- **Worker error:** the daemon backs off and retries; commands stay in D1.
- **Telegram outage:** outbox rows remain `pending` and are retried.
- **Stopped Codespace:** the Worker can wake it and queue work meanwhile.
- **Lost secret:** `/bootstrap` and repository secrets recover it; otherwise the
  installer rewrites it.

## Design boundaries

- One operator chat per deployment. Multi-user access is not supported by
  design.
- The Worker never executes shell commands. It only queues and renders.
- D1 retains a bounded history; large files live in Telegram itself.
- The root shell is reachable only through the bot; there is no inbound port.
