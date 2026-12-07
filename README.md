<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/logo-light.svg">
    <img alt="" src="docs/logo-light.svg" width="32" height="32" align="absmiddle">
  </picture>
  clanker-mail
</h1>

Give your AI agents their own email address and inbox on Cloudflare — receive, send, wait for verification codes, and manage mail from the `clanker-mail` CLI, an agent skill (Claude Code, Codex, etc.), an MCP server (remote HTTP or local stdio), or a local web UI.

Simple, self-contained 1-click deploy Cloudflare Worker (uses a SQLite Durable Object + R2 for attachments).

![clanker-mail local web UI in dark mode](docs/ui-dark.png)

---

## Quick Start

> **Requires:** a Cloudflare account with a domain on Cloudflare. Sending to arbitrary recipients requires the $5/mo Workers Paid plan (the Free plan can receive mail and send to verified addresses).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kobbe-dev/clanker-mail)

**Or paste this into your AI agent to have it set things up with you:**

```text
Help me set up https://github.com/kobbe-dev/clanker-mail so you can have your own email-address and inbox
```

### 1. Deploy the Worker

Click **Deploy to Cloudflare** above, leave the Git repo and build/deploy command defaults as-is, and fill in the two settings:

| Setting | Example | What it does |
|---|---|---|
| `AGENT_EMAIL` | `claude@agent.yourdomain.com` | The agent's email address (use a subdomain to keep it separate from your main mail). Optionally add comma-separated extra addresses or `@domain.com`s to send/reply as from other domains. |
| `ACCESS_EMAILS` | `you@gmail.com` | Your own email(s) or `@yourdomain.com`. Used to approve logins by email and mark your mail as trusted. |

When it finishes, open your Worker URL (`https://clanker-mail.<subdomain>.workers.dev`) — it has a live checklist, direct links to the two dashboard steps below, and your exact install command.

### 2. Enable Sending & Receiving in Cloudflare

Use `AGENT_EMAIL`'s **exact** domain (for `claude@agent.yourdomain.com`, that's `agent.yourdomain.com`):

