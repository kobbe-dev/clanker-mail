import PostalMime, { addressParser, type Address, type Email } from "postal-mime";
import pkg from "../package.json";
import { CLI, DASHBOARD, OG_PNG, SKILL, UI_HTML, bundleVersions, installScript, setupPage, uiScriptCspHash } from "./dist";
import { Db, MAX_WAIT_MS, type Mailbox } from "./mailbox";
import {
  ALLOWED_WEBHOOK_EVENTS,
  DEFAULT_WEBHOOK_EVENTS,
  decodeStandardSecret,
  deliverToTarget,
  deliverToTargets,
  deliverWebhook,
  parseWebhookUrl,
  webhookSecret,
  webhookText,
  webhookUrl,
  type WebhookTarget,
} from "./webhook";
import { handleMcp, type InternalApi } from "./mcp";

export { Mailbox } from "./mailbox";

export interface Env {
  MAILBOX: DurableObjectNamespace<Mailbox>;
  BUCKET: R2Bucket;
  EMAIL: SendEmail;
  /** Optional admin token: accepted as a bearer token, and the only one that can mint devices directly. */
  API_TOKEN?: string;
  AGENT_EMAIL: string;
  ACCESS_EMAILS: string;
  FROM_NAME?: string;
  ALLOWED_RECIPIENTS?: string;
  DAILY_SEND_LIMIT?: string;
  FORWARD_TO?: string;
  ALLOWED_ATTACHMENT_EXT?: string;
  BLOCKED_ATTACHMENT_EXT?: string;
  /** Optional HTTPS URL for outbound webhook notifications. */
  WEBHOOK_URL?: string;
  /** Optional signing secret for outbound webhooks (use `whsec_<base64>` for Standard Webhooks). */
  WEBHOOK_SECRET?: string;
  /** Optional: set to "false"/"off"/"none" to disable the hosted /ui route (enabled by default). */
  HOSTED_UI?: string;
  /** Optional Cloudflare Access team domain (e.g. myteam.cloudflareaccess.com) for JWT SSO. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Optional Cloudflare Access Application Audience (AUD) tag for JWT SSO. */
  ACCESS_AUD?: string;
}

const db = (env: Env) => Db.of(env.MAILBOX);

const MAX_TEXT = 200_000;
const MAX_DRAFT_HTML = 500_000;
const MAX_DRAFT_SUBJECT = 1_000;
const LIST_COLUMNS = `id, direction, thread_id, from_addr, from_name, to_addrs, cc_addrs, subject, snippet,
  date, created_at, is_read, archived, trusted, attachments, deleted_at, forwarded_from, envelope_to`;
const API_VERSION = 7;
// "wait": GET /api/messages takes wait_ms (held open until a match lands), and /pair/poll does too.
const FEATURES = [
  "filters",
  "cursor",
  "attachments",
  "forward",
  "trash",
  "bulk",
  "addresses",
  "address-list",
  "devices",
  "setup-check",
  "wait",
  "drafts",
  "webhooks",
  "scopes",
  "mcp",
];
const MAX_ATTACHMENTS = 32; // Cloudflare Email Sending per-message limit
// Raw bytes; base64 + MIME overhead must stay under Email Sending's 25 MiB message limit.
const MAX_ATTACH_BYTES = 18 * 1024 * 1024;
const TRASH_RETENTION_MS = 30 * 86_400_000;

// ---------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function newId(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

/** Strip angle brackets / whitespace from a Message-ID. */
function normMsgId(s: string | null | undefined): string | null {
  if (!s) return null;
  const m = s.match(/<([^>]+)>/);
  const v = (m ? m[1] : s).trim();
  return v || null;
}

function parseRefs(s: string | null | undefined): string[] {
  if (!s) return [];
  const bracketed = [...s.matchAll(/<([^>]+)>/g)].map((m) => m[1].trim());
  return bracketed.length ? bracketed : s.split(/\s+/).filter(Boolean);
}

function flatten(addrs: Address[] | Address | undefined): { address: string; name: string }[] {
  if (!addrs) return [];
  const list = Array.isArray(addrs) ? addrs : [addrs];
  return list.flatMap((a) => (a.group ? a.group : [a])).filter((a) => a.address) as {
    address: string;
    name: string;
  }[];
}

/** A setting's value, with "none" and "-" meaning empty (the Deploy button's prompts may not accept ""). */
function setting(s: string | undefined): string {
  const v = (s ?? "").trim();
  return /^(none|-)$/i.test(v) ? "" : v;
}

function parseList(s: string | undefined): string[] {
  return setting(s).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/**
 * ALLOWED_RECIPIENTS: null = anyone (empty, "-", "anyone" or "*"), [] = nobody ("none": sending
 * disabled), else the list. "none" can't mean "no restriction" here, unlike for the other settings.
 */
function allowedRecipients(env: Env): string[] | null {
  const v = (env.ALLOWED_RECIPIENTS ?? "").trim();
  if (!v || /^(anyone|\*|-)$/i.test(v)) return null;
  if (/^none$/i.test(v)) return [];
  return parseList(v);
}

/** A token the API accepts: set, and not a short or placeholder value. */
function tokenUsable(env: Env): boolean {
  const t = env.API_TOKEN ?? "";
  return t.length >= 16 && !/change-?me|example|placeholder/i.test(t);
}

/** Entries are full addresses or "@domain". */
function matchesList(addr: string, list: string[]): boolean {
  const a = addr.toLowerCase();
  return list.some((e) => (e.startsWith("@") ? a.endsWith(e) : a === e));
}

// Built from code points so the source stays plain ASCII.
const cls = (...ranges: [number, number?][]) =>
  ranges.map(([a, b]) => String.fromCharCode(a) + (b ? "-" + String.fromCharCode(b) : "")).join("");
// Zero-width chars, joiners, BOM, soft hyphen, combining grapheme joiner: marketing-mail padding.
const INV = cls([0x200b, 0x200f], [0x2060, 0x2064], [0xfeff], [0x034f], [0x00ad], [0x180e]);
// Starts only at an invisible character, so the scan stays linear even on huge runs of spaces.
const INV_RUN = new RegExp(`[${INV}](?:[ \\t]*[${INV}])*`, "g");
const ODD_SPACE = new RegExp(`[${cls([0x00a0], [0x2007], [0x202f])}]`, "g");
const JOINERS = [0x200c, 0x200d].map((c) => String.fromCharCode(c));
const isBlank = (c: string | undefined) => c === " " || c === "\t";

/**
 * Remove invisible padding without touching ordinary whitespace. Odd spaces become plain spaces one for one
 * (indentation and alignment survive). A lone joiner between visible characters (emoji sequences, Persian/Indic
 * text) stays. A padding run and the blanks around it become one space between words, or nothing at a line end;
 * indentation in front of a run is kept.
 */
function stripPadding(text: string): string {
  const t = text.replace(ODD_SPACE, " ");
  let out = "";
  let last = 0;
  const re = new RegExp(INV_RUN.source, "g");
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const runStart = m.index;
    const runEnd = runStart + m[0].length;
    const prev = runStart > 0 ? t[runStart - 1] : "\n";
    const next = runEnd < t.length ? t[runEnd] : "\n";
    if (JOINERS.includes(m[0]) && !/\s/.test(prev) && !/\s/.test(next)) continue;
    let start = runStart;
    let end = runEnd;
    while (start > last && isBlank(t[start - 1])) start--;
    while (end < t.length && isBlank(t[end])) end++;
    const lineStart = start === 0 || t[start - 1] === "\n";
    const lineEnd = end === t.length || t[end] === "\n";
    if (lineStart) start = runStart; // keep the indentation
    const blank = start < runStart || end > runEnd || /[ \t]/.test(m[0]);
    out += t.slice(last, start) + (blank && !lineStart && !lineEnd ? " " : "");
    last = end;
    re.lastIndex = end;
  }
  return out + t.slice(last);
}

/** Plain-text part as sent: padding removed, trailing blanks trimmed, blank-line walls collapsed. Keeps indentation. */
function cleanPlain(text: string): string {
  return stripPadding(text.replace(/\r\n?/g, "\n"))
    .split("\n")
    .map((l) => l.trimEnd()) // not /[ \t]+$/gm: that regex is quadratic on long runs of spaces
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .trimEnd();
}

