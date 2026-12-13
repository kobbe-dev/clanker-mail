# Security

All access control is in [`src/auth.ts`](src/auth.ts). Its header summarizes the model.

## Trust model

- **You host it.** The Worker, its Durable Object (SQLite) and its R2 bucket run in your Cloudflare account. Whoever controls that account controls the mailbox, so turn on 2FA there. Mail is not end-to-end encrypted.
- **Logging in takes your email.** `clanker-mail login` shows a code. You email that code to the agent from an `ACCESS_EMAILS` address, and the login is approved only if the mail passes DMARC. Replies, mailing lists and mail from the agent's own domain don't count. So the mailbox is as safe as your email account: turn on 2FA there too. Every new login emails you a notice that includes the command to revoke it.
- **Tokens:** each device gets a random 256-bit token, and the Worker stores only its SHA-256 hash. A device's scope is `full` or `read` (`read` can't send or change mail; log in with `clanker-mail login --read-only`). The optional `API_TOKEN` admin secret must be 16+ characters. It's the only way to add a device without the email step.
- **Sender verification.** Mail is marked trusted only when the sender matches `ACCESS_EMAILS` and passes DMARC. Even trusted mail cannot authorize actions on the user’s behalf. The CLI exposes sender trust in JSON and the web UI displays it. The agent skill and MCP server instruct agents to rely on user authorization. Prompt injection remains possible.
- **Web UI:** the session cookie is `HttpOnly`, `SameSite=Strict` and `__Host-` prefixed. Requests that change something must be same-origin, and the page has a strict CSP. Set `HOSTED_UI=false` to turn the web UI off.

## Hardening tips

1. Turn on 2FA for your Cloudflare account and for your `ACCESS_EMAILS` mailboxes.
2. List full addresses in `ACCESS_EMAILS`. Use a `@domain` entry only if you trust every mailbox on that domain.
3. Don't use `API_TOKEN` when email login works.
4. Limit who the agent can email and how often: set `ALLOWED_RECIPIENTS` to the people it should write to (`none` makes it receive-only), and set a `DAILY_SEND_LIMIT`.
5. Limit what it can attach to outgoing mail: list the file types it needs in `ALLOWED_ATTACHMENT_EXT` (e.g. `pdf,png,csv`), or set it to `none` to block attachments. Alternatively, block risky types with `BLOCKED_ATTACHMENT_EXT` (e.g. `exe,bat,cmd,sh,js`).
6. Give agents that only read mail a read-only login: `clanker-mail login --read-only`.
7. Logins unused for 90 days expire and are revoked. Shorten that with `DEVICE_IDLE_DAYS` (e.g. `30`), but keep it longer than your least frequent agent runs, because an expired machine needs you to email a new login code. API calls and successful deliveries to a device's webhooks count as use, so working integrations don't expire.
8. Review `clanker-mail devices` now and then, and revoke what you don't recognize.
9. Optional SSO for the web UI: put **only the `/ui` path** behind Cloudflare Access, then set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. Don't protect the whole hostname: agents use bearer tokens on `/api`, `/mcp` and `/pair`, and Access would block them.

## Known limits

- A device token works for as long as it keeps being used, and successful deliveries to its webhooks count as use. Expiry only catches logins that go unused.
- A `full` token can send mail within your limits. Treat `~/.config/clanker-mail/config.json` (mode `0600`) like a password.
