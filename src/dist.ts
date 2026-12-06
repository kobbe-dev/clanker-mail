// The Worker serves the CLI, the skill and the installer that were bundled with it at deploy time,
// so a machine's CLI can update itself to exactly match the deployed Worker.
import CLI_SRC from "../cli/clanker-mail";
import UI_HTML from "../cli/ui.html";
import SKILL from "../skill/email/SKILL.md";
import INSTALL from "../install.sh";

// Inline cli/ui.html so the installed ~/.local/bin/clanker-mail stays a single self-contained file.
export const CLI = CLI_SRC.replace('"__CLANKER_MAIL_UI_HTML__"', () => JSON.stringify(UI_HTML));
export { SKILL };

/** First 12 hex chars of the SHA-256 of the text's UTF-8 bytes. The CLI hashes its own file the same way. */
async function shortHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let versions: Promise<{ cli: string; skill: string }> | undefined;
export function bundleVersions(): Promise<{ cli: string; skill: string }> {
  return (versions ??= Promise.all([shortHash(CLI), shortHash(SKILL)]).then(([cli, skill]) => ({ cli, skill })));
}

/** install.sh with this Worker's URL filled in, so it downloads from here and logs in to this Worker. */
export function installScript(origin: string): string {
  return INSTALL.replaceAll("__CLANKER_MAIL_WORKER_URL__", origin);
}

/**
 * Cloudflare dashboard deep links. `?to=/:account/...` lets the dashboard fill in the account (it asks
 * when you have several), so the Worker needs neither its account ID nor a zone ID. These are the
 * routes Cloudflare's own docs link to (cloudflare-docs src/content/dash-routes/core.json). Both Email
 * Service pages are account-level: you pick the domain on the page.
 */
export const DASHBOARD = {
  sending: "https://dash.cloudflare.com/?to=/:account/email-service/sending",
  routing: "https://dash.cloudflare.com/?to=/:account/email-service/routing",
  workers: "https://dash.cloudflare.com/?to=/:account/workers-and-pages",
  plans: "https://dash.cloudflare.com/?to=/:account/workers/plans",
} as const;

