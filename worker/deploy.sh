#!/usr/bin/env bash
# One-shot setup + deploy. Safe to re-run: existing resources are reused, the token is kept.
# Needs: `npx wrangler login` (or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID in env),
# and config.env (copy config.example.env). Its values are passed to the Worker as vars,
# so they never need to be committed.
set -euo pipefail
cd "$(dirname "$0")"
W="npx wrangler"

[ -f config.env ] || { echo "Missing config.env: cp config.example.env config.env and fill it in."; exit 1; }
vars=()
from=""
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
  [[ "$line" =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]] || { echo "config.env: can't parse: $line"; exit 1; }
  key="${BASH_REMATCH[1]}" val="${BASH_REMATCH[2]}"
  vars+=(--var "$key:$val")
  [ "$key" = FROM_ADDRESS ] && from="$val"
done < config.env
[[ "$from" == *@*.* ]] || { echo "config.env: FROM_ADDRESS must be set"; exit 1; }

$W whoami >/dev/null || { echo "Run: npx wrangler login"; exit 1; }

# D1 + R2 (wrangler resolves the D1 binding by database_name, so no ID is stored in wrangler.jsonc)
if ! $W d1 info agent-mail --json >/dev/null 2>&1; then
  $W d1 create agent-mail </dev/null
fi
$W d1 migrations apply agent-mail --remote </dev/null
if ! $W r2 bucket info agent-mail >/dev/null 2>&1; then
  $W r2 bucket create agent-mail </dev/null
fi

# Deploy, then set the secret (secret put needs the worker to exist)
deploy_out=$($W deploy "${vars[@]}" </dev/null 2>&1) || { echo "$deploy_out"; exit 1; }
echo "$deploy_out" | grep -E 'env\.|workers\.dev|Version ID' || true
url=$(grep -oE 'https://[a-z0-9.-]+\.workers\.dev' <<<"$deploy_out" | head -1 || true)
if [ -z "$url" ]; then
  echo "Could not find a workers.dev URL in the deploy output (is workers.dev enabled for this account?)."
  echo "Set it manually in ${XDG_CONFIG_HOME:-$HOME/.config}/cfmail/config.json or via CFMAIL_URL."
  exit 1
fi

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
chmod 600 "$cfg"
echo
echo "Deployed: $url"
echo "CLI config written to $cfg"
echo
echo "Remaining manual steps (dashboard):"
echo "  1. Email Service > Email Sending > Onboard Domain  (the domain of FROM_ADDRESS)"
echo "  2. Email Routing > Routing rules > Custom address > Action 'Send to a Worker' > agent-mail"
echo "Then: cfmail status"
