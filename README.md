# agent-mail

An email address for agents: a Cloudflare Worker that receives mail (Email Routing → `email()` handler) and sends it (Email Sending `send_email` binding), plus a REST API, the `cfmail` CLI, and a Claude Code skill.

```
inbound:  sender → claude@agent.yourdomain → Email Routing → Worker email() → D1 (metadata, text) + R2 (raw .eml, html, attachments)
outbound: cfmail → Worker /api/send (bearer token) → env.EMAIL.send() → recipient
```

| Path | What |
|---|---|
| `src/`, `migrations/`, `wrangler.jsonc` | The Worker (repo root, so the Deploy button can use the repo as is) |
| `cli/cfmail` | Zero-dependency Node CLI |
| `skill/email/SKILL.md` | Claude Code skill |

The Worker bundles the CLI, the skill and `install.sh` at deploy time and serves them at `/cli`, `/skill` and `/install`. Every API response carries the bundled versions, and an installed `cfmail` replaces itself and the skill when they differ, so **updating the Worker updates every machine's CLI**.

## Deploy

### Option A: Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tordrt/agent-mail)

This copies the repo into your GitHub account, creates the D1 database and R2 bucket, and asks for the settings (stored as Worker secrets):

| Setting | |
|---|---|
| `API_TOKEN` | At least 16 random characters (`openssl rand -hex 32`); shorter or placeholder values are refused. Keep it: the CLI installer asks for it |
| `FROM_ADDRESS` | The agent's address. A subdomain such as `claude@agent.yourdomain.com` keeps it away from your main domain's mail and reputation |
| `TRUSTED_SENDERS` | Your own addresses, for example `you@gmail.com,@yourcompany.com`. `none` = all inbound mail is untrusted |
| `ALLOWED_RECIPIENTS` | Who the agent may send to. `anyone` = no restriction (still capped by `DAILY_SEND_LIMIT`); `none` = sending disabled |
| `FORWARD_TO` | Optional copy of every inbound mail to a verified address. `none` to skip |

Then open the Worker's URL (`https://agent-mail.<subdomain>.workers.dev`). It shows a setup checklist and the install command.

### Option B: from a clone

1. `cp config.example.env config.env` and fill it in (same settings as above, git-ignored).
2. `npx wrangler login && ./deploy.sh`

Upgrading a clone from before the Worker moved to the repo root: run `./deploy.sh` once (it moves `worker/config.env` for you). It turns the old vars into secrets; until then a plain `npm run deploy` would deploy without your settings.

`deploy.sh` creates D1 and R2, applies migrations, deploys with the settings as secrets, keeps or generates the API token, and writes `~/.config/cfmail/config.json`. Because settings are secrets, a plain `npm run deploy` later keeps them.

### Then, in the Cloudflare dashboard (both options)

