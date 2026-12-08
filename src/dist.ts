// The Worker serves the CLI, the skill and the installer that were bundled with it at deploy time,
// so a machine's CLI can update itself to exactly match the deployed Worker.
import CLI_SRC from "../cli/clanker-mail";
import UI_HTML from "../cli/ui.html";
import SKILL from "../skill/clanker-mail/SKILL.md";
import INSTALL from "../install.sh";
import OG_PNG from "../docs/og.png";
import SETUP_HTML from "./setup.html";

// Inline cli/ui.html so the installed ~/.local/bin/clanker-mail stays a single self-contained file.
export const CLI = CLI_SRC.replace('"__CLANKER_MAIL_UI_HTML__"', () => JSON.stringify(UI_HTML));
export { OG_PNG, SKILL, UI_HTML };

/** First 12 hex chars of the SHA-256 of the text's UTF-8 bytes. The CLI hashes its own file the same way. */
async function shortHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let versions: Promise<{ cli: string; skill: string }> | undefined;
export function bundleVersions(): Promise<{ cli: string; skill: string }> {
  return (versions ??= Promise.all([shortHash(CLI), shortHash(SKILL)]).then(([cli, skill]) => ({ cli, skill })));
}

let uiScriptHash: Promise<string> | undefined;
/** Base64 SHA-256 hash of cli/ui.html's single inline <script> block, for a strict script-src CSP without 'unsafe-inline'. */
export function uiScriptCspHash(): Promise<string> {
  return (uiScriptHash ??= (async () => {
    const m = UI_HTML.match(/<script>([\s\S]*?)<\/script>/);
    if (!m) throw new Error("cli/ui.html is missing its inline <script> block");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(m[1]));
    let bin = "";
    for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
    return `sha256-${btoa(bin)}`;
  })());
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
export function setupPage(
  origin: string,
  checks: { label: string; ok: boolean; fix: string }[],
  opts: { hostedUi?: boolean } = {},
): string {
  const ready = checks.every((c) => c.ok);
  const name = workerName(new URL(origin).hostname);
  const worker = name ? `<code>${esc(name)}</code> (this Worker)` : "this Worker";
  const go = (href: string, label: string) => `<a class="go" href="${href}" target="_blank" rel="noopener">${label} ↗</a>`;
  const rows = checks
    .map(
      (c) =>
        `<li class="${c.ok ? "ok" : "todo"}"><span class="mark">${c.ok ? "✓" : "!"}</span><div class="row-main"><b>${esc(c.label)}</b>${
          c.ok ? "" : `<p>${c.fix}</p>`
        }</div></li>`,
    )
    .join("");
  const settingsCard = ready
    ? ""
    : `<section class="card warn"><div class="card-title"><span>Missing Worker Settings</span><span class="card-meta">Fix these first</span></div><ul>${rows}</ul></section>`;
  const vars: Record<string, string> = {
    SUBTITLE: ready ? "Configured. Complete the Cloudflare steps below, then install the CLI." : "A few settings are still missing.",
    STATUS_CLASS: ready ? "ok" : "todo",
    STATUS_LABEL: ready ? "Configured" : "Needs setup",
    SETTINGS_CARD: settingsCard,
    ORIGIN: esc(origin),
    LINK_SENDING: go(DASHBOARD.sending, "Email Sending"),
    LINK_PLANS: go(DASHBOARD.plans, "Workers Paid plan"),
    LINK_ROUTING: go(DASHBOARD.routing, "Email Routing"),
    WORKER: worker,
    UI_BUTTON: opts.hostedUi === false ? "" : '<a class="ui-btn" href="/ui">Open Web UI →</a>',
    UI_LINK: opts.hostedUi === false ? "" : ' · Web UI: <a href="/ui">/ui</a>',
  };
  return SETUP_HTML.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (Object.hasOwn(vars, k) ? vars[k] : m));
}
