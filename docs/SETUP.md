# Setup

Two paths are supported: the one-command installer and a manual walkthrough.

> Persian walkthrough from zero: [SETUP.fa.md](SETUP.fa.md).

## Prerequisites

- GitHub account with Codespaces (2-core machine, 8 GB RAM, 32 GB disk).
- Telegram bot from [@BotFather](https://t.me/BotFather).
- Cloudflare account (free Workers and D1 are enough).
- Optional: classic GitHub PAT with `repo` and `codespace` scopes for node
  management and Codespaces repository secrets.

### Cloudflare API token

Create one at My Profile → API Tokens with:

| Scope | Permission |
|---|---|
| Account · Workers Scripts | Edit |
| Account · D1 | Edit |
| Account · Account Settings | Read |

### Telegram bot

1. Message @BotFather, run `/newbot`, keep the token.
2. Do not set a webhook manually; the installer does it.
3. Send the bot one message so the installer can learn your chat id.

## One-command install

1. Use **Use this template → Create a new repository** (private recommended).
2. Open it in a Codespace and wait for the build. A fresh clone logs
   `Not configured yet. Run: bash scripts/install.sh` — expected.
3. Run:

   ```bash
   bash scripts/install.sh
   ```

The installer detects the Cloudflare account and workers.dev subdomain,
validates the bot token, discovers your chat id, creates D1, applies the
schema, deploys the Worker, sets the webhook, writes `.bridge_secret`,
`.worker_url` and `.env`, stores Codespaces repository secrets when possible,
starts the daemon, and checks `/bootstrap`.

Send `/start` when it prints the bot link. Re-running is safe: `.env` is loaded
first and only missing values are prompted.

## Manual setup

### 1. D1

Create the database or reuse one:

```bash
curl -sS -H "Authorization: Bearer $CF_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/d1/database?name=telegram-codespace"
```

POST `{"name":"telegram-codespace"}` if it does not exist, copy the `uuid`,
then apply the schema:

```bash
CF_ACCOUNT_ID=$CF_ACCOUNT_ID CF_API_TOKEN=$CF_API_TOKEN \
D1_DATABASE_ID=<uuid> python3 scripts/d1_apply.py deploy/schema.sql
```

### 2. Worker

```bash
export CF_ACCOUNT_ID=<account id>
export CF_API_TOKEN=<token>
export WORKER_NAME=telegram-codespace
export DB_ID=<d1 uuid>
export ADMIN_CHAT_ID=<chat id>
export ALLOWED_CHAT_ID=<chat id>
export GITHUB_REPO=owner/repo
export GITHUB_OWNER=owner
export CODESPACE_NAME=<codespace name>
export WORKER_URL=https://telegram-codespace.<subdomain>.workers.dev
export TELEGRAM_BOT_TOKEN=<bot token>
export WEBHOOK_SECRET=$(python3 -c 'import secrets;print(secrets.token_hex(32))')
export BRIDGE_SECRET=$(python3 -c 'import secrets;print(secrets.token_hex(32))')
export AGENT_SECRET=$(python3 -c 'import secrets;print(secrets.token_hex(32))')
# export GITHUB_PAT=...   # optional
bash scripts/deploy-worker.sh
```

The script uploads a version, promotes it, re-asserts the cron, and verifies the
live deployment. Secrets pass through a 0600 temporary file and are never
printed. Wrangler also works; see `wrangler.toml.example`.

### 3. Webhook

```bash
curl -sS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=${WORKER_URL}/webhook" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}"
```

The response must contain `"ok":true`.

### 4. Node state

```bash
umask 077
printf '%s' "$BRIDGE_SECRET" > .bridge_secret
chmod 600 .bridge_secret
printf '%s\n' "$WORKER_URL" > .worker_url
printf 'BRIDGE_SECRET=%s\nWORKER_URL=%s\n' \
  "$BRIDGE_SECRET" "$WORKER_URL" > .env
chmod 600 .env
```

### 5. Start the daemon

```bash
sudo bash .devcontainer/start-daemon.sh
```

The guardian seeds `/tmp/bridge/last-known-good.py` and launches the daemon.
Check:

```bash
tail -20 /tmp/bridge/guardian.out
curl -sS -H "Authorization: Bearer $BRIDGE_SECRET" "$WORKER_URL/bootstrap"
```

### 6. Optional repository secrets

```bash
gh secret set BRIDGE_SECRET --app codespaces --repo "$GITHUB_REPO" --body "$BRIDGE_SECRET"
gh secret set WORKER_URL --app codespaces --repo "$GITHUB_REPO" --body "$WORKER_URL"
```

These make future Codespaces self-configure at boot.

## Rotating the bridge secret

1. Deploy the Worker with `BRIDGE_SECRET_PREV=<old>`.
2. Rotate `BRIDGE_SECRET` and deploy again.
3. Update `.bridge_secret` on the node and restart the daemon.
4. Remove `BRIDGE_SECRET_PREV` once every node is updated.

## Updating

- Worker: `bash scripts/deploy-worker.sh`
- Daemon: `GH_TOKEN=... CODESPACE_NAME=... bash scripts/deploy-daemon.sh`
- Schema: re-run `scripts/d1_apply.py` (idempotent)

## Uninstall

1. Delete the webhook (`deleteWebhook`).
2. Delete the Worker and the D1 database.
3. Remove `.env`, `.bridge_secret` and `.worker_url`.
4. Delete the Codespaces secrets and the repository if finished.
