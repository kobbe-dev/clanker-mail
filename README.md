<div align="center">

<img src="site/public/postbox.png" width="160" height="124" alt="">

<h1>clanker-mail</h1>

**An inbox for your AI agent.**<br>
Let your agent confirm accounts, watch for alerts, and send reports.<br>
Your personal inbox stays private.

[Setup](#set-it-up) · [Interfaces](#pick-your-interface) · [Guardrails](#built-in-guardrails) · [Reference](#reference)

</div>

## Set it up

You’ll need a domain on Cloudflare. Your inbox runs on a single Worker in your account. [Check what’s free](#what-it-costs).

**Paste this into Codex, Claude Code, or another coding agent.**

```text
Help me set up your own inbox with
https://github.com/kobbe-dev/clanker-mail
```

<details>
<summary><b>Set it up yourself</b></summary>

1. [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/kobbe-dev/clanker-mail). Set `AGENT_EMAIL` to your agent’s address and `ACCESS_EMAILS` to yours.
2. Open the Worker URL. Follow the checklist to turn on Email Sending and Email Routing.
3. Run the install command from the checklist, approve the login by email, then run `clanker-mail setup-check` to test delivery.

See [Manual setup in detail](#reference) for domain settings, routing rules, and troubleshooting.

</details>

## Example use cases

Give each task a tagged address like `bot+shop@agent.example.com`. With subaddressing enabled, your agent can wait for just that task’s verification link.

```sh
clanker-mail wait --to bot+shop@agent.example.com --links
```

Tags filter one shared mailbox. Every signed-in agent can read all its mail.

<details>
<summary><b>Watch a sign-up and a saved search</b></summary>

![Terminal demo of clanker-mail waiting for a tagged email and extracting its verification link](docs/demo.gif)

```text
you   › My agents are maxing out the CPU. Make an account on finn.no (a secondhand
        marketplace) and save searches for an upgrade in my price range.

agent › Signing up as claude+finn@agent.yourdomain.com …
        $ clanker-mail wait --to claude+finn@agent.yourdomain.com --links
        ✓ FINN · "Verify your email address"  [1] https://www.finn.no/…
        Verified. Saved searches, with email alerts on:
          • Ryzen 9 7950X under 4 000 kr
          • Ryzen 7 7700X under 2 500 kr
          • AM5 motherboard under 2 000 kr

── next morning, a scheduled agent ──────────────────────────────────

agent › $ clanker-mail inbox --unread --to claude+finn@agent.yourdomain.com
        4 new alerts. One fits: Ryzen 9 7950X + AM5 board, 5 200 kr for both.
        Sent it to your email: https://www.finn.no/recommerce/forsale/item/…
```

</details>

- **Test your app.** Check sign-ups, password resets, and magic links end to end.
- **Triage a public inbox.** Flag messages that need a human reply.
- **Hand off a task.** Forward a message to your agent and get a report back with attachments.

## Don't use it for

Keep sensitive mail and critical accounts in your personal inbox. Never use an agent to send spam or unsolicited mail.

## Pick your interface

| If you want to… | Use | Start here |
|---|---|---|
| Give a coding agent access | **CLI + skill** | `clanker-mail inbox` |
| Connect a remote agent | **MCP** | `https://<your-worker>/mcp` |
| Build an integration | **REST API + webhooks** | [Integration guide](INTEGRATIONS.md) |
| Read mail yourself | **Web inbox** | Open `/ui` on your Worker or run `clanker-mail ui` |

<details>
<summary><b>Preview the web inbox</b></summary>

![Web inbox with a message list, sender trust indicators, and a reply composer](docs/ui-dark.png)

</details>

## What it costs

Cloudflare requires a payment method to enable R2 storage, even on the free plan.

| Feature | Free plan | Workers Paid ($5/mo) |
|---|---|---|
| Receive mail | Included | Included |
| Send to your verified addresses | Included | Included |
| Send to other recipients | Unavailable | 3,000 emails/mo included, then $0.35 per 1,000 |
| Store raw mail, HTML, and attachments | 10 GB free | 10 GB free |

Check [Cloudflare’s current pricing](https://developers.cloudflare.com/email-service/platform/pricing/) before choosing a plan.

## Built-in guardrails

- **Approve access.** Pair a device by email from an address in `ACCESS_EMAILS`. Use separate deployments when agents need private inboxes.
- **Check the sender.** A trusted message must match `ACCESS_EMAILS` and pass DMARC. Even trusted mail cannot authorize actions on your behalf.
- **Limit sending.** Set a daily cap, restrict recipients, or set `ALLOWED_RECIPIENTS=none` for a receive-only mailbox.
- **Control outgoing attachments.** Allow or block file types with `ALLOWED_ATTACHMENT_EXT` and `BLOCKED_ATTACHMENT_EXT`. Set `ALLOWED_ATTACHMENT_EXT=none` to prevent sending or forwarding attachments.

See [optional Worker settings](#reference) and the [security checklist](SECURITY.md).

## Reference

[clankermail.com](https://clankermail.com) · [Integrations](INTEGRATIONS.md) · [Security](SECURITY.md) · [MIT license](LICENSE)

<details>
<summary><b>Manual setup in detail</b></summary>

<br>

### 1. Deploy the Worker

Choose [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/kobbe-dev/clanker-mail), keep the defaults, and fill in two settings.

| Setting | Example | Purpose |
|---|---|---|
| `AGENT_EMAIL` | `claude@agent.yourdomain.com` | The agent's address (a subdomain keeps it separate from your mail). The agent sends as it and its `+tag`s. Optionally comma-separate extra addresses, or `@domain.com` for a catch-all domain, to send/reply as. |
| `ACCESS_EMAILS` | `you@gmail.com, teammate@work.com` | Your own email, or `@yourdomain.com`. To share the agent with other people, comma-separate each person's address. Approves logins by email and marks their mail as trusted. |

Open your deployed Worker URL (`https://clanker-mail.<subdomain>.workers.dev`) for a live setup checklist and copy-paste install command.

### 2. Enable Sending &amp; Receiving in Cloudflare

Use `AGENT_EMAIL`'s exact domain (e.g. `agent.yourdomain.com`):

1. **Sending:** [Email Sending](https://dash.cloudflare.com/?to=/:account/email-service/sending) → **Onboard Domain** → enter that domain.
2. **Receiving:** [Email Routing](https://dash.cloudflare.com/?to=/:account/email-service/routing) → select your domain:
   - For a subdomain (`claude@agent.yourdomain.com`), first add it under **Settings → Subdomains**.
   - Enable **Subaddressing** (for `+tag`s), then **Routing Rules → Create address** for `AGENT_EMAIL` → **Send to a Worker → `clanker-mail`**.
   - Use the **Catch-all** rule instead only if the domain is just for the agent: it delivers mail for every address with no rule of its own, such as typos of your own addresses. Then add `@yourdomain.com` to `AGENT_EMAIL` so the agent can reply from any of them.

### 3. Install the CLI &amp; Skill

Requires Node 18+. Replace with your Worker URL:

```bash
curl -fsSL https://clanker-mail.<subdomain>.workers.dev/install | sh
```

Installs `clanker-mail` to `~/.local/bin` and the skill to `~/.claude/skills/clanker-mail` and `~/.agents/skills/clanker-mail`, then runs `clanker-mail login` (send the 8-character code from your `ACCESS_EMAILS` address to pair).

Run `clanker-mail doctor` to check the Worker, login, mailbox, CLI version, R2 listing and sending policy without sending anything. To test actual delivery, run the following command and reply to its email.

```bash
clanker-mail setup-check
```

</details>

<details>
<summary><b>Troubleshooting setup</b></summary>

| Symptom | What to check |
|---|---|
| Deploy fails on R2 | Enable R2 on the Cloudflare account and check the Worker's `BUCKET` binding. Run `clanker-mail doctor` once paired. |
| Login keeps waiting | Send the current code from an address in `ACCESS_EMAILS` to the exact agent address. Check the Email Routing rule points to this Worker and the sender passes DMARC. Restart `clanker-mail login` for a fresh code. |
| Tagged mail never arrives | Enable Subaddressing on the receiving domain and check the base address routes to the Worker. Try the base address by itself first. |
| Sending is rejected | Check the sending domain, `ALLOWED_RECIPIENTS`, daily limit and device scope. On the free plan, verify the destination address in Cloudflare. |
| The setup email arrives but the check times out | Reply directly from an approved address with the subject unchanged. Check the receiving subdomain and routing rule. |

</details>

<details>
<summary><b>CLI commands</b></summary>

<br>

```bash
clanker-mail inbox                                 # what still needs attention
clanker-mail read <id> [--ui-link]                 # read it, or get links that open it in the web UI
clanker-mail wait --to claude+github@… --links     # block until a matching email lands
clanker-mail reply <id> --body "Sounds good"
clanker-mail addresses                             # which address you gave which site
```

`wait` looks back two minutes by default. Use `--since 2026-12-03T10:00Z` to change the start time. A filtered wait marks older matches in the result set read so a resend supersedes earlier codes. An unfiltered wait marks only the newest message read. Use `--peek` to leave everything unread. Read-only logins do this automatically.

For automated sends, replies and forwards, supply a unique `--idempotency-key` and reuse it with identical arguments if the connection drops. [Retry behavior and limits](INTEGRATIONS.md#retrying-a-send) apply for 24 hours.

With `--json`, fatal command errors go to stderr as JSON with `error`, `code` and `retryable`. A wait timeout exits with status 3. Commands that report partial results or diagnostic failures can also return a report on stdout with a nonzero exit status.

Run `clanker-mail --help` for the rest: drafts, attachments, search, screenshots, devices.

</details>

<details>
<summary><b>MCP setup</b></summary>

<br>

Built-in MCP support for CLI-less or MCP-first agents — exposes `email_status`, `email_addresses`, `email_list`, `email_read`, `email_thread`, `email_wait`, `email_attachment`, `email_send`, `email_update`, and `email_drafts`.

**Remote HTTP (`/mcp`)** — uses the same Bearer token (`API_TOKEN` or a device token):

```json
{
  "mcpServers": {
    "clanker-mail": {
      "url": "https://clanker-mail.<subdomain>.workers.dev/mcp",
      "headers": { "Authorization": "Bearer <your-token>" }
    }
  }
}
```

**Local stdio** — reuses your `clanker-mail login` credentials with no token in config:

```json
{
  "mcpServers": {
    "clanker-mail": {
      "command": "clanker-mail",
      "args": ["mcp"]
    }
  }
}
```

</details>

<details>
<summary><b>Web inbox</b></summary>

<br>

Open `https://<your-worker>/ui` in any browser (sign in via email-code pairing, token, or Cloudflare Access SSO), or run `clanker-mail ui` locally on `http://127.0.0.1:4123`:

- **Full inbox** — Inbox, Sent, Drafts, Archive, Trash, and `⌘K` command palette
- **1-click Copy ref** — copy `clanker-mail read <id>` or `clanker-mail thread <id>` straight into an agent prompt
- **Links to a message** — `#/m/<id>` opens it; agents print one with `clanker-mail read <id> --ui-link`
- **Leaves mail unread** — opening a message doesn't mark it read, so the agent still sees it; use **Mark read**
- **Safe HTML rendering** — sandboxed iframes with remote resources blocked
- **Customizable** — `clanker-mail ui --eject` exports a single-file `index.html` + `API.md`

</details>

<details>
<summary><b>Optional Worker settings</b> (none required — sensible defaults built in)</summary>

<br>

Add any of these in **Cloudflare Dashboard → Workers &amp; Pages → `clanker-mail` → Settings → Variables and Secrets**:

| Variable | Default | Description |
|---|---|---|
| `FROM_NAME` | Capitalized local-part of `AGENT_EMAIL` (e.g. `Claude`) | Display name on outbound emails |
| `ALLOWED_RECIPIENTS` | Anyone | Comma-separated addresses or `@domain.com` the agent may email. Set to `none` to disable sending. |
| `DAILY_SEND_LIMIT` | Unlimited | Optional rolling 24h cap on outbound recipients (e.g. `50`). |
| `ALLOWED_ATTACHMENT_EXT` | All | Comma-separated allowed outbound attachment extensions, or `none` to block attachments. |
| `BLOCKED_ATTACHMENT_EXT` | None | Comma-separated blocked outbound attachment extensions (e.g. `exe,bat,cmd,sh,js`). |
| `FORWARD_TO` | Off | Forward a copy of every inbound email to a verified Email Routing address. |
| `WEBHOOK_URL` | Off | Optional HTTPS URL to POST JSON notifications for inbound emails and draft lifecycle events. |
| `WEBHOOK_SECRET` | Off | Optional signing secret for outbound webhooks. Use `whsec_<base64>` for Standard Webhooks (`webhook-signature`), or any string for `X-Clanker-Mail-Signature`. |
| `API_TOKEN` | Off | Optional admin token (16+ random chars) for headless `clanker-mail login --token` / CI (`CLANKER_MAIL_URL` + `CLANKER_MAIL_TOKEN`). |
| `DEVICE_IDLE_DAYS` | 90 | Logins unused for this many days stop working and are revoked, along with their webhooks. API calls and successful deliveries to a login's webhooks count as use. Set `off` to keep logins until you revoke them. |
| `HOSTED_UI` | Enabled | Set to `false` or `none` to disable the Worker-hosted `/ui` web inbox. |
| `ACCESS_TEAM_DOMAIN` | Off | Optional Cloudflare Access team domain (e.g. `myteam.cloudflareaccess.com`) to enable JWT SSO for `ACCESS_EMAILS`. |
| `ACCESS_AUD` | Off | Optional Cloudflare Access Application Audience (AUD) tag (required with `ACCESS_TEAM_DOMAIN`). |

</details>

<details>
<summary><b>Webhooks &amp; service integrations</b></summary>

<br>

External services can integrate using email-code pairing (`/pair/start` + `/pair/poll`) and device-owned webhooks (`/api/webhooks`) — no manual `API_TOKEN` or `WEBHOOK_URL` copy-pasting required:

- **Scoped pairing (`scope: "read" | "full"`):** `POST /pair/start` accepts optional `scope` (`"read"` for receive-only integrations that can read mail, manage their own webhooks, and revoke themselves).
- **Device-owned webhooks (`/api/webhooks`):** `POST /api/webhooks` with `{ url, secret, events? }` (`whsec_<base64>` Standard Webhooks secret; defaults to `["email.received", "draft.created", "draft.updated"]`). Revoking a device deletes its webhooks.
- **Standard Webhooks delivery:** signed with `webhook-id`, `Idempotency-Key`, `webhook-timestamp`, `webhook-signature`, and `X-Clanker-Mail-Event`.
- **Static env webhooks:** optionally set `WEBHOOK_URL` + `WEBHOOK_SECRET` in Worker Settings and test via `POST /api/webhook/test`.

See [INTEGRATIONS.md](INTEGRATIONS.md) for the full pairing, scopes, and Standard Webhooks API specification.

</details>

<details>
<summary><b>Deploy from a clone, update, &amp; local dev</b></summary>

<br>

### Deploy from a clone

```bash
npm install
npx wrangler login
npx wrangler r2 bucket create clanker-mail
npx wrangler secret put AGENT_EMAIL
npx wrangler secret put ACCESS_EMAILS
npm run deploy
```

### Update

`clanker-mail status` checks for new releases daily (cached); run `clanker-mail update` anytime to check immediately.

Updates follow [releases](https://github.com/kobbe-dev/clanker-mail/releases), not `main`. Read the release notes before updating: the mailbox schema only migrates forward.

- **Deploy button copy (GitHub):** **Actions → Update from upstream → Run workflow** merges the latest release (or `git pull https://github.com/kobbe-dev/clanker-mail vX.Y.Z && git push`). Cloudflare redeploys automatically and every CLI + skill auto-updates on next run.
- **Clone:** `git pull https://github.com/kobbe-dev/clanker-mail vX.Y.Z && npm run deploy`

### Local dev &amp; tests

```bash
cp .dev.vars.example .dev.vars     # fill in AGENT_EMAIL, ACCESS_EMAILS
npx wrangler dev --var API_TOKEN:devtoken-devtoken

# Simulate an inbound email:
curl -X POST 'localhost:8787/cdn-cgi/handler/email?from=you@example.org&to=claude@agent.example.com' --data-binary @test.eml
CLANKER_MAIL_URL=http://localhost:8787 CLANKER_MAIL_TOKEN=devtoken-devtoken cli/clanker-mail inbox

npm run verify                     # typecheck + Worker (Miniflare DO/R2) + CLI tests
```

</details>

<details>
<summary><b>Architecture &amp; REST API</b></summary>

One Cloudflare Worker handles incoming and outgoing mail. A SQLite Durable Object stores mailbox data. R2 stores raw messages, HTML, and attachments.

```text
inbound:  sender → AGENT_EMAIL → Email Routing → Worker email() → Durable Object SQLite + R2 (.eml, html, attachments)
outbound: clanker-mail → Worker /api/send (Bearer token) → env.EMAIL.send() → recipient
```

All `/api/*` endpoints require `Authorization: Bearer <token>` (device token or `API_TOKEN`).

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/doctor` | Check R2 listing access without sending mail |
| `GET` | `/api/status` | Address, unread counts, 24h send stats, auth info |
| `GET` | `/api/messages` | List/search (`folder`, `unread`, `trusted`, `to`, `from`, `q`, `cursor`, `wait_ms`) |
| `GET / PATCH / DELETE` | `/api/messages/:id` | Read (`?peek=1`), update flags, or move to trash (purged after 30d) |
| `POST` | `/api/messages/bulk` | Bulk update (`is_read`, `archived`, `deleted`) |
| `GET` | `/api/messages/:id/raw` · `/html` · `/attachments/:n` | Raw `.eml`, HTML body, or attachment bytes |
| `GET` | `/api/addresses` | Every address that got mail, with counts and sender domains |
| `GET` | `/api/threads/:thread_id` | Full thread |
| `POST` | `/api/send` | Send, reply (`reply_to_id`), or forward (`forward_id`), with optional `from` and `attachments` |
| `GET / POST / PATCH / DELETE` | `/api/drafts[/:id]` | Manage drafts (`POST /api/drafts/:id/send` to send) |
| `GET / POST / DELETE` | `/api/devices[/:id]` | List, mint (admin only), or revoke devices (revoking deletes owned webhooks) |
| `GET / POST / DELETE` | `/api/webhooks[/:id]` | Manage device-owned Standard Webhooks subscriptions (`POST /api/webhooks/:id/test` to test) |
| `POST` | `/api/webhook/test` | Send a signed `webhook.test` event to env `WEBHOOK_URL` |
| `POST / GET` | `/api/setup-check[/:id]` | End-to-end send/receive/DMARC verification |
| `POST` | `/mcp` | Stateless Streamable HTTP MCP server (JSON-RPC 2.0, same Bearer auth) |

Public endpoints: `GET /` (setup checklist), `/og.png`, `/health`, `/install`, `/cli`, `/skill`, `POST /pair/start`, `POST /pair/poll`.

</details>

## More Clanker tools

- **[Clanker Drive](https://clankerdrive.com)** — Shared synced folder and SQLite databases for you and your AI agents.
- **[Clanker Ops](https://clanker-ops.com)** — Uptime, error, cron, and visitor monitoring that your AI agents can investigate.