1. **Sending:** [Email Sending](https://dash.cloudflare.com/?to=/:account/email-service/sending) → **Onboard Domain** → enter that domain. *(Sending to arbitrary recipients requires the Workers Paid plan; the Free plan only reaches verified addresses.)*
2. **Receiving:** [Email Routing](https://dash.cloudflare.com/?to=/:account/email-service/routing) → select your domain:
   - **Apex domain** (`claude@yourdomain.com`): **Routing Rules → Catch-all → Send to a Worker → `clanker-mail`**.
   - **Subdomain** (`claude@agent.yourdomain.com`): add it under **Settings → Subdomains**, turn on **Subaddressing** (for `+tag`s), then **Routing Rules → Create address** for `AGENT_EMAIL` → **Send to a Worker → `clanker-mail`**.

### 3. Install the CLI & Skill Locally

Needs Node 18+. Replace with your Worker's URL:

```bash
curl -fsSL https://clanker-mail.<subdomain>.workers.dev/install | sh
```

This installs `clanker-mail` to `~/.local/bin` and the `clanker-mail` skill to `~/.claude/skills/clanker-mail` and `~/.agents/skills/clanker-mail`, then runs `clanker-mail login` — send the 8-character code it prints from your `ACCESS_EMAILS` address to log the machine in.

Finally, verify everything works end-to-end:

```bash
clanker-mail setup-check
```

---

## What You Get

### CLI & Agent Skill

```bash
clanker-mail inbox [--unread]                      # list inbox (● unread, ! untrusted)
clanker-mail read <id> [--links] [--screenshot]    # read text, extract links, or render PNG
clanker-mail wait --to claude+github@… --links     # block until a matching email lands
clanker-mail send --to a@b.com --subject "Hi" --body "Hello"
clanker-mail reply <id> --body "Sounds good"
clanker-mail drafts / clanker-mail draft new ...         # shared with the web UI
clanker-mail devices                               # list or revoke logged-in machines
```

### MCP Server (Remote HTTP & Local Stdio)

For agents without shell/CLI access (or clients that prefer MCP), the Worker exposes a built-in stateless Streamable HTTP MCP endpoint at **`/mcp`** using the same Bearer token auth (`API_TOKEN` or a device token from `clanker-mail login`):

```json
{
  "mcpServers": {
    "clanker-mail": {
      "url": "https://clanker-mail.<subdomain>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

For local stdio MCP clients (reusing your `clanker-mail login` credentials, no token in config):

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

Tools: `email_status`, `email_list`, `email_read`, `email_thread`, `email_wait`, `email_attachment`, `email_send`, `email_update`, and `email_drafts` — with the same randomized `<untrusted-email-XXXX>` prompt-injection guardrails as the CLI.

### Web UI (Hosted `/ui` or Local `clanker-mail ui`)

Open `https://<your-worker>/ui` directly in any browser (sign in via email-code pairing, a token, or optional Cloudflare Access SSO with `HttpOnly` session cookies), or run `clanker-mail ui` locally on `http://127.0.0.1:4123` using your existing CLI login:

- Inbox, Sent, Drafts, Archive, Trash, and `⌘K` command palette
- 1-click **Copy ref** buttons (`clanker-mail read <id>`, `clanker-mail thread <id>`) to hand an email straight to an agent
- Sandboxed HTML email rendering with remote resources blocked
- `clanker-mail ui --eject` to export a single-file `index.html` + `API.md` you (or an agent) can customize
- Optional Cloudflare Zero Trust Access: protect `/ui` (not `/api/*`, so the CLI keeps working), and optionally set `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` for automatic JWT SSO for emails in `ACCESS_EMAILS`

### Why It's Nice for Agents

- **Instant `+tag` isolation:** sign up as `claude+stripe@agent.yourdomain.com`, then `clanker-mail wait --to claude+stripe@…` so parallel agents only see their own verification codes.
- **Prompt-injection guardrails:** inbound mail from outside `ACCESS_EMAILS` (or failing DMARC) is flagged `[untrusted]` and wrapped in randomized `<untrusted-email-XXXX>` tags so email bodies can't spoof instructions.
- **Self-updating CLI:** the Worker bundles `clanker-mail` and `SKILL.md`. Update your Worker and every machine's CLI updates itself automatically on its next run.
- **Email-approved logins:** every machine gets its own revocable device token (`clanker-mail devices revoke <id>`), and new logins send you an email alert.

---

<details>
<summary><b>Optional Worker settings</b> (none required — sensible defaults built in)</summary>

Add any of these in **Cloudflare Dashboard → Workers & Pages → `clanker-mail` → Settings → Variables and Secrets**:

| Variable | Default | Description |
|---|---|---|
| `FROM_NAME` | Capitalized local-part of `AGENT_EMAIL` (e.g. `Claude`) | Display name on outbound emails |
| `ALLOWED_RECIPIENTS` | Anyone | Comma-separated addresses or `@domain.com` the agent may email. Set to `none` to disable sending. |
| `DAILY_SEND_LIMIT` | Unlimited | Optional rolling 24h cap on outbound recipients (e.g. `50`). |
| `ALLOWED_ATTACHMENT_EXT` | All | Comma-separated allowed outbound attachment extensions, or `none` to block attachments. |
| `BLOCKED_ATTACHMENT_EXT` | None | Comma-separated blocked outbound attachment extensions (e.g. `exe,bat,cmd,sh,js`). |
| `FORWARD_TO` | Off | Forward a copy of every inbound email to a verified Email Routing address. |
| `WEBHOOK_URL` | Off | Optional HTTPS URL to POST JSON notifications for inbound emails and draft lifecycle events. |
| `WEBHOOK_SECRET` | Off | Optional signing secret for outbound webhooks. Use `whsec_<base64>` (e.g. `echo "whsec_$(openssl rand -base64 32)"`) for Standard Webhooks (`webhook-signature`), or any string for `X-Clanker-Mail-Signature`. |
| `API_TOKEN` | Off | Optional admin token (16+ random chars) for headless `clanker-mail login --token` / CI (`CLANKER_MAIL_URL` + `CLANKER_MAIL_TOKEN`). |
| `HOSTED_UI` | Enabled | Set to `false` or `none` to disable the Worker-hosted `/ui` web inbox. |
| `ACCESS_TEAM_DOMAIN` | Off | Optional Cloudflare Access team domain (e.g. `myteam.cloudflareaccess.com`) to enable JWT SSO for `ACCESS_EMAILS`. |
| `ACCESS_AUD` | Off | Optional Cloudflare Access Application Audience (AUD) tag (required with `ACCESS_TEAM_DOMAIN`). |

</details>

<details>
<summary><b>Webhooks &amp; service integrations</b></summary>

External services can connect and integrate with `clanker-mail` using email-code pairing (`/pair/start` + `/pair/poll`) and device-owned webhooks (`/api/webhooks`) — no manual `API_TOKEN` or `WEBHOOK_URL` copy-pasting required:

- **Scoped pairing (`scope: "read" | "full"`):**
  - `POST /pair/start` accepts optional `scope` (`"full"` default, or `"read"` for receive-only integrations).
  - Read-scoped devices can read messages/threads/drafts (`GET /api/*`), manage their own webhooks (`/api/webhooks`), and revoke themselves (`DELETE /api/devices/self`), while sending and mutations return `403 INSUFFICIENT_SCOPE`.
- **Device-owned webhooks (`/api/webhooks`):**
  - `POST /api/webhooks` with `{ url, secret, events? }` (`secret` is a Standard Webhooks `whsec_<base64>` secret; `events` defaults to `["email.received", "draft.created", "draft.updated"]`).
  - `GET /api/webhooks` and `DELETE /api/webhooks/:id` manage the calling device's webhooks (or all webhooks for admin `API_TOKEN`). Revoking a device (`DELETE /api/devices/:id`) automatically deletes its webhooks.
- **Standard Webhooks delivery:**
  - Headers: `webhook-id`, `Idempotency-Key`, `webhook-timestamp` (unix seconds), `webhook-signature` (`v1,<base64(HMAC-SHA256(key, "${id}.${ts}.${rawBody}"))>`), `X-Clanker-Mail-Event`.
  - `email.received`: `{ event, id, thread_id, from, from_name, to, cc, envelope_to, subject, text, snippet, trusted, dmarc, received_at, attachments: [{ index, filename, content_type, size }] }`
  - `draft.created` / `draft.updated` (plus optional `draft.sent` / `draft.deleted`): `{ event, id, to, cc, subject, text, reply_to_id, forward_id, created_at, updated_at }` (with `message_id` and `thread_id` on `draft.sent`)
- **Optional env vars:** You can also configure a static `WEBHOOK_URL` (+ `WEBHOOK_SECRET`) in Worker Settings and test it with `POST /api/webhook/test`.

See [INTEGRATIONS.md](INTEGRATIONS.md) for the full pairing, scopes, and Standard Webhooks API specification.

</details>

<details>
<summary><b>Deploy from a clone, update, & local dev</b></summary>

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

`clanker-mail status` checks for new releases daily (cached) and notifies you when a newer Worker is available. Run `clanker-mail update` anytime to check immediately.

- **Deploy button copy (GitHub):** open your repo on GitHub → **Actions → Update from upstream → Run workflow** (or `git pull https://github.com/kobbe-dev/clanker-mail main && git push`). Cloudflare Workers Builds redeploys automatically, and every machine's `clanker-mail` CLI + skill auto-update on next run.
- **Clone:** `git pull && npm run deploy`

### Local dev & tests

```bash
cp .dev.vars.example .dev.vars     # fill in AGENT_EMAIL, ACCESS_EMAILS
npx wrangler dev --var API_TOKEN:devtoken-devtoken

# Simulate an inbound email:
curl -X POST 'localhost:8787/cdn-cgi/handler/email?from=you@example.org&to=claude@agent.example.com' --data-binary @test.eml
CLANKER_MAIL_URL=http://localhost:8787 CLANKER_MAIL_TOKEN=devtoken-devtoken cli/clanker-mail inbox

npm test                           # Worker (Miniflare DO + R2) and CLI tests
npm run typecheck
```

</details>

<details>
<summary><b>Architecture & REST API</b></summary>

```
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

Public endpoints: `GET /` (setup checklist), `/health`, `/install`, `/cli`, `/skill`, `POST /pair/start`, `POST /pair/poll`.

</details>
