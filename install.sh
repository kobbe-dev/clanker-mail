#!/bin/sh
# Install the clanker-mail CLI and agent skill.
#
# From your Worker (recommended: the CLI automatically stays updated with the Worker):
#   curl -fsSL https://clanker-mail.<subdomain>.workers.dev/install | sh
# From GitHub:
#   curl -fsSL https://raw.githubusercontent.com/kobbe-dev/clanker-mail/main/install.sh | sh
#
# Env: CLANKER_MAIL_URL + CLANKER_MAIL_TOKEN (skip logging in),
#      CLANKER_MAIL_BIN_DIR (default ~/.local/bin),
#      CLANKER_MAIL_SKILL_DIR (default: both ~/.claude/skills/clanker-mail and ~/.agents/skills/clanker-mail).
#      GitHub source only: CLANKER_MAIL_REPO (default kobbe-dev/clanker-mail), CLANKER_MAIL_REF (default main).
# If this machine isn't logged in yet, runs `clanker-mail login`: you approve the machine by emailing a code
# from one of your trusted addresses, and it writes ~/.config/clanker-mail/config.json (mode 600) with a
# token of its own.
set -eu

# Filled in when the Worker serves this script; then the CLI and skill come from that Worker.
worker="__CLANKER_MAIL_WORKER_URL__"
case "$worker" in __*) worker="" ;; esac # served from GitHub: download from GitHub (honours CLANKER_MAIL_REF)
repo="${CLANKER_MAIL_REPO:-kobbe-dev/clanker-mail}"
ref="${CLANKER_MAIL_REF:-main}"
bin_dir="${CLANKER_MAIL_BIN_DIR:-$HOME/.local/bin}"
cfg="${XDG_CONFIG_HOME:-$HOME/.config}/clanker-mail/config.json"

command -v node >/dev/null 2>&1 || { echo "clanker-mail needs Node 18+ (node not found)" >&2; exit 1; }
node -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' ||
  { echo "clanker-mail needs Node 18+ (found $(node -v))" >&2; exit 1; }

if [ -n "$worker" ]; then
  cli_url="$worker/cli" skill_url="$worker/skill" source="$worker"
else
  cli_url="https://raw.githubusercontent.com/$repo/$ref/cli/clanker-mail"
  skill_url="https://raw.githubusercontent.com/$repo/$ref/skill/clanker-mail/SKILL.md"
  source="$repo@$ref"
fi

# Download to temp files first, so a failed download never leaves a half-written install.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$cli_url" -o "$tmp/clanker-mail"
curl -fsSL "$skill_url" -o "$tmp/SKILL.md"
head -1 "$tmp/clanker-mail" | grep -q '^#!/usr/bin/env node' || { echo "unexpected content at $cli_url" >&2; exit 1; }
if [ -z "$worker" ]; then
  curl -fsSL "https://raw.githubusercontent.com/$repo/$ref/cli/ui.html" -o "$tmp/ui.html"
  node -e '
    const fs = require("fs");
    const cli = fs.readFileSync(process.argv[1], "utf8");
    const html = fs.readFileSync(process.argv[2], "utf8");
    fs.writeFileSync(process.argv[1], cli.replace("\"__CLANKER_MAIL_UI_HTML__\"", () => JSON.stringify(html)));
  ' "$tmp/clanker-mail" "$tmp/ui.html"
fi

