/**
 * Outbound webhook delivery for clanker-mail.
 *
 * Sends JSON event notifications with Standard Webhooks headers:
 * - `webhook-id` and `Idempotency-Key` (for receiver deduplication across retries)
 * - `webhook-timestamp` (unix seconds)
 * - `webhook-signature` (`v1,<base64(HMAC-SHA256(key, "${id}.${ts}.${rawBody}"))>` where `key = base64decode(secret.slice(6))`)
 * - `X-Clanker-Mail-Event` (event type header)
 * - `X-Clanker-Mail-Signature` (`sha256=<hex>` over raw body, fallback for non-`whsec_` env secrets)
 */

export const MAX_WEBHOOK_TEXT = 50_000;
const WEBHOOK_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 250;

export const DEFAULT_WEBHOOK_EVENTS = ["email.received", "draft.created", "draft.updated"] as const;
export const ALLOWED_WEBHOOK_EVENTS = new Set<string>([
  "email.received",
  "draft.created",
  "draft.updated",
  "draft.sent",
  "draft.deleted",
]);

export interface WebhookEnv {
  WEBHOOK_URL?: string;
  WEBHOOK_SECRET?: string;
}

export interface WebhookTarget {
  url: string;
  secret: string | null;
}

export interface WebhookResult {
  ok: boolean;
  status?: number;
  event_id: string;
  error?: string;
}

function setting(s: string | undefined): string {
  const v = (s ?? "").trim();
  return /^(none|-)$/i.test(v) ? "" : v;
}

const MAX_WEBHOOK_SECRET_LEN = 256;
const MIN_STD_SECRET_BYTES = 16;
const MAX_STD_SECRET_BYTES = 64;

function isBlockedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 168) return true; // private
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  return false;
}

function isBlockedHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }

  // WHATWG URL normalizes decimal/hex/octal IPv4 literals to dotted-quad.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    return isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4]));
  }

  // IPv6 literals: block loopback, unspecified, private/ULA, link-local, multicast, and IPv4-mapped/transitional ranges.
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    if (host.startsWith("::ffff:") || host.startsWith("0:0:0:0:0:ffff:")) return true;
    const first = host.split(":")[0];
    const head = first ? parseInt(first, 16) : 0;
    if (!Number.isFinite(head)) return true;
    if (head === 0) return true; // unspecified / loopback / IPv4-compatible / IPv4-mapped
    if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((head & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((head & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    const second = host.split(":")[1];
    if (head === 0x2001 && (second === "0" || second === "")) return true; // 2001:0000::/32 Teredo
    if (head === 0x2002 || head === 0x0100 || head === 0x0064) return true; // 6to4, discard, NAT64
  }

  return false;
}

/** Validate an HTTPS webhook URL (blocking private/loopback/metadata hosts), returning its normalized string or null if invalid. */
export function parseWebhookUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 2048) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    if (isBlockedHost(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Validated HTTPS webhook URL from env, or null when unconfigured or invalid. */
export function webhookUrl(env: WebhookEnv): string | null {
  return parseWebhookUrl(setting(env.WEBHOOK_URL));
}

/** Configured webhook signing secret from env, or null when unset. */
export function webhookSecret(env: WebhookEnv): string | null {
  return setting(env.WEBHOOK_SECRET) || null;
}

/** Decode a Standard Webhooks secret (`whsec_` + base64, 16-64 decoded bytes), returning null if invalid. */
export function decodeStandardSecret(secret: string): Uint8Array | null {
  if (!secret.startsWith("whsec_") || secret.length > MAX_WEBHOOK_SECRET_LEN) return null;
  const b64 = secret.slice("whsec_".length);
  if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  try {
    const bin = atob(b64);
    if (bin.length < MIN_STD_SECRET_BYTES || bin.length > MAX_STD_SECRET_BYTES) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function hmacSha256(keyBytes: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, message);
  return new Uint8Array(sig);
}

/**
 * Compute signature headers for a webhook delivery.
 * Emits Standard Webhooks `webhook-signature` when `secret` uses `whsec_<base64>`,
 * or falls back to `x-clanker-mail-signature` for non-`whsec_` env secrets.
 */
export async function signWebhookHeaders(
  secret: string | null,
  webhookId: string,
  timestampSec: string,
  rawBody: string,
): Promise<Record<string, string>> {
  if (!secret) return {};
  const enc = new TextEncoder();
  const stdKey = decodeStandardSecret(secret);
  if (stdKey) {
    const stdMac = await hmacSha256(stdKey, enc.encode(`${webhookId}.${timestampSec}.${rawBody}`));
    return { "webhook-signature": `v1,${toBase64(stdMac)}` };
  }
  const bodyMac = await hmacSha256(enc.encode(secret), enc.encode(rawBody));
  return { "x-clanker-mail-signature": `sha256=${toHex(bodyMac)}` };
}

/** Cap text included in a webhook payload to keep deliveries fast and within receiver body limits. */
export function webhookText(text: string, messageId?: string): string {
  if (text.length <= MAX_WEBHOOK_TEXT) return text;
  const suffix = messageId
    ? `\n\n[truncated — fetch GET /api/messages/${messageId} for full message]`
    : "\n\n[truncated]";
  return text.slice(0, MAX_WEBHOOK_TEXT) + suffix;
}

function shouldRetryStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Deliver a single signed JSON event to one target. Never throws. */
export async function deliverToTarget(
  target: WebhookTarget,
  event: string,
  eventId: string,
  payload: Record<string, unknown>,
  opts: { retry?: boolean; nowMs?: number } = {},
): Promise<WebhookResult> {
  if (!parseWebhookUrl(target.url)) {
    return { ok: false, event_id: eventId, error: "invalid webhook url" };
  }
  let rawBody: string;
  try {
    rawBody = JSON.stringify({ event, ...payload });
  } catch (e) {
    console.error(`webhook ${event} (${eventId}) serialization failed:`, e);
    return { ok: false, event_id: eventId, error: "webhook payload serialization failed" };
  }
  const maxAttempts = opts.retry === false ? 1 : 2;
  let lastResult: WebhookResult = { ok: false, event_id: eventId, error: "webhook delivery failed" };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const ts = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
      const sigHeaders = await signWebhookHeaders(target.secret, eventId, ts, rawBody);
      const headers: Record<string, string> = {
        "content-type": "application/json; charset=utf-8",
        "idempotency-key": eventId,
        "webhook-id": eventId,
        "webhook-timestamp": ts,
        "x-clanker-mail-event": event,
        ...sigHeaders,
      };
      const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) : undefined;
      const res = await fetch(target.url, {
        method: "POST",
        headers,
        body: rawBody,
        redirect: "manual",
        ...(signal ? { signal } : {}),
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return { ok: true, status: res.status, event_id: eventId };
      lastResult = { ok: false, status: res.status, event_id: eventId, error: `webhook endpoint returned HTTP ${res.status}` };
      if (attempt < maxAttempts && shouldRetryStatus(res.status)) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        continue;
      }
      console.error(`webhook ${event} (${eventId}) failed: HTTP ${res.status}`);
      return lastResult;
    } catch (e: any) {
      const isTimeout = e?.name === "TimeoutError" || e?.name === "AbortError";
      lastResult = {
        ok: false,
        event_id: eventId,
        error: isTimeout ? "webhook request timed out" : "webhook delivery failed",
      };
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        continue;
      }
      console.error(`webhook ${event} (${eventId}) failed:`, e);
      return lastResult;
    }
  }
  return lastResult;
}

/** Deliver a JSON event to env.WEBHOOK_URL (if configured). */
export async function deliverWebhook(
  env: WebhookEnv,
  event: string,
  eventId: string,
  payload: Record<string, unknown>,
  opts: { retry?: boolean; nowMs?: number } = {},
): Promise<WebhookResult | null> {
  const url = webhookUrl(env);
  if (!url) return null;
  return deliverToTarget({ url, secret: webhookSecret(env) }, event, eventId, payload, opts);
}

/** Fan out a JSON event to all matching targets in parallel. Never throws. */
export async function deliverToTargets(
  targets: WebhookTarget[],
  event: string,
  eventId: string,
  payload: Record<string, unknown>,
  opts: { retry?: boolean; nowMs?: number } = {},
): Promise<WebhookResult[]> {
  if (!targets.length) return [];
  return Promise.all(targets.map((t) => deliverToTarget(t, event, eventId, payload, opts)));
}
