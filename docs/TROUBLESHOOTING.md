# Troubleshooting

Start with the guardian log:

```bash
tail -50 /tmp/bridge/guardian.out
tail -50 /tmp/bridge/start-daemon.log
```

## The bot does not answer

1. **Is the Worker reachable?**

   ```bash
   curl -sS "$WORKER_URL/keepalive"
   ```

2. **Is the webhook registered?**

   ```bash
   curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"
   ```

   Check `url`, `last_error_message` and `pending_update_count`.

3. **Is the chat allowlisted?** `ADMIN_CHAT_ID` / `ALLOWED_CHAT_ID` must match
   the chat you are writing from. The Worker silently ignores other chats.

4. **Is the daemon polling?** Look for recent `poll` activity in
   `/tmp/bridge/guardian.out` and check the daemon process:

   ```bash
   pgrep -af codespace_daemon.py
   ```

## `401 Unauthorized` from /poll or /bootstrap

`BRIDGE_SECRET` on the node does not match the Worker binding.

- Compare the SHA-256 prefix in the daemon log with the value in `.env`; do not
  print the secrets themselves.
- Re-run `bash scripts/install.sh` to rewrite the local secret and redeploy the
  Worker together.
- If you rotated the secret, set `BRIDGE_SECRET_PREV` on the Worker until the
  node is updated.

## `start-daemon.sh` exits 78

The node looks configured (`.worker_url` exists) but `.bridge_secret` is
missing, and no repository secret was found. Fix it with one of:

```bash
# Local file
printf '%s' '<bridge-secret>' > .bridge_secret && chmod 600 .bridge_secret
sudo bash .devcontainer/start-daemon.sh
```

or add `BRIDGE_SECRET` under **Settings → Codespaces → Secrets** and recreate
the Codespace.

A fresh clone that has never been configured exits 0 with installation
instructions instead; that is not an error.

## `/bootstrap` returns 401

The Worker's `BRIDGE_SECRET` does not equal the one sent in the header. Use the
exact value from `.bridge_secret`:

```bash
curl -sS -H "Authorization: Bearer $(cat .bridge_secret)" "$(cat .worker_url)/bootstrap"
```

## Installer fails at "workers subdomain"

The Cloudflare account has no `workers.dev` subdomain. Open the dashboard →
**Workers & Pages** → set a subdomain, or pass `WORKER_URL` explicitly when the
Worker is served from a custom domain.

## Installer cannot discover the chat id

`getUpdates` refuses to work while a webhook is registered. Either:

```bash
TELEGRAM_CHAT_ID=<id> bash scripts/install.sh
```

or, on a test bot, delete the old webhook first:

```bash
DROP_WEBHOOK=1 bash scripts/install.sh
```

Find your numeric id with @userinfobot.

## `D1_ERROR` or schema failures

- Re-run `scripts/d1_apply.py`; it ignores `already exists` and
  `duplicate column`.
- Confirm the database id (`D1_DATABASE_ID`) matches the binding used by the
  Worker (`DB_ID`).
- Check the token has **D1: Edit** and the account id is correct.

## Worker deploy fails

- `Authentication error`: the token is wrong or lacks **Workers Scripts:Edit**.
- `workers.api.error.script_not_found`: the Versions endpoint could not find
  the script; deploy once with Wrangler or the dashboard, then re-run
  `deploy-worker.sh`.
- A live-version mismatch means propagation is slow; wait a few seconds and
  re-run.

## The shell loses state

The PTY is owned by the daemon. A daemon restart (guardian rollback, manual
restart, container stop) creates a new shell. Long-running processes should be
started with `nohup`/`tmux` if they must survive.

## `/kill` does not free the terminal

Check that the busy process is not unkillable (`D` state). Run:

```bash
ps -eo pid,stat,cmd | grep -E ' D | Z '
```

A zombie is harmless; a D-state process usually means an I/O hang.

## High Codespace usage

- Check `/quota` and the Worker telemetry.
- Keep-alive spends core-hours. Disable it when you do not need the node warm.
- Use `/stop` when finished; it checkpoints before stopping.

## Docker does not start

The container must be privileged with `/dev/fuse` and `/dev/net/tun`. Rebuild
the devcontainer; `start-services.sh` logs the reason at boot. Check:

```bash
sudo dockerd --debug   # foreground diagnostics
ls -l /dev/fuse /dev/net/tun
```
