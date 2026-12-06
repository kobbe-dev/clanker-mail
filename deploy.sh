#!/usr/bin/env bash
# Set up and deploy from a clone. Safe to re-run: existing resources are reused, the token is kept.
# Needs: `npx wrangler login` (or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID in env), and config.env
# (copy config.example.env). Its values are uploaded as Worker secrets, so they never need to be
# committed and later deploys (including a plain `npm run deploy`) keep them. FROM_NAME,
# DAILY_SEND_LIMIT and BLOCKED_ATTACHMENT_EXT belong in wrangler.jsonc; set here, they last only
# until the next deploy without this script.
set -euo pipefail
cd "$(dirname "$0")"
W="npx wrangler"

if [ ! -f config.env ] && [ -f worker/config.env ]; then
  mv worker/config.env config.env && rmdir worker 2>/dev/null || true
  echo "Moved worker/config.env to ./config.env (the Worker now lives at the repo root)."
fi
[ -f config.env ] || { echo "Missing config.env: cp config.example.env config.env and fill it in."; exit 1; }
[ -d node_modules ] || npm install --silent

cfg="${XDG_CONFIG_HOME:-$HOME/.config}/cfmail/config.json"
$W whoami >/dev/null || { echo "Run: npx wrangler login"; exit 1; }

# Does the deployed Worker already have a token (e.g. set by the Deploy button)? Then never replace it
# with a generated one just because this machine has no CLI config.
has_token=""
if secrets_out=$($W secret list --format json </dev/null 2>&1); then
  grep -q '"API_TOKEN"' <<<"$secrets_out" && has_token=1
