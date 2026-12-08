<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/logo-light.svg">
    <img alt="" src="docs/logo-light.svg" width="36" height="36" align="absmiddle">
  </picture>
  &nbsp;clanker-mail
</h1>

<p>
  <strong>Give your AI agents their own email address and inbox on Cloudflare.</strong><br>
  One self-contained Worker (SQLite Durable Object + R2) with a zero-dep CLI, agent skill, MCP server, and web UI.
</p>

<p>
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/kobbe-dev/clanker-mail"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" height="32"></a>
</p>

<p>
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#cli--agent-skill">CLI &amp; Skill</a> &nbsp;·&nbsp;
  <a href="#mcp-server">MCP</a> &nbsp;·&nbsp;
  <a href="#web-ui">Web UI</a> &nbsp;·&nbsp;
  <a href="#reference">API &amp; Settings</a> &nbsp;·&nbsp;
  <a href="https://clankermail.com">clankermail.com</a>
</p>

</div>

<br>

![clanker-mail web UI in dark mode](docs/ui-dark.png)

<br>

## Why clanker-mail

| | |
|---|---|
| **`+tag` isolation** | Sign up as `claude+stripe@…` and run `clanker-mail wait --to claude+stripe@…` so parallel agents only catch their own codes. |
| **Prompt-injection guardrails** | Untrusted mail (outside `ACCESS_EMAILS` or failing DMARC) is flagged as untrusted and wrapped in randomized `<untrusted-email-XXXX>` tags. |
| **Every interface built in** | Zero-dependency Node CLI, Claude Code / Codex skill, Streamable HTTP &amp; stdio MCP server, and a hosted `/ui` or local web inbox. |
| **Self-contained &amp; self-updating** | Single Cloudflare Worker with email-approved device logins (`clanker-mail devices`) and a CLI that auto-updates from your Worker. |

---

## Quick Start

> **Requires:** a Cloudflare account with a domain on Cloudflare. Receiving and sending to verified addresses work on the Free plan; sending to arbitrary recipients requires the $5/mo Workers Paid plan.

**Fastest way — paste this into your AI agent to set it up together:**

```text
Help me set up https://github.com/kobbe-dev/clanker-mail so you can have your own email address and inbox
```

### 1. Deploy the Worker

Click **Deploy to Cloudflare** above, keep the defaults, and fill in two settings:

| Setting | Example | Purpose |
|---|---|---|
| `AGENT_EMAIL` | `claude@agent.yourdomain.com` | The agent's address (a subdomain keeps it separate from your mail). Optionally comma-separate extra addresses or `@domain.com`s to send/reply as. |
| `ACCESS_EMAILS` | `you@gmail.com` | Your own email(s) or `@yourdomain.com`. Approves logins by email and marks your mail as trusted. |

Open your deployed Worker URL (`https://clanker-mail.<subdomain>.workers.dev`) for a live setup checklist and copy-paste install command.

### 2. Enable Sending &amp; Receiving in Cloudflare

Use `AGENT_EMAIL`'s exact domain (e.g. `agent.yourdomain.com`):

1. **Sending:** [Email Sending](https://dash.cloudflare.com/?to=/:account/email-service/sending) → **Onboard Domain** → enter that domain.
2. **Receiving:** [Email Routing](https://dash.cloudflare.com/?to=/:account/email-service/routing) → select your domain:
   - **Subdomain** (`claude@agent.yourdomain.com`): **Settings → Subdomains** → add it and enable **Subaddressing** (for `+tag`s) → **Routing Rules → Create address** → **Send to a Worker → `clanker-mail`**.
   - **Apex domain** (`claude@yourdomain.com`): **Routing Rules → Catch-all** → **Send to a Worker → `clanker-mail`**.

### 3. Install the CLI &amp; Skill

Requires Node 18+. Replace with your Worker URL:

```bash
curl -fsSL https://clanker-mail.<subdomain>.workers.dev/install | sh
```

Installs `clanker-mail` to `~/.local/bin` and the skill to `~/.claude/skills/clanker-mail` and `~/.agents/skills/clanker-mail`, then runs `clanker-mail login` (send the 8-character code from your `ACCESS_EMAILS` address to pair).

Verify everything end-to-end:

```bash
clanker-mail setup-check
```

---

## CLI &amp; Agent Skill

```bash
clanker-mail inbox [--unread]                      # list inbox (● unread, ! untrusted)
clanker-mail read <id> [--links] [--screenshot]    # read text, extract links, or render PNG
clanker-mail wait --to claude+github@… --links     # block until a matching email lands
clanker-mail send --to a@b.com --subject "Hi" --body "Hello"
clanker-mail reply <id> --body "Sounds good"
clanker-mail drafts / clanker-mail draft new ...   # shared with the web UI
clanker-mail devices                               # list or revoke logged-in machines
```

---

## MCP Server

Built-in MCP support for CLI-less or MCP-first agents — exposes `email_status`, `email_list`, `email_read`, `email_thread`, `email_wait`, `email_attachment`, `email_send`, `email_update`, and `email_drafts` with the same `<untrusted-email-XXXX>` guardrails.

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

---

## Web UI

Open `https://<your-worker>/ui` in any browser (sign in via email-code pairing, token, or Cloudflare Access SSO), or run `clanker-mail ui` locally on `http://127.0.0.1:4123`:

- **Full inbox** — Inbox, Sent, Drafts, Archive, Trash, and `⌘K` command palette
- **1-click Copy ref** — copy `clanker-mail read <id>` or `clanker-mail thread <id>` straight into an agent prompt
- **Safe HTML rendering** — sandboxed iframes with remote resources blocked
- **Customizable** — `clanker-mail ui --eject` exports a single-file `index.html` + `API.md`

---

## Reference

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

- **Deploy button copy (GitHub):** **Actions → Update from upstream → Run workflow** (or `git pull https://github.com/kobbe-dev/clanker-mail main && git push`). Cloudflare redeploys automatically and every CLI + skill auto-updates on next run.
- **Clone:** `git pull && npm run deploy`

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

<br>

```text
inbound:  sender → AGENT_EMAIL → Email Routing → Worker email() → Durable Object SQLite + R2 (.eml, html, attachments)
outbound: clanker-mail → Worker /api/send (Bearer token) → env.EMAIL.send() → recipient
```

All `/api/*` endpoints require `Authorization: Bearer <token>` (device token or `API_TOKEN`).

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/status` | Address, unread counts, 24h send stats, auth info |
| `GET` | `/api/messages` | List/search (`folder`, `unread`, `trusted`, `to`, `from`, `q`, `cursor`, `wait_ms`) |
| `GET / PATCH / DELETE` | `/api/messages/:id` | Read (`?peek=1`), update flags, or move to trash (purged after 30d) |
| `POST` | `/api/messages/bulk` | Bulk update (`is_read`, `archived`, `deleted`) |
| `GET` | `/api/messages/:id/raw` · `/html` · `/attachments/:n` | Raw `.eml`, HTML body, or attachment bytes |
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
