#!/bin/sh
# Install the cfmail CLI and the Claude Code email skill.
#
# From your Worker (recommended: the CLI then keeps itself in step with the Worker):
#   curl -fsSL https://agent-mail.<subdomain>.workers.dev/install | sh
# From GitHub:
#   curl -fsSL https://raw.githubusercontent.com/tordrt/agent-mail/main/install.sh | sh
#
# Env: CFMAIL_URL + CFMAIL_TOKEN (skip the config prompt),
#      CFMAIL_BIN_DIR (default ~/.local/bin), CFMAIL_SKILL_DIR (default ~/.claude/skills/email).
#      GitHub source only: CFMAIL_REPO (default tordrt/agent-mail), CFMAIL_REF (default main).
# If no config exists yet, asks for what's missing (the token input is hidden) and writes
# ~/.config/cfmail/config.json with mode 600.
set -eu

# Filled in when the Worker serves this script; then the CLI and skill come from that Worker.
worker="__CFMAIL_WORKER_URL__"
case "$worker" in __*) worker="" ;; esac # served from GitHub: download from GitHub (honours CFMAIL_REF)
repo="${CFMAIL_REPO:-tordrt/agent-mail}"
ref="${CFMAIL_REF:-main}"
bin_dir="${CFMAIL_BIN_DIR:-$HOME/.local/bin}"
skill_dir="${CFMAIL_SKILL_DIR:-$HOME/.claude/skills/email}"
cfg="${XDG_CONFIG_HOME:-$HOME/.config}/cfmail/config.json"

command -v node >/dev/null 2>&1 || { echo "cfmail needs Node 18+ (node not found)" >&2; exit 1; }
node -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' ||
  { echo "cfmail needs Node 18+ (found $(node -v))" >&2; exit 1; }

if [ -n "$worker" ]; then
  cli_url="$worker/cli" skill_url="$worker/skill" source="$worker"
else
  cli_url="https://raw.githubusercontent.com/$repo/$ref/cli/cfmail"
  skill_url="https://raw.githubusercontent.com/$repo/$ref/skill/email/SKILL.md"
  source="$repo@$ref"
fi

# Download to temp files first, so a failed download never leaves a half-written install.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$cli_url" -o "$tmp/cfmail"
curl -fsSL "$skill_url" -o "$tmp/SKILL.md"
head -1 "$tmp/cfmail" | grep -q '^#!/usr/bin/env node' || { echo "unexpected content at $cli_url" >&2; exit 1; }

# Replace symlinks (from a clone-based install) instead of writing through them into the clone.
mkdir -p "$bin_dir"
rm -f "$bin_dir/cfmail"
install -m 755 "$tmp/cfmail" "$bin_dir/cfmail"
[ -L "$skill_dir" ] && rm -f "$skill_dir"
mkdir -p "$skill_dir"
install -m 644 "$tmp/SKILL.md" "$skill_dir/SKILL.md"
echo "Installed $bin_dir/cfmail and $skill_dir/SKILL.md (from $source)"

case ":$PATH:" in *":$bin_dir:"*) ;; *) echo "Note: $bin_dir is not on your PATH. Add it to your shell profile." ;; esac

if [ -n "${CFMAIL_URL:-}" ] && [ -n "${CFMAIL_TOKEN:-}" ]; then
  echo "Using CFMAIL_URL/CFMAIL_TOKEN from the environment."
elif [ -f "$cfg" ]; then
  echo "Config exists: $cfg"
elif (: </dev/tty) 2>/dev/null; then
  url="${CFMAIL_URL:-$worker}"
  if [ -z "$url" ]; then
    printf "Worker URL (https://agent-mail.<subdomain>.workers.dev): " >/dev/tty
    read -r url </dev/tty
  fi
  printf "API token for %s (hidden): " "${url:-the Worker}" >/dev/tty
  stty -echo </dev/tty; read -r token </dev/tty; stty echo </dev/tty; echo >/dev/tty
  [ -n "$url" ] && [ -n "$token" ] || { echo "URL and token are both required; run again." >&2; exit 1; }
  mkdir -p "$(dirname "$cfg")"
  (umask 077; CFG="$cfg" URL="$url" TOKEN="$token" node -e '
    const fs = require("fs"), e = process.env;
    fs.writeFileSync(e.CFG, JSON.stringify({ url: e.URL.replace(/\/+$/, ""), token: e.TOKEN }, null, 2) + "\n", { mode: 0o600 });')
  chmod 600 "$cfg"
  echo "Wrote $cfg"
else
  echo "No config yet: write $cfg ({\"url\",\"token\"}) or set CFMAIL_URL/CFMAIL_TOKEN."
fi

"$bin_dir/cfmail" status 2>/dev/null || true
