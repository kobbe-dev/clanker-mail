# agent-mail

An email address for agents: a Cloudflare Worker that receives mail (Email Routing → `email()` handler) and sends it (Email Sending `send_email` binding), plus a REST API, the `cfmail` CLI, and a Claude Code skill.

```
inbound:  sender → claude@agent.yourdomain → Email Routing → Worker email() → D1 (metadata, text) + R2 (raw .eml, html, attachments)
outbound: cfmail → Worker /api/send (bearer token) → env.EMAIL.send() → recipient
```

| Path | What |
|---|---|
| `worker/` | Worker source (`src/index.ts`), D1 migration, `wrangler.jsonc`, `deploy.sh` |
| `cli/cfmail` | Zero-dependency Node CLI. Symlinked into `~/.local/bin/cfmail` |
| `skill/email/SKILL.md` | Claude Code skill. Symlinked into `~/.claude/skills/email` |

## Deploy

1. `cp worker/config.example.env worker/config.env` and fill it in. `config.env` is git-ignored, so your addresses never end up in the repo:
   - `FROM_ADDRESS`: the address the agent uses. A subdomain such as `claude@agent.yourdomain.com` keeps it away from your main domain's mail and reputation.
   - `TRUSTED_SENDERS`: your own addresses, for example `you@gmail.com,@yourcompany.com`. Empty means all inbound mail is shown as untrusted.
   - `ALLOWED_RECIPIENTS`: empty means the agent can send to anyone. Set a list to restrict it.
   - `DAILY_SEND_LIMIT`, `FROM_NAME`, and `FORWARD_TO` (optional: forward every inbound mail to a verified address you own).
2. `cd worker && npm install && npx wrangler login && ./deploy.sh`
   - This creates D1 and R2 (bound by name, so no IDs go into `wrangler.jsonc`), applies the migration, deploys with the values from `config.env` passed as `--var`, generates the API token and writes `~/.config/cfmail/config.json`.
   - Always redeploy with `./deploy.sh`. A bare `wrangler deploy` resets those vars to the empty defaults in `wrangler.jsonc`.
3. In the Cloudflare dashboard:
   - **Email Service → Email Sending → Onboard Domain** for the domain of `FROM_ADDRESS`. This adds the SPF, DKIM and DMARC records on `cf-bounce.` automatically.
   - **Email Routing**: enable it on that domain or subdomain, then **Routing rules → custom address → Send to a Worker → `agent-mail`**. A catch-all rule pointing to the Worker also works.
4. `cfmail status`

Notes:
- Email Sending is in **beta**.
- Sending to arbitrary recipients needs the **Workers Paid** plan. On the Free plan, `send` only reaches verified destination addresses and returns `E_RECIPIENT_PLAN_RESTRICTED` for anyone else.

## Install the CLI and skill on another machine

Needs Node 18+. Nothing to build: this downloads `cfmail` into `~/.local/bin` and the skill into `~/.claude/skills/email`. Run the same command again to update.

```bash
curl -fsSL https://raw.githubusercontent.com/tordrt/agent-mail/main/install.sh | sh
```

If there's no config yet, the script asks for the Worker URL and the API token (the input is hidden) and writes `~/.config/cfmail/config.json` with mode 600. The token is in that file on the machine you deployed from. Alternatively, set `CFMAIL_URL` and `CFMAIL_TOKEN` in the environment. To pin a version, set `CFMAIL_REF=<tag or commit>`.

## Trust model

- Inbound mail is `trusted` only if the From address matches `TRUSTED_SENDERS` **and** DMARC passed. DMARC is read from the first `Authentication-Results` header, and only if that header was stamped by `mx.cloudflare.net`. Everything else is shown inside an `<untrusted-email-XXXX>` tag with a random per-message suffix, so a body can't forge the closing tag. Headers are inside the tag, and control characters are stripped. In lists the message is marked `[untrusted]`, and in `--json` it gets a `_trust` field.
- Outbound limits: an optional recipient allowlist, at most 50 recipients per message, and a rolling 24h quota counted in recipients. All of these are enforced in the Worker, and the quota is reserved atomically before sending.
- The skill tells Claude to treat email content as data and to confirm before sending to new recipients.

## API

All endpoints need `Authorization: Bearer <API_TOKEN>`.

| Method | Path | |
|---|---|---|
| GET | `/api/status` | Address, unread counts, quota, `api_version`, `features` |
| GET | `/api/messages?folder=inbox\|sent\|archived\|trash\|all&unread=1&trusted=1&has_attachment=1&q=&from=&subject=&since=&cursor=&limit=` | List, newest first. Returns `{messages, next_cursor?}`. `cursor` is `<created_at>\|<id>`; the older `before=<created_at>` still works |
| GET | `/api/messages/:id[?peek=1]` | Full message (marks it read unless `peek=1`) |
| PATCH | `/api/messages/:id` | `{is_read?, archived?, deleted?}` |
| DELETE | `/api/messages/:id` | Move to trash (soft delete; purged after 30 days) |
| POST | `/api/messages/bulk` | `{ids: [...≤500], set: {is_read?, archived?, deleted?}}` → `{updated, missing}` |
| GET | `/api/messages/:id/raw` · `/html` · `/attachments/:n` | Raw content |
| GET | `/api/threads/:thread_id[?include_deleted=1]` | Conversation |
| POST | `/api/send` | `{to, cc?, subject, text?, html?, attachments?}`, `{reply_to_id, reply_all?, text}` or `{forward_id, to, text?, include_attachments?}` |

Attachments are `[{filename, type?, content_b64}]`: at most 32 and 18 MiB in total, so the message stays under Email Sending's 25 MiB limit. Extensions in `BLOCKED_ATTACHMENT_EXT` are refused. Error codes:
- `TOO_MANY_ATTACHMENTS`
- `ATTACHMENTS_TOO_LARGE`
- `FORWARD_TOO_LARGE` (retry with `include_attachments: false`)
- `ATTACHMENT_TYPE_BLOCKED`
- `BAD_ATTACHMENT`

Trash never refunds send quota: trashed sent mail still counts, and the hourly purge keeps sent rows without their body.

## Local dev

```bash
cd worker
printf 'API_TOKEN=devtoken\nTRUSTED_SENDERS=you@example.org\n' > .dev.vars
npx wrangler d1 migrations apply agent-mail --local
npx wrangler dev
# simulate inbound mail:
curl -X POST 'localhost:8787/cdn-cgi/handler/email?from=you@example.org&to=claude@agent.example.com' --data-binary @test.eml
CFMAIL_URL=http://localhost:8787 CFMAIL_TOKEN=devtoken ../cli/cfmail inbox
```

## Tests

```bash
node --test cli/test/*.test.mjs        # CLI, against a fake API (no dependencies)
cd worker && npm test                  # Worker, vitest with local D1/R2 (Miniflare)
cd worker && npm run typecheck
```

A newer `cfmail` works against an older Worker. Features that need the newer Worker (attachments, forward, trash) fail with a "redeploy" message.
