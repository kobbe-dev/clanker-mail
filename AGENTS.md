# AGENTS.md

`clanker-mail` is a Cloudflare Worker (SQLite Durable Object + R2) giving AI agents an email address and inbox, paired with a zero-dependency Node CLI, local web UI, installer, and agent skill.

## Layout

- `src/index.ts` — Worker HTTP API, inbound `email()`, outbound `env.EMAIL.send()`, and scheduled trash purge.
- `src/auth.ts` — All access control: `authenticate()` (the gate for `/api/*` and `/mcp`), device tokens, email pairing, hosted UI sessions/CSRF, Cloudflare Access, and inbound DMARC trust. Keep auth code here and `SECURITY.md` in sync with it.
- `src/common.ts` — `Env`, settings parsing, HTTP helpers, and the agent's own-address rules, shared by the other modules.
- `src/mcp.ts` — Stateless Streamable HTTP MCP server (`POST /mcp`, JSON-RPC 2.0) wrapping the internal API.
- `src/mailbox.ts` — `Mailbox` SQLite Durable Object, schema/migrations, `Db` wrapper, and long-polling `waitFor`.
- `src/dist.ts` — Bundles `cli/clanker-mail` (inlining `cli/ui.html`), `skill/clanker-mail/SKILL.md`, and `install.sh` as text modules (`wrangler.jsonc` `rules`) for self-updating assets.
- `cli/clanker-mail` — Single-file, zero-dependency Node 18+ CLI and local proxy for `clanker-mail ui`.
- `cli/ui.html` — Single-file local web UI.
- `skill/clanker-mail/SKILL.md` — Bundled agent skill.
- `install.sh` — Installer script served at `GET /install`.
- `test/` — Worker tests (Vitest + Miniflare DO/R2, sequential via `fileParallelism: false`).
- `cli/test/` — CLI & installer tests (`node:test` against a fake Worker).
- `CLANKER-DRIVE.md` — Shared files outside git, such as the logo files and their rules.

## Verify Changes

```bash
npm run verify   # typecheck + Worker tests + CLI/installer tests
```

Targeted runs:
- Worker file: `npx vitest run test/api.test.ts`
- CLI/installer: `node --test cli/test/clanker-mail.test.mjs`

## Gotchas

- **Zero CLI deps:** `cli/clanker-mail` is served standalone from `GET /cli`; Node 18+ built-ins only.
- **Bundled assets:** `src/dist.ts` replaces `"__CLANKER_MAIL_UI_HTML__"` in `cli/clanker-mail` with `cli/ui.html`. Keep `test/dist.test.ts` green.
- **Synthetic fixtures only:** Never commit real emails or credentials in tests.

## Releasing

Self-hosted Workers update to the latest GitHub release, not `main` (`.github/workflows/update.yml`), and the CLI compares the Worker's `package.json` version against it. To release:

1. Bump `version` in `package.json` and `package-lock.json` (`npm version X.Y.Z --no-git-tag-version`) and land it on `main`.
2. `git tag vX.Y.Z && git push origin vX.Y.Z` — `.github/workflows/release.yml` checks the tag matches `package.json`, runs `npm run verify`, and publishes the release with generated notes.

Call out schema migrations and API/MCP changes in the release notes: migrations only run forward.
