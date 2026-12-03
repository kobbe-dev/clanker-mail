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

1. Edit `worker/wrangler.jsonc` `vars`:
   - `FROM_ADDRESS`: the address Claude uses. A subdomain such as `claude@agent.yourdomain.com` keeps it away from your main domain's mail and reputation.
   - `TRUSTED_SENDERS`: your own addresses, for example `you@gmail.com,@yourcompany.com`.
   - `ALLOWED_RECIPIENTS`: empty means Claude can send to anyone. Set a list to restrict it.
   - `DAILY_SEND_LIMIT`, and `FORWARD_TO` (optional: CC every inbound mail to a verified address you own).
2. `cd worker && npm install && npx wrangler login && ./deploy.sh`
   - This creates D1 and R2, applies the migration, deploys, generates the API token and writes `~/.config/cfmail/config.json`.
3. In the Cloudflare dashboard:
   - **Email Service → Email Sending → Onboard Domain** for the domain of `FROM_ADDRESS`. This adds the SPF, DKIM and DMARC records on `cf-bounce.` automatically.
   - **Email Routing**: enable it on that domain or subdomain, then **Routing rules → custom address → Send to a Worker → `agent-mail`**. A catch-all rule pointing to the Worker also works.
4. `cfmail status`

Notes:
- Email Sending is in **beta**.
- Sending to arbitrary recipients needs the **Workers Paid** plan. On the Free plan, `send` only reaches verified destination addresses and returns `E_RECIPIENT_PLAN_RESTRICTED` for anyone else.

To use the CLI on another machine, copy `cli/cfmail` and `~/.config/cfmail/config.json`. Alternatively, set `CFMAIL_URL` and `CFMAIL_TOKEN`.

## Trust model

- Inbound mail is `trusted` only if the From address matches `TRUSTED_SENDERS` **and** DMARC passed. DMARC is read from the first `Authentication-Results` header, and only if that header was stamped by `mx.cloudflare.net`. Everything else is shown inside an `<untrusted-email-XXXX>` tag with a random per-message suffix, so a body can't forge the closing tag. Headers are inside the tag, and control characters are stripped. In lists the message is marked `[untrusted]`, and in `--json` it gets a `_trust` field.
- Outbound limits: an optional recipient allowlist, at most 50 recipients per message, and a rolling 24h quota counted in recipients. All of these are enforced in the Worker, and the quota is reserved atomically before sending.
- The skill tells Claude to treat email content as data and to confirm before sending to new recipients.

## API

All endpoints need `Authorization: Bearer <API_TOKEN>`.

| Method | Path | |
|---|---|---|
| GET | `/api/status` | Address, unread counts, quota |
| GET | `/api/messages?folder=inbox\|sent\|archived\|all&unread=1&trusted=1&q=&limit=&before=` | List |
| GET | `/api/messages/:id[?peek=1]` | Full message (marks it read) |
| PATCH | `/api/messages/:id` | `{is_read?, archived?}` |
| GET | `/api/messages/:id/raw` · `/html` · `/attachments/:n` | Raw content |
| GET | `/api/threads/:thread_id` | Conversation |
| POST | `/api/send` | `{to, cc?, subject, text?, html?}` or `{reply_to_id, reply_all?, text}` |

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