/** Text derived from HTML: also collapse blank runs and trim every line (HTML whitespace carries no meaning). */
function cleanText(text: string): string {
  return stripPadding(text.replace(/\r\n?/g, "\n"))
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeEntities(s: string): string {
  const cp = (n: number) => (Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => cp(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => cp(parseInt(d, 10)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&(zwnj|zwj|shy);/gi, "")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&"); // last, so "&amp;lt;" stays "&lt;"
}

function htmlToText(html: string): string {
  return cleanText(
    decodeEntities(
      html
        .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
        .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
        .replace(/<[^>]+>/g, ""),
    ),
  );
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function snippetOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

/**
 * Strip RFC 5322 comments `( ... )` and quoted strings `"..."` from an Authentication-Results value
 * so semicolons or `dmarc=pass` inside sender-controlled properties/comments cannot forge a clause.
 */
function stripAuthHeaderCommentsAndQuotes(s: string): string {
  let out = "";
  let inQuote = false;
  let commentDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuote) {
      if (c === "\\") {
        i++;
      } else if (c === '"') {
        inQuote = false;
      }
      continue;
    }
    if (commentDepth > 0) {
      if (c === "\\") {
        i++;
      } else if (c === "(") {
        commentDepth++;
      } else if (c === ")") {
        commentDepth--;
      }
      continue;
    }
    if (c === '"') {
      inQuote = true;
      out += " ";
    } else if (c === "(") {
      commentDepth = 1;
      out += " ";
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * Per Cloudflare docs: only the FIRST Authentication-Results header, and only if its
 * authserv-id is mx.cloudflare.net, can be trusted. Anything else may be sender-forged.
 */
function authResults(parsed: Email): { spf: string; dkim: string; dmarc: string } {
  const none = { spf: "none", dkim: "none", dmarc: "none" };
  const first = parsed.headers.find((h) => h.key === "authentication-results");
  if (!first) return none;
  const clauses = stripAuthHeaderCommentsAndQuotes(first.value).split(";");
  if (!/^\s*mx\.cloudflare\.net(?:\s+\d+)?\s*$/i.test(clauses[0] ?? "")) return none;
  const seen: Partial<Record<"spf" | "dkim" | "dmarc", string>> = {};
  for (const clause of clauses.slice(1)) {
    const m = clause.match(/^\s*(spf|dkim|dmarc)(?:\/\d+)?\s*=\s*([a-z0-9_-]+)(?=\s|$)/i);
    if (!m) continue;
    const key = m[1].toLowerCase() as "spf" | "dkim" | "dmarc";
    if (!(key in seen)) seen[key] = m[2].toLowerCase();
  }
  return { spf: seen.spf ?? "none", dkim: seen.dkim ?? "none", dmarc: seen.dmarc ?? "none" };
}

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const bx = new Uint8Array(x);
  const by = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < bx.length; i++) diff |= bx[i] ^ by[i];
  return diff === 0;
}

/** A search query's words and "quoted phrases", at most 10. */
function searchTerms(q: string): string[] {
  // A bare word starting with a quote is a phrase that never closed (the phrase pattern found no closing
  // quote): drop that quote. Quotes inside or after a word (27") are searched for.
  const terms = [...q.matchAll(/"([^"]*)"|(\S+)/g)]
    .map((m) => (m[1] ?? m[2].replace(/^"/, "")).trim())
    .filter(Boolean);
  if (terms.length > 10) throw new HttpError(400, "too many search words (10 at most)");
  return terms;
}

/** Escape LIKE metacharacters; use with ESCAPE '\\'. */
function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

function stripRe(subject: string): string {
  return subject.replace(/^(\s*(re|fwd?|sv|aw)\s*:\s*)+/i, "").trim();
}

async function findThread(
  env: Env,
  candidates: string[],
  fromAddr: string,
  subject: string,
): Promise<string | null> {
  if (candidates.length) {
    const ph = candidates.map(() => "?").join(",");
    const row = await db(env).first<{ thread_id: string }>(
      `SELECT thread_id FROM messages WHERE message_id IN (${ph}) ORDER BY created_at DESC LIMIT 1`,
      ...candidates,
    );
    if (row) return row.thread_id;
  }
  // Fallback: a "Re:" from someone we emailed with the same base subject.
  if (/^\s*re\s*:/i.test(subject)) {
    const row = await db(env).all<{ thread_id: string; subject: string }>(
      `SELECT thread_id, subject FROM messages
       WHERE direction = 'out' AND to_addrs LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 20`,
      `%"${likeEscape(fromAddr.toLowerCase())}"%`,
    );
    const base = stripRe(subject).toLowerCase();
    const hit = row.find((r) => stripRe(r.subject).toLowerCase() === base);
    if (hit) return hit.thread_id;
  }
  return null;
}

// ---------------------------------------------------------------- inbound

async function handleInbound(message: ForwardableEmailMessage, env: Env, ctx?: ExecutionContext): Promise<void> {
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const parsed = await PostalMime.parse(raw);

  const messageId = normMsgId(parsed.messageId);
  const envelopeTo = message.to.toLowerCase();

  if (messageId) {
    const dup = await db(env).first(
      `SELECT id FROM messages WHERE direction = 'in' AND message_id = ? AND envelope_to = ?`,
      messageId,
      envelopeTo,
    );
    if (dup) return; // redelivery
  }

  const id = newId();
  const from = flatten(parsed.from)[0] ?? { address: message.from, name: "" };
  const fromAddr = from.address.toLowerCase();
  const auth = authResults(parsed);
  const trusted = auth.dmarc === "pass" && matchesList(fromAddr, parseList(env.ACCESS_EMAILS));
  // A pairing approval is consumed here: not stored, not forwarded.
  if (trusted && (await approvePairing(env, fromAddr, parsed))) return;
  // So is the reply to a `clanker-mail setup-check` test mail: it's setup traffic, not mail for the agent.
  if (await answerSetupCheck(env, fromAddr, parsed, auth.dmarc, trusted)) return;

  const inReplyTo = normMsgId(parsed.inReplyTo);
  const refs = parseRefs(parsed.references);
  const subject = parsed.subject ?? "";
  const threadId =
    (await findThread(env, [...new Set([inReplyTo, ...refs].filter(Boolean) as string[])], fromAddr, subject)) ?? id;

  let text = cleanPlain(parsed.text ?? "");
  if (!text && parsed.html) text = htmlToText(parsed.html);
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + "\n\n[truncated — fetch raw for full message]";

  const puts: Promise<unknown>[] = [env.BUCKET.put(`raw/${id}.eml`, raw)];
  if (parsed.html) puts.push(env.BUCKET.put(`html/${id}.html`, parsed.html));
  const attachments = parsed.attachments.map((a, i) => {
    const content = typeof a.content === "string" ? new TextEncoder().encode(a.content) : a.content;
    puts.push(
      env.BUCKET.put(`att/${id}/${i}`, content, {
        httpMetadata: { contentType: a.mimeType },
        customMetadata: { filename: a.filename ?? `attachment-${i}` },
      }),
    );
    const cid = a.contentId?.trim().replace(/^<|>$/g, "").replace(/[\x00-\x1f\x7f\s]+/g, "").slice(0, 255);
    return {
      filename: a.filename ?? `attachment-${i}`,
      mime: a.mimeType,
      size: content.byteLength,
      ...(cid ? { content_id: cid } : {}),
    };
  });
  await Promise.all(puts);

  const now = new Date().toISOString();
  const date = parsed.date && !isNaN(Date.parse(parsed.date)) ? new Date(parsed.date).toISOString() : now;
  const toAddrs = flatten(parsed.to).map((a) => a.address.toLowerCase());
  const ccAddrs = flatten(parsed.cc).map((a) => a.address.toLowerCase());
  const replyToAddr = flatten(parsed.replyTo)[0]?.address.toLowerCase() ?? null;
  const snippet = snippetOf(text);

  const inserted = await db(env).all<{ id: string }>(
    `INSERT OR IGNORE INTO messages (id, direction, message_id, in_reply_to, refs, thread_id, from_addr, from_name,
      to_addrs, cc_addrs, reply_to, subject, text_body, has_html, snippet, date, created_at, trusted, auth,
      envelope_to, attachments, size)
     VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`,
    id,
    messageId,
    inReplyTo,
    refs.join(" ") || null,
    threadId,
    fromAddr,
    from.name || null,
    JSON.stringify(toAddrs),
    JSON.stringify(ccAddrs),
    replyToAddr,
    subject,
    text,
    parsed.html ? 1 : 0,
    snippet,
    date,
    now,
    trusted ? 1 : 0,
    JSON.stringify(auth),
    envelopeTo,
    JSON.stringify(attachments),
    message.rawSize,
  );

  if (inserted.length) {
    await dispatchWebhook(env, ctx, "email.received", `email.received:${id}`, {
      id,
      thread_id: threadId,
      from: fromAddr,
      from_name: from.name || null,
      to: toAddrs,
      cc: ccAddrs,
      envelope_to: envelopeTo,
      subject,
      text: webhookText(text, id),
      snippet,
      trusted,
      dmarc: auth.dmarc,
      received_at: now,
      attachments: attachments.map((a, index) => ({
        index,
        filename: a.filename,
        content_type: a.mime,
        size: a.size,
      })),
    });
  }

  const forwardTo = setting(env.FORWARD_TO);
  if (forwardTo) {
    try {
      await message.forward(forwardTo);
    } catch (e) {
      console.error("forward failed", e);
    }
  }
}

// ---------------------------------------------------------------- outbound

interface AttachmentIn {
  filename?: string;
  type?: string;
  content_b64?: string;
}

interface SendBody {
  to?: string | string[];
  cc?: string | string[];
  subject?: string;
  text?: string;
  html?: string;
  reply_to_id?: string; // our message id to reply to
  reply_all?: boolean;
  from?: string; // another address on AGENT_EMAIL's domain or configured extra senders, e.g. research@ or bot@other.com
  forward_id?: string; // our message id to forward
  include_attachments?: boolean; // forward only, default true
  attachments?: AttachmentIn[];
}

interface OutAttachment {
  filename: string;
  type: string;
  content: Uint8Array;
}

type Row = Record<string, any>;

async function getMessage(env: Env, id: string): Promise<Row> {
  const row = await db(env).first<Row>(`SELECT * FROM messages WHERE id = ?`, id);
  if (!row) throw new HttpError(404, `no message ${id}`);
  return row;
}

function asList(v: unknown): string[] {
  if (v === undefined || v === null || v === "") return [];
  if (typeof v === "string") return v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (Array.isArray(v)) {
    const out: string[] = [];
    for (const item of v) {
      if (typeof item !== "string") throw new HttpError(400, "address list entries must be strings");
      const s = item.trim().toLowerCase();
      if (s) out.push(s);
    }
    return out;
  }
  throw new HttpError(400, "expected a comma-separated string or array of strings");
}

const ATEXT = "[a-z0-9!#$%&'*/=?^_`{|}~+-]";
const LOCAL_RE = new RegExp(`^${ATEXT}+(\\.${ATEXT}+)*$`); // dot-atom local part (RFC 5322)
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function normDomain(d: string): string | null {
  const s = d.trim().toLowerCase().replace(/\.+$/, "");
  return s && s.length <= 253 && DOMAIN_RE.test(s) ? s : null;
}

function normPlainAddr(addr: string): [string, string] | null {
  const parts = addr.trim().toLowerCase().split("@");
  if (parts.length !== 2) return null;
  const [local, rawDomain] = parts;
  const domain = normDomain(rawDomain);
  if (!local || local.length > 64 || !LOCAL_RE.test(local) || !domain) return null;
  return [local, domain];
}

/** Primary agent email address (first entry of AGENT_EMAIL), preserving case for display. */
function primaryEmail(env: Env): string {
  return setting(env.AGENT_EMAIL).split(",").map((s) => s.trim()).find(Boolean) ?? "";
}

/** True when the primary AGENT_EMAIL entry is a valid plain user@domain address. */
function validPrimaryEmail(env: Env): boolean {
  return normPlainAddr(primaryEmail(env)) !== null;
}

/** Valid, normalized, deduplicated sender entries from AGENT_EMAIL (empty if primary is invalid). */
function agentEntries(env: Env): string[] {
  const raw = parseList(env.AGENT_EMAIL);
  if (!raw.length) return [];
  const primary = normPlainAddr(raw[0]);
  if (!primary) return [];
  const out = [`${primary[0]}@${primary[1]}`];
  const seen = new Set(out);
  for (let i = 1; i < raw.length; i++) {
    const e = raw[i];
    if (e.startsWith("@")) {
      const d = normDomain(e.slice(1));
      if (d && !seen.has(`@${d}`)) (seen.add(`@${d}`), out.push(`@${d}`));
    } else {
      const p = normPlainAddr(e);
      if (p) {
        const norm = `${p[0]}@${p[1]}`;
        if (!seen.has(norm)) (seen.add(norm), out.push(norm));
      }
    }
  }
  return out;
}

/**
 * `addr` lowercased if it is a valid plain address the Worker is allowed to send as, else null.
 * - Any address on the primary AGENT_EMAIL's domain is allowed (an Email Routing catch-all delivers
 *   every address on that domain to this Worker).
 * - Additional comma-separated entries in AGENT_EMAIL allow either:
 *   - `@domain`: any valid address on `domain`
 *   - `user@domain`: `user@domain` itself, or `user+tag@domain` (unless the entry already has a `+tag`).
 */
function ownAddress(env: Env, addr: unknown): string | null {
  if (typeof addr !== "string") return null;
  const parsed = normPlainAddr(addr);
  if (!parsed) return null;
  const [local, domain] = parsed;

  const entries = agentEntries(env);
  if (!entries.length) return null;

  if (domain === entries[0].split("@")[1]) return `${local}@${domain}`;

  for (let i = 1; i < entries.length; i++) {
    const e = entries[i];
    if (e.startsWith("@")) {
      if (domain === e.slice(1)) return `${local}@${domain}`;
    } else {
      const [el, ed] = e.split("@");
      if (domain === ed && (local === el || (!el.includes("+") && local.startsWith(`${el}+`)))) {
        return `${local}@${domain}`;
      }
    }
  }
  return null;
}

/**
 * Denylist check for pairing self-approval and self-mail guards: true for any ownAddress(), plus any
 * address (even with a non-dot-atom/quoted local part) whose domain is an owned domain.
 */
function isOwnAddress(env: Env, addr: unknown): boolean {
  if (typeof addr !== "string") return false;
  if (ownAddress(env, addr)) return true;
  const at = addr.lastIndexOf("@");
  const domain = at > 0 ? normDomain(addr.slice(at + 1)) : null;
  if (!domain) return false;
  const entries = agentEntries(env);
  if (!entries.length) return false;
  if (domain === entries[0].split("@")[1]) return true;
  return entries.slice(1).some((e) => e.startsWith("@") && domain === e.slice(1));
}

/** Human-readable summary of allowed sender patterns for SENDER_NOT_ALLOWED errors. */
function allowedSendersLabel(env: Env): string {
  const entries = agentEntries(env);
  const primaryDomain = entries[0]?.split("@")[1];
  const parts: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => {
    if (!seen.has(s)) (seen.add(s), parts.push(s));
  };
  if (primaryDomain) add(`@${primaryDomain}`);
  for (let i = 1; i < entries.length; i++) add(entries[i]);
  return parts.length === 1 ? `an address ${parts[0]}` : parts.join(", ");
}

/** Display name for outbound mail: FROM_NAME if set, else capitalized local-part of primary AGENT_EMAIL. */
function fromName(env: Env): string {
  const name = setting(env.FROM_NAME);
  if (name) return name;
  const local = primaryEmail(env).split("@")[0]?.split("+")[0] ?? "";
  return local ? local[0].toUpperCase() + local.slice(1) : "Agent";
}

/**
 * Every address that has received mail, newest first, with how much and from which sender domains (most
 * recent first). A signup address like claude+finn@ shows which site it was given to, so this doubles as
 * the agent's list of accounts. Trashed mail counts: the account still exists.
 */
const MAX_ADDRESSES = 200;

async function listAddresses(env: Env): Promise<Row[]> {
  const rows = await db(env).all<{ address: string; domain: string; n: number; first_at: string; last_at: string }>(
    `SELECT lower(envelope_to) AS address, lower(substr(from_addr, instr(from_addr, '@') + 1)) AS domain,
            COUNT(*) AS n, MIN(created_at) AS first_at, MAX(created_at) AS last_at
       FROM messages WHERE direction = 'in' AND envelope_to IS NOT NULL
      GROUP BY 1, 2 ORDER BY last_at DESC`,
  );
  const primary = primaryEmail(env).toLowerCase();
  const byAddress = new Map<string, Row>();
  for (const r of rows) {
    // Anyone can mail any +tag on a catch-all, so the address is sender-controlled too: keep only plain
    // address characters within RFC lengths, and cap the list so a spam run can't flood an agent's context.
    if (!/^[a-z0-9._+-]{1,64}@[a-z0-9.-]{1,253}$/.test(r.address)) continue;
    let a = byAddress.get(r.address);
    if (!a && byAddress.size >= MAX_ADDRESSES) continue;
    if (!a) {
      a = { address: r.address, primary: r.address === primary, messages: 0, first_at: r.first_at, last_at: r.last_at, senders: [] };
      byAddress.set(r.address, a);
    }
    a.messages += r.n;
    if (r.first_at < a.first_at) a.first_at = r.first_at;
    // Sender-controlled: keep only what looks like a hostname, so the list can't carry text for an agent to obey.
    if (/^[a-z0-9.-]{1,253}$/.test(r.domain) && !a.senders.includes(r.domain)) a.senders.push(r.domain);
  }
  return [...byAddress.values()];
}

/** Adds `delivered_to` when mail went to an address other than the primary AGENT_EMAIL (lists drop envelope_to). */
function withDelivered(env: Env, r: Row): Row {
  const to = r.envelope_to;
  return to && to !== primaryEmail(env).toLowerCase() ? { ...r, delivered_to: to } : r;
}

/** Optional rolling 24h recipient limit. Unset / 0 / "none" / "unlimited" = null (no limit). */
function sendLimit(env: Env): number | null {
  const raw = (env.DAILY_SEND_LIMIT ?? "").trim();
  if (!raw || /^(none|unlimited|-)$/i.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** Allowed attachment extensions: null = all (empty, "-", "*", or "all"), [] = none ("none"), else allowlist. */
function allowedAttachmentExt(env: Env): string[] | null {
  const v = (env.ALLOWED_ATTACHMENT_EXT ?? "").trim();
  if (!v || /^(\*|all|-)$/i.test(v)) return null;
  if (/^none$/i.test(v)) return [];
  return parseList(v).map((e) => e.replace(/^\.+/, "")).filter(Boolean);
}

/** Blocked attachment extensions: "*" = all ("*" or "all"), [] = none (unset, "none", or "-"), else exclusion list. */
function blockedAttachmentExt(env: Env): string[] | "*" {
  const v = (env.BLOCKED_ATTACHMENT_EXT ?? "").trim();
  if (/^(\*|all)$/i.test(v)) return "*";
  return parseList(v).map((e) => e.replace(/^\.+/, "")).filter(Boolean);
}

const MAX_RECIPIENTS = 50; // Cloudflare Email Sending per-message limit

function extOf(filename: string, allowLeadingDot = false): string {
  const s = filename.replace(/[\s.]+$/, "");
  const i = s.lastIndexOf(".");
  return (allowLeadingDot ? i >= 0 : i > 0) ? s.slice(i + 1).toLowerCase() : "";
}

function decodeBase64(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new HttpError(400, "attachment content_b64 is not valid base64", "BAD_ATTACHMENT");
  let bin: string;
  try {
    bin = atob(clean);
  } catch {
    throw new HttpError(400, "attachment content_b64 is not valid base64", "BAD_ATTACHMENT");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Check count, total size, names, and allowed/blocked extensions. Throws HttpError. */
function checkAttachments(env: Env, atts: OutAttachment[], tooLargeCode = "ATTACHMENTS_TOO_LARGE"): void {
  if (atts.length > MAX_ATTACHMENTS) {
    throw new HttpError(400, `too many attachments (${atts.length} > ${MAX_ATTACHMENTS})`, "TOO_MANY_ATTACHMENTS");
  }
  const total = atts.reduce((n, a) => n + a.content.byteLength, 0);
  if (total > MAX_ATTACH_BYTES) {
    const hint = tooLargeCode === "FORWARD_TOO_LARGE" ? "; retry with include_attachments=false" : "";
    throw new HttpError(413, `attachments total ${total} bytes > ${MAX_ATTACH_BYTES}${hint}`, tooLargeCode);
  }
  const allowed = allowedAttachmentExt(env);
  const blocked = blockedAttachmentExt(env);
  for (const a of atts) {
    if (
      !a.filename ||
      a.filename.length > 200 ||
      /[\/\\]/.test(a.filename) ||
      /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/.test(a.filename)
    ) {
      throw new HttpError(400, `bad attachment filename ${JSON.stringify(a.filename)}`, "BAD_ATTACHMENT");
    }
    const ext = extOf(a.filename);
    if (allowed !== null && (!ext || !allowed.includes(ext))) {
      const label = ext ? `.${ext}` : "(no extension)";
      throw new HttpError(400, `attachment type ${label} is not allowed`, "ATTACHMENT_TYPE_BLOCKED");
    }
    if (blocked === "*") {
      const label = ext ? `.${ext}` : "(no extension)";
      throw new HttpError(400, `attachment type ${label} is not allowed`, "ATTACHMENT_TYPE_BLOCKED");
    }
    const blockedExt = ext || extOf(a.filename, true);
    if (blockedExt && blocked.includes(blockedExt)) {
      throw new HttpError(400, `attachment type .${blockedExt} is not allowed`, "ATTACHMENT_TYPE_BLOCKED");
    }
  }
}

function attachmentsFromBody(list: unknown): OutAttachment[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new HttpError(400, "'attachments' must be an array");
  if (list.length > MAX_ATTACHMENTS) {
    throw new HttpError(400, `too many attachments (${list.length} > ${MAX_ATTACHMENTS})`, "TOO_MANY_ATTACHMENTS");
  }
  // Reject oversized payloads before decoding them.
  const estimate = list.reduce((n: number, a: AttachmentIn) => n + Math.floor(String(a?.content_b64 ?? "").length * 0.75), 0);
  if (estimate > MAX_ATTACH_BYTES + 3 * list.length) {
    throw new HttpError(413, `attachments total ~${estimate} bytes > ${MAX_ATTACH_BYTES}`, "ATTACHMENTS_TOO_LARGE");
  }
  return list.map((a: AttachmentIn) => {
    if (typeof a?.content_b64 !== "string") throw new HttpError(400, "attachment needs content_b64", "BAD_ATTACHMENT");
    return {
      filename: String(a.filename ?? ""),
      type: (a.type && String(a.type).trim()) || "application/octet-stream",
      content: decodeBase64(a.content_b64),
    };
  });
}

function fwdSubject(subject: string): string {
  return /^\s*fwd?\s*:/i.test(subject) ? subject : `Fwd: ${subject}`;
}

/** Build text/html/attachments for forwarding one of our stored messages. */
async function buildForward(
  env: Env,
  orig: Row,
  note: string,
  noteHtml: string | undefined,
  includeAttachments: boolean,
): Promise<{ text: string; html?: string; attachments: OutAttachment[]; warnings: string[] }> {
  const from = orig.from_name ? `${orig.from_name} <${orig.from_addr}>` : orig.from_addr;
  const to = (JSON.parse(orig.to_addrs) as string[]).join(", ");
  const cc = (JSON.parse(orig.cc_addrs) as string[]).join(", ");
  const head = [
    "---------- Forwarded message ----------",
    `From: ${from}`,
    `Date: ${orig.date}`,
    `Subject: ${orig.subject}`,
    `To: ${to}`,
    ...(cc ? [`Cc: ${cc}`] : []),
  ];
  // A note given only as HTML still needs a text version, or text-only clients would never see it.
  const textNote = note || (noteHtml ? htmlToText(noteHtml) : "");
  const text = `${textNote ? textNote + "\n\n" : ""}${head.join("\n")}\n\n${orig.text_body}`;

  let html: string | undefined;
  const htmlObj = orig.has_html ? await env.BUCKET.get(`html/${orig.id}.html`) : null;
  if (htmlObj || noteHtml) {
    const noteBlock = noteHtml ?? (note ? `<p>${escapeHtml(note).replace(/\n/g, "<br>")}</p>` : "");
    const quoted = htmlObj ? await htmlObj.text() : escapeHtml(orig.text_body).replace(/\n/g, "<br>");
    html = `${noteBlock}<p>${head.map(escapeHtml).join("<br>")}</p><blockquote>${quoted}</blockquote>`;
  }

  const attachments: OutAttachment[] = [];
  const warnings: string[] = [];
  if (includeAttachments) {
    const meta = JSON.parse(orig.attachments || "[]") as { filename: string; mime: string; size: number }[];
    const total = meta.reduce((n, a) => n + (a.size || 0), 0);
    if (total > MAX_ATTACH_BYTES) {
      throw new HttpError(
        413,
        `original attachments total ${total} bytes > ${MAX_ATTACH_BYTES}; retry with include_attachments=false`,
        "FORWARD_TOO_LARGE",
      );
    }
    for (let i = 0; i < meta.length; i++) {
      const obj = await env.BUCKET.get(`att/${orig.id}/${i}`);
      if (!obj) {
        warnings.push(`attachment ${i} (${meta[i].filename}) is missing from storage and was not forwarded`);
        continue;
      }
      attachments.push({
        filename: (meta[i].filename || `attachment-${i}`).replace(/[\/\\]/g, "_"),
        type: meta[i].mime || obj.httpMetadata?.contentType || "application/octet-stream",
        content: new Uint8Array(await obj.arrayBuffer()),
      });
    }
  }
  return { text, html, attachments, warnings };
}

async function sendMessage(env: Env, body: SendBody): Promise<Row> {
  let to = asList(body.to);
  let cc = asList(body.cc);
  let subject = body.subject ?? "";
  let text = body.text;
  let html = body.html;
  let threadId: string | null = null;
  let forwardedFrom: string | null = null;
  const headers: Record<string, string> = {};
  const fromAddress = primaryEmail(env);
  if (!validPrimaryEmail(env)) throw new HttpError(500, "AGENT_EMAIL is not set on the Worker", "NOT_CONFIGURED");
  let self = fromAddress.toLowerCase();
  if (body.from !== undefined && body.from !== null && body.from !== "") {
    const own = ownAddress(env, body.from);
    if (!own) {
      throw new HttpError(403, `can only send from ${allowedSendersLabel(env)}, not '${body.from}'`, "SENDER_NOT_ALLOWED");
    }
    self = own;
  }
  const warnings: string[] = [];

  let attachments = attachmentsFromBody(body.attachments);

  if (body.reply_to_id && body.forward_id) throw new HttpError(400, "use either reply_to_id or forward_id, not both");

  if (body.forward_id) {
    const orig = await getMessage(env, body.forward_id);
    if (!to.length) throw new HttpError(400, "missing 'to'");
    forwardedFrom = orig.id;
    if (!subject) subject = fwdSubject(orig.subject || "");
    const fwd = await buildForward(env, orig, body.text ?? "", body.html, body.include_attachments !== false);
    text = fwd.text;
    html = fwd.html;
    warnings.push(...fwd.warnings);
    if (fwd.attachments.length) {
      // Attachments copied from inbound mail can fail our own checks; say how to forward without them.
      try {
        checkAttachments(env, fwd.attachments, "FORWARD_TOO_LARGE");
      } catch (e) {
        if (e instanceof HttpError && e.code !== "FORWARD_TOO_LARGE") {
          throw new HttpError(e.status, `${e.message} in the forwarded message; retry with include_attachments=false`, e.code);
        }
        throw e;
      }
    }
    attachments = [...fwd.attachments, ...attachments];
    checkAttachments(env, attachments, fwd.attachments.length ? "FORWARD_TOO_LARGE" : "ATTACHMENTS_TOO_LARGE");
  } else {
    checkAttachments(env, attachments);
  }

  if (body.reply_to_id) {
    const orig = await getMessage(env, body.reply_to_id);
    threadId = orig.thread_id;
    // Answer from the address the conversation used, so research@ and claude+signup@ mail is answered as such.
    if (!body.from) self = ownAddress(env, orig.direction === "in" ? orig.envelope_to : orig.from_addr) ?? self;
    if (!to.length) {
      to =
        orig.direction === "in"
          ? [orig.reply_to || orig.from_addr]
          : JSON.parse(orig.to_addrs);
    }
    if (body.reply_all && !cc.length) {
      // Never cc ourselves: drop any address we can send as, plus the inbound delivery address.
      const delivered = orig.direction === "in" ? orig.envelope_to?.toLowerCase() : null;
      const others = [...JSON.parse(orig.to_addrs), ...JSON.parse(orig.cc_addrs)] as string[];
      const seen = new Set(to.map((a) => a.toLowerCase()));
      cc = others.filter((a) => {
        const lower = a.toLowerCase();
        if (lower === delivered || ownAddress(env, lower) || seen.has(lower)) return false;
        seen.add(lower);
        return true;
      });
    }
    if (!subject) subject = /^\s*re\s*:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`;
    if (orig.message_id) {
      headers["In-Reply-To"] = `<${orig.message_id}>`;
      const refs = [...parseRefs(orig.refs), orig.message_id].slice(-20);
      headers["References"] = refs.map((r) => `<${r}>`).join(" ");
    }
  }

  if (!to.length) throw new HttpError(400, "missing 'to'");
  if (!subject) throw new HttpError(400, "missing 'subject'");
  if (!text && !html) throw new HttpError(400, "missing 'text' or 'html'");
  const recipients = to.length + cc.length;
  if (recipients > MAX_RECIPIENTS) throw new HttpError(400, `too many recipients (${recipients} > ${MAX_RECIPIENTS})`);

  const allowed = allowedRecipients(env);
  if (allowed) {
    const blocked = [...to, ...cc].filter((a) => !matchesList(a, allowed));
    if (blocked.length) {
      const why = allowed.length ? `recipients not allowed: ${blocked.join(", ")}` : "sending is disabled (ALLOWED_RECIPIENTS=none)";
      throw new HttpError(403, why, "RECIPIENT_NOT_ALLOWED");
    }
  }

  // Reserve the row before sending: quota check and insert are one statement, so concurrent
  // sends can't all pass the check. The quota counts recipients, not messages.
  const id = newId();
  const now = new Date().toISOString();
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const limit = sendLimit(env);
  const displayName = fromName(env);
  const storedText = text ?? htmlToText(html ?? "");
  const attMeta = attachments.map((a) => ({ filename: a.filename, mime: a.type, size: a.content.byteLength }));
  const rowArgs = [
    id,
    normMsgId(headers["In-Reply-To"]),
    parseRefs(headers["References"]).join(" ") || null,
    threadId ?? id,
    self,
    displayName,
    JSON.stringify(to),
    JSON.stringify(cc),
    subject,
    storedText,
    html ? 1 : 0,
    snippetOf(storedText),
    now,
    now,
    recipients,
    JSON.stringify(attMeta),
    forwardedFrom,
  ];
  const reserved =
    limit !== null
      ? await db(env).all(
          `INSERT INTO messages (id, direction, in_reply_to, refs, thread_id, from_addr, from_name, to_addrs, cc_addrs,
            subject, text_body, has_html, snippet, date, created_at, is_read, trusted, recipient_count, attachments,
            forwarded_from)
           SELECT ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?
           WHERE (SELECT COALESCE(SUM(recipient_count), 0) FROM messages WHERE direction = 'out' AND created_at > ?) + ? <= ?
           RETURNING id`,
          ...rowArgs,
          since,
          recipients,
          limit,
        )
      : await db(env).all(
          `INSERT INTO messages (id, direction, in_reply_to, refs, thread_id, from_addr, from_name, to_addrs, cc_addrs,
            subject, text_body, has_html, snippet, date, created_at, is_read, trusted, recipient_count, attachments,
            forwarded_from)
           VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
           RETURNING id`,
          ...rowArgs,
        );
  if (!reserved.length) {
    throw new HttpError(429, `daily send limit (${limit} recipients / 24h) would be exceeded`, "DAILY_LIMIT");
  }

  let result: EmailSendResult;
  try {
    result = await env.EMAIL.send({
      from: { email: self, name: displayName },
      to,
      ...(cc.length ? { cc } : {}),
      subject,
      ...(text ? { text } : {}),
      ...(html ? { html } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(attachments.length
        ? {
            attachments: attachments.map((a) => ({
              disposition: "attachment" as const,
              filename: a.filename,
              type: a.type,
              content: a.content,
            })),
          }
        : {}),
    });
  } catch (e: any) {
    await db(env).run(`DELETE FROM messages WHERE id = ?`, id)
      .catch((err) => console.error(`failed to release reserved row ${id} after send error`, err));
    throw new HttpError(502, `send failed: ${e?.message ?? e}`, e?.code);
  }

  // The mail is out. From here on, never report failure — a retry would send it twice.
  const messageId = normMsgId(result.messageId);
  try {
    await db(env).run(`UPDATE messages SET message_id = ? WHERE id = ?`, messageId, id);
    const puts: Promise<unknown>[] = [];
    if (html) puts.push(env.BUCKET.put(`html/${id}.html`, html));
    attachments.forEach((a, i) =>
      puts.push(
        env.BUCKET.put(`att/${id}/${i}`, a.content, {
          httpMetadata: { contentType: a.type },
          customMetadata: { filename: a.filename },
        }),
      ),
    );
    await Promise.all(puts);
  } catch (e: any) {
    console.error("post-send bookkeeping failed", e);
    warnings.push(`sent, but storing it failed: ${e?.message ?? e}`);
  }

  return {
    id,
    thread_id: threadId ?? id,
    message_id: messageId,
    from: self,
    to,
    cc,
    subject,
    attachments: attachments.length,
    ...(forwardedFrom ? { forwarded_from: forwardedFrom } : {}),
    ...(warnings.length ? { warning: warnings.join("; ") } : {}),
  };
}

// ---------------------------------------------------------------- API

function decodeRow(r: Row): Row {
  for (const k of ["to_addrs", "cc_addrs", "attachments", "auth"]) {
    if (typeof r[k] === "string") r[k] = JSON.parse(r[k]);
  }
  for (const k of ["is_read", "archived", "trusted", "has_html"]) if (k in r) r[k] = !!r[k];
  return r;
}

function parseCursor(v: string): [string, string] {
  const i = v.lastIndexOf("|");
  if (i <= 0 || i === v.length - 1) throw new HttpError(400, `bad cursor '${v}' (expected <created_at>|<id>)`);
  return [v.slice(0, i), v.slice(i + 1)];
}

/** A wait_ms value: 0 when absent, else whole milliseconds, capped at MAX_WAIT_MS. */
function waitParam(v: unknown): number {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `bad wait_ms '${v}' (milliseconds, at most ${MAX_WAIT_MS})`);
  return Math.min(Math.floor(n), MAX_WAIT_MS);
}

const BULK_MAX = 500;
const BULK_CHUNK = 90; // Durable Object SQLite allows 100 bound parameters per statement

async function handleBulk(env: Env, body: any): Promise<Response> {
  const ids = body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.some((x: unknown) => typeof x !== "string" || !x)) {
    throw new HttpError(400, "'ids' must be a non-empty array of message ids");
  }
  const unique = [...new Set(ids as string[])];
  if (unique.length > BULK_MAX) throw new HttpError(400, `too many ids (${unique.length} > ${BULK_MAX})`);
  const set = body?.set ?? {};
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (typeof set.is_read === "boolean") (sets.push("is_read = ?"), binds.push(set.is_read ? 1 : 0));
  if (typeof set.archived === "boolean") (sets.push("archived = ?"), binds.push(set.archived ? 1 : 0));
  if (typeof set.deleted === "boolean") {
    if (set.deleted) (sets.push("deleted_at = COALESCE(deleted_at, ?)"), binds.push(new Date().toISOString()));
    else sets.push("deleted_at = NULL");
  }
  if (!sets.length) throw new HttpError(400, "nothing to update (set.is_read, set.archived, set.deleted)");

  const found = new Set<string>();
  let updated = 0;
  for (let i = 0; i < unique.length; i += BULK_CHUNK) {
    const chunk = unique.slice(i, i + BULK_CHUNK);
    const ph = chunk.map(() => "?").join(",");
    // SQLite counts every matched row as changed, so the returned ids are both the updated and the found ones.
    const rows = await db(env).all<{ id: string }>(
      `UPDATE messages SET ${sets.join(", ")} WHERE id IN (${ph}) RETURNING id`,
      ...binds,
      ...chunk,
    );
    for (const r of rows) found.add(r.id);
    updated += rows.length;
  }
  return json({ updated, missing: unique.filter((x) => !found.has(x)) });
}

/** Permanently drop content of messages that have been in the trash for 30+ days. */
async function purgeTrash(env: Env, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - TRASH_RETENTION_MS).toISOString();
  // Small batches: each row costs a few R2 and database subrequests, and a Worker invocation has a subrequest cap.
  // The cron runs hourly, so a large backlog still clears within a day or two.
  // Outbound rows stay (the send quota sums them) but lose their body; skip ones already blanked.
  const rows = await db(env).all<{ id: string; direction: string }>(
    `SELECT id, direction FROM messages
     WHERE deleted_at IS NOT NULL AND deleted_at < ? AND (direction = 'in' OR text_body != '' OR snippet != ''
       OR has_html = 1 OR attachments != '[]')
     ORDER BY RANDOM() -- rows that keep failing must not starve the rest
     LIMIT 50`,
    cutoff,
  );
  let purged = 0;
  for (const r of rows) {
    // One row that keeps failing must not block the rest of the batch.
    try {
      const keys = [`raw/${r.id}.eml`, `html/${r.id}.html`];
      let cursor: string | undefined;
      do {
        const listed = await env.BUCKET.list({ prefix: `att/${r.id}/`, cursor });
        keys.push(...listed.objects.map((o) => o.key));
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
      await env.BUCKET.delete(keys);
      if (r.direction === "in") {
        await db(env).run(`DELETE FROM messages WHERE id = ?`, r.id);
      } else {
        await db(env).run(
          `UPDATE messages SET text_body = '', snippet = '', has_html = 0, attachments = '[]' WHERE id = ?`,
          r.id,
        );
      }
      purged++;
    } catch (e) {
      console.error(`trash purge failed for ${r.id}`, e);
    }
  }
  return purged;
}

async function handleApi(req: Request, env: Env, who: Caller, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const parts = path.split("/").filter(Boolean); // ["api", ...]
  const method = req.method;

  if (path === "/api/status" && method === "GET") {
    const since = new Date(Date.now() - 86_400_000).toISOString();
    const [msgRows, draftRows, webhookRows] = await db(env).batch(
      [
        `SELECT
          SUM(direction = 'in' AND is_read = 0 AND archived = 0 AND deleted_at IS NULL) AS unread,
          SUM(direction = 'in' AND is_read = 0 AND archived = 0 AND deleted_at IS NULL AND trusted = 1) AS unread_trusted,
          SUM(direction = 'in' AND deleted_at IS NULL) AS received,
          SUM(direction = 'out' AND deleted_at IS NULL) AS sent,
          SUM(CASE WHEN direction = 'out' AND created_at > ? THEN recipient_count ELSE 0 END) AS recipients_24h
         FROM messages`,
        since,
      ],
      [`SELECT COUNT(*) AS n FROM drafts`],
      who.kind === "device"
        ? [`SELECT COUNT(*) AS n FROM webhooks WHERE device_id = ?`, who.id]
        : [`SELECT COUNT(*) AS n FROM webhooks`],
    );
    const s = msgRows[0] as Row | undefined;
    const draftRow = draftRows[0] as { n: number } | undefined;
    const webhookCount = (webhookRows[0] as { n: number } | undefined)?.n ?? 0;
    return json({
      address: primaryEmail(env),
      addresses: agentEntries(env),
      from_name: fromName(env),
      worker_version: pkg.version,
      api_version: API_VERSION,
      features: FEATURES,
      cli_version: (await bundleVersions()).cli,
      unread: s?.unread ?? 0,
      unread_trusted: s?.unread_trusted ?? 0,
      received: s?.received ?? 0,
      sent: s?.sent ?? 0,
      drafts: draftRow?.n ?? 0,
      webhooks: webhookCount,
      recipients_24h: s?.recipients_24h ?? 0,
      daily_send_limit: sendLimit(env),
      access_emails: parseList(env.ACCESS_EMAILS),
      allowed_recipients: allowedRecipients(env) ?? [],
      ...(allowedRecipients(env)?.length === 0 ? { sending_disabled: true } : {}),
      webhook_configured: !!webhookUrl(env) || webhookCount > 0,
      webhook_signed: (!!webhookUrl(env) && !!webhookSecret(env)) || webhookCount > 0,
      auth:
        who.kind === "admin"
          ? { kind: "admin", scope: "full" }
          : who.kind === "access"
            ? { kind: "access", email: who.email, scope: "full" }
            : { kind: "device", device_id: who.id, device_name: who.name, scope: who.scope, ...(who.via ? { via: who.via } : {}) },
    });
  }

  if (path === "/api/webhook/test" && method === "POST") {
    requireFullScope(who, "testing the global webhook");
    if (!webhookUrl(env)) {
      throw new HttpError(409, "WEBHOOK_URL is not configured on the Worker", "NOT_CONFIGURED");
    }
    const eventId = `webhook.test:${newId()}`;
    const result = await deliverWebhook(
      env,
      "webhook.test",
      eventId,
      { address: primaryEmail(env), sent_at: new Date().toISOString() },
      { retry: false },
    );
    return json(result ?? { ok: false, event_id: eventId, error: "WEBHOOK_URL is not configured" }, result?.ok ? 200 : 502);
  }

  if (parts[1] === "webhooks") return handleWebhooks(req, env, who, parts[2], parts[3]);
  if (parts[1] === "devices") return handleDevices(req, env, who, parts[2], ctx);
  if (parts[1] === "drafts") return handleDrafts(req, env, who, parts[2], parts[3], ctx);
  if (parts[1] === "setup-check") {
    // Errors carry the dashboard links too, so the CLI can point at the page that fixes them.
    return handleSetupCheck(req, env, who, parts[2]).catch((e) => {
      if (e instanceof HttpError) return json({ error: e.message, code: e.code, links: DASHBOARD }, e.status);
      throw e;
    });
  }

  if (path === "/api/messages" && method === "GET") {
    const where: string[] = [];
    const binds: unknown[] = [];
    const p = url.searchParams;
    const folder = p.get("folder") ?? "inbox";
    if (folder === "trash") where.push(`deleted_at IS NOT NULL`);
    else where.push(`deleted_at IS NULL`);
    if (folder === "inbox") where.push(`direction = 'in' AND archived = 0`);
    else if (folder === "sent") where.push(`direction = 'out'`);
    else if (folder === "archived") where.push(`archived = 1`);
    else if (folder !== "all" && folder !== "trash") throw new HttpError(400, `unknown folder ${folder}`);
    if (p.get("unread") === "1") where.push(`is_read = 0`);
    if (p.get("trusted") === "1") where.push(`trusted = 1`);
    if (p.get("has_attachment") === "1") where.push(`attachments != '[]'`);
    // Every word (or "quoted phrase") must appear somewhere: subject, sender, recipients or body.
    const q = searchTerms(p.get("q") ?? "");
    for (const term of q) {
      const like = `%${likeEscape(term)}%`;
      where.push(`(subject LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\' OR from_name LIKE ? ESCAPE '\\'
        OR text_body LIKE ? ESCAPE '\\' OR to_addrs LIKE ? ESCAPE '\\' OR cc_addrs LIKE ? ESCAPE '\\')`);
      binds.push(like, like, like, like, like, like);
    }
    const from = p.get("from");
    if (from) {
      where.push(`from_addr LIKE ? ESCAPE '\\'`);
      binds.push(`%${likeEscape(from.toLowerCase())}%`);
    }
    const to = p.get("to");
    if (to) {
      // The address mail was delivered to. Without a +tag it also matches its +tags: research@ ⊇ research+x@.
      const addr = to.trim().toLowerCase();
      const at = addr.lastIndexOf("@");
      if (at <= 0) throw new HttpError(400, `bad 'to' '${to}' (a full address, e.g. research@your.domain)`);
      if (!addr.slice(0, at).includes("+")) {
        where.push(`(envelope_to = ? OR envelope_to LIKE ? ESCAPE '\\')`);
        binds.push(addr, `${likeEscape(addr.slice(0, at))}+%${likeEscape(addr.slice(at))}`);
      } else {
        where.push(`envelope_to = ?`);
        binds.push(addr);
      }
    }
    const subject = p.get("subject");
    if (subject) {
      where.push(`subject LIKE ? ESCAPE '\\'`);
      binds.push(`%${likeEscape(subject)}%`);
    }
    const since = p.get("since");
    if (since) {
      where.push(`created_at > ?`);
      binds.push(since);
    }
    const cursor = p.get("cursor");
    const before = p.get("before");
    if (cursor) {
      // Takes precedence over `before`; (created_at, id) keeps same-millisecond rows from being skipped.
      const [at, id] = parseCursor(cursor);
      where.push(`(created_at < ? OR (created_at = ? AND id < ?))`);
      binds.push(at, at, id);
    } else if (before) {
      where.push(`created_at < ?`);
      binds.push(before);
    }
    const limit = Math.min(Math.max(parseInt(p.get("limit") ?? "20", 10) || 20, 1), 200);
    const sql = `SELECT ${LIST_COLUMNS} FROM messages WHERE ${where.join(" AND ")}
      ORDER BY created_at DESC, id DESC LIMIT ?`;
    // wait_ms: when nothing matches yet, hold the request open until a matching message is stored
    // (answered the moment it is) or the time runs out (an empty list). Capped at MAX_WAIT_MS.
    const waitMs = waitParam(p.get("wait_ms"));
    // q scans message bodies, and a held query is re-run after every write.
    if (waitMs && q.length) throw new HttpError(400, "wait_ms can't be combined with q; use from=, to= or subject=");
    const rows = waitMs
      ? await db(env).waitFor<Row>(waitMs, sql, ...binds, limit)
      : await db(env).all<Row>(sql, ...binds, limit);
    const messages = rows.map((r) => {
      const { envelope_to, ...rest } = withDelivered(env, decodeRow(r));
      return rest;
    });
    const last = messages[messages.length - 1];
    return json({
      messages,
      ...(messages.length === limit && last ? { next_cursor: `${last.created_at}|${last.id}` } : {}),
    });
  }

  if (path === "/api/send" && method === "POST") {
    requireFullScope(who, "sending mail");
    return json(await sendMessage(env, (await req.json()) as SendBody));
  }

  if (path === "/api/messages/bulk" && method === "POST") {
    requireFullScope(who, "modifying messages");
    return handleBulk(env, await req.json());
  }

  if (path === "/api/addresses" && method === "GET") return json({ addresses: await listAddresses(env) });

  if (parts[1] === "threads" && parts.length === 3 && method === "GET") {
    const deleted = url.searchParams.get("include_deleted") === "1" ? "" : " AND deleted_at IS NULL";
    const rows = await db(env).all<Row>(
      `SELECT * FROM messages WHERE thread_id = ?${deleted} ORDER BY created_at ASC, id ASC`,
      parts[2],
    );
    if (!rows.length) throw new HttpError(404, `no thread ${parts[2]}`);
    return json({ thread_id: parts[2], messages: rows.map((r) => withDelivered(env, decodeRow(r))) });
  }

  if (parts[1] === "messages" && parts[2]) {
    const id = parts[2];
    const sub = parts[3];

    if (!sub && method === "GET") {
      const row = await getMessage(env, id);
      if (!row.is_read && url.searchParams.get("peek") !== "1" && who.scope === "full") {
        await db(env).run(`UPDATE messages SET is_read = 1 WHERE id = ?`, id);
        row.is_read = 1;
      }
      return json(withDelivered(env, decodeRow(row)));
    }

    if (!sub && method === "DELETE") {
      requireFullScope(who, "deleting messages");
      // Soft delete only: the row stays (outbound rows count toward the send quota), purged after 30 days.
      await getMessage(env, id);
      await db(env).run(
        `UPDATE messages SET deleted_at = COALESCE(deleted_at, ?) WHERE id = ?`,
        new Date().toISOString(),
        id,
      );
      return json(decodeRow(await getMessage(env, id)));
    }

    if (!sub && method === "PATCH") {
      requireFullScope(who, "modifying messages");
      await getMessage(env, id);
      const body = (await req.json()) as { is_read?: boolean; archived?: boolean; deleted?: boolean };
      const sets: string[] = [];
      const binds: unknown[] = [];
      if (typeof body.is_read === "boolean") (sets.push("is_read = ?"), binds.push(body.is_read ? 1 : 0));
      if (typeof body.archived === "boolean") (sets.push("archived = ?"), binds.push(body.archived ? 1 : 0));
      if (typeof body.deleted === "boolean") {
        if (body.deleted) (sets.push("deleted_at = COALESCE(deleted_at, ?)"), binds.push(new Date().toISOString()));
        else sets.push("deleted_at = NULL");
      }
      if (!sets.length) throw new HttpError(400, "nothing to update (is_read, archived, deleted)");
      await db(env).run(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`, ...binds, id);
      return json(decodeRow(await getMessage(env, id)));
    }

    if (sub === "raw" && method === "GET") {
      const obj = await env.BUCKET.get(`raw/${id}.eml`);
      if (!obj) throw new HttpError(404, "no raw message stored (outbound messages have none)");
      return new Response(obj.body, {
        headers: {
          "content-type": "message/rfc822",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
    }

    if (sub === "html" && method === "GET") {
      const obj = await env.BUCKET.get(`html/${id}.html`);
      if (!obj) throw new HttpError(404, "no html part");
      return new Response(obj.body, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
    }

    if (sub === "attachments" && parts[4] !== undefined && method === "GET") {
      const obj = await env.BUCKET.get(`att/${id}/${parseInt(parts[4], 10)}`);
      if (!obj) throw new HttpError(404, "no such attachment");
      const filename = obj.customMetadata?.filename ?? "attachment";
      return new Response(obj.body, {
        headers: {
          "content-type": "application/octet-stream",
          "x-content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
    }
  }

  throw new HttpError(404, `no route ${method} ${path}`);
}

// ---------------------------------------------------------------- auth: devices + email pairing
//
// Bearer tokens are either the optional admin token (API_TOKEN) or a per-device token. Devices are
// created by `clanker-mail login`: the CLI starts a pairing, the user emails its code from a trusted address
// (DMARC pass + ACCESS_EMAILS, the same check that marks mail trusted), and the CLI's next poll
// receives a fresh device token. Only token hashes are stored.

type Scope = "read" | "full";
type Caller =
  | { kind: "admin"; scope: "full" }
  | { kind: "device"; id: string; name: string; scope: Scope; via?: "cookie" }
  | { kind: "access"; email: string; scope: "full" };

function parseScope(v: unknown): Scope {
  if (v === undefined || v === null || v === "") return "full";
  if (v === "read" || v === "full") return v;
  throw new HttpError(400, "scope must be 'read' or 'full'");
}

function requireFullScope(who: Caller, action = "this action"): void {
  if (who.scope !== "full") {
    throw new HttpError(403, `${action} requires 'full' scope (this token has 'read' scope)`, "INSUFFICIENT_SCOPE");
  }
}

const DEVICE_PREFIX = "cm_";
const PAIR_TTL_MS = 10 * 60_000;
const PAIR_POLL_MS = 3000;
const MAX_PENDING_PAIRINGS = 20;
const MAX_PENDING_PER_IP = 3;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32: no 0/O, 1/I
// The whole subject must be the code (optionally after "clanker-mail"), so a reply ("Re: CODE") or a forward
// of someone else's mail can't approve a pairing by accident.
const CODE_SUBJECT = /^\s*(?:clanker-mail\s*:?\s*)?([A-HJ-NP-Z2-9]{4})-?([A-HJ-NP-Z2-9]{4})\s*$/i;

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomSecret(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return prefix + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pairingCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => CODE_ALPHABET[b % 32]).join("");
}

const showCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

function deviceName(v: unknown): string {
  return String(v ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 64) || "device";
}

function pairingAvailable(env: Env): boolean {
  return parseList(env.ACCESS_EMAILS).length > 0 && validPrimaryEmail(env);
}

function hostedUiEnabled(env: Env): boolean {
  const v = (env.HOSTED_UI ?? "").trim();
  return !/^(false|0|off|none)$/i.test(v);
}

const SESSION_MAX_AGE = 30 * 86_400; // 30 days
const TEAM_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function isHttps(req: Request): boolean {
  return new URL(req.url).protocol === "https:";
}

function sessionCookieName(req: Request): string {
  return isHttps(req) ? "__Host-cm_session" : "cm_session";
}

function webMarkerCookieName(req: Request): string {
  return isHttps(req) ? "__Host-cm_web" : "cm_web";
}

function getCookie(req: Request, name: string): string {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

function makeCookieHeader(req: Request, name: string, value: string, maxAge = SESSION_MAX_AGE): string {
  const secure = isHttps(req) ? "; Secure" : "";
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function setSessionCookies(req: Request, res: Response, token: string, minted: boolean): void {
  res.headers.append("set-cookie", makeCookieHeader(req, sessionCookieName(req), token));
  res.headers.append("set-cookie", makeCookieHeader(req, webMarkerCookieName(req), minted ? "1" : "", minted ? SESSION_MAX_AGE : 0));
}

function clearSessionCookies(req: Request, res: Response): void {
  res.headers.append("set-cookie", makeCookieHeader(req, sessionCookieName(req), "", 0));
  res.headers.append("set-cookie", makeCookieHeader(req, webMarkerCookieName(req), "", 0));
}

function applyAuthHeaders(res: Response): Response {
  res.headers.set("x-content-type-options", "nosniff");
  res.headers.set("cache-control", "no-store");
  return res;
}

/** CSRF check for browser/cookie-authenticated state-changing requests. */
function isSameOrigin(req: Request): boolean {
  const expected = new URL(req.url).origin;
  const origin = req.headers.get("origin");
  if (origin !== null) return origin === expected;
  const sfs = req.headers.get("sec-fetch-site");
  if (sfs !== null) return sfs === "same-origin";
  return false;
}

function isMutatingMethod(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function accessConfig(env: Env): { teamDomain: string; aud: string } | null {
  const rawDomain = setting(env.ACCESS_TEAM_DOMAIN);
  const aud = setting(env.ACCESS_AUD);
  if (!rawDomain || !aud) return null;
  const teamDomain = rawDomain.replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (!TEAM_DOMAIN_RE.test(teamDomain)) return null;
  return { teamDomain, aud };
}

function decodeBase64Url(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface AccessJwk extends JsonWebKey {
  kid?: string;
}
const accessCertCache = new Map<string, { keys: AccessJwk[]; fetchedAt: number }>();
const ACCESS_CERT_TTL_MS = 10 * 60_000;

async function fetchAccessCerts(teamDomain: string, force = false): Promise<AccessJwk[]> {
  const now = Date.now();
  const cached = accessCertCache.get(teamDomain);
  if (!force && cached && now - cached.fetchedAt < ACCESS_CERT_TTL_MS) return cached.keys;
  if (force && cached && now - cached.fetchedAt < 30_000) return cached.keys;
  try {
    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return cached?.keys ?? [];
    const data = (await res.json()) as { keys?: AccessJwk[] };
    const keys = Array.isArray(data.keys) ? data.keys : [];
    if (keys.length) accessCertCache.set(teamDomain, { keys, fetchedAt: now });
    return keys.length ? keys : cached?.keys ?? [];
  } catch (e) {
    console.error("cloudflare access certs fetch failed", e);
    return cached?.keys ?? [];
  }
}

async function verifyAccessJwt(jwt: string, cfg: { teamDomain: string; aud: string }): Promise<{ email: string } | null> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0]))) as { alg?: string; kid?: string };
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1]))) as {
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: unknown;
      email?: string;
    };
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return null;
    if (payload.iss !== `https://${cfg.teamDomain}`) return null;
    const audOk = Array.isArray(payload.aud) ? payload.aud.includes(cfg.aud) : payload.aud === cfg.aud;
    if (!audOk) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
    if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > nowSec + 60)) return null;
    if (typeof payload.email !== "string" || !payload.email.includes("@")) return null;

    const matchJwk = (k: AccessJwk) =>
      k.kid === header.kid && k.kty === "RSA" && (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256");
    let keys = await fetchAccessCerts(cfg.teamDomain, false);
    let jwk = keys.find(matchJwk);
    if (!jwk) {
      keys = await fetchAccessCerts(cfg.teamDomain, true);
      jwk = keys.find(matchJwk);
    }
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const sig = decodeBase64Url(parts[2]);
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, data);
    if (!ok) return null;
    return { email: payload.email.trim().toLowerCase() };
  } catch {
    return null;
  }
}

async function lookupDeviceByToken(env: Env, token: string): Promise<{ id: string; name: string; scope: Scope } | null> {
  if (!token.startsWith(DEVICE_PREFIX)) return null;
  try {
    const d = await db(env).first<{ id: string; name: string; scope: string; last_used_at: string | null }>(
      `SELECT id, name, scope, last_used_at FROM devices WHERE token_hash = ?`,
      await sha256Hex(token),
    );
    if (!d) return null;
    const now = Date.now();
    if (!d.last_used_at || Date.parse(d.last_used_at) < now - 3_600_000) {
      await db(env).run(`UPDATE devices SET last_used_at = ? WHERE id = ?`, new Date(now).toISOString(), d.id);
    }
    return { id: d.id, name: d.name, scope: d.scope === "full" ? "full" : "read" };
  } catch (e) {
    console.error("device lookup failed", e);
    return null;
  }
}

async function authenticate(req: Request, env: Env): Promise<Caller | Response> {
  const header = req.headers.get("authorization") ?? "";
  if (header) {
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const admin = env.API_TOKEN ?? "";
    if (token && admin && (await timingSafeEqual(token, admin))) {
      if (tokenUsable(env)) return { kind: "admin", scope: "full" };
      // Only someone holding the (weak) token learns this.
      return json({ error: "the Worker's API_TOKEN is shorter than 16 characters or a placeholder; set a new one", code: "NOT_CONFIGURED" }, 503);
    }
    const dev = await lookupDeviceByToken(env, token);
    if (dev) return { kind: "device", ...dev };
    return json({ error: "unauthorized" }, 401);
  }

  if (hostedUiEnabled(env)) {
    const cookieToken = getCookie(req, sessionCookieName(req));
    if (cookieToken) {
      const dev = await lookupDeviceByToken(env, cookieToken);
      if (dev) {
        if (isMutatingMethod(req.method) && !isSameOrigin(req)) {
          return json({ error: "cross-origin request blocked", code: "CSRF" }, 403);
        }
        return { kind: "device", ...dev, via: "cookie" };
      }
    }
  }

  const access = accessConfig(env);
  if (access) {
    const jwt = req.headers.get("cf-access-jwt-assertion") || getCookie(req, "CF_Authorization");
    if (jwt) {
      const verified = await verifyAccessJwt(jwt, access);
      if (verified && matchesList(verified.email, parseList(env.ACCESS_EMAILS))) {
        if (isMutatingMethod(req.method) && !isSameOrigin(req)) {
          return json({ error: "cross-origin request blocked", code: "CSRF" }, 403);
        }
        return { kind: "access", email: verified.email, scope: "full" };
      }
    }
  }

  return json({ error: "unauthorized" }, 401);
}

async function createDevice(env: Env, name: string, approvedBy: string, scope: Scope = "full") {
  const id = newId();
  const token = randomSecret(DEVICE_PREFIX);
  await db(env).run(
    `INSERT INTO devices (id, name, scope, token_hash, created_at, approved_by) VALUES (?, ?, ?, ?, ?, ?)`,
    ...[id, name, scope, await sha256Hex(token), new Date().toISOString(), approvedBy],
  );
  return { device_id: id, device_name: name, scope, token };
}

/**
 * Mail the owner that a machine logged in, so a login they didn't make (say, a code they were tricked into
 * emailing) doesn't go unnoticed. Goes to the address that approved it, else the first full address in
 * ACCESS_EMAILS. Sent straight through Email Sending, not sendMessage: a full send quota or an
 * ALLOWED_RECIPIENTS list that leaves the owner out must not silence it, and it isn't the agent's mail
 * (no Sent row). ALLOWED_RECIPIENTS=none still stops it: that turns all sending off. Logins are
 * already rate-limited (pairing) or need the admin token, so the notices need no cap of their own.
 * Never throws: the login has already happened.
 */
async function notifyNewDevice(env: Env, d: { id: string; name: string; scope?: Scope; approvedBy: string; ip?: string | null }) {
  try {
    if (!validPrimaryEmail(env)) return;
    const primary = primaryEmail(env);
    const to = [d.approvedBy.toLowerCase(), ...parseList(env.ACCESS_EMAILS)]
      .find((a) => a.includes("@") && !a.startsWith("@") && !isOwnAddress(env, a));
    if (!to || allowedRecipients(env)?.length === 0) return;
    const how = d.approvedBy === "admin-token" ? "the admin token (API_TOKEN)" : `an email from ${d.approvedBy}`;
    const scopeLabel = d.scope === "read" ? "read (inbox & webhooks only, no sending)" : "full (read, send, manage)";
    await env.EMAIL.send({
      from: { email: primary, name: fromName(env) },
      to: [to],
      subject: `New machine logged in to ${primary}`,
      text:
        `A machine just logged in to your agent's mailbox.\n\n` +
        `  Name:        ${d.name} (the machine picks its own name)\n` +
        `  Device id:   ${d.id}\n` +
        `  Scope:       ${scopeLabel}\n` +
        `  Approved by: ${how}\n` +
        (d.ip && d.ip !== "unknown" ? `  Network:     ${d.ip}\n` : "") +
        `  Time:        ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC\n\n` +
        `If this was you, there's nothing to do. If not, cut it off from a machine you trust:\n\n` +
        `  clanker-mail devices revoke ${d.id}\n\n` +
        `and check what else is logged in with \`clanker-mail devices\`.`,
    });
  } catch (e) {
    console.error("new-device notice failed", e);
  }
}

/** Run p after the response when the runtime allows it (ctx), else before returning. */
async function afterResponse(ctx: ExecutionContext | undefined, p: Promise<unknown>): Promise<void> {
  if (ctx) ctx.waitUntil(p);
  else await p;
}

/** A JSON object body ({} when empty); anything else is a 400. */
async function jsonObject(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  const v: unknown = text.trim() ? JSON.parse(text) : {};
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "body must be a JSON object");
  return v as Record<string, unknown>;
}

/** Groups IPv6 clients by /64, since one host usually controls the whole block. */
function clientKey(req: Request): string {
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  if (!ip.includes(":")) return ip;
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i); // IPv4-mapped: key by the IPv4 address
  if (mapped) return mapped[1];
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/** POST /pair/start {name}: unauthenticated. Returns the code to email and a secret to poll with. */
async function pairStart(req: Request, env: Env, parsedBody?: Record<string, unknown>): Promise<Response> {
  if (!validPrimaryEmail(env)) {
    throw new HttpError(409, "email login needs the Worker's AGENT_EMAIL secret to be set", "NOT_CONFIGURED");
  }
  if (!pairingAvailable(env)) {
    throw new HttpError(
      409,
      "email login is off because ACCESS_EMAILS is not set; set it to your own address, or use clanker-mail login --token with the Worker's API_TOKEN",
      "PAIRING_UNAVAILABLE",
    );
  }
  const body = parsedBody ?? (await jsonObject(req));
  const name = deviceName(body.name);
  const scope = parseScope(body.scope);
  const ip = clientKey(req);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expires = new Date(now + PAIR_TTL_MS).toISOString();
  await db(env).run(`DELETE FROM pairings WHERE expires_at <= ?`, nowIso);

  const secret = randomSecret("cfp_");
  const pollHash = await sha256Hex(secret);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = pairingCode();
    let changes: number;
    try {
      // Caps and insert are one statement, so concurrent starts can't all slip under them.
      const r = await db(env).all(
        `INSERT INTO pairings (id, code, poll_hash, device_name, scope, ip, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM pairings WHERE expires_at > ?) < ?
           AND (SELECT COUNT(*) FROM pairings WHERE expires_at > ? AND ip = ?) < ?
         RETURNING id`,
        ...[newId(), code, pollHash, name, scope, ip, nowIso, expires, nowIso, MAX_PENDING_PAIRINGS, nowIso, ip, MAX_PENDING_PER_IP],
      );
      changes = r.length;
    } catch (e: any) {
      if (/UNIQUE/i.test(String(e?.message))) continue; // code collision: draw another
      throw e;
    }
    if (!changes) throw new HttpError(429, "too many logins are waiting; try again in a few minutes", "PAIRING_BUSY");
    return json({
      code: showCode(code),
      poll_secret: secret,
      address: primaryEmail(env),
      device_name: name,
      scope,
      expires_at: expires,
      interval_ms: PAIR_POLL_MS,
      // Polls may send wait_ms (up to this) to be answered the moment the code is approved.
      max_wait_ms: MAX_WAIT_MS,
    });
  }
  throw new HttpError(503, "could not allocate a login code; try again");
}

/**
 * POST /pair/poll {poll_secret, wait_ms?}: pending, or the device token exactly once after approval.
 * With wait_ms, a pending login is held open until the code is approved or the time (or the code) runs out.
 */
async function pairPoll(req: Request, env: Env, ctx?: ExecutionContext, setCookie = false): Promise<Response> {
  const { poll_secret, wait_ms } = await jsonObject(req);
  if (typeof poll_secret !== "string" || !poll_secret) throw new HttpError(400, "missing poll_secret");
  const hash = await sha256Hex(poll_secret);
  if (wait_ms !== undefined) {
    // A poll that sends wait_ms (0 included) replaces any held poll for this login, and a replaced one
    // never claims: when a held poll's connection is cut on the way, the CLI asks again, but the cut
    // request is still waiting here, and must not take the token to a client that's gone.
    let ms = waitParam(wait_ms);
    if (ms > 0) {
      const pending = await db(env).first<{ expires_at: string }>(
        `SELECT expires_at FROM pairings WHERE poll_hash = ? AND expires_at > ?`,
        hash,
        new Date().toISOString(),
      );
      ms = Math.max(0, Math.min(ms, pending ? Date.parse(pending.expires_at) - Date.now() : 0));
    }
    // This only wakes us on approval; the claim below decides, and checks expiry.
    const woke = await db(env).waitForKey(
      `pair:${hash}`,
      ms,
      `SELECT 1 FROM pairings WHERE poll_hash = ? AND approved_at IS NOT NULL LIMIT 1`,
      hash,
    );
    if (woke === null) return json({ status: "pending", superseded: true });
  }
  const claimed = await claimPairing(req, env, hash, ctx, setCookie);
  if (claimed) return claimed;
  const row = await db(env).first<{ expires_at: string }>(
    `SELECT expires_at FROM pairings WHERE poll_hash = ? AND expires_at > ?`,
    hash,
    new Date().toISOString(),
  );
  if (!row) {
    return json({ status: "expired", error: "this login expired or was already used; run clanker-mail login again", code: "PAIRING_EXPIRED" }, 410);
  }
  return json({ status: "pending", expires_at: row.expires_at });
}

/** Turn an approved pairing into a device, or null if it isn't approved (or is gone). */
async function claimPairing(req: Request, env: Env, hash: string, ctx?: ExecutionContext, setCookie = false): Promise<Response | null> {
  const nowIso = new Date().toISOString();
  // Creating the device and deleting the pairing is one transaction: a failure leaves the
  // approval for the next poll, and a second (or racing) poll finds nothing left to claim.
  const id = newId();
  const token = randomSecret(DEVICE_PREFIX);
  const [ins, del] = await db(env).batch(
    [
      `INSERT INTO devices (id, name, scope, token_hash, created_at, approved_by)
       SELECT ?, device_name, scope, ?, ?, approved_by FROM pairings WHERE poll_hash = ? AND approved_at IS NOT NULL AND expires_at > ?
       RETURNING id`,
      id,
      await sha256Hex(token),
      nowIso,
      hash,
      nowIso,
    ],
    [
      `DELETE FROM pairings WHERE poll_hash = ? AND approved_at IS NOT NULL AND expires_at > ? RETURNING device_name, scope, approved_by, ip`,
      hash,
      nowIso,
    ],
  );
  const claimed = del[0] as { device_name: string; scope: string; approved_by: string; ip: string | null } | undefined;
  if (ins.length && claimed) {
    const scope: Scope = claimed.scope === "full" ? "full" : "read";
    // After the response: the token must reach the CLI even if the notice is slow or fails.
    await afterResponse(
      ctx,
      notifyNewDevice(env, { id, name: claimed.device_name, scope, approvedBy: claimed.approved_by, ip: claimed.ip }),
    );
    if (setCookie) {
      const res = json({
        status: "approved",
        device_id: id,
        device_name: claimed.device_name,
        scope,
        approved_by: claimed.approved_by,
        address: primaryEmail(env),
      });
      setSessionCookies(req, res, token, true);
      return applyAuthHeaders(res);
    }
    return json({
      status: "approved",
      device_id: id,
      device_name: claimed.device_name,
      scope,
      token,
      approved_by: claimed.approved_by,
      address: primaryEmail(env),
    });
  }
  return null;
}

/**
 * Called for trusted inbound mail. Approves the pending pairing whose code is the subject. Returns
 * true if it did, and the mail is then consumed. Never for replies or list mail, and never for mail from the agent's
 * own domain: the agent can send as any address on it (`--as`), so it must not approve its own login.
 */
async function approvePairing(env: Env, fromAddr: string, parsed: Email): Promise<boolean> {
  const m = (parsed.subject ?? "").match(CODE_SUBJECT);
  if (!m || parsed.inReplyTo) return false;
  // Mailing lists rewrite From to the list's own (trusted) address, so the agent could post a code to
  // a list on a trusted domain and have it come back approved. Also require one plain From, so DMARC
  // and our allowlist check can't be looking at different addresses.
  const keys = parsed.headers.map((h) => h.key);
  if (keys.some((k) => k.startsWith("list-") || ["mailing-list", "x-original-from", "x-original-sender"].includes(k))) return false;
  if (parsed.headers.some((h) => h.key === "precedence" && /list|bulk/i.test(h.value))) return false;
  const fromHeaders = parsed.headers.filter((h) => h.key === "from");
  const froms = fromHeaders.length === 1 ? flatten(addressParser(fromHeaders[0].value)) : [];
  if (froms.length !== 1) return false;
  // A Sender that isn't the From (a group or delegate sending on its behalf) doesn't count either.
  for (const h of parsed.headers.filter((h) => h.key === "sender")) {
    const a = flatten(addressParser(h.value));
    if (a.length !== 1 || a[0].address.toLowerCase() !== froms[0].address.toLowerCase()) return false;
  }
  if (!validPrimaryEmail(env) || isOwnAddress(env, fromAddr)) return false;
  const code = (m[1] + m[2]).toUpperCase();
  const now = Date.now();
  try {
    const r = await db(env).all(
      `UPDATE pairings SET approved_at = ?, approved_by = ?, expires_at = ?
       WHERE code = ? AND approved_at IS NULL AND expires_at > ? RETURNING id`,
      ...[new Date(now).toISOString(), fromAddr, new Date(now + PAIR_TTL_MS).toISOString(), code, new Date(now).toISOString()],
    );
    return r.length > 0;
  } catch (e) {
    console.error("pairing approval failed", e);
    return false;
  }
}

async function purgePairings(env: Env): Promise<void> {
  await db(env).run(`DELETE FROM pairings WHERE expires_at <= ?`, new Date().toISOString());
}

// ---------------------------------------------------------------- setup check
//
// `clanker-mail setup-check` proves both dashboard steps in a minute: the Worker mails one of your trusted
// addresses (outbound: Email Sending onboarded for AGENT_EMAIL's domain), you reply, and the reply
// arriving here proves inbound (Email Routing sends mail to this Worker) and whether it passes the
// trust check. It's an authenticated API call, not a button on the public setup page: a stranger
// can't make the Worker send anything, and even a logged-in machine can only mail an address that is
// already trusted, at most once per SETUP_CHECK_GAP_MS and SETUP_CHECK_DAILY times a day. The test mail
// is ordinary outbound mail otherwise: ALLOWED_RECIPIENTS and the daily quota apply.

const SETUP_CHECK_TTL_MS = 30 * 60_000;
const SETUP_CHECK_GAP_MS = 2 * 60_000;
const SETUP_CHECK_DAILY = 10;
// The reply keeps the code in its subject ("Re: clanker-mail setup check ABCD-EFGH"); In-Reply-To also counts.
const CHECK_SUBJECT = /setup check ([A-HJ-NP-Z2-9]{4})-?([A-HJ-NP-Z2-9]{4})\b/i;

/**
 * Who gets the test mail: `requested`, or by default the address that approved this machine, else the
 * first full address in ACCESS_EMAILS. Either way it must be a full ACCESS_EMAILS address or the
 * (still trusted) address that approved this machine, and never on our own domain (that would only mail
 * ourselves).
 */
async function setupCheckRecipient(env: Env, who: Caller, requested: unknown): Promise<string> {
  const trusted = parseList(env.ACCESS_EMAILS);
  const exact = trusted.filter((e) => !e.startsWith("@"));
  let approvedBy: string | null = null;
  if (who.kind === "device") {
    const d = await db(env).first<{ approved_by: string }>(`SELECT approved_by FROM devices WHERE id = ?`, who.id);
    if (d?.approved_by.includes("@")) approvedBy = d.approved_by.toLowerCase();
  } else if (who.kind === "access") {
    approvedBy = who.email.toLowerCase();
  }
  const ok = (a: string | null): a is string =>
    !!a && !isOwnAddress(env, a) && (exact.includes(a) || (a === approvedBy && matchesList(a, trusted)));
  if (requested !== undefined && requested !== null && requested !== "") {
    const a = String(requested).trim().toLowerCase();
    if (ok(a)) return a;
    throw new HttpError(
      400,
      "the test mail only goes to one of your own addresses: a full address listed in ACCESS_EMAILS, or the address that approved this machine",
      "SETUP_CHECK_RECIPIENT",
    );
  }
  const pick = [approvedBy, ...exact].find(ok);
  if (pick) return pick;
  throw new HttpError(
    409,
    "no address to send the test mail to: add your own full address to ACCESS_EMAILS (a @domain entry alone doesn't name one)",
    "SETUP_CHECK_RECIPIENT",
  );
}

function setupCheckView(env: Env, r: Row): Row {
  const now = new Date().toISOString();
  return {
    id: r.id,
    to: r.to_addr,
    from: primaryEmail(env),
    status: r.replied_at ? "replied" : r.expires_at <= now ? "expired" : "waiting",
    created_at: r.created_at,
    expires_at: r.expires_at,
    ...(r.sent_id ? { sent_id: r.sent_id } : {}),
    ...(r.replied_at
      ? { replied_at: r.replied_at, reply: { dmarc: r.reply_dmarc, trusted: !!r.reply_trusted } }
      : {}),
    interval_ms: PAIR_POLL_MS,
    links: DASHBOARD,
  };
}

/** POST /api/setup-check {to?}: send the test mail. GET /api/setup-check/:id: has the reply arrived? */
async function handleSetupCheck(req: Request, env: Env, who: Caller, id: string | undefined): Promise<Response> {
  if (req.method === "GET" && id) {
    const r = await db(env).first<Row>(`SELECT * FROM setup_checks WHERE id = ?`, id);
    if (!r) throw new HttpError(404, `no setup check ${id}`);
    return json(setupCheckView(env, r));
  }
  if (req.method !== "POST" || id) throw new HttpError(404, `no route ${req.method} ${new URL(req.url).pathname}`);
  requireFullScope(who, "running setup-check");
  if (!validPrimaryEmail(env)) throw new HttpError(409, "AGENT_EMAIL is not set on the Worker", "NOT_CONFIGURED");
  const body = await jsonObject(req);
  const to = await setupCheckRecipient(env, who, body.to);

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const checkId = newId();
  let code = "";
  let inserted = 0;
  for (let attempt = 0; attempt < 5 && !code; attempt++) {
    const draw = pairingCode();
    try {
      // Rate limit and insert are one statement, so concurrent requests can't all slip through.
      const ins = await db(env).all(
        `INSERT INTO setup_checks (id, code, to_addr, requested_by, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM setup_checks WHERE created_at > ?)
           AND (SELECT COUNT(*) FROM setup_checks WHERE created_at > ?) < ?
         RETURNING id`,
        checkId, draw, to, who.kind === "device" ? who.id : who.kind === "access" ? who.email : "admin-token", nowIso,
        new Date(now + SETUP_CHECK_TTL_MS).toISOString(),
        new Date(now - SETUP_CHECK_GAP_MS).toISOString(),
        new Date(now - 86_400_000).toISOString(), SETUP_CHECK_DAILY,
      );
      inserted = ins.length;
      code = draw;
    } catch (e: any) {
      if (/UNIQUE/i.test(String(e?.message))) continue; // code collision: draw another
      throw e;
    }
  }
  if (!code) throw new HttpError(503, "could not allocate a check code; try again");
  if (!inserted) {
    const r = await db(env).first<{ t: string | null; day: number | null }>(
      `SELECT MAX(created_at) AS t, SUM(created_at > ?) AS day FROM setup_checks`,
      new Date(now - 86_400_000).toISOString(),
    );
    const wait = r?.t ? Math.ceil((Date.parse(r.t) + SETUP_CHECK_GAP_MS - now) / 1000) : 0;
    throw new HttpError(
      429,
      (r?.day ?? 0) >= SETUP_CHECK_DAILY
        ? `at most ${SETUP_CHECK_DAILY} test mails a day; try again tomorrow`
        : `a test mail went out less than ${SETUP_CHECK_GAP_MS / 60_000} minutes ago; try again in ${Math.max(wait, 1)}s`,
      "SETUP_CHECK_BUSY",
    );
  }

  const device = who.kind === "device" ? ` on "${who.name}"` : "";
  let sent: Row;
  try {
    sent = await sendMessage(env, {
      to,
      subject: `clanker-mail setup check ${showCode(code)}`,
      text:
        `This is a test from your clanker-mail Worker, started with \`clanker-mail setup-check\`${device}.\n\n` +
        `Reply to this email (any text will do) to confirm that mail reaches the Worker. The reply is used ` +
        `only for this check: it isn't put in the agent's inbox.\n\n` +
        `If you didn't start this, you can ignore it.`,
    });
  } catch (e) {
    // Nothing went out: free the slot so a retry right after fixing the dashboard isn't rate-limited.
    await db(env).run(`DELETE FROM setup_checks WHERE id = ?`, checkId).catch(() => {});
    throw e;
  }
  // The mail is out: from here on never report failure, or the CLI would blame sending.
  const fallback = { id: checkId, to_addr: to, created_at: nowIso, expires_at: new Date(now + SETUP_CHECK_TTL_MS).toISOString(), sent_id: sent.id };
  let r: Row = fallback;
  try {
    await db(env).run(`UPDATE setup_checks SET sent_id = ?, message_id = ? WHERE id = ?`, sent.id, sent.message_id ?? null, checkId);
    r = (await db(env).first<Row>(`SELECT * FROM setup_checks WHERE id = ?`, checkId)) ?? fallback;
  } catch (e) {
    console.error("setup check bookkeeping failed after sending", e); // the subject code still matches the reply
  }
  return json({ ...setupCheckView(env, r), subject: sent.subject }, 201);
}

/**
 * Called for inbound mail from a trusted address (DMARC or not, so a failing DMARC shows up in the check).
 * Records the reply to a pending setup check and returns true: the reply is consumed.
 */
async function answerSetupCheck(env: Env, fromAddr: string, parsed: Email, dmarc: string, trusted: boolean): Promise<boolean> {
  if (!matchesList(fromAddr, parseList(env.ACCESS_EMAILS))) return false;
  const m = (parsed.subject ?? "").match(CHECK_SUBJECT);
  // In-Reply-To alone counts only for mail that passed the trust check; anything else must carry the code.
  const inReplyTo = trusted ? normMsgId(parsed.inReplyTo) : null;
  if (!m && !inReplyTo) return false;
  const nowIso = new Date().toISOString();
  try {
    const r = await db(env).all(
      `UPDATE setup_checks SET replied_at = ?, reply_dmarc = ?, reply_trusted = ?
       WHERE to_addr = ? AND replied_at IS NULL AND expires_at > ? AND (code = ? OR message_id = ?)
       RETURNING id`,
      nowIso, dmarc || "none", trusted ? 1 : 0, fromAddr, nowIso, m ? (m[1] + m[2]).toUpperCase() : null, inReplyTo,
    );
    return r.length > 0;
  } catch (e) {
    console.error("setup check lookup failed", e);
    return false;
  }
}

async function purgeSetupChecks(env: Env): Promise<void> {
  // Kept two days: the daily cap counts the last 24h.
  await db(env).run(`DELETE FROM setup_checks WHERE created_at < ?`, new Date(Date.now() - 2 * 86_400_000).toISOString());
}

/** /api/devices: list, add with the admin token, revoke (any device, or "self"). */
async function handleDevices(req: Request, env: Env, who: Caller, sub: string | undefined, ctx?: ExecutionContext): Promise<Response> {
  const method = req.method;
  const extra = new URL(req.url).pathname.split("/").filter(Boolean).length > 3;
  if (!sub && method === "GET") {
    const rows = await db(env).all<Row>(
      `SELECT id, name, scope, created_at, last_used_at, approved_by FROM devices ORDER BY created_at ASC, id ASC`,
    );
    return json({
      devices: rows.map((r) => ({ ...r, scope: r.scope === "full" ? "full" : "read", current: who.kind === "device" && r.id === who.id })),
    });
  }
  if (!sub && method === "POST") {
    requireFullScope(who, "minting devices");
    // A device can't mint more devices, or revoking a stolen token wouldn't be enough.
    if (who.kind !== "admin") {
      throw new HttpError(403, "only the admin token (API_TOKEN) can add a device without email login", "ADMIN_ONLY");
    }
    const body = await jsonObject(req);
    const scope = parseScope(body.scope);
    const d = await createDevice(env, deviceName(body.name), "admin-token", scope);
    await afterResponse(
      ctx,
      notifyNewDevice(env, { id: d.device_id, name: d.device_name, scope, approvedBy: "admin-token", ip: req.headers.get("cf-connecting-ip") }),
    );
    return json(d, 201);
  }
  if (sub && !extra && method === "DELETE") {
    let id = sub;
    if (sub === "self") {
      if (who.kind === "admin") throw new HttpError(400, "the admin token is not a device; remove it from the config instead");
      if (who.kind !== "device") throw new HttpError(400, "this session is not a device");
      id = who.id;
    }
    const isSelf = who.kind === "device" && id === who.id;
    if (!isSelf) requireFullScope(who, "revoking other devices");
    const [delDev] = await db(env).batch(
      [`DELETE FROM devices WHERE id = ? RETURNING id`, id],
      [`DELETE FROM webhooks WHERE device_id = ?`, id],
    );
    if (!delDev.length) throw new HttpError(404, `no device ${id}`);
    return json({ revoked: id, ...(isSelf ? { self: true } : {}) });
  }
  throw new HttpError(404, `no route ${method} ${new URL(req.url).pathname}`);
}

// ---------------------------------------------------------------- webhooks

const MAX_WEBHOOKS = 20;
const MAX_WEBHOOKS_PER_DEVICE = 5;

function decodeWebhookRow(r: Row): Row {
  return {
    id: r.id,
    device_id: r.device_id ?? null,
    url: r.url,
    events: typeof r.events === "string" ? JSON.parse(r.events) : r.events,
    created_at: r.created_at,
  };
}

function parseWebhookEvents(v: unknown): string[] {
  if (v === undefined || v === null) return [...DEFAULT_WEBHOOK_EVENTS];
  if (!Array.isArray(v) || !v.length) {
    throw new HttpError(400, "events must be a non-empty array of event names");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== "string" || !ALLOWED_WEBHOOK_EVENTS.has(item)) {
      throw new HttpError(
        400,
        `unknown webhook event ${JSON.stringify(item)} (allowed: ${[...ALLOWED_WEBHOOK_EVENTS].join(", ")})`,
      );
    }
    if (!seen.has(item)) (seen.add(item), out.push(item));
  }
  return out;
}

/** Fan out an event to all subscribed DB webhooks and optional env WEBHOOK_URL. */
async function dispatchWebhook(
  env: Env,
  ctx: ExecutionContext | undefined,
  event: string,
  eventId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const targets: WebhookTarget[] = [];
  const envUrl = webhookUrl(env);
  if (envUrl) targets.push({ url: envUrl, secret: webhookSecret(env) });

  try {
    const rows = await db(env).all<{ url: string; secret: string; events: string }>(
      `SELECT url, secret, events FROM webhooks`,
    );
    for (const r of rows) {
      let evs: unknown;
      try {
        evs = JSON.parse(r.events || "[]");
      } catch {
        continue;
      }
      if (Array.isArray(evs) && evs.includes(event)) targets.push({ url: r.url, secret: r.secret });
    }
  } catch (e) {
    console.error("webhook lookup failed", e);
  }

  if (!targets.length) return;
  await afterResponse(ctx, deliverToTargets(targets, event, eventId, payload));
}

/** /api/webhooks: device-owned webhook subscriptions (read-scoped devices can manage their own). */
async function handleWebhooks(
  req: Request,
  env: Env,
  who: Caller,
  id: string | undefined,
  sub: string | undefined,
): Promise<Response> {
  const method = req.method;
  const url = new URL(req.url);
  const extra = url.pathname.split("/").filter(Boolean).length > 4;
  if (extra) throw new HttpError(404, `no route ${method} ${url.pathname}`);

  if (!id && method === "GET") {
    const rows =
      who.kind === "device"
        ? await db(env).all<Row>(
            `SELECT id, device_id, url, events, created_at FROM webhooks WHERE device_id = ? ORDER BY created_at ASC, id ASC`,
            who.id,
          )
        : await db(env).all<Row>(
            `SELECT id, device_id, url, events, created_at FROM webhooks ORDER BY created_at ASC, id ASC`,
          );
    return json({ webhooks: rows.map(decodeWebhookRow) });
  }

  if (!id && method === "POST") {
    const body = await jsonObject(req);
    const targetUrl = parseWebhookUrl(body.url);
    if (!targetUrl) throw new HttpError(400, "url must be a valid public https:// URL");
    const secret = typeof body.secret === "string" ? body.secret.trim() : "";
    if (!decodeStandardSecret(secret)) {
      throw new HttpError(400, "secret must be a Standard Webhooks secret (whsec_ followed by 16-64 bytes of base64)");
    }
    const events = parseWebhookEvents(body.events);
    const webhookId = newId();
    const deviceId = who.kind === "device" ? who.id : null;
    const now = new Date().toISOString();
    const [existing, ins] =
      deviceId !== null
        ? await db(env).batch(
            [`SELECT id FROM webhooks WHERE device_id = ? AND url = ?`, deviceId, targetUrl],
            [
              `INSERT INTO webhooks (id, device_id, url, secret, events, created_at)
               SELECT ?, ?, ?, ?, ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM webhooks WHERE device_id = ? AND url = ?)
                 AND (SELECT COUNT(*) FROM webhooks) < ?
                 AND (SELECT COUNT(*) FROM webhooks WHERE device_id = ?) < ?
               RETURNING id`,
              webhookId,
              deviceId,
              targetUrl,
              secret,
              JSON.stringify(events),
              now,
              deviceId,
              targetUrl,
              MAX_WEBHOOKS,
              deviceId,
              MAX_WEBHOOKS_PER_DEVICE,
            ],
          )
        : await db(env).batch(
            [`SELECT id FROM webhooks WHERE device_id IS NULL AND url = ?`, targetUrl],
            [
              `INSERT INTO webhooks (id, device_id, url, secret, events, created_at)
               SELECT ?, ?, ?, ?, ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM webhooks WHERE device_id IS NULL AND url = ?)
                 AND (SELECT COUNT(*) FROM webhooks) < ?
               RETURNING id`,
              webhookId,
              deviceId,
              targetUrl,
              secret,
              JSON.stringify(events),
              now,
              targetUrl,
              MAX_WEBHOOKS,
            ],
          );
    if (existing.length) {
      throw new HttpError(409, "a webhook for this URL is already registered", "WEBHOOK_EXISTS");
    }
    if (!ins.length) {
      const msg =
        deviceId !== null
          ? `too many webhooks (max ${MAX_WEBHOOKS_PER_DEVICE} per device, ${MAX_WEBHOOKS} total)`
          : `too many webhooks (max ${MAX_WEBHOOKS} total)`;
      throw new HttpError(429, msg, "WEBHOOK_LIMIT");
    }
    return json({ id: webhookId, device_id: deviceId, url: targetUrl, events, created_at: now }, 201);
  }

  if (id && !sub && method === "DELETE") {
    const r =
      who.kind === "device"
        ? await db(env).all(`DELETE FROM webhooks WHERE id = ? AND device_id = ? RETURNING id`, id, who.id)
        : await db(env).all(`DELETE FROM webhooks WHERE id = ? RETURNING id`, id);
    if (!r.length) throw new HttpError(404, `no webhook ${id}`);
    return json({ deleted: id });
  }

  if (id && sub === "test" && method === "POST") {
    const w =
      who.kind === "device"
        ? await db(env).first<{ url: string; secret: string }>(
            `SELECT url, secret FROM webhooks WHERE id = ? AND device_id = ?`,
            id,
            who.id,
          )
        : await db(env).first<{ url: string; secret: string }>(`SELECT url, secret FROM webhooks WHERE id = ?`, id);
    if (!w) throw new HttpError(404, `no webhook ${id}`);
    const eventId = `webhook.test:${newId()}`;
    const result = await deliverToTarget(
      { url: w.url, secret: w.secret },
      "webhook.test",
      eventId,
      { address: primaryEmail(env), sent_at: new Date().toISOString() },
      { retry: false },
    );
    return json(result, result.ok ? 200 : 502);
  }

  throw new HttpError(404, `no route ${method} ${url.pathname}`);
}

// ---------------------------------------------------------------- drafts

function decodeDraft(r: Row, includeBody = true): Row {
  const previewText = r.text_preview ?? r.text_body ?? "";
  const previewHtml = r.html_preview ?? r.html_body ?? "";
  return {
    id: r.id,
    to: JSON.parse(r.to_addrs || "[]"),
    cc: JSON.parse(r.cc_addrs || "[]"),
    from: r.from_addr || null,
    subject: r.subject ?? "",
    ...(includeBody ? { text: r.text_body ?? "", ...(r.html_body ? { html: r.html_body } : {}) } : {}),
    reply_to_id: r.reply_to_id || null,
    reply_all: Boolean(r.reply_all),
    forward_id: r.forward_id || null,
    snippet: snippetOf(previewText || (previewHtml ? htmlToText(previewHtml) : "")),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function parseDraftStr(v: unknown, field: string, maxLen?: number): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new HttpError(400, `${field} must be a string`);
  if (maxLen !== undefined && v.length > maxLen) throw new HttpError(413, `${field} too large (max ${maxLen} chars)`);
  return v;
}

function parseDraftOptStr(v: unknown, field: string, maxLen?: number): string | null {
  const s = parseDraftStr(v, field, maxLen).trim();
  return s || null;
}

async function getDraft(env: Env, id: string): Promise<Row> {
  const row = await db(env).first<Row>(`SELECT * FROM drafts WHERE id = ?`, id);
  if (!row) throw new HttpError(404, `no draft ${id}`);
  return row;
}

async function notifyDraftWebhook(
  env: Env,
  ctx: ExecutionContext | undefined,
  event: "draft.created" | "draft.updated" | "draft.sent" | "draft.deleted",
  draft: Row,
  extra?: { thread_id?: string | null; message_id?: string | null },
): Promise<void> {
  const eventId = event === "draft.updated" ? `${event}:${draft.id}:${newId()}` : `${event}:${draft.id}`;
  await dispatchWebhook(env, ctx, event, eventId, {
    id: draft.id,
    to: draft.to,
    cc: draft.cc,
    subject: draft.subject,
    text: webhookText(draft.text ?? ""),
    reply_to_id: draft.reply_to_id,
    forward_id: draft.forward_id,
    ...(extra?.message_id ? { message_id: extra.message_id } : {}),
    ...(extra?.thread_id ? { thread_id: extra.thread_id } : {}),
    created_at: draft.created_at,
    updated_at: draft.updated_at,
  });
}

async function handleDrafts(
  req: Request,
  env: Env,
  who: Caller,
  id: string | undefined,
  sub: string | undefined,
  ctx?: ExecutionContext,
): Promise<Response> {
  const method = req.method;
  const url = new URL(req.url);
  const extra = url.pathname.split("/").filter(Boolean).length > 4;
  if (extra) throw new HttpError(404, `no route ${method} ${url.pathname}`);

  if (!id && method === "GET") {
    const rawLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 50;
    const rows = await db(env).all<Row>(
      `SELECT id, to_addrs, cc_addrs, from_addr, subject,
              SUBSTR(text_body, 1, 300) AS text_preview,
              SUBSTR(html_body, 1, 600) AS html_preview,
              reply_to_id, reply_all, forward_id, created_at, updated_at
       FROM drafts ORDER BY updated_at DESC, id DESC LIMIT ?`,
      limit,
    );
    return json({ drafts: rows.map((r) => decodeDraft(r, false)) });
  }

  if (!id && method === "POST") {
    requireFullScope(who, "creating drafts");
    const body = await jsonObject(req);
    const replyToId = parseDraftOptStr(body.reply_to_id, "reply_to_id", 100);
    const forwardId = parseDraftOptStr(body.forward_id, "forward_id", 100);
    if (replyToId && forwardId) throw new HttpError(400, "use either reply_to_id or forward_id, not both");
    const draftId = newId();
    const now = new Date().toISOString();
    const to = asList(body.to);
    const cc = asList(body.cc);
    if (to.length + cc.length > MAX_RECIPIENTS) {
      throw new HttpError(400, `too many recipients (${to.length + cc.length} > ${MAX_RECIPIENTS})`);
    }
    const from = parseDraftOptStr(body.from, "from", 320);
    const subject = parseDraftStr(body.subject, "subject", MAX_DRAFT_SUBJECT);
    const text = parseDraftStr(body.text, "text").slice(0, MAX_TEXT);
    const htmlStr = parseDraftStr(body.html, "html", MAX_DRAFT_HTML);
    const html = htmlStr || null;
    const replyAll = body.reply_all ? 1 : 0;
    await db(env).run(
      `INSERT INTO drafts (id, to_addrs, cc_addrs, from_addr, subject, text_body, html_body, reply_to_id, reply_all, forward_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      draftId, JSON.stringify(to), JSON.stringify(cc), from, subject, text, html, replyToId, replyAll, forwardId, now, now,
    );
    const created = decodeDraft(await getDraft(env, draftId));
    await notifyDraftWebhook(env, ctx, "draft.created", created);
    return json(created, 201);
  }

  if (id && !sub && method === "GET") {
    return json(decodeDraft(await getDraft(env, id)));
  }

  if (id && !sub && method === "PATCH") {
    requireFullScope(who, "updating drafts");
    const cur = await getDraft(env, id);
    const body = await jsonObject(req);
    const sets: string[] = [];
    const binds: unknown[] = [];
    const nextTo = body.to !== undefined ? asList(body.to) : (JSON.parse(cur.to_addrs || "[]") as string[]);
    const nextCc = body.cc !== undefined ? asList(body.cc) : (JSON.parse(cur.cc_addrs || "[]") as string[]);
    if (nextTo.length + nextCc.length > MAX_RECIPIENTS) {
      throw new HttpError(400, `too many recipients (${nextTo.length + nextCc.length} > ${MAX_RECIPIENTS})`);
    }
    if (body.to !== undefined) (sets.push("to_addrs = ?"), binds.push(JSON.stringify(nextTo)));
    if (body.cc !== undefined) (sets.push("cc_addrs = ?"), binds.push(JSON.stringify(nextCc)));
    if (body.from !== undefined) (sets.push("from_addr = ?"), binds.push(parseDraftOptStr(body.from, "from", 320)));
    if (body.subject !== undefined) (sets.push("subject = ?"), binds.push(parseDraftStr(body.subject, "subject", MAX_DRAFT_SUBJECT)));
    if (body.text !== undefined) (sets.push("text_body = ?"), binds.push(parseDraftStr(body.text, "text").slice(0, MAX_TEXT)));
    if (body.html !== undefined) (sets.push("html_body = ?"), binds.push(parseDraftStr(body.html, "html", MAX_DRAFT_HTML) || null));
    const nextReply = body.reply_to_id !== undefined ? parseDraftOptStr(body.reply_to_id, "reply_to_id", 100) : cur.reply_to_id;
    const nextFwd = body.forward_id !== undefined ? parseDraftOptStr(body.forward_id, "forward_id", 100) : cur.forward_id;
    if (nextReply && nextFwd) throw new HttpError(400, "use either reply_to_id or forward_id, not both");
    if (body.reply_to_id !== undefined) (sets.push("reply_to_id = ?"), binds.push(nextReply));
    if (body.reply_all !== undefined) (sets.push("reply_all = ?"), binds.push(body.reply_all ? 1 : 0));
    if (body.forward_id !== undefined) (sets.push("forward_id = ?"), binds.push(nextFwd));
    if (!sets.length) throw new HttpError(400, "nothing to update");
    sets.push("updated_at = ?");
    binds.push(new Date().toISOString());
    await db(env).run(`UPDATE drafts SET ${sets.join(", ")} WHERE id = ?`, ...binds, id);
    const updated = decodeDraft(await getDraft(env, id));
    await notifyDraftWebhook(env, ctx, "draft.updated", updated);
    return json(updated);
  }

  if (id && !sub && method === "DELETE") {
    requireFullScope(who, "deleting drafts");
    const r = await db(env).all<Row>(`DELETE FROM drafts WHERE id = ? RETURNING *`, id);
    if (!r.length) throw new HttpError(404, `no draft ${id}`);
    await notifyDraftWebhook(env, ctx, "draft.deleted", decodeDraft(r[0]));
    return json({ deleted: id });
  }

  if (id && sub === "send" && method === "POST") {
    requireFullScope(who, "sending drafts");
    const body = await jsonObject(req);
    // Atomically claim the draft before sending so concurrent send requests cannot double-send.
    const claimed = await db(env).all<Row>(`DELETE FROM drafts WHERE id = ? RETURNING *`, id);
    const raw = claimed[0];
    if (!raw) throw new HttpError(404, `no draft ${id}`);
    const d = decodeDraft(raw);
    let sent: Awaited<ReturnType<typeof sendMessage>>;
    try {
      sent = await sendMessage(env, {
        to: d.to.length ? d.to : undefined,
        cc: d.cc.length ? d.cc : undefined,
        from: d.from || undefined,
        subject: d.subject || undefined,
        text: d.text || undefined,
        html: d.html || undefined,
        reply_to_id: d.reply_to_id || undefined,
        reply_all: d.reply_all || undefined,
        forward_id: d.forward_id || undefined,
        ...(typeof body.include_attachments === "boolean" ? { include_attachments: body.include_attachments } : {}),
      });
    } catch (e) {
      // Restore the draft so the user doesn't lose work if validation or dispatch failed.
      await db(env).run(
        `INSERT OR IGNORE INTO drafts (id, to_addrs, cc_addrs, from_addr, subject, text_body, html_body, reply_to_id, reply_all, forward_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        raw.id, raw.to_addrs, raw.cc_addrs, raw.from_addr, raw.subject, raw.text_body, raw.html_body,
        raw.reply_to_id, raw.reply_all, raw.forward_id, raw.created_at, raw.updated_at,
      ).catch(() => {});
      throw e;
    }
    // Mail is already out; webhook notification must never restore the draft or fail the response.
    await notifyDraftWebhook(env, ctx, "draft.sent", d, { thread_id: sent.thread_id, message_id: sent.id }).catch((e) =>
      console.error("draft.sent webhook failed", e),
    );
    return json(sent);
  }

  throw new HttpError(404, `no route ${method} ${url.pathname}`);
}

/** POST /auth/login {token, name?}: exchange API_TOKEN (mints a Web UI device) or a device token for an HttpOnly session cookie. */
async function handleAuthLogin(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (!isSameOrigin(req)) return applyAuthHeaders(json({ error: "cross-origin request blocked", code: "CSRF" }, 403));
  const body = await jsonObject(req);
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!token) throw new HttpError(400, "missing token");

  const admin = env.API_TOKEN ?? "";
  if (admin && (await timingSafeEqual(token, admin))) {
    if (!tokenUsable(env)) {
      return applyAuthHeaders(
        json({ error: "the Worker's API_TOKEN is shorter than 16 characters or a placeholder; set a new one", code: "NOT_CONFIGURED" }, 503),
      );
    }
    const name = deviceName(body.name || "Web UI");
    const created = await createDevice(env, name, "admin-token", "full");
    await afterResponse(
      ctx,
      notifyNewDevice(env, { id: created.device_id, name: created.device_name, scope: "full", approvedBy: "admin-token", ip: clientKey(req) }),
    );
    const res = json({
      ok: true,
      minted: true,
      auth: { kind: "device", device_id: created.device_id, device_name: created.device_name, scope: "full", via: "cookie" },
    });
    setSessionCookies(req, res, created.token, true);
    return applyAuthHeaders(res);
  }

  const dev = await lookupDeviceByToken(env, token);
  if (dev) {
    const res = json({
      ok: true,
      minted: false,
      auth: { kind: "device", device_id: dev.id, device_name: dev.name, scope: dev.scope, via: "cookie" },
    });
    setSessionCookies(req, res, token, false);
    return applyAuthHeaders(res);
  }

  return applyAuthHeaders(json({ error: "invalid token" }, 401));
}

/** POST /auth/pair/start {email, name?}: starts web pairing only if caller knows a trusted ACCESS_EMAILS address or AGENT_EMAIL. */
async function handleAuthPairStart(req: Request, env: Env): Promise<Response> {
  if (!isSameOrigin(req)) return applyAuthHeaders(json({ error: "cross-origin request blocked", code: "CSRF" }, 403));
  const body = await jsonObject(req);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || !email.includes("@")) throw new HttpError(400, "enter your access email or the agent's email address");
  const known = ownAddress(env, email) !== null || matchesList(email, parseList(env.ACCESS_EMAILS));
  if (!known) {
    return applyAuthHeaders(json({ error: "unrecognized email — enter your access email or the agent's email address" }, 403));
  }
  return applyAuthHeaders(await pairStart(req, env, body));
}

/** POST /auth/logout {revoke?}: clear the session cookie, revoking web-minted devices (or when revoke: true) along with their webhooks. */
async function handleAuthLogout(req: Request, env: Env): Promise<Response> {
  if (!isSameOrigin(req)) return applyAuthHeaders(json({ error: "cross-origin request blocked", code: "CSRF" }, 403));
  const body = await jsonObject(req);
  const cookieToken = getCookie(req, sessionCookieName(req));
  const isWebMinted = getCookie(req, webMarkerCookieName(req)) === "1";
  const shouldRevoke = body.revoke === true || (body.revoke !== false && isWebMinted);
  let revoked = false;
  if (shouldRevoke && cookieToken.startsWith(DEVICE_PREFIX)) {
    const row = await db(env).first<{ id: string }>(`SELECT id FROM devices WHERE token_hash = ?`, await sha256Hex(cookieToken));
    if (row) {
      await db(env).batch([`DELETE FROM webhooks WHERE device_id = ?`, row.id], [`DELETE FROM devices WHERE id = ?`, row.id]);
      revoked = true;
    }
  }
  const res = json({ ok: true, revoked });
  clearSessionCookies(req, res);
  return applyAuthHeaders(res);
}

// ---------------------------------------------------------------- public routes

/** Unauthenticated: setup page, hosted UI, auth/pairing endpoints, installer, CLI, and skill. */
async function handlePublic(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (
    req.method === "POST" &&
    (path === "/pair/start" ||
      path === "/pair/poll" ||
      path === "/auth/login" ||
      path === "/auth/logout" ||
      path === "/auth/pair/start" ||
      path === "/auth/pair/poll")
  ) {
    if (path.startsWith("/auth/") && !hostedUiEnabled(env)) return json({ error: "not found" }, 404);
    try {
      if (path === "/pair/start") return await pairStart(req, env);
      if (path === "/pair/poll") return await pairPoll(req, env, ctx, false);
      if (path === "/auth/pair/start") return await handleAuthPairStart(req, env);
      if (path === "/auth/pair/poll") {
        if (!isSameOrigin(req)) return applyAuthHeaders(json({ error: "cross-origin request blocked", code: "CSRF" }, 403));
        return applyAuthHeaders(await pairPoll(req, env, ctx, true));
      }
      if (path === "/auth/login") return await handleAuthLogin(req, env, ctx);
      return await handleAuthLogout(req, env);
    } catch (e: any) {
      if (e instanceof HttpError) return applyAuthHeaders(json({ error: e.message, code: e.code }, e.status));
      if (e instanceof SyntaxError) return applyAuthHeaders(json({ error: `bad JSON body: ${e.message}` }, 400));
      console.error(e);
      const msg = path.startsWith("/auth/") ? "internal error" : String(e?.message ?? e);
      return applyAuthHeaders(json({ error: msg }, 500));
    }
  }
  if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "not found" }, 404);
  const v = await bundleVersions();
  const text = (body: string, type: string, extra: Record<string, string> = {}) =>
    new Response(body, { headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", ...extra } });

  switch (path) {
    case "/install":
      return text(installScript(url.origin), "text/x-shellscript");
    case "/cli":
      return text(CLI, "text/javascript", { "x-clanker-mail-cli": v.cli });
    case "/skill":
      return text(SKILL, "text/markdown", { "x-clanker-mail-skill": v.skill });
    case "/health":
      return text("ok\n", "text/plain");
    case "/og.png":
      return new Response(req.method === "HEAD" ? null : OG_PNG, {
        headers: {
          "content-type": "image/png",
          "content-length": String(OG_PNG.byteLength),
          "cache-control": "public, max-age=86400",
          "x-content-type-options": "nosniff",
        },
      });
    case "/auth/info": {
      if (!hostedUiEnabled(env)) return json({ error: "not found" }, 404);
      return applyAuthHeaders(
        json({
          pairing: pairingAvailable(env),
          token_login: true,
          access_sso: !!accessConfig(env),
          hosted_ui: true,
        }),
      );
    }
    case "/ui": {
      if (!hostedUiEnabled(env)) return json({ error: "not found" }, 404);
      const scriptHash = await uiScriptCspHash();
      const csp = `default-src 'self'; script-src '${scriptHash}'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
      return text(UI_HTML, "text/html", {
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "content-security-policy": csp,
      });
    }
    case "/": {
      // Settings checks only: nothing about mail, and no database reads for unauthenticated visitors.
      const secrets = `<a href="${DASHBOARD.workers}" target="_blank" rel="noopener">Workers &amp; Pages ↗</a> → this Worker → <b>Settings → Variables and Secrets</b>`;
      const page = setupPage(url.origin, [
        {
          label: "Access emails (login)",
          ok: pairingAvailable(env) || tokenUsable(env),
          fix: `<code>clanker-mail login</code> pairs a machine when you email the agent's <code>AGENT_EMAIL</code> a code from one of your <code>ACCESS_EMAILS</code>, so set both (<code>ACCESS_EMAILS</code> to your own address, or several people's addresses comma-separated to give each of them access). Or set an <code>API_TOKEN</code> secret (16+ random characters, e.g. <code>openssl rand -hex 32</code>) and use <code>clanker-mail login --token</code>. Secrets: ${secrets}.`,
        },
        {
          label: "Agent email",
          ok: validPrimaryEmail(env) && !/@(agent\.)?example\.com$/i.test(primaryEmail(env)),
          fix: `Set the <code>AGENT_EMAIL</code> secret, for example <code>claude@agent.yourdomain.com</code>: ${secrets}.`,
        },
      ], { hostedUi: hostedUiEnabled(env) });
      return text(page, "text/html");
    }
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const normPath = url.pathname.replace(/\/+$/, "") || "/";
    const isMcp = normPath === "/mcp";
    if (!url.pathname.startsWith("/api/") && !isMcp) return handlePublic(req, env, ctx);

    const who = await authenticate(req, env);
    if (who instanceof Response) {
      if (isMcp && who.status === 401) who.headers.set("www-authenticate", "Bearer");
      return who;
    }

    const runApi = async (r: Request): Promise<Response> => {
      try {
        return await handleApi(r, env, who, ctx);
      } catch (e: any) {
        if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
        if (e instanceof SyntaxError) return json({ error: `bad JSON body: ${e.message}` }, 400);
        console.error(e);
        return json({ error: String(e?.message ?? e) }, 500);
      }
    };

    let res: Response;
    if (isMcp) {
      const internalApi: InternalApi = (method, path, body) =>
        runApi(
          new Request(`https://mcp.internal${path}`, {
            method,
            headers: body !== undefined ? { "content-type": "application/json" } : undefined,
            body: body !== undefined ? JSON.stringify(body) : undefined,
          }),
        );
      res = await handleMcp(req, internalApi);
    } else {
      res = await runApi(req);
    }
    // Lets the CLI notice that the Worker carries a different CLI or skill, and update itself
    // (on errors too, so a command the old CLI gets wrong still triggers the update).
    const v = await bundleVersions();
    res.headers.set("x-clanker-mail-cli", v.cli);
    res.headers.set("x-clanker-mail-skill", v.skill);
    res.headers.set("x-content-type-options", "nosniff");
    res.headers.set("cache-control", "no-store");
    return res;
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx?: ExecutionContext): Promise<void> {
    // Throwing here makes Email Routing return a 4xx so the sender retries.
    await handleInbound(message, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      purgeTrash(env).then(
        (n) => n && console.log(`purged ${n} trashed message(s)`),
        (e) => console.error("trash purge failed", e),
      ),
    );
    ctx.waitUntil(purgePairings(env).catch((e) => console.error("pairing cleanup failed", e)));
    ctx.waitUntil(purgeSetupChecks(env).catch((e) => console.error("setup check cleanup failed", e)));
  },
} satisfies ExportedHandler<Env>;
