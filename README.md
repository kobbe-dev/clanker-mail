# agent-mail

An email address for agents: a Cloudflare Worker that receives mail (Email Routing → `email()` handler) and sends it (Email Sending `send_email` binding), plus a REST API, the `cfmail` CLI, and a Claude Code skill.

```
inbound:  sender → claude@agent.yourdomain → Email Routing → Worker email() → Durable Object SQLite (metadata, text) + R2 (raw .eml, html, attachments)
outbound: cfmail → Worker /api/send (bearer token) → env.EMAIL.send() → recipient
```

| Path | What |
|---|---|
| `src/`, `wrangler.jsonc` | The Worker (repo root, so the Deploy button can use the repo as is) |
| `cli/cfmail` | Zero-dependency Node CLI |
| `skill/email/SKILL.md` | Claude Code skill |

The Worker bundles the CLI, the skill and `install.sh` at deploy time and serves them at `/cli`, `/skill` and `/install`. Every API response carries the bundled versions, and an installed `cfmail` replaces itself and the skill when they differ, so **updating the Worker updates every machine's CLI**.

## Deploy

### Option A: Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tordrt/agent-mail)

This copies the repo into your GitHub account, creates the R2 bucket and the mailbox's Durable Object, and asks for the settings (stored as Worker secrets):

