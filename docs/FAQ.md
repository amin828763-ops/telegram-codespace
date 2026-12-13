# FAQ

## Is this an SSH server?
No. The Codespace has no inbound listener for the bridge. The daemon long-polls
the Worker over outbound HTTPS. sshd runs inside the container on `:2222` for
your own use, but the bridge does not depend on it.

## Does it work with a free Cloudflare account?
Yes. A single-operator deployment fits comfortably in the Workers and D1 free
tiers. D1 usage is metered and reported so you can see growth.

## Does it work with the free Codespaces plan?
Yes. A 2-core Codespace consumes 2 core-hours per wall-clock hour; the free plan
includes 120 core-hours/month (60 hours on a 2-core box). Keep-alive uses that
budget, so enable it deliberately.

## Why keep the repository private?
The bot is a root shell. A private repository keeps your account names, node
names, worker URL and operational notes out of public view. The template itself
is public; your deployment should not be.

## Can several people control the same node?
Not by design. The Worker accepts one operator chat. You can add people to that
Telegram chat, but then they share root. There is no per-user authorization.

## What happens when the Codespace stops?
Commands queue in D1. The Worker can wake the node using the GitHub API (needs a
PAT) and the daemon resumes polling after boot. `/stop` commits a checkpoint
before stopping.

## Where are files stored?
The node stores files in the workspace. Outbound files are sent to Telegram,
which keeps the bytes; the Worker stores only the Telegram `file_id` in
`file_vault` so a file can be re-sent while the node is offline.

## Is AI mode required?
No. It is optional. Without `opencode`/`opencode-unlimited`, the bridge is a
plain root shell with files and node controls.

## Can I use a custom Telegram Bot API server?
Yes. Set `TELEGRAM_API_ROOT` on the Worker. The installer uses
`api.telegram.org` for setup, which is sufficient unless you run a private
server end to end.

## Can I run this outside a Codespace?
The daemon only needs Linux, Python 3.10+, git and outbound HTTPS. The
devcontainer-specific parts (privileged Docker, service shims, `tg-send` on
PATH) are conveniences. Set `C2_WORKSPACE` to the directory containing the
daemon.

## What happens if I lose the bridge secret?
The Worker still has it. Recover it by redeploying with a new secret, or read it
from Cloudflare's secret store (values are not readable after upload, so in
practice you rotate). `/bootstrap` requires the secret, so it cannot recover a
fully lost value by itself; Codespaces repository secrets are the durable copy
for the node.

## Why two secrets (`BRIDGE_SECRET` and `AGENT_SECRET`)?
The daemon needs the bridge secret for polling and uploads. Agent routes can
perform management actions, so they get a separate credential that is not
deployed to the node. Compromise of the node therefore does not automatically
give access to agent endpoints.

## How do I update the node without disconnecting?
`scripts/deploy-daemon.sh` transfers the new file, restarts only the daemon, and
waits for the guardian to promote the build. A broken build is rolled back, so
the bot remains reachable.

## Does the bot see my messages from other chats?
Only updates delivered to it. The Worker rejects every chat except the
allowlist, and unknown updates are discarded.

## Is the image reproducible?
The devcontainer pins the base image and installs the toolchain in the
Dockerfile. Rebuilds are deterministic apart from upstream package updates. Pin
versions in the Dockerfile if you need stricter reproducibility.

## Can I contribute?
Yes — see [CONTRIBUTING.md](../CONTRIBUTING.md). Never include live secrets,
chat ids or account-specific worker URLs in issues or pull requests.

## Why Cloudflare Workers and D1?
Workers provide a always-on, globally reachable ingress with no server to
maintain, and D1 provides a durable queue. The free tiers cover a single
operator comfortably. The trade-off is a third party in the trust boundary and
a small amount of per-request latency.

## Does it work while the Codespace is stopped?
Commands accumulate in D1. If a GitHub PAT is configured, the Worker can start
the node on demand; otherwise the queue waits until you start it manually.

## What happens if I redeploy the Worker?
The daemon keeps polling. During the redeploy, polls fail briefly and commands
stay queued in D1. No local state is affected.

### Why is the shell root?
Codespaces already run your development container with broad privileges, and
most useful node operations (apt, docker, sshd, mounts) need root. The daemon
asserts uid 0 rather than pretending to be an unprivileged service.

### What happens when the Codespace sleeps?
Commands queue in D1. Use `/status` or the Nodes card to wake it; with a GitHub
PAT, the Worker can start the node for you.

### Does the bot store my files?
The Worker stores only Telegram `file_id` metadata. The bytes live in Telegram
and in the Codespace workspace.

### How much does it cost?
The project itself is free. Codespaces core-hours and Cloudflare free-tier
limits apply; a 2-core node consumes 2 core-hours per wall-clock hour.

### Why `my-ai-codespace` in some strings?
Those are generic node names used by the account-provisioning feature. The
installed repository can be called anything; set `GITHUB_REPO` accordingly.
