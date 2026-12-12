# clanker-mail v1.1.2

- The CLI rejects values on boolean flags such as `reply --all=false`. Omit `--all` to reply only to the sender. The API also rejects non-boolean `reply_all`.
- Read-only logins can wait for multiple matches. CLI `wait` adds `--peek` and `--since`, and batches updates for earlier filtered matches. Unfiltered CLI and MCP waits leave older mail unread.
- `clanker-mail doctor` checks connectivity, login, mailbox, R2 listing and sending policy without sending a message. Fatal CLI errors support structured JSON on stderr.
- Inbound delivery cleans up partial and duplicate R2 uploads and forwards only the winning copy.
- Updated development dependencies.

## Worker upgrade

The forward-only SQLite migration adds `send_keys` and an expiry index. The Worker removes expired records hourly. Deploy the Worker before using the new CLI features.

The API adds authenticated `GET /api/doctor` and optional idempotency keys on `POST /api/send`. MCP `email_send` accepts `idempotency_key`. Look for `doctor` and `idempotency` in status features. Read the [24-hour retry rules](https://github.com/kobbe-dev/clanker-mail/blob/v1.1.2/INTEGRATIONS.md#retrying-a-send) before automating retries.