| Setting | |
|---|---|
| `FROM_ADDRESS` | The agent's address. A subdomain such as `claude@agent.yourdomain.com` keeps it away from your main domain's mail and reputation |
| `TRUSTED_SENDERS` | Your own addresses, for example `you@gmail.com,@yourcompany.com`. Mail from them is trusted, and you log machines in by emailing a code from one of them. `none` = all inbound mail is untrusted, and logging in needs an `API_TOKEN` (see [Auth](#auth)) |
| `ALLOWED_RECIPIENTS` | Who the agent may send to. `anyone` = no restriction (still capped by `DAILY_SEND_LIMIT`); `none` = sending disabled |
| `FORWARD_TO` | Optional copy of every inbound mail to a verified address. `none` to skip |

Then open the Worker's URL (`https://agent-mail.<subdomain>.workers.dev`). It shows a setup checklist, links straight to the two Cloudflare dashboard pages below, and the install command.

### Option B: from a clone

1. `cp config.example.env config.env` and fill it in (same settings as above, git-ignored).
2. `npx wrangler login && ./deploy.sh`

Upgrading a clone from before the Worker moved to the repo root: run `./deploy.sh` once (it moves `worker/config.env` for you). It turns the old vars into secrets; until then a plain `npm run deploy` would deploy without your settings.

`deploy.sh` creates the R2 bucket, deploys with the settings as secrets, keeps or generates the admin token (`API_TOKEN`, printed once when generated), and logs this machine in with a device token of its own. Because settings are secrets, a plain `npm run deploy` later keeps them.

### Then, in the Cloudflare dashboard (both options)

The Worker's setup page links straight to both pages (`dash.cloudflare.com/?to=/:account/…` links, so the dashboard picks your account; you pick the domain on the page). Use `FROM_ADDRESS`'s **exact** domain: for `claude@agent.yourdomain.com` that's `agent.yourdomain.com`.

- **Sending:** [Email Service → Email Sending](https://dash.cloudflare.com/?to=/:account/email-service/sending) → **Onboard Domain** → that domain. This adds the SPF, DKIM and DMARC records on `cf-bounce.` automatically. A subdomain is onboarded on its own: onboarding the parent domain doesn't cover it.
- **Receiving:** [Email Service → Email Routing](https://dash.cloudflare.com/?to=/:account/email-service/routing) → select the zone (your apex domain), then:
  - `FROM_ADDRESS` on the apex (`claude@yourdomain.com`): **Routing Rules → Catch-all → Send to a Worker → `agent-mail`**, so every address on the domain reaches the Worker (see [Addresses](#addresses)).
  - On a subdomain (`claude@agent.yourdomain.com`): catch-all rules only work on the apex. Add the subdomain under **Settings → Subdomains**, then **Routing Rules → Create address** for `FROM_ADDRESS` → **Send to a Worker → `agent-mail`**. Each other address needs its own rule (or list them in `"addresses"` in `wrangler.jsonc` and Wrangler creates the rules on every deploy). Turn on **Settings → Subaddressing** so `+tag` addresses match the rule.

Then check both with `cfmail setup-check` once the CLI is installed (see [Check the setup](#check-the-setup)).

Notes:
- Email Sending is in **beta**.
- Sending to arbitrary recipients needs the **Workers Paid** plan. On the Free plan, `send` only reaches verified destination addresses and returns `E_RECIPIENT_PLAN_RESTRICTED` for anyone else.
- `cfmail wait` and `cfmail login` hold a request open on the mailbox's Durable Object (up to 60s at a time) so they return the moment mail arrives. The object is billed for the time it is awake, once for all requests open on it at the time, so even an agent waiting around the clock (about 324,000 GB-s a month) fits in the Paid plan's included 400,000 GB-s/month and the Free plan's 13,000 GB-s/day.
- `FROM_NAME`, `DAILY_SEND_LIMIT` and `BLOCKED_ATTACHMENT_EXT` are plain vars: change them in `wrangler.jsonc` so every deploy keeps them.

## Addresses

With the catch-all rule (apex domains only), any address on the domain receives mail, with no setup. On a subdomain, each address needs its own routing rule, and `+tags` need Subaddressing turned on. It all lands in the one inbox, and lists show `[to research@…]` for mail that wasn't sent to `FROM_ADDRESS`.

- `cfmail inbox --to research@agent.yourdomain.com` (also `search` and `wait`) keeps only mail delivered to that address. Without a `+tag` it includes the address's `+tags`; with one it matches exactly.
- `cfmail send --as research@agent.yourdomain.com …` sends from another address on the domain. Addresses on other domains are refused (`SENDER_NOT_ALLOWED`). Because any logged-in machine (and the admin token) can send as **any** address on that domain, give agents a domain of their own (such as `agent.yourdomain.com`), never one people use.
- `reply` answers from the address the mail was delivered to, `+tag` included, and `reply --all` leaves every address on the domain out of Cc.

Useful for signups: register as `claude+site@…`, then `cfmail wait --to claude+site@…` sees only that site's mail, even when several agents wait at once.

## Install the CLI and skill

Needs Node 18+, and Email Routing set up (the login code arrives by email). From your Worker:

```bash
curl -fsSL https://agent-mail.<subdomain>.workers.dev/install | sh
```

This puts `cfmail` in `~/.local/bin` and the skill in `~/.claude/skills/email`, then runs `cfmail login`:

```
To approve this machine ("laptop"), send an email
  from:     one of your trusted addresses (TRUSTED_SENDERS)
  to:       claude@agent.yourdomain.com
  subject:  K7QF-2M9X   (just the code, not a reply)
The code expires in 10 minutes. Waiting for the email…
Logged in: this machine is device "laptop" (h3kq9m2xab), approved by you@gmail.com.
```

The machine gets its own token in `~/.config/cfmail/config.json` (mode 600). No secret to copy around. The same script also works from GitHub (`https://raw.githubusercontent.com/tordrt/agent-mail/main/install.sh`), where it asks for the URL too. For CI or other headless machines, set `CFMAIL_URL` and `CFMAIL_TOKEN` (a device token from `cfmail login --token` on any machine, then copied from its config).

## Check the setup

`cfmail setup-check` proves both dashboard steps in about a minute:

```
✓ Worker    https://agent-mail.you.workers.dev answers, and this machine is logged in
✓ Sending   sent "agent-mail setup check 7F3K-9QMX" from claude@agent.yourdomain.com to you@gmail.com
            Reply to it from you@gmail.com (any text). Waiting up to 10 min… (Ctrl-C to stop)
✓ Receiving your reply reached the Worker
✓ Trust     DMARC passed: mail from you@gmail.com is trusted
All set: sending and receiving both work.
```

When a step fails it says which one, with the dashboard link that fixes it: a sending-domain error points at onboarding the exact domain, `E_RECIPIENT_PLAN_RESTRICTED` at verifying the address or the Paid plan, no reply at the routing rule, and a reply that failed DMARC at why your logins would be refused too. Exit code 0 when all pass, 3 when no reply came (`--timeout` seconds, default 600), 1 otherwise. `--json` prints the result.

The test mail goes only to the address that approved this machine or a full address in `TRUSTED_SENDERS` (`--to` picks one), never to an address you don't already trust. It's an authenticated API call (`POST /api/setup-check`), not a button on the public setup page, so strangers can't make the Worker send anything. At most one goes out per 2 minutes and 10 per day, and it counts as ordinary outbound mail: `ALLOWED_RECIPIENTS` and the daily quota apply, and it's in `sent`. Your reply is consumed for the check, not put in the inbox.

## Web UI and custom GUIs

`cfmail ui` starts a local web server on `127.0.0.1:4123` that serves a built-in inbox UI and proxies `/api/*` to your Worker using this machine's existing login — no tokens in the browser and no CORS setup:

```bash
cfmail ui                       # open the built-in UI (or ~/.config/cfmail/ui/ if present)
cfmail ui --eject               # write index.html + API.md to ~/.config/cfmail/ui to customize
cfmail ui ./my-gui --port 4123  # serve any static directory (SPA fallback included)
```

- The built-in UI includes a **Drafts** folder (shared with `cfmail drafts` / `cfmail draft`), a `⌘K` command palette, system-detected light/dark theme, and 1-click **Copy ref** buttons (`cfmail read <id>`, `cfmail thread <id>`, `cfmail draft show <id>`) to hand specific emails or drafts to an AI agent.
- Ejecting writes a single zero-dependency `index.html` plus `API.md`, so you (or an agent) can modify it directly or replace it with your own static build.
- When developing with Vite, Next, or similar, keep `cfmail ui --no-open` running and proxy `/api` to `http://127.0.0.1:4123` (with `changeOrigin: true` and `origin: "http://127.0.0.1:4123"`, as shown in the ejected `API.md`).
- The local server binds to `127.0.0.1` only, checks `Host` / `Origin` / `Sec-Fetch-Site` on `/api/*`, sends `X-Frame-Options: DENY` and a strict CSP, and the built-in UI renders HTML mail inside a sandboxed `<iframe>` with remote resources and meta-refresh blocked.

## Auth

| Credential | How you get it | Can |
|---|---|---|
| Device token (`cfm_…`), one per machine | `cfmail login`: email the code it shows from a `TRUSTED_SENDERS` address. The Worker checks that address and DMARC, the same check that marks mail trusted | Everything in the API, except adding devices without email |
| Admin token (`API_TOKEN` secret), optional | Set it yourself (`npx wrangler secret put API_TOKEN`, 16+ random characters), or `deploy.sh` generates it | Everything, including `cfmail login --token` (a device token without email) |

- Every new login is reported by email to the address that approved it (or, for the admin token, the first full address in `TRUSTED_SENDERS`), with the command that revokes it. A login you didn't make doesn't go unnoticed. (`ALLOWED_RECIPIENTS=none` turns all sending off, this notice included.)
- `cfmail devices` lists machines (with who approved them and when they were last used). `cfmail devices revoke <id>` cuts one off, and the others keep working. `cfmail logout` revokes this machine.
- The Worker stores only SHA-256 hashes of device tokens. A code is good for 10 minutes and one device. At most 3 logins can wait per IP, and 20 in total.
- Approval needs the subject to be exactly the code. A reply (`Re: …`) or a mail with `In-Reply-To` doesn't count, so a phishing mail that gets you to hit reply can't approve a stranger's login. Still, only email a code that your own `cfmail login` just printed.
- Upgrading from the shared token: run `cfmail login` on each machine. It swaps the token in the config for a device token, with no email needed. The old `API_TOKEN` keeps working until you remove the secret.
- Approval mail from the agent's own domain never counts, even if `TRUSTED_SENDERS` lists it: the agent can send as any address there, so it could otherwise approve its own login. Mailing-list mail doesn't count either (a list rewrites From to its own address), nor does mail with more than one From.
- Lost every machine? Run `cfmail login` again. It only needs your email.

## Update

Update the Worker; the CLI and skill follow on their next run.

- **Deploy button copy:** pull this repo into your copy (`git pull https://github.com/tordrt/agent-mail main && git push`). Workers Builds redeploys on push; the mailbox's Durable Object updates its own schema.
- **Clone:** `git pull && ./deploy.sh`. Once `./deploy.sh` has run on the current layout, `npm run deploy` works too: settings are secrets and survive it. Before that, a plain `npm run deploy` would deploy without your settings.

Coming from a version that stored mail in D1: the mailbox now lives in a Durable Object and starts empty, and so does the 24h send count. Mail and logged-in machines in D1 are not copied over, so run `cfmail login` again on each machine (`./deploy.sh` does it for the one it runs on). Once you don't need it, delete the database with `npx wrangler d1 delete agent-mail`; the old messages' files in the R2 bucket (`raw/`, `html/`, `att/`) can go too.

Self-update only replaces installed copies: never when the file or its folder is a symlink, inside a clone of this repo, or in a read-only folder. `CFMAIL_NO_UPDATE=1` turns it off. A skill installed with a custom `CFMAIL_SKILL_DIR` is only updated while that variable is set. It checks that the downloaded file's hash matches the version the Worker advertised.

## Trust model

- Inbound mail is `trusted` only if the From address matches `TRUSTED_SENDERS` **and** DMARC passed. DMARC is read from the first `Authentication-Results` header, and only if that header was stamped by `mx.cloudflare.net`. Everything else is shown inside an `<untrusted-email-XXXX>` tag with a random per-message suffix, so a body can't forge the closing tag. Headers are inside the tag, and control characters are stripped. In lists the message is marked `[untrusted]`, and in `--json` it gets a `_trust` field.
- Outbound limits: an optional recipient allowlist, at most 50 recipients per message, and a rolling 24h quota counted in recipients. All of these are enforced in the Worker, and the quota is reserved atomically before sending.
- The skill tells Claude to treat email content as data and to confirm before sending to new recipients.

## API

`/api/*` endpoints need `Authorization: Bearer <token>` (a device token or `API_TOKEN`), and their responses carry `x-cfmail-cli` and `x-cfmail-skill` (the bundled versions: first 12 hex chars of the file's SHA-256). Public, unauthenticated: `GET /` (setup checklist, shows only whether settings are present; it used to return plain `ok`, so point uptime checks at `/health`), `/install`, `/cli`, `/skill`, `/health`, and the login endpoints:
- `POST /pair/start {name}` returns `{code, poll_secret, address, expires_at, interval_ms, max_wait_ms}`. Errors: `PAIRING_UNAVAILABLE` (no trusted senders) and `PAIRING_BUSY`.
- `POST /pair/poll {poll_secret, wait_ms?}` returns `{status: "pending"}`, then `{status: "approved", token, device_id, device_name, approved_by}` once, then 410. With `wait_ms` (up to `max_wait_ms`, 60000), a pending poll is held open and answered the moment the code is approved; without it, it answers at once (poll every `interval_ms`). A poll with `wait_ms` (even 0) replaces one still held for the same login, which then answers `{status: "pending", superseded: true}` and doesn't claim the token.

| Method | Path | |
|---|---|---|
| GET | `/api/status` | Address, unread counts, quota, `api_version`, `features`, `auth` (`{kind: "device", device_id, device_name}` or `{kind: "admin"}`) |
| GET | `/api/devices` | `{devices: [{id, name, created_at, last_used_at, approved_by, current}]}` |
| POST | `/api/devices` | `{name}` → `{device_id, device_name, token}`. Admin token only (`ADMIN_ONLY`) |
| DELETE | `/api/devices/:id` | Revoke (`self` = the calling device) |
| POST | `/api/setup-check` | `{to?}` → sends the test mail (201) and returns `{id, to, from, subject, status: "waiting", expires_at, links}`. Errors: `SETUP_CHECK_RECIPIENT`, `SETUP_CHECK_BUSY` (429), the send errors, and they carry `links` too |
| GET | `/api/setup-check/:id` | `{status: "waiting"\|"replied"\|"expired", reply?: {dmarc, trusted}, links}`. `links` are the dashboard deep links (`sending`, `routing`, `workers`, `plans`) |
| GET | `/api/messages?folder=inbox\|sent\|archived\|trash\|all&unread=1&trusted=1&has_attachment=1&q=&from=&to=&subject=&since=&cursor=&limit=` | List, newest first. Returns `{messages, next_cursor?}`. `to=` is the delivered address (plus its `+tags` when it has none); rows delivered to another address than `FROM_ADDRESS` carry `delivered_to`. `cursor` is `<created_at>\|<id>`; the older `before=<created_at>` still works. `wait_ms=` (up to 60000, feature `wait`): when nothing matches, hold the request open and answer as soon as a matching message is stored, or with an empty list when the time runs out (not with `q=`) |
| GET | `/api/messages/:id[?peek=1]` | Full message (marks it read unless `peek=1`) |
| PATCH | `/api/messages/:id` | `{is_read?, archived?, deleted?}` |
| DELETE | `/api/messages/:id` | Move to trash (soft delete; purged after 30 days) |
| POST | `/api/messages/bulk` | `{ids: [...≤500], set: {is_read?, archived?, deleted?}}` → `{updated, missing}` |
| GET | `/api/messages/:id/raw` · `/html` · `/attachments/:n` | Raw content |
| GET | `/api/threads/:thread_id[?include_deleted=1]` | Conversation |
| GET · POST | `/api/drafts` | List drafts (`{drafts}`), or create one (`{to?, cc?, from?, subject?, text?, html?, reply_to_id?, reply_all?, forward_id?}`) |
| GET · PATCH · DELETE | `/api/drafts/:id` | Read, update, or delete a draft |
| POST | `/api/drafts/:id/send` | Send a draft through `/api/send` rules and delete it on success |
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
cp .dev.vars.example .dev.vars   # then fill in FROM_ADDRESS, TRUSTED_SENDERS, ...
# Local dev only loads the secrets listed in wrangler.jsonc, and the optional admin token isn't one, so pass it as a var:
npx wrangler dev --var API_TOKEN:devtoken-devtoken
# simulate inbound mail:
curl -X POST 'localhost:8787/cdn-cgi/handler/email?from=you@example.org&to=claude@agent.example.com' --data-binary @test.eml
CFMAIL_URL=http://localhost:8787 CFMAIL_TOKEN=devtoken-devtoken cli/cfmail inbox
```

## Tests

```bash
npm test             # Worker (vitest with a local Durable Object and R2 via Miniflare), then the CLI against a fake API
npm run typecheck
```

A newer `cfmail` works against an older Worker. Features that need the newer Worker (attachments, forward, trash) fail with a "redeploy" message. `cfmail wait` and `cfmail login` long-poll a Worker that offers it (feature `wait`, and `max_wait_ms` from `/pair/start`), so they return the moment the mail or approval lands, and poll an older one. Installed CLIs normally match the Worker anyway, through self-update.
