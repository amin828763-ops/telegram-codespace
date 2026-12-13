# Security model

Telegram Codespace intentionally grants one Telegram chat root control of a
Codespace. That is the product. Read this before deploying it.

## What you are trusting

| Actor | Trust |
|---|---|
| Member of the allowlisted Telegram chat | **Root.** They can run anything. |
| Telegram bot token holder | Can impersonate the bot. Root-adjacent. |
| Cloudflare token holder | Can redeploy the Worker and read its bindings. |
| GitHub PAT holder | Can manage Codespaces, repo contents and secrets. |
| Bridge secret holder | Can poll/upload through the Worker and read `/bootstrap`. |
| Codespace collaborator | Can read the workspace and local secret files. |

The platform operators (GitHub, Cloudflare, Telegram) are outside this model.

## Controls

### Telegram → Worker

- `POST /webhook` requires `X-Telegram-Bot-Api-Secret-Token` equal to
  `WEBHOOK_SECRET` (constant-time comparison).
- Only `ADMIN_CHAT_ID`/`ALLOWED_CHAT_ID` may talk to the bot. The check applies
  to messages and callback buttons.
- Updates from other chats are ignored, not queued.
- Telegram's API root can be overridden for a proxy, but the secret check is
  unchanged.

### Daemon → Worker

- Every daemon call sends `Authorization: Bearer <BRIDGE_SECRET>`, compared in
  constant time. `BRIDGE_SECRET_PREV` is accepted only during rotation.
- `/bootstrap` returns the bridge secret only to a caller that already proves it
  knows the secret.
- `/upload` uses the same bearer auth because it can place arbitrary bytes in
  the chat.

### Agent routes

- `/agent/*` requires `AGENT_SECRET`. The daemon never receives it.
- These routes can start/stop nodes and change accounts; treat the secret as an
  admin credential.

### Local node

- `.env` and `.bridge_secret` are mode 0600 and git-ignored.
- The daemon redacts token-shaped strings before output is sent.
- The shell is root by design. Do not add collaborators you do not trust.

## Recommended posture

- **Private repository.** The template is public; your deployment repository
  should be private if it mentions accounts, nodes or operational details.
- **Dedicated bot.** Do not reuse a bot that is in other chats or groups.
- **Minimal PAT.** Prefer a fine-grained token limited to the deployment
  repository with `Codespaces: read/write` and `Secrets: read/write`.
- **Minimal Cloudflare token.** Workers Scripts:Edit, D1:Edit, Account
  Settings:Read; no zone-wide permissions.
- **2FA on Telegram** and no untrusted sessions. The allowlisted chat *is* the
  root credential.
- **Rotate secrets** with `python3 -c 'import secrets;print(secrets.token_hex(32))'`.
  Deploy the Worker with the new secret, update the node, then drop
  `BRIDGE_SECRET_PREV`.
- **Stop the node** when not in use (`/stop` or codespace stop). A stopped node
  has no shell to attack.
- **Keep the allowlist narrow.** Never add a group chat id; group membership is
  not audited by this project.

## Known limitations

- No command-level authorization: any allowlisted message can run anything
  root can run.
- Telegram and Cloudflare are third parties; command text and metadata transit
  and are stored on their infrastructure.
- The devcontainer is privileged with Docker-in-Docker; container isolation is
  not relied upon.
- File contents sent through Telegram are stored by Telegram.
- The daemon redacts token-shaped strings in output, but it cannot know every
  secret format. Avoid printing secrets.
- The Worker trusts the chat id supplied by Telegram; the bot token is the
  actual authentication for that identity.

## Incident checklist

1. Stop the Codespace and delete the webhook.
2. Rotate the bot token with @BotFather.
3. Rotate `BRIDGE_SECRET`, `WEBHOOK_SECRET`, `AGENT_SECRET` and the GitHub PAT.
4. Redeploy the Worker and update the node.
5. Review D1 `commands`/`bot_outbox` and Codespace logs for what ran.
6. Remove any secrets that were printed into the chat or logs.

Report vulnerabilities via [../SECURITY.md](../SECURITY.md), not a public issue.
