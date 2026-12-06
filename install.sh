#!/bin/sh
# Install the clanker-mail CLI and the Claude Code email skill.
#
# From your Worker (recommended: the CLI then keeps itself in step with the Worker):
#   curl -fsSL https://clanker-mail.<subdomain>.workers.dev/install | sh
# From GitHub:
#   curl -fsSL https://raw.githubusercontent.com/tordrt/clanker-mail/main/install.sh | sh
#
# Env: CLANKER_MAIL_URL + CLANKER_MAIL_TOKEN (skip logging in),
#      CLANKER_MAIL_BIN_DIR (default ~/.local/bin), CLANKER_MAIL_SKILL_DIR (default ~/.claude/skills/email).
#      GitHub source only: CLANKER_MAIL_REPO (default tordrt/clanker-mail), CLANKER_MAIL_REF (default main).
# If this machine isn't logged in yet, runs `clanker-mail login`: you approve the machine by emailing a code
# from one of your trusted addresses, and it writes ~/.config/clanker-mail/config.json (mode 600) with a
# token of its own.
set -eu

# Filled in when the Worker serves this script; then the CLI and skill come from that Worker.
worker="__CLANKER_MAIL_WORKER_URL__"
case "$worker" in __*) worker="" ;; esac # served from GitHub: download from GitHub (honours CLANKER_MAIL_REF)
repo="${CLANKER_MAIL_REPO:-tordrt/clanker-mail}"
ref="${CLANKER_MAIL_REF:-main}"
bin_dir="${CLANKER_MAIL_BIN_DIR:-$HOME/.local/bin}"
skill_dir="${CLANKER_MAIL_SKILL_DIR:-$HOME/.claude/skills/email}"
cfg="${XDG_CONFIG_HOME:-$HOME/.config}/clanker-mail/config.json"

command -v node >/dev/null 2>&1 || { echo "clanker-mail needs Node 18+ (node not found)" >&2; exit 1; }
node -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' ||
  { echo "clanker-mail needs Node 18+ (found $(node -v))" >&2; exit 1; }

if [ -n "$worker" ]; then
  cli_url="$worker/cli" skill_url="$worker/skill" source="$worker"
else
  cli_url="https://raw.githubusercontent.com/$repo/$ref/cli/clanker-mail"
  skill_url="https://raw.githubusercontent.com/$repo/$ref/skill/email/SKILL.md"
  source="$repo@$ref"
fi

# Download to temp files first, so a failed download never leaves a half-written install.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$cli_url" -o "$tmp/clanker-mail"
curl -fsSL "$skill_url" -o "$tmp/SKILL.md"
head -1 "$tmp/clanker-mail" | grep -q '^#!/usr/bin/env node' || { echo "unexpected content at $cli_url" >&2; exit 1; }

# Replace symlinks (from a clone-based install) instead of writing through them into the clone.
mkdir -p "$bin_dir"
rm -f "$bin_dir/clanker-mail"
install -m 755 "$tmp/clanker-mail" "$bin_dir/clanker-mail"
[ -L "$skill_dir" ] && rm -f "$skill_dir"
mkdir -p "$skill_dir"
install -m 644 "$tmp/SKILL.md" "$skill_dir/SKILL.md"
echo "Installed $bin_dir/clanker-mail and $skill_dir/SKILL.md (from $source)"

case ":$PATH:" in *":$bin_dir:"*) ;; *) echo "Note: $bin_dir is not on your PATH. Add it to your shell profile." ;; esac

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
  echo
  "$bin_dir/clanker-mail" login --url "$url" </dev/tty || {
    echo "Not logged in yet. Finish later with: clanker-mail login --url $url" >&2
    exit 0
  }
else
  echo "Not logged in yet. Run: clanker-mail login --url ${CLANKER_MAIL_URL:-${worker:-https://clanker-mail.<subdomain>.workers.dev}}"
  exit 0
fi

"$bin_dir/clanker-mail" status 2>/dev/null || true
echo
echo "To check that sending and receiving both work, run: clanker-mail setup-check"
