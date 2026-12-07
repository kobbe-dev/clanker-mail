# Multiple addresses in clanker-mail

Status (2026-12-06): **implemented** as "addresses, not mailboxes". A fuller per-agent *mailbox* design was built first, then dropped by the owner as too complicated (a new concept, a column and migration, a selector with three sources, `*`, a `mailboxes` command, per-mailbox quotas). Its design doc and code are on branch `worn-alder-mailboxes`.

## What shipped

- **One inbox.** With an Email Routing catch-all (apex domains only; on a subdomain, one rule per address), every address on `AGENT_EMAIL`'s domain receives mail, all into the same inbox. Messages carry `delivered_to` (CLI: `[to ADDR]` in lists, `Via:` in `read` when the headers don't show it) when it isn't `AGENT_EMAIL`.
- **`--to ADDR`** on `inbox`, `search` and `wait` (API `to=`) keeps only mail delivered to that address; without a `+tag` it includes the address's `+tags`. `wait --to claude+site@…` is what keeps agents from taking each other's codes.
- **`--as ADDR`** on `send`, `reply` and `forward` (API `from`) sends from any plain address on the domain; anything else gets `SENDER_NOT_ALLOWED`. So agents need a domain of their own, never one people use.
- **Replies** go out from the address the original was delivered to (`+tag` included); reply-all leaves every address on the domain out of Cc.
- No schema change, no new settings. `API_VERSION` 3, feature `addresses`; the CLI refuses `--to`/`--as` on older Workers.

## Given up, for now

- **A per-agent default view and send quota.** Every agent sees the whole inbox, and one agent can use up the shared `DAILY_SEND_LIMIT`. If several agents share a deployment, the next step is an optional `CLANKER_MAIL_ADDRESS` (a default for `--to` and `--as`); the mailbox design is the fuller option.
- **One copy per message.** Mail sent to two of our addresses is stored once per address (inbound dedup is per message id *and* delivered address), so it shows twice in the inbox. That keeps `--to` and reply-from-address right for each copy.
- **Multiple domains per deployment:** supported via comma-separated `AGENT_EMAIL` entries (first entry is the primary address whose whole domain can send; additional entries can be exact `user@other.com` addresses including `+tags`, or `@other.com` for any address on that domain). Each sending domain still needs to be onboarded in Cloudflare Email Sending.

## Why separate addresses at all

With one shared inbox, agents running at the same time step on each other:

- **`wait` races.** Two agents both waiting on verification mail from the same service, for example two GitHub signups, can each grab the other's message. Both mark it read.
- **Read state and triage are shared.** One agent's `read`, `archive` or `delete` changes what the other sees.
- **Replies and threads mix.** `inbox` shows every agent's conversations, which costs context and invites replying in the wrong thread.
- **One quota.** A chatty agent can use up `DAILY_SEND_LIMIT` for everyone.
- **One identity.** Recipients can't tell agents apart, and the agents can't hold separate accounts on the same third-party service.

What shipped fixes the `wait` race (`wait --to`) and the identity point (`--as`, reply-from-address). Separate mailboxes would fix all five; the other three were judged not worth the complexity yet.

## Prior art

| | Mailbox model | Inbound routing | Unknown recipients | From check | Client selection |
|---|---|---|---|---|---|
| **cloudflare/agentic-inbox** | One Durable Object (SQLite) per mailbox, created explicitly through the UI or API. | Header `To:`, matched against the `EMAIL_ADDRESSES` var. | Logged and dropped. | `from` must equal the mailbox. | Web UI switcher, MCP `mailboxId`. |
| **iannuttall/mailroom** | D1: domains → inboxes → routes; `messages.inbox_id`. | Envelope; exact match, then domain catch-all. | Throws; queue retries. | Domain or inbox address; binding pins `allowed_sender_addresses`. | `--inbox` filter. |
| **chekusu/mails** | D1 `emails.mailbox` column taken straight from the envelope recipient; **implicit, no mailbox table.** | Envelope, stored as-is. | Stored. | From must equal the token's mailbox. | `--mailbox`, `--from`. |
| **rusintez/cfmail** | One deployment per domain ("workspace"); `to_addr` column. | Zone catch-all; envelope. | Stored. | None. | `-w`, `CFMAIL_WORKSPACE`. |

**Closest to the mailbox design:** chekusu/mails (implicit mailbox from the envelope recipient) and rusintez/cfmail (catch-all, one domain per deployment). This design adds three things neither has: `+tag` folding, per-mailbox threading, and reply-from-delivered-address. Mailroom replies to catch-all mail from the inbox's own address instead.

**Why not one Durable Object per mailbox (agentic-inbox)?** It needs explicit creation, a data migration away from D1, fan-out for `--mailbox '*'` and the global quota, and Durable Object migrations in the Deploy button. Its benefits are isolation, which you don't need, and push. Push would make `wait` instant, and could be added later as a thin notification Durable Object without moving the data.

(Since then the data has moved from D1 into a single SQLite-backed Durable Object for the whole deployment, `src/mailbox.ts`. That is still one database, not one per mailbox, so the points above stand, except that push can now live in that same object.)
