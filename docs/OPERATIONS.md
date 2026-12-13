# Operations

This is the day-to-day runbook for a deployed Telegram Codespace.

## Daily use

| Action | How |
|---|---|
| Run a command | Send plain text. |
| Interrupt | `/cancel` (Ctrl+C) or `/kill` (kill group, new shell). |
| Inspect the screen | `/peek` |
| Send input | Type while a command runs, or `/send <text>`. |
| Send keys | `/key ctrl-c`, `/key enter`, … |
| Send a file | `tg-send /path/to/file` |
| Node status | `/status` or the Nodes card. |
| Stop safely | `/stop` (checkpoint, then stop the Codespace). |
| AI mode | Switch mode in the keyboard; `/ai` toggles. |

## Logs

| Path | Contents |
|---|---|
| `/tmp/bridge/guardian.out` | Guardian JSON events: spawn, probation, promotion, rollback. |
| `/tmp/bridge/start-daemon.log` | Boot-time secret discovery and guardian start. |
| `/tmp/bridge/daemon.log` | Daemon stdout/stderr (if enabled). |
| `journalctl -t` | Container services, when the systemctl shim is active. |

`tail -f /tmp/bridge/guardian.out` is the first stop for any "the bot stopped
responding" report.

## Updating

### Worker

```bash
bash scripts/deploy-worker.sh
```

This uploads a new version, promotes it, re-asserts the cron and checks the
live deployment id.

### Daemon

```bash
GH_TOKEN=... CODESPACE_NAME=... bash scripts/deploy-daemon.sh
```

The script starts the node if needed, transfers the file with a checksum,
restarts only the daemon, and waits for the guardian to promote the new build.

### Schema

```bash
CF_ACCOUNT_ID=... CF_API_TOKEN=... D1_DATABASE_ID=... \
  python3 scripts/d1_apply.py deploy/schema.sql
```

`already exists` and `duplicate column` are treated as success.

## Health checks

```bash
# Worker is reachable and the bridge secret matches.
curl -sS -H "Authorization: Bearer $BRIDGE_SECRET" "$WORKER_URL/bootstrap"

# Guardian is alive.
cat /tmp/bridge/guardian.pid && kill -0 "$(cat /tmp/bridge/guardian.pid)"

# Daemon heartbeat.
curl -sS -H "Authorization: Bearer $AGENT_SECRET" "$WORKER_URL/agent/health"

# Webhook configuration.
curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"
```

## Restarting

```bash
sudo bash .devcontainer/start-daemon.sh
```

It is idempotent: it stops the tracked guardian/daemon pids, sweeps strays,
keeps the known-good copy and launches a fresh guardian. It does not modify
git-tracked files.

Full container restart: stop and start the Codespace. `postStart` runs
`start-services.sh` and `start-daemon.sh` again.