/** The Worker's script name, when the URL shows it (`<name>.<subdomain>.workers.dev`); custom domains don't. */
export function workerName(hostname: string): string | null {
  const m = hostname.toLowerCase().match(/^([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/);
  // Preview/version URLs put a hex prefix in front of the name (`<prefix>-<name>`): don't guess there.
  return m && !/^[0-9a-f]{8}-/.test(m[1]) ? m[1] : null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Public setup page. Unauthenticated, so it shows only whether settings are present, never their values.
 */
export function setupPage(origin: string, checks: { label: string; ok: boolean; fix: string }[]): string {
  const ready = checks.every((c) => c.ok);
  const name = workerName(new URL(origin).hostname);
  const worker = name ? `<code>${esc(name)}</code> (this Worker)` : "this Worker";
  const go = (href: string, label: string) => `<a class="go" href="${href}" target="_blank" rel="noopener">${label} ↗</a>`;
  const rows = checks
    .map(
      (c) =>
        `<li class="${c.ok ? "ok" : "todo"}"><span class="mark">${c.ok ? "✓" : "!"}</span><div><b>${esc(c.label)}</b>${
          c.ok ? "" : `<p>${c.fix}</p>`
        }</div></li>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>clanker-mail</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%20fill='none'%3E%3Cstyle%3E.b%7Bfill:%2318181b%7D.m%7Bcolor:%23f4f4f5%7D@media(prefers-color-scheme:dark)%7B.b%7Bfill:%23f4f4f5%7D.m%7Bcolor:%2309090b%7D%7D%3C/style%3E%3Crect%20class='b'%20width='32'%20height='32'%20rx='7'/%3E%3Cg%20class='m'%20transform='translate(4%204)%20scale(0.75)'%3E%3Ccircle%20cx='16'%20cy='4'%20r='1.9'%20fill='currentColor'/%3E%3Cpath%20d='M16%205.8V9'%20stroke='currentColor'%20stroke-width='2.5'%20stroke-linecap='round'/%3E%3Crect%20x='4'%20y='9'%20width='24'%20height='18'%20rx='4'%20stroke='currentColor'%20stroke-width='2.5'/%3E%3Cpath%20d='M5.2%2011L16%2018.5L26.8%2011'%20stroke='currentColor'%20stroke-width='2.5'%20stroke-linecap='round'%20stroke-linejoin='round'/%3E%3Ccircle%20cx='12.5'%20cy='13'%20r='1.3'%20fill='currentColor'/%3E%3Ccircle%20cx='19.5'%20cy='13'%20r='1.3'%20fill='currentColor'/%3E%3C/g%3E%3C/svg%3E">
<style>
:root { --bg:#fbfaf8; --fg:#1d1b18; --muted:#6b665e; --line:#e4e0d9; --code:#f1eee9; --ok:#2f7d4f; --todo:#b25e09; }
@media (prefers-color-scheme: dark) { :root { --bg:#161513; --fg:#ece9e4; --muted:#9a948a; --line:#2c2a26; --code:#211f1c; --ok:#6cc58f; --todo:#f0a54a; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.55 ui-sans-serif, system-ui, sans-serif; }
main { max-width:640px; margin:0 auto; padding:48px 16px; }
.brand { display:flex; align-items:center; gap:10px; margin:0 0 4px; }
.logo { width:28px; height:28px; flex:none; color:var(--fg); }
h1 { font-size:22px; margin:0; }
.sub { color:var(--muted); margin:0 0 32px; }
h2 { font-size:15px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); margin:32px 0 12px; }
ul { list-style:none; padding:0; margin:0; border-top:1px solid var(--line); }
li { display:flex; gap:12px; padding:12px 0; border-bottom:1px solid var(--line); }
li p { margin:4px 0 0; color:var(--muted); font-size:14px; }
.mark { width:20px; flex:none; font-weight:700; }
.ok .mark { color:var(--ok); } .todo .mark { color:var(--todo); }
pre { background:var(--code); padding:12px 14px; border-radius:8px; overflow-x:auto; font-size:14px; margin:0; }
code { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; }
p code { background:var(--code); padding:1px 5px; border-radius:4px; font-size:14px; }
a { color:inherit; }
a.go { font-size:14px; font-weight:600; margin-left:6px; white-space:nowrap; }
</style>
</head>
<body>
<main>
<div class="brand"><svg class="logo" viewBox="0 0 32 32" fill="none" aria-hidden="true"><circle cx="16" cy="4" r="1.75" fill="currentColor"/><path d="M16 5.75V9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><rect x="4" y="9" width="24" height="18" rx="4" stroke="currentColor" stroke-width="2.2"/><path d="M5.2 11L16 18.5L26.8 11" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12.5" cy="13" r="1.15" fill="currentColor"/><circle cx="19.5" cy="13" r="1.15" fill="currentColor"/></svg><h1>clanker-mail is running</h1></div>
<p class="sub">${ready ? "Configured. Install the CLI on any machine:" : "A few settings are still missing."}</p>
<h2>Install the CLI and Claude Code skill</h2>
<pre><code>curl -fsSL ${esc(origin)}/install | sh</code></pre>
<p class="sub" style="margin-top:8px;font-size:14px">Needs Node 18+. It runs <code>clanker-mail login</code>: you approve the machine by emailing it a code from one of your access emails. The CLI keeps itself in step with this Worker.</p>
<h2>Settings</h2>
<ul>${rows}</ul>
<h2>In the Cloudflare dashboard</h2>
<p class="sub" style="margin:0 0 8px;font-size:14px">The links open the right page in your account; you pick the domain there. Use <code>AGENT_EMAIL</code>'s <em>exact</em> domain: for <code>claude@agent.example.com</code> that's <code>agent.example.com</code>, not <code>example.com</code>.</p>
<ul>
<li><span class="mark">1</span><div><b>Sending</b> ${go(DASHBOARD.sending, "Email Sending")}<p><b>Onboard Domain</b> → your agent email's domain, and wait until it shows as verified. A subdomain is onboarded on its own: onboarding the parent domain doesn't cover it. Sending to anyone other than verified addresses needs the ${go(DASHBOARD.plans, "Workers Paid plan")}.</p></div></li>
<li><span class="mark">2</span><div><b>Receiving</b> ${go(DASHBOARD.routing, "Email Routing")}<p>Select the zone (your apex domain), then:</p>
<p><b>Agent email on the apex</b> (<code>claude@example.com</code>): <b>Routing Rules → Catch-all</b> → <b>Send to a Worker</b> → ${worker}, so every address on the domain gets mail.</p>
<p><b>On a subdomain</b> (<code>claude@agent.example.com</code>): catch-all only works on the apex. Under <b>Settings → Subdomains</b> add the subdomain, then <b>Routing Rules → Create address</b> for your agent email → <b>Send to a Worker</b> → ${worker}. Each other address needs its own rule. Turn on <b>Settings → Subaddressing</b> for <code>+tag</code> addresses.</p></div></li>
<li><span class="mark">3</span><div><b>Check both</b><p>Once the CLI is installed, run <code>clanker-mail setup-check</code>. The Worker mails one of your access emails; reply to it, and the CLI ticks off sending, receiving and the trust check, or says which step to fix.</p></div></li>
</ul>
<p class="sub" style="margin-top:16px;font-size:14px">Uptime checks: <code>/health</code>.</p>
</main>
</body>
</html>
`;
}