# Replace symlinks (from a clone-based install) instead of writing through them into the clone.
mkdir -p "$bin_dir"
rm -f "$bin_dir/clanker-mail"
install -m 755 "$tmp/clanker-mail" "$bin_dir/clanker-mail"
install_skill() {
  [ -L "$1" ] && rm -f "$1"
  mkdir -p "$1"
  install -m 644 "$tmp/SKILL.md" "$1/SKILL.md"
}
remove_legacy_skill() {
  [ ! -L "$1" ] && [ -f "$1/SKILL.md" ] && [ ! -L "$1/SKILL.md" ] && grep -qE 'via the `clanker-mail` CLI|# Your email \(`clanker-mail`\)' "$1/SKILL.md" 2>/dev/null || return 0
  rm -f "$1/SKILL.md" 2>/dev/null || true
  rmdir "$1" 2>/dev/null || true
}
if [ -n "${CLANKER_MAIL_SKILL_DIR:-}" ]; then
  install_skill "$CLANKER_MAIL_SKILL_DIR"
  echo "Installed $bin_dir/clanker-mail and $CLANKER_MAIL_SKILL_DIR/SKILL.md (from $source)"
else
  install_skill "$HOME/.claude/skills/clanker-mail"
  install_skill "$HOME/.agents/skills/clanker-mail"
  remove_legacy_skill "$HOME/.claude/skills/email"
  remove_legacy_skill "$HOME/.agents/skills/email"
  echo "Installed $bin_dir/clanker-mail and skill in ~/.claude/skills/clanker-mail + ~/.agents/skills/clanker-mail (from $source)"
fi

case ":$PATH:" in *":$bin_dir:"*) ;; *) echo "Note: $bin_dir is not on your PATH. Add it to your shell profile." ;; esac

save_url() {
  [ -n "${1:-}" ] || return 1
  node -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const file = process.argv[1];
    const raw = (process.argv[2] || "").trim().replace(/\/+$/, "");
    let u;
    try { u = new URL(raw); } catch { process.exit(1); }
    const isLocal = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    if ((u.protocol !== "https:" && !(u.protocol === "http:" && isLocal)) || u.username || u.password) process.exit(1);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let cur = {};
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) process.exit(1);
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.token) process.exit(1);
        cur = parsed;
      }
    } catch (e) {
      if (e.code !== "ENOENT") {
        // Corrupt JSON without a token can be replaced; other errors (e.g. EACCES) abort.
        if (!(e instanceof SyntaxError)) process.exit(1);
      }
    }
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...cur, url: raw }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      process.exit(1);
    }
  ' -- "$cfg" "$1"
}

if [ -n "${CLANKER_MAIL_URL:-}" ] && [ -n "${CLANKER_MAIL_TOKEN:-}" ]; then
  echo "Using CLANKER_MAIL_URL/CLANKER_MAIL_TOKEN from the environment."
elif [ -f "$cfg" ] && grep -q '"token"' "$cfg"; then
  echo "Already logged in ($cfg)."
  grep -q '"token": *"cm_' "$cfg" || echo "It uses the shared admin token; run 'clanker-mail login' to give this machine its own revocable token."
elif (: </dev/tty) 2>/dev/null; then
  url="${CLANKER_MAIL_URL:-$worker}"
  if [ -z "$url" ]; then
    printf "Worker URL (https://clanker-mail.<subdomain>.workers.dev): " >/dev/tty
    read -r url </dev/tty
  fi
  [ -n "$url" ] || { echo "A Worker URL is required; run again." >&2; exit 1; }
  saved_url=0
  save_url "$url" && saved_url=1 || true
  echo
  "$bin_dir/clanker-mail" login --url "$url" </dev/tty || {
    if [ "$saved_url" = 1 ]; then
      echo "Not logged in yet. Finish later with: clanker-mail login" >&2
    else
      echo "Not logged in yet. Finish later with: clanker-mail login --url $url" >&2
    fi
    exit 0
  }
else
  url="${CLANKER_MAIL_URL:-$worker}"
  if [ -n "$url" ] && save_url "$url"; then
    echo "Not logged in yet. Run: clanker-mail login"
  else
    echo "Not logged in yet. Run: clanker-mail login --url ${url:-https://clanker-mail.<subdomain>.workers.dev}"
  fi
  exit 0
fi

"$bin_dir/clanker-mail" status 2>/dev/null || true
echo
echo "To check that sending and receiving both work, run: clanker-mail setup-check"
