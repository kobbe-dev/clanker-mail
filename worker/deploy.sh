#!/usr/bin/env bash
# One-shot setup + deploy. Safe to re-run: existing resources are reused, the token is kept.
# Needs: `npx wrangler login` (or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID in env).
set -euo pipefail
cd "$(dirname "$0")"
W="npx wrangler"

$W whoami >/dev/null || { echo "Run: npx wrangler login"; exit 1; }

# D1
if grep -q REPLACE_WITH_D1_ID wrangler.jsonc; then
  out=$($W d1 create agent-mail 2>&1 || true)
  id=$(grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' <<<"$out" | head -1)
  if [ -z "$id" ]; then # already exists
    id=$($W d1 info agent-mail --json | node -e 'console.log(JSON.parse(require("fs").readFileSync(0)).uuid)')
  fi
  sed -i.bak "s/REPLACE_WITH_D1_ID/$id/" wrangler.jsonc && rm -f wrangler.jsonc.bak
  echo "D1: $id"
fi
$W d1 migrations apply agent-mail --remote

# R2
$W r2 bucket create agent-mail 2>&1 | grep -v "already exists" || true

# Deploy, then set the secret (secret put needs the worker to exist)
deploy_out=$($W deploy 2>&1) || { echo "$deploy_out"; exit 1; }
echo "$deploy_out" | tail -5
url=$(grep -oE 'https://[a-z0-9.-]+\.workers\.dev' <<<"$deploy_out" | head -1)

cfg="${XDG_CONFIG_HOME:-$HOME/.config}/cfmail/config.json"
if [ -f "$cfg" ]; then
  token=$(node -e 'console.log(require(process.argv[1]).token)' "$cfg")
else
  token=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
fi
printf '%s' "$token" | $W secret put API_TOKEN >/dev/null

mkdir -p "$(dirname "$cfg")"
umask 077
printf '{\n  "url": "%s",\n  "token": "%s"\n}\n' "$url" "$token" > "$cfg"
echo
echo "Deployed: $url"
echo "CLI config written to $cfg"
echo
echo "Remaining manual steps (dashboard):"
echo "  1. Email Service > Email Sending > Onboard Domain  (the domain of FROM_ADDRESS)"
echo "  2. Email Routing > Routing rules > Custom address > Action 'Send to a Worker' > agent-mail"
echo "Then: cfmail status"
