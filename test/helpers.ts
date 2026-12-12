import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import worker, { type Env } from "../src/index";
import { Db } from "../src/mailbox";

export const TOKEN = "testtoken-0123456789";
export const SELF_ADDR = "claude@agent.example.com";

export interface FakeMail {
  sent: any[];
  env: Env;
}

/** Env with a recording fake EMAIL binding (optionally failing) and var overrides. */
export function makeEnv(over: Partial<Env> = {}, opts: { fail?: boolean } = {}): FakeMail {
  const sent: any[] = [];
  const EMAIL = {
    async send(m: any) {
      if (opts.fail) {
        const e: any = new Error("simulated send failure");
        e.code = "E_TEST_FAIL";
        throw e;
      }
      sent.push(m);
      return { messageId: `<${crypto.randomUUID()}@cf.example>` };
    },
  };
  return { sent, env: { ...(env as unknown as Env), EMAIL: EMAIL as unknown as SendEmail, ...over } };
}

export async function api(e: Env, method: string, path: string, body?: unknown, token: string | null = TOKEN) {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new Request(`https://worker.example${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return worker.fetch(req, e);
}

export async function apiJson(e: Env, method: string, path: string, body?: unknown): Promise<any> {
  const res = await api(e, method, path, body);
  const data: any = await res.json();
  data.__status = res.status;
  return data;
}

export async function deliver(e: Env, raw: string, envelope = { from: "sender@example.net", to: SELF_ADDR }) {
  const bytes = new TextEncoder().encode(raw);
  const msg = {
    from: envelope.from,
    to: envelope.to,
    raw: new Response(bytes).body!,
    rawSize: bytes.byteLength,
    headers: new Headers(),
    canBeForwarded: true,
    forward: async () => ({ messageId: "fwd" }),
    reply: async () => ({ messageId: "reply" }),
    setReject() {},
  } as unknown as ForwardableEmailMessage;
  await worker.email!(msg, e);
}

export async function runScheduled(e: Env) {
  const ctx = createExecutionContext();
  await worker.scheduled!({ scheduledTime: Date.now(), cron: "17 * * * *", noRetry() {} } as ScheduledController, e, ctx);
  await waitOnExecutionContext(ctx);
}

interface EmlOpts {
  from?: string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  authHeaders?: string[];
  headers?: string[];
  text?: string;
  html?: string;
  attachments?: { filename: string; type: string; content: string; contentId?: string }[];
}

const CF_PASS = "mx.cloudflare.net; dkim=pass header.d=example.org; spf=pass smtp.mailfrom=example.org; dmarc=pass header.from=example.org";

/** Build a small synthetic RFC 5322 message. */
export function eml(o: EmlOpts = {}): string {
  const lines = [
    ...(o.authHeaders ?? [CF_PASS]).map((h) => `Authentication-Results: ${h}`),
    `From: ${o.from ?? "Sender <sender@example.net>"}`,
    `To: ${SELF_ADDR}`,
    `Subject: ${o.subject ?? "Hello"}`,
    `Message-ID: <${o.messageId ?? crypto.randomUUID() + "@example.net"}>`,
    ...(o.inReplyTo ? [`In-Reply-To: <${o.inReplyTo}>`, `References: <${o.inReplyTo}>`] : []),
    "Date: Thu, 03 Dec 2026 10:00:00 +0000",
    "MIME-Version: 1.0",
    ...(o.headers ?? []),
  ];
  const text = o.text ?? "Hi there";
  const parts: string[] = [];
  const textPart = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(text)}`;
  const body = o.html
    ? `Content-Type: multipart/alternative; boundary="alt"\r\n\r\n--alt\r\n${textPart}\r\n--alt\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(o.html)}\r\n--alt--`
    : textPart;
  if (!o.attachments?.length) return [...lines, body].join("\r\n");
  parts.push(body);
  for (const a of o.attachments) {
    const cid = a.contentId ? `Content-ID: <${a.contentId}>\r\n` : "";
    parts.push(
      `Content-Type: ${a.type}; name="${a.filename}"\r\nContent-Disposition: ${a.contentId ? "inline" : "attachment"}; filename="${a.filename}"\r\n${cid}Content-Transfer-Encoding: base64\r\n\r\n${b64(a.content)}`,
    );
  }
  return [
    ...lines,
    `Content-Type: multipart/mixed; boundary="mix"`,
    "",
    ...parts.map((p) => `--mix\r\n${p}`),
    "--mix--",
    "",
  ].join("\r\n");
}

export function b64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Direct access to the mailbox database, for setup and assertions. */
export const db = (e: Env) => Db.of(e.MAILBOX);

export async function clearDb(e: Env) {
  await db(e).batch(["DELETE FROM send_keys"], ["DELETE FROM messages"], ["DELETE FROM drafts"], ["DELETE FROM webhooks"]);
}

/** Insert a bare row directly, for list/cursor tests. */
export async function insertRow(e: Env, r: { id: string; created_at: string; direction?: string; from_addr?: string; subject?: string }) {
  await db(e).run(
    `INSERT INTO messages (id, direction, thread_id, from_addr, subject, date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ...[r.id, r.direction ?? "in", r.id, r.from_addr ?? "x@example.net", r.subject ?? r.id, r.created_at, r.created_at],
  );
}

export const row = (e: Env, id: string) => db(e).first<any>("SELECT * FROM messages WHERE id = ?", id);
export const latest = (e: Env, direction = "in") =>
  db(e).first<any>("SELECT * FROM messages WHERE direction = ? ORDER BY created_at DESC, id DESC LIMIT 1", direction);
