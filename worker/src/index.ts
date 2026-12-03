import PostalMime, { type Address, type Email } from "postal-mime";

export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  EMAIL: SendEmail;
  API_TOKEN: string;
  FROM_ADDRESS: string;
  FROM_NAME: string;
  TRUSTED_SENDERS: string;
  ALLOWED_RECIPIENTS: string;
  DAILY_SEND_LIMIT: string;
  FORWARD_TO: string;
}

const MAX_TEXT = 200_000;
const LIST_COLUMNS = `id, direction, thread_id, from_addr, from_name, to_addrs, cc_addrs, subject, snippet,
  date, created_at, is_read, archived, trusted, attachments`;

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

function parseList(s: string | undefined): string[] {
  return (s ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/** Entries are full addresses or "@domain". */
function matchesList(addr: string, list: string[]): boolean {
  const a = addr.toLowerCase();
  return list.some((e) => (e.startsWith("@") ? a.endsWith(e) : a === e));
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function snippetOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

/**
 * Per Cloudflare docs: only the FIRST Authentication-Results header, and only if its
 * authserv-id is mx.cloudflare.net, can be trusted. Anything else may be sender-forged.
 */
function authResults(parsed: Email): { spf: string; dkim: string; dmarc: string } {
  const none = { spf: "none", dkim: "none", dmarc: "none" };
  const first = parsed.headers.find((h) => h.key === "authentication-results");
  if (!first || !/^\s*mx\.cloudflare\.net\b/i.test(first.value)) return none;
  const get = (k: string) => first.value.match(new RegExp(`\\b${k}=(\\w+)`, "i"))?.[1]?.toLowerCase() ?? "none";
  return { spf: get("spf"), dkim: get("dkim"), dmarc: get("dmarc") };
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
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
    const row = await env.DB.prepare(
      `SELECT thread_id FROM messages WHERE message_id IN (${ph}) ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(...candidates)
      .first<{ thread_id: string }>();
    if (row) return row.thread_id;
  }
  // Fallback: a "Re:" from someone we emailed with the same base subject.
  if (/^\s*re\s*:/i.test(subject)) {
    const row = await env.DB.prepare(
      `SELECT thread_id, subject FROM messages
       WHERE direction = 'out' AND to_addrs LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 20`,
    )
      .bind(`%"${likeEscape(fromAddr.toLowerCase())}"%`)
      .all<{ thread_id: string; subject: string }>();
    const base = stripRe(subject).toLowerCase();
    const hit = row.results.find((r) => stripRe(r.subject).toLowerCase() === base);
    if (hit) return hit.thread_id;
  }
  return null;
}

// ---------------------------------------------------------------- inbound

async function handleInbound(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const parsed = await PostalMime.parse(raw);

  const messageId = normMsgId(parsed.messageId);
  const envelopeTo = message.to.toLowerCase();

  if (messageId) {
    const dup = await env.DB.prepare(
      `SELECT id FROM messages WHERE direction = 'in' AND message_id = ? AND envelope_to = ?`,
    )
      .bind(messageId, envelopeTo)
      .first();
    if (dup) return; // redelivery
  }

  const id = newId();
  const from = flatten(parsed.from)[0] ?? { address: message.from, name: "" };
  const fromAddr = from.address.toLowerCase();
  const auth = authResults(parsed);
  const trusted = auth.dmarc === "pass" && matchesList(fromAddr, parseList(env.TRUSTED_SENDERS));

  const inReplyTo = normMsgId(parsed.inReplyTo);
  const refs = parseRefs(parsed.references);
  const subject = parsed.subject ?? "";
  const threadId =
    (await findThread(env, [...new Set([inReplyTo, ...refs].filter(Boolean) as string[])], fromAddr, subject)) ?? id;

  let text = parsed.text ?? "";
  if (!text.trim() && parsed.html) text = htmlToText(parsed.html);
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
    return { filename: a.filename ?? `attachment-${i}`, mime: a.mimeType, size: content.byteLength };
  });
  await Promise.all(puts);

  const now = new Date().toISOString();
  const date = parsed.date && !isNaN(Date.parse(parsed.date)) ? new Date(parsed.date).toISOString() : now;

  await env.DB.prepare(
    `INSERT OR IGNORE INTO messages (id, direction, message_id, in_reply_to, refs, thread_id, from_addr, from_name,
      to_addrs, cc_addrs, reply_to, subject, text_body, has_html, snippet, date, created_at, trusted, auth,
      envelope_to, attachments, size)
     VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      messageId,
      inReplyTo,
      refs.join(" ") || null,
      threadId,
      fromAddr,
      from.name || null,
      JSON.stringify(flatten(parsed.to).map((a) => a.address.toLowerCase())),
      JSON.stringify(flatten(parsed.cc).map((a) => a.address.toLowerCase())),
      flatten(parsed.replyTo)[0]?.address.toLowerCase() ?? null,
      subject,
      text,
      parsed.html ? 1 : 0,
      snippetOf(text),
      date,
      now,
      trusted ? 1 : 0,
      JSON.stringify(auth),
      envelopeTo,
      JSON.stringify(attachments),
      message.rawSize,
    )
    .run();

  if (env.FORWARD_TO) {
    try {
      await message.forward(env.FORWARD_TO);
    } catch (e) {
      console.error("forward failed", e);
    }
  }
}

// ---------------------------------------------------------------- outbound

interface SendBody {
  to?: string | string[];
  cc?: string | string[];
  subject?: string;
  text?: string;
  html?: string;
  reply_to_id?: string; // our message id to reply to
  reply_all?: boolean;
}

type Row = Record<string, any>;

async function getMessage(env: Env, id: string): Promise<Row> {
  const row = await env.DB.prepare(`SELECT * FROM messages WHERE id = ?`).bind(id).first<Row>();
  if (!row) throw new HttpError(404, `no message ${id}`);
  return row;
}

function asList(v: string | string[] | undefined): string[] {
  if (!v) return [];
  return (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/** Lowercase and drop a +tag, so claude+x@d and Claude@d compare equal. */
function normAddr(a: string): string {
  const s = a.trim().toLowerCase();
  const at = s.lastIndexOf("@");
  if (at < 0) return s;
  return s.slice(0, at).split("+")[0] + s.slice(at);
}

function sendLimit(env: Env): number {
  const raw = (env.DAILY_SEND_LIMIT ?? "").trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 50;
}

const MAX_RECIPIENTS = 50; // Cloudflare Email Sending per-message limit

async function handleSend(env: Env, body: SendBody): Promise<Response> {
  let to = asList(body.to);
  let cc = asList(body.cc);
  let subject = body.subject ?? "";
  let threadId: string | null = null;
  const headers: Record<string, string> = {};
  const self = env.FROM_ADDRESS.toLowerCase();

  if (body.reply_to_id) {
    const orig = await getMessage(env, body.reply_to_id);
    threadId = orig.thread_id;
    if (!to.length) {
      to =
        orig.direction === "in"
          ? [orig.reply_to || orig.from_addr]
          : JSON.parse(orig.to_addrs);
    }
    if (body.reply_all && !cc.length) {
      // Never cc ourselves, including the alias the original was delivered to.
      const mine = new Set([normAddr(self), ...(orig.envelope_to ? [normAddr(orig.envelope_to)] : [])]);
      const others = [...JSON.parse(orig.to_addrs), ...JSON.parse(orig.cc_addrs)] as string[];
      // normAddr (drops +tags) only for spotting our own aliases; others dedupe on exact address.
      const seen = new Set(to.map((a) => a.toLowerCase()));
      cc = others.filter((a) => {
        const lower = a.toLowerCase();
        if (mine.has(normAddr(a)) || seen.has(lower)) return false;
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
  if (!body.text && !body.html) throw new HttpError(400, "missing 'text' or 'html'");
  const recipients = to.length + cc.length;
  if (recipients > MAX_RECIPIENTS) throw new HttpError(400, `too many recipients (${recipients} > ${MAX_RECIPIENTS})`);

  const allowed = parseList(env.ALLOWED_RECIPIENTS);
  if (allowed.length) {
    const blocked = [...to, ...cc].filter((a) => !matchesList(a, allowed));
    if (blocked.length) throw new HttpError(403, `recipients not allowed: ${blocked.join(", ")}`, "RECIPIENT_NOT_ALLOWED");
  }

  // Reserve the row before sending: quota check and insert are one statement, so concurrent
  // sends can't all pass the check. The quota counts recipients, not messages.
  const id = newId();
  const now = new Date().toISOString();
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const limit = sendLimit(env);
  const text = body.text ?? htmlToText(body.html ?? "");
  const reserved = await env.DB.prepare(
    `INSERT INTO messages (id, direction, in_reply_to, refs, thread_id, from_addr, from_name, to_addrs, cc_addrs,
      subject, text_body, has_html, snippet, date, created_at, is_read, trusted, recipient_count)
     SELECT ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?
     WHERE (SELECT COALESCE(SUM(recipient_count), 0) FROM messages WHERE direction = 'out' AND created_at > ?) + ? <= ?`,
  )
    .bind(
      id,
      normMsgId(headers["In-Reply-To"]),
      parseRefs(headers["References"]).join(" ") || null,
      threadId ?? id,
      self,
      env.FROM_NAME || null,
      JSON.stringify(to),
      JSON.stringify(cc),
      subject,
      text,
      body.html ? 1 : 0,
      snippetOf(text),
      now,
      now,
      recipients,
      since,
      recipients,
      limit,
    )
    .run();
  if (!reserved.meta.changes) {
    throw new HttpError(429, `daily send limit (${limit} recipients / 24h) would be exceeded`, "DAILY_LIMIT");
  }

  let result: EmailSendResult;
  try {
    result = await env.EMAIL.send({
      from: { email: env.FROM_ADDRESS, name: env.FROM_NAME || "Claude" },
      to,
      ...(cc.length ? { cc } : {}),
      subject,
      ...(body.text ? { text: body.text } : {}),
      ...(body.html ? { html: body.html } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    });
  } catch (e: any) {
    await env.DB.prepare(`DELETE FROM messages WHERE id = ?`)
      .bind(id)
      .run()
      .catch((err) => console.error(`failed to release reserved row ${id} after send error`, err));
    throw new HttpError(502, `send failed: ${e?.message ?? e}`, e?.code);
  }

  // The mail is out. From here on, never report failure — a retry would send it twice.
  const messageId = normMsgId(result.messageId);
  let warning: string | undefined;
  try {
    await env.DB.prepare(`UPDATE messages SET message_id = ? WHERE id = ?`).bind(messageId, id).run();
    if (body.html) await env.BUCKET.put(`html/${id}.html`, body.html);
  } catch (e: any) {
    console.error("post-send bookkeeping failed", e);
    warning = `sent, but storing it failed: ${e?.message ?? e}`;
  }

  return json({ id, thread_id: threadId ?? id, message_id: messageId, to, cc, subject, ...(warning ? { warning } : {}) });
}

// ---------------------------------------------------------------- API

function decodeRow(r: Row): Row {
  for (const k of ["to_addrs", "cc_addrs", "attachments", "auth"]) {
    if (typeof r[k] === "string") r[k] = JSON.parse(r[k]);
  }
  for (const k of ["is_read", "archived", "trusted", "has_html"]) if (k in r) r[k] = !!r[k];
  return r;
}

async function handleApi(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const parts = path.split("/").filter(Boolean); // ["api", ...]
  const method = req.method;

  if (path === "/api/status" && method === "GET") {
    const since = new Date(Date.now() - 86_400_000).toISOString();
    const s = await env.DB.prepare(
      `SELECT
        SUM(direction = 'in' AND is_read = 0 AND archived = 0) AS unread,
        SUM(direction = 'in' AND is_read = 0 AND archived = 0 AND trusted = 1) AS unread_trusted,
        SUM(direction = 'in') AS received,
        SUM(direction = 'out') AS sent,
        SUM(CASE WHEN direction = 'out' AND created_at > ? THEN recipient_count ELSE 0 END) AS recipients_24h
       FROM messages`,
    )
      .bind(since)
      .first<Row>();
    return json({
      address: env.FROM_ADDRESS,
      unread: s?.unread ?? 0,
      unread_trusted: s?.unread_trusted ?? 0,
      received: s?.received ?? 0,
      sent: s?.sent ?? 0,
      recipients_24h: s?.recipients_24h ?? 0,
      daily_send_limit: sendLimit(env),
      trusted_senders: parseList(env.TRUSTED_SENDERS),
      allowed_recipients: parseList(env.ALLOWED_RECIPIENTS),
    });
  }

  if (path === "/api/messages" && method === "GET") {
    const where: string[] = [];
    const binds: unknown[] = [];
    const folder = url.searchParams.get("folder") ?? "inbox";
    if (folder === "inbox") where.push(`direction = 'in' AND archived = 0`);
    else if (folder === "sent") where.push(`direction = 'out'`);
    else if (folder === "archived") where.push(`archived = 1`);
    else if (folder !== "all") throw new HttpError(400, `unknown folder ${folder}`);
    if (url.searchParams.get("unread") === "1") where.push(`is_read = 0`);
    if (url.searchParams.get("trusted") === "1") where.push(`trusted = 1`);
    const q = url.searchParams.get("q");
    if (q) {
      const like = `%${likeEscape(q)}%`;
      where.push(`(subject LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\' OR from_name LIKE ? ESCAPE '\\'
        OR text_body LIKE ? ESCAPE '\\' OR to_addrs LIKE ? ESCAPE '\\')`);
      binds.push(like, like, like, like, like);
    }
    const before = url.searchParams.get("before");
    if (before) {
      where.push(`created_at < ?`);
      binds.push(before);
    }
    const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") ?? "20", 10) || 20, 1), 200);
    const sql = `SELECT ${LIST_COLUMNS} FROM messages ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY created_at DESC LIMIT ?`;
    const rows = await env.DB.prepare(sql).bind(...binds, limit).all<Row>();
    return json({ messages: rows.results.map(decodeRow) });
  }

  if (path === "/api/send" && method === "POST") {
    return handleSend(env, (await req.json()) as SendBody);
  }

  if (parts[1] === "threads" && parts.length === 3 && method === "GET") {
    const rows = await env.DB.prepare(`SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC`)
      .bind(parts[2])
      .all<Row>();
    if (!rows.results.length) throw new HttpError(404, `no thread ${parts[2]}`);
    return json({ thread_id: parts[2], messages: rows.results.map(decodeRow) });
  }

  if (parts[1] === "messages" && parts[2]) {
    const id = parts[2];
    const sub = parts[3];

    if (!sub && method === "GET") {
      const row = await getMessage(env, id);
      if (!row.is_read && url.searchParams.get("peek") !== "1") {
        await env.DB.prepare(`UPDATE messages SET is_read = 1 WHERE id = ?`).bind(id).run();
        row.is_read = 1;
      }
      return json(decodeRow(row));
    }

    if (!sub && method === "PATCH") {
      await getMessage(env, id);
      const body = (await req.json()) as { is_read?: boolean; archived?: boolean };
      const sets: string[] = [];
      const binds: unknown[] = [];
      if (typeof body.is_read === "boolean") (sets.push("is_read = ?"), binds.push(body.is_read ? 1 : 0));
      if (typeof body.archived === "boolean") (sets.push("archived = ?"), binds.push(body.archived ? 1 : 0));
      if (!sets.length) throw new HttpError(400, "nothing to update (is_read, archived)");
      await env.DB.prepare(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, id).run();
      return json(decodeRow(await getMessage(env, id)));
    }

    if (sub === "raw" && method === "GET") {
      const obj = await env.BUCKET.get(`raw/${id}.eml`);
      if (!obj) throw new HttpError(404, "no raw message stored (outbound messages have none)");
      return new Response(obj.body, { headers: { "content-type": "message/rfc822" } });
    }

    if (sub === "html" && method === "GET") {
      const obj = await env.BUCKET.get(`html/${id}.html`);
      if (!obj) throw new HttpError(404, "no html part");
      return new Response(obj.body, { headers: { "content-type": "text/plain; charset=utf-8" } });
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
        },
      });
    }
  }

  throw new HttpError(404, `no route ${method} ${path}`);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/") return new Response("ok\n");
    if (!url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);

    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!env.API_TOKEN || !timingSafeEqual(token, env.API_TOKEN)) return json({ error: "unauthorized" }, 401);

    try {
      return await handleApi(req, env);
    } catch (e: any) {
      if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
      console.error(e);
      return json({ error: String(e?.message ?? e) }, 500);
    }
  },

  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    // Throwing here makes Email Routing return a 4xx so the sender retries.
    await handleInbound(message, env);
  },
} satisfies ExportedHandler<Env>;
