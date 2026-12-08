// Shared by the Worker's modules: settings, HTTP helpers, and which addresses the agent owns.

import type { Address } from "postal-mime";
import { Db, MAX_WAIT_MS, type Mailbox } from "./mailbox";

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
  /** Optional: days a device may go unused before its login expires and is revoked (default 90; "off" to disable). */
  DEVICE_IDLE_DAYS?: string;
  /** Optional: set to "false"/"off"/"none" to disable the hosted /ui route (enabled by default). */
  HOSTED_UI?: string;
  /** Optional Cloudflare Access team domain (e.g. myteam.cloudflareaccess.com) for JWT SSO. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Optional Cloudflare Access Application Audience (AUD) tag for JWT SSO. */
  ACCESS_AUD?: string;
}

export const db = (env: Env) => Db.of(env.MAILBOX);

export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function newId(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

export function flatten(addrs: Address[] | Address | undefined): { address: string; name: string }[] {
  if (!addrs) return [];
  const list = Array.isArray(addrs) ? addrs : [addrs];
  return list.flatMap((a) => (a.group ? a.group : [a])).filter((a) => a.address) as {
    address: string;
    name: string;
  }[];
}

/** A setting's value, with "none" and "-" meaning empty (the Deploy button's prompts may not accept ""). */
export function setting(s: string | undefined): string {
  const v = (s ?? "").trim();
  return /^(none|-)$/i.test(v) ? "" : v;
}

export function parseList(s: string | undefined): string[] {
  return setting(s).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/**
 * ALLOWED_RECIPIENTS: null = anyone (empty, "-", "anyone" or "*"), [] = nobody ("none": sending
 * disabled), else the list. "none" can't mean "no restriction" here, unlike for the other settings.
 */
export function allowedRecipients(env: Env): string[] | null {
  const v = (env.ALLOWED_RECIPIENTS ?? "").trim();
  if (!v || /^(anyone|\*|-)$/i.test(v)) return null;
  if (/^none$/i.test(v)) return [];
  return parseList(v);
}

/** Entries are full addresses or "@domain". */
export function matchesList(addr: string, list: string[]): boolean {
  const a = addr.toLowerCase();
  return list.some((e) => (e.startsWith("@") ? a.endsWith(e) : a === e));
}

export type Row = Record<string, any>;

const ATEXT = "[a-z0-9!#$%&'*/=?^_`{|}~+-]";
const LOCAL_RE = new RegExp(`^${ATEXT}+(\\.${ATEXT}+)*$`); // dot-atom local part (RFC 5322)
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function normDomain(d: string): string | null {
  const s = d.trim().toLowerCase().replace(/\.+$/, "");
  return s && s.length <= 253 && DOMAIN_RE.test(s) ? s : null;
}

export function normPlainAddr(addr: string): [string, string] | null {
  const parts = addr.trim().toLowerCase().split("@");
  if (parts.length !== 2) return null;
  const [local, rawDomain] = parts;
  const domain = normDomain(rawDomain);
  if (!local || local.length > 64 || !LOCAL_RE.test(local) || !domain) return null;
  return [local, domain];
}

/** Primary agent email address (first entry of AGENT_EMAIL), preserving case for display. */
export function primaryEmail(env: Env): string {
  return setting(env.AGENT_EMAIL).split(",").map((s) => s.trim()).find(Boolean) ?? "";
}

/** True when the primary AGENT_EMAIL entry is a valid plain user@domain address. */
export function validPrimaryEmail(env: Env): boolean {
  return normPlainAddr(primaryEmail(env)) !== null;
}

/** Valid, normalized, deduplicated sender entries from AGENT_EMAIL (empty if primary is invalid). */
export function agentEntries(env: Env): string[] {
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
export function ownAddress(env: Env, addr: unknown): string | null {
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
export function isOwnAddress(env: Env, addr: unknown): boolean {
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


/** Display name for outbound mail: FROM_NAME if set, else capitalized local-part of primary AGENT_EMAIL. */
export function fromName(env: Env): string {
  const name = setting(env.FROM_NAME);
  if (name) return name;
  const local = primaryEmail(env).split("@")[0]?.split("+")[0] ?? "";
  return local ? local[0].toUpperCase() + local.slice(1) : "Agent";
}

/** A wait_ms value: 0 when absent, else whole milliseconds, capped at MAX_WAIT_MS. */
export function waitParam(v: unknown): number {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `bad wait_ms '${v}' (milliseconds, at most ${MAX_WAIT_MS})`);
  return Math.min(Math.floor(n), MAX_WAIT_MS);
}

/** Run p after the response when the runtime allows it (ctx), else before returning. */
export async function afterResponse(ctx: ExecutionContext | undefined, p: Promise<unknown>): Promise<void> {
  if (ctx) ctx.waitUntil(p);
  else await p;
}

/** A JSON object body ({} when empty); anything else is a 400. */
export async function jsonObject(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  const v: unknown = text.trim() ? JSON.parse(text) : {};
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "body must be a JSON object");
  return v as Record<string, unknown>;
}

/** Groups IPv6 clients by /64, since one host usually controls the whole block. */
export function clientKey(req: Request): string {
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