elif ! grep -qiE '10007|not found|does not exist' <<<"$secrets_out"; then
  echo "$secrets_out"
  echo "Could not list the Worker's secrets, so can't tell whether it already has an API_TOKEN. Fix that and re-run."
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# config.env -> JSON secrets file plus API_TOKEN, the optional admin token (CFMAIL_TOKEN or the CLI
# config's, unless that is a device token; else the Worker's is kept; else a new one is generated),
# and --var flags for the plain settings that older config.env files also carry.
(umask 077; CFG="$cfg" HAS_TOKEN="$has_token" node -e '
  const fs = require("fs");
  const SECRETS = ["FROM_ADDRESS", "TRUSTED_SENDERS", "ALLOWED_RECIPIENTS", "FORWARD_TO"];
  const VARS = ["FROM_NAME", "DAILY_SEND_LIMIT", "BLOCKED_ATTACHMENT_EXT"];
  const out = {}, vars = [];
  for (const [i, raw] of fs.readFileSync("config.env", "utf8").split("\n").entries()) {
    const line = raw.replace(/\r$/, "");
    if (/^\s*(#|$)/.test(line)) continue;
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (!m) { console.error(`config.env:${i + 1}: cannot parse: ${line}`); process.exit(1); }
    if (SECRETS.includes(m[1])) out[m[1]] = m[2];
    else if (VARS.includes(m[1])) {
      if (m[2]) vars.push(`${m[1]}:${m[2]}`);
      if (m[2]) console.error(`config.env: ${m[1]} applies to this deploy only; set it in wrangler.jsonc to keep it`);
    }
    else { console.error(`config.env:${i + 1}: unknown setting ${m[1]}`); process.exit(1); }
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.FROM_ADDRESS ?? "")) { console.error("config.env: FROM_ADDRESS must be set"); process.exit(1); }
  for (const k of ["TRUSTED_SENDERS", "FORWARD_TO"]) if (!out[k]) out[k] = "none";
  if (!out.ALLOWED_RECIPIENTS) out.ALLOWED_RECIPIENTS = "anyone";
  let token = process.env.CFMAIL_TOKEN;
  if (!token) try { token = JSON.parse(fs.readFileSync(process.env.CFG, "utf8")).token; } catch {}
  if (token && token.startsWith("cfm_")) token = undefined; // a device token (cfmail login), not the admin token
  if (token && (token.length < 16 || /change-?me|example|placeholder/i.test(token))) {
    console.error("The API token in CFMAIL_TOKEN or the CLI config is shorter than 16 characters or a placeholder, and the Worker refuses those.");
    console.error("Remove the token from the CLI config (a new one is generated, and other machines need it), or set a longer one.");
    process.exit(1);
  }
  if (token) out.API_TOKEN = token;
  else if (!process.env.HAS_TOKEN) {
    out.API_TOKEN = require("crypto").randomBytes(32).toString("base64url");
    fs.writeFileSync(process.argv[3], "1");
  }
  fs.writeFileSync(process.argv[1], JSON.stringify(out));
  fs.writeFileSync(process.argv[2], vars.map((v) => v + "\n").join(""));
' "$tmp/secrets.json" "$tmp/vars" "$tmp/generated")
vars=()
while IFS= read -r v; do vars+=(--var "$v"); done < "$tmp/vars"

# R2 (the mailbox database is a Durable Object, created by the deploy itself)
if ! $W r2 bucket info agent-mail >/dev/null 2>&1; then
  $W r2 bucket create agent-mail </dev/null
fi

deploy_out=$($W deploy --secrets-file "$tmp/secrets.json" ${vars[@]+"${vars[@]}"} </dev/null 2>&1) || { echo "$deploy_out"; exit 1; }
echo "$deploy_out" | grep -E 'workers\.dev|Version ID' || true
url=$(grep -oE 'https://[a-z0-9.-]+\.workers\.dev' <<<"$deploy_out" | head -1 || true)
if [ -z "$url" ]; then
  echo "Could not find a workers.dev URL in the deploy output (is workers.dev enabled for this account?)."
  echo "Set it manually in $cfg or via CFMAIL_URL."
  exit 1
fi

echo
echo "Deployed: $url"
generated=""
[ -f "$tmp/generated" ] && generated=1
# Logged in = a token for this URL that the Worker still accepts. A device token can stop working (revoked,
# or the mailbox was reset), so ask; a new Worker can take a few seconds to answer. Unreachable counts as yes.
saved=0
CFG="$cfg" URL="$url" node -e '
  const c = JSON.parse(require("fs").readFileSync(process.env.CFG, "utf8"));
  if (!c.token || (c.url || "").replace(/\/+$/, "") !== process.env.URL) process.exit(1);
  (async () => {
    for (let i = 0; i < 5; i++) {
      try {
        const r = await fetch(process.env.URL + "/api/status", { headers: { authorization: `Bearer ${c.token}` } });
        if (r.status === 401) process.exit(2);
        if (r.ok) process.exit(0);
      } catch {}
      await new Promise((r) => setTimeout(r, 3000));
    }
  })();' 2>/dev/null || saved=$?
[ "$saved" = 2 ] && echo "The token in $cfg is no longer accepted; logging in again."
if [ "$saved" = 0 ]; then
  echo "This machine is already logged in ($cfg)."
  grep -q '"token": *"cfm_' "$cfg" || echo "It uses the admin token; 'cfmail login' gives it its own revocable token."
elif grep -q '"API_TOKEN"' "$tmp/secrets.json"; then
  # Give this machine a device token of its own, using the admin token we just set (new Workers can take a
  # few seconds to answer).
  admin=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).API_TOKEN)' "$tmp/secrets.json")
  ok=""
  for _ in 1 2 3 4 5; do
    if printf '%s' "$admin" | CFMAIL_URL="" CFMAIL_TOKEN="" CFMAIL_NO_UPDATE=1 node cli/cfmail login --url "$url" --token-stdin; then ok=1; break; fi
    sleep 3
  done
  if [ -z "$ok" ]; then
    mkdir -p "$(dirname "$cfg")"
    (umask 077; URL="$url" CFG="$cfg" ADMIN="$admin" node -e '
      const fs = require("fs");
      fs.writeFileSync(process.env.CFG, JSON.stringify({ url: process.env.URL, token: process.env.ADMIN }, null, 2) + "\n", { mode: 0o600 });')
    chmod 600 "$cfg"
    echo "Could not log in with a device token; wrote the admin token to $cfg instead."
  fi
else
  echo "Kept the Worker's existing API_TOKEN. Log this machine in with: cfmail login --url $url"
fi
if [ -n "$generated" ]; then
  # Shown whichever branch ran above: it is set on the Worker now, and this is the only copy.
  admin=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).API_TOKEN)' "$tmp/secrets.json")
  echo
  echo "Generated the Worker's admin token (API_TOKEN). It is shown only now; keep it in a password manager."
  echo "It is the way in when email login isn't possible (cfmail login --token):"
  echo "  $admin"
fi
echo
echo "Install the CLI and skill (here or on any machine):  curl -fsSL $url/install | sh"
echo "Setup checklist:                                      $url"
echo
echo "Remaining manual steps (dashboard), unless already done; the setup checklist links to both pages:"
echo "  1. Email Sending > Onboard Domain: FROM_ADDRESS's exact domain (a subdomain is onboarded on its own)"
echo "     https://dash.cloudflare.com/?to=/:account/email-service/sending"
echo "  2. Email Routing > your zone: on the apex, Catch-all > Send to a Worker > agent-mail; on a subdomain,"
echo "     add it under Settings > Subdomains, then a rule for FROM_ADDRESS > Send to a Worker > agent-mail"
echo "     https://dash.cloudflare.com/?to=/:account/email-service/routing"
echo "Then check both: cfmail setup-check"