- **Email Service → Email Sending → Onboard Domain** for the domain of `FROM_ADDRESS`. This adds the SPF, DKIM and DMARC records on `cf-bounce.` automatically.
- **Email Routing**: enable it on that domain, then **Routing rules → Catch-all address → Send to a Worker → `agent-mail`**, so every address on the domain reaches the Worker (see [Addresses](#addresses)). A custom-address rule for just `FROM_ADDRESS` also works (or uncomment `"addresses"` in `wrangler.jsonc` and Wrangler creates it on every deploy), but then only that address and its `+tags` receive mail.

The setup page ticks off receiving and sending once the first mail goes each way.

Notes:
- Email Sending is in **beta**.
- Sending to arbitrary recipients needs the **Workers Paid** plan. On the Free plan, `send` only reaches verified destination addresses and returns `E_RECIPIENT_PLAN_RESTRICTED` for anyone else.
- `FROM_NAME`, `DAILY_SEND_LIMIT` and `BLOCKED_ATTACHMENT_EXT` are plain vars: change them in `wrangler.jsonc` so every deploy keeps them.

## Addresses

With the catch-all rule, any address on the domain receives mail, with no setup. It all lands in the one inbox, and lists show `[to research@…]` for mail that wasn't sent to `FROM_ADDRESS`.

- `cfmail inbox --to research@agent.yourdomain.com` (also `search` and `wait`) keeps only mail delivered to that address. Without a `+tag` it includes the address's `+tags`; with one it matches exactly.
- `cfmail send --as research@agent.yourdomain.com …` sends from another address on the domain. Addresses on other domains are refused (`SENDER_NOT_ALLOWED`). Because anyone with the API token can send as **any** address on that domain, give agents a domain of their own (such as `agent.yourdomain.com`), never one people use.
- `reply` answers from the address the mail was delivered to, `+tag` included, and `reply --all` leaves every address on the domain out of Cc.

Useful for signups: register as `claude+site@…`, then `cfmail wait --to claude+site@…` sees only that site's mail, even when several agents wait at once.

## Install the CLI and skill

Needs Node 18+. From your Worker (the URL is filled in, so it only asks for the token):

```bash
curl -fsSL https://agent-mail.<subdomain>.workers.dev/install | sh
```

This puts `cfmail` in `~/.local/bin`, the skill in `~/.claude/skills/email`, and writes `~/.config/cfmail/config.json` (mode 600). Alternatively set `CFMAIL_URL` and `CFMAIL_TOKEN` in the environment. The same script also works from GitHub (`https://raw.githubusercontent.com/tordrt/agent-mail/main/install.sh`), where it asks for the URL too.

## Update

Update the Worker; the CLI and skill follow on their next run.

- **Deploy button copy:** pull this repo into your copy (`git pull https://github.com/tordrt/agent-mail main && git push`). Workers Builds redeploys on push and applies migrations.
- **Clone:** `git pull && ./deploy.sh`. Once `./deploy.sh` has run on the current layout, `npm run deploy` works too: settings are secrets and survive it. Before that, a plain `npm run deploy` would deploy without your settings.

Self-update only replaces installed copies: never when the file or its folder is a symlink, inside a clone of this repo, or in a read-only folder. `CFMAIL_NO_UPDATE=1` turns it off. A skill installed with a custom `CFMAIL_SKILL_DIR` is only updated while that variable is set. It checks that the downloaded file's hash matches the version the Worker advertised.

## Trust model

- Inbound mail is `trusted` only if the From address matches `TRUSTED_SENDERS` **and** DMARC passed. DMARC is read from the first `Authentication-Results` header, and only if that header was stamped by `mx.cloudflare.net`. Everything else is shown inside an `<untrusted-email-XXXX>` tag with a random per-message suffix, so a body can't forge the closing tag. Headers are inside the tag, and control characters are stripped. In lists the message is marked `[untrusted]`, and in `--json` it gets a `_trust` field.
- Outbound limits: an optional recipient allowlist, at most 50 recipients per message, and a rolling 24h quota counted in recipients. All of these are enforced in the Worker, and the quota is reserved atomically before sending.
- The skill tells Claude to treat email content as data and to confirm before sending to new recipients.

## API

`/api/*` endpoints need `Authorization: Bearer <API_TOKEN>`, and their responses carry `x-cfmail-cli` and `x-cfmail-skill` (the bundled versions: first 12 hex chars of the file's SHA-256). Public, unauthenticated: `GET /` (setup checklist, shows only whether settings are present; it used to return plain `ok`, so point uptime checks at `/health`), `/install`, `/cli`, `/skill`, `/health`.

| Method | Path | |
|---|---|---|
| GET | `/api/status` | Address, unread counts, quota, `api_version`, `features` |
| GET | `/api/messages?folder=inbox\|sent\|archived\|trash\|all&unread=1&trusted=1&has_attachment=1&q=&from=&to=&subject=&since=&cursor=&limit=` | List, newest first. Returns `{messages, next_cursor?}`. `to=` is the delivered address (plus its `+tags` when it has none); rows delivered to another address than `FROM_ADDRESS` carry `delivered_to`. `cursor` is `<created_at>\|<id>`; the older `before=<created_at>` still works |
| GET | `/api/messages/:id[?peek=1]` | Full message (marks it read unless `peek=1`) |
| PATCH | `/api/messages/:id` | `{is_read?, archived?, deleted?}` |
| DELETE | `/api/messages/:id` | Move to trash (soft delete; purged after 30 days) |
| POST | `/api/messages/bulk` | `{ids: [...≤500], set: {is_read?, archived?, deleted?}}` → `{updated, missing}` |
| GET | `/api/messages/:id/raw` · `/html` · `/attachments/:n` | Raw content |
| GET | `/api/threads/:thread_id[?include_deleted=1]` | Conversation |
| POST | `/api/send` | `{to, cc?, subject, text?, html?, attachments?}`, `{reply_to_id, reply_all?, text}` or `{forward_id, to, text?, include_attachments?}`. Any of them takes `from` (an address on `FROM_ADDRESS`'s domain); the response includes the `from` used |

Attachments are `[{filename, type?, content_b64}]`: at most 32 and 18 MiB in total, so the message stays under Email Sending's 25 MiB limit. Extensions in `BLOCKED_ATTACHMENT_EXT` are refused. Error codes:
- `TOO_MANY_ATTACHMENTS`
- `ATTACHMENTS_TOO_LARGE`
- `FORWARD_TOO_LARGE` (retry with `include_attachments: false`)
- `ATTACHMENT_TYPE_BLOCKED`
- `BAD_ATTACHMENT`
- `SENDER_NOT_ALLOWED` (`from` is not on `FROM_ADDRESS`'s domain)

Trash never refunds send quota: trashed sent mail still counts, and the hourly purge keeps sent rows without their body.

## Local dev

```bash
cp .dev.vars.example .dev.vars   # then fill in, e.g. API_TOKEN=devtoken-devtoken
npx wrangler d1 migrations apply agent-mail --local
npx wrangler dev
# simulate inbound mail:
curl -X POST 'localhost:8787/cdn-cgi/handler/email?from=you@example.org&to=claude@agent.example.com' --data-binary @test.eml
CFMAIL_URL=http://localhost:8787 CFMAIL_TOKEN=devtoken-devtoken cli/cfmail inbox
```

## Tests

```bash
npm test             # Worker (vitest with local D1/R2 via Miniflare), then the CLI against a fake API
npm run typecheck
```

A newer `cfmail` works against an older Worker. Features that need the newer Worker (attachments, forward, trash) fail with a "redeploy" message. Installed CLIs normally match the Worker anyway, through self-update.
