// Everything that decides who may use this Worker lives in this file. SECURITY.md describes the model;
// this is the code that enforces it. Read it top to bottom to audit access:
//
// Who can call the API (`/api/*` and `/mcp`). `index.ts` sends every such request through
// `authenticate()` before any handler runs, and anything that fails it gets a 401. A caller is one of:
//   - admin:  `Authorization: Bearer <API_TOKEN>` (optional; 16+ chars, compared in constant time).
//   - device: `Authorization: Bearer cm_...`, or the hosted UI's HttpOnly session cookie holding the
//             same kind of token. Only the SHA-256 of a device token is stored. Scope is "read" or "full".
//   - access: a Cloudflare Access JWT (RS256, checked against the team's certs, `aud` and `exp`) whose
//             email is in ACCESS_EMAILS. Only when ACCESS_TEAM_DOMAIN and ACCESS_AUD are set.
// Cookie and Access callers must also pass a same-origin check on anything but GET/HEAD/OPTIONS (CSRF).
//
// How a device gets a token:
//   - Email pairing (`clanker-mail login`): POST /pair/start returns a code and a poll secret; the owner
//     emails the code to the agent from an ACCESS_EMAILS address, the mail passes DMARC (`isTrustedSender`)
//     and `approvePairing`'s further checks, and the next POST /pair/poll gets the token, once.
//   - The admin token: POST /api/devices, or POST /auth/login in the hosted UI.
// Every new device mails the owner a notice (`notifyNewDevice`), and any full-scope caller can revoke it.
// A device unused for DEVICE_IDLE_DAYS (default 90) is refused (TOKEN_EXPIRED), and the cron revokes it.
// API calls and successful deliveries to webhooks it registered both count as use.
//
// Unauthenticated routes that touch auth are all in `handleAuthRoute()`. The other public routes in
// `index.ts` (`/`, `/ui`, `/install`, `/cli`, `/skill`, `/health`, `/og.png`, `/auth/info`) serve fixed
// assets or say which settings are present, and never read mail or the database.

import { addressParser, type Email } from "postal-mime";
import { MAX_WAIT_MS } from "./mailbox";
import {
  HttpError,
  afterResponse,
  allowedRecipients,
  clientKey,
  db,
  flatten,
  fromName,
  isOwnAddress,
  json,
  jsonObject,
  matchesList,
  newId,
  ownAddress,
  parseList,
  primaryEmail,
  setting,
  validPrimaryEmail,
  waitParam,
  type Env,
  type Row,
} from "./common";

// ---------------------------------------------------------------- callers and scopes


export type Scope = "read" | "full";
export type Caller =
  | { kind: "admin"; scope: "full" }
  | { kind: "device"; id: string; name: string; scope: Scope; via?: "cookie" }
  | { kind: "access"; email: string; scope: "full" };

function parseScope(v: unknown): Scope {
  if (v === undefined || v === null || v === "") return "full";
  if (v === "read" || v === "full") return v;
  throw new HttpError(400, "scope must be 'read' or 'full'");
}

export function requireFullScope(who: Caller, action = "this action"): void {
  if (who.scope !== "full") {
    throw new HttpError(403, `${action} requires 'full' scope (this token has 'read' scope)`, "INSUFFICIENT_SCOPE");
  }
}

const DEVICE_PREFIX = "cm_";
const PAIR_TTL_MS = 10 * 60_000;
export const PAIR_POLL_MS = 3000;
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

export function pairingCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => CODE_ALPHABET[b % 32]).join("");
}

export const showCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

function deviceName(v: unknown): string {
  return String(v ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 64) || "device";
}

export function pairingAvailable(env: Env): boolean {
  return parseList(env.ACCESS_EMAILS).length > 0 && validPrimaryEmail(env);
}

export function hostedUiEnabled(env: Env): boolean {
  const v = (env.HOSTED_UI ?? "").trim();
  return !/^(false|0|off|none)$/i.test(v);
}

// ---------------------------------------------------------------- hosted UI sessions: cookies and CSRF

const SESSION_MAX_AGE = 30 * 86_400; // 30 days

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

export function applyAuthHeaders(res: Response): Response {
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

// ---------------------------------------------------------------- Cloudflare Access (optional SSO)

const TEAM_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export function accessConfig(env: Env): { teamDomain: string; aud: string } | null {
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

// ---------------------------------------------------------------- the gate: authenticate() runs before every /api/* and /mcp handler

/** The device a token belongs to, "expired" if it went unused past DEVICE_IDLE_DAYS, or null. */
async function lookupDeviceByToken(env: Env, token: string): Promise<{ id: string; name: string; scope: Scope } | "expired" | null> {
  if (!token.startsWith(DEVICE_PREFIX)) return null;
  try {
    const d = await db(env).first<{ id: string; name: string; scope: string; created_at: string; last_used_at: string | null }>(
      `SELECT id, name, scope, created_at, last_used_at FROM devices WHERE token_hash = ?`,
      await sha256Hex(token),
    );
    if (!d) return null;
    const now = Date.now();
    const expires = deviceExpiresAt(env, d);
    if (expires && Date.parse(expires) <= now) return "expired";
    if (!d.last_used_at || Date.parse(d.last_used_at) < now - LAST_USED_GRANULARITY_MS) {
      await db(env).run(`UPDATE devices SET last_used_at = ? WHERE id = ?`, new Date(now).toISOString(), d.id);
    }
    return { id: d.id, name: d.name, scope: d.scope === "full" ? "full" : "read" };
  } catch (e) {
    console.error("device lookup failed", e);
    return null;
  }
}

export async function authenticate(req: Request, env: Env): Promise<Caller | Response> {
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
    if (dev === "expired") return expiredLogin(env);
    if (dev) return { kind: "device", ...dev };
    return json({ error: "unauthorized" }, 401);
  }

  if (hostedUiEnabled(env)) {
    const cookieToken = getCookie(req, sessionCookieName(req));
    if (cookieToken) {
      const dev = await lookupDeviceByToken(env, cookieToken);
      if (dev && dev !== "expired") {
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

// ---------------------------------------------------------------- devices

// DEVICE_IDLE_DAYS (default 90): a device unused for that many days stops working, and the hourly cron
// revokes it (with its webhooks). "off" turns this off. last_used_at is only written once an hour, so expiry allows
// that much slack and never cuts a device off early.
const DAY_MS = 86_400_000;
const LAST_USED_GRANULARITY_MS = 3_600_000;

const DEFAULT_IDLE_DAYS = 90;
// A century: past this, expiry dates would overflow Date, so treat larger values as this.
const MAX_IDLE_DAYS = 36_500;

/**
 * DEVICE_IDLE_DAYS as whole days ("30" or "30d"), or null when turned off ("off", "never", "none", "false", "0").
 * Unset or unreadable means the default: a typo must not quietly turn expiry off.
 */
export function deviceIdleDays(env: Env): number | null {
  const v = (env.DEVICE_IDLE_DAYS ?? "").trim();
  if (/^(off|never|none|false|-)$/i.test(v)) return null;
  const m = v.match(/^(\d+)\s*(?:d|days?)?$/i);
  if (!m) return DEFAULT_IDLE_DAYS;
  const days = Number(m[1]);
  return days === 0 ? null : Math.min(days, MAX_IDLE_DAYS);
}

/** The oldest last use (ISO) a device may have and still work, or null when expiry is off. */
function idleCutoff(env: Env, now = Date.now()): string | null {
  const days = deviceIdleDays(env);
  return days ? new Date(now - days * DAY_MS - LAST_USED_GRANULARITY_MS).toISOString() : null;
}

/** When a device expires for going unused (ISO), or null when DEVICE_IDLE_DAYS is off. */
export function deviceExpiresAt(env: Env, d: { created_at: string; last_used_at: string | null }): string | null {
  const days = deviceIdleDays(env);
  if (!days) return null;
  return new Date(Date.parse(d.last_used_at ?? d.created_at) + days * DAY_MS + LAST_USED_GRANULARITY_MS).toISOString();
}

function expiredLogin(env: Env): Response {
  const days = deviceIdleDays(env);
  return json(
    {
      error: `this machine's login expired after ${days} days unused (the Worker's DEVICE_IDLE_DAYS); run clanker-mail login to pair it again`,
      code: "TOKEN_EXPIRED",
    },
    401,
  );
}

/**
 * Mark devices as used now (at most once an hour each), e.g. when a webhook they registered was delivered.
 * A device that has already expired stays expired: only logging in again brings it back.
 */
export async function touchDevices(env: Env, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const now = Date.now();
  await db(env).run(
    `UPDATE devices SET last_used_at = ?
     WHERE id IN (${unique.map(() => "?").join(", ")}) AND (last_used_at IS NULL OR last_used_at < ?)
       AND COALESCE(last_used_at, created_at) >= ?`,
    new Date(now).toISOString(),
    ...unique,
    new Date(now - LAST_USED_GRANULARITY_MS).toISOString(),
    idleCutoff(env, now) ?? "",
  );
}

/** Cron: revoke devices unused past DEVICE_IDLE_DAYS, and their webhooks. Returns how many. */
export async function purgeIdleDevices(env: Env, now = Date.now()): Promise<number> {
  const cutoff = idleCutoff(env, now);
  if (!cutoff) return 0;
  const [, gone] = await db(env).batch(
    [`DELETE FROM webhooks WHERE device_id IN (SELECT id FROM devices WHERE COALESCE(last_used_at, created_at) < ?)`, cutoff],
    [`DELETE FROM devices WHERE COALESCE(last_used_at, created_at) < ? RETURNING id`, cutoff],
  );
  return gone.length;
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
// ---------------------------------------------------------------- pairing (clanker-mail login)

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
 * own domain: the agent can send as addresses on it (`--as`, or any address with an `@domain` entry), so it must
 * not approve its own login.
 */
export async function approvePairing(env: Env, fromAddr: string, parsed: Email): Promise<boolean> {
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

export async function purgePairings(env: Env): Promise<void> {
  await db(env).run(`DELETE FROM pairings WHERE expires_at <= ?`, new Date().toISOString());
}

// ---------------------------------------------------------------- /api/devices

/** /api/devices: list, add with the admin token, revoke (any device, or "self"). */
export async function handleDevices(req: Request, env: Env, who: Caller, sub: string | undefined, ctx?: ExecutionContext): Promise<Response> {
  const method = req.method;
  const extra = new URL(req.url).pathname.split("/").filter(Boolean).length > 3;
  if (!sub && method === "GET") {
    const rows = await db(env).all<Row>(
      `SELECT id, name, scope, created_at, last_used_at, approved_by FROM devices ORDER BY created_at ASC, id ASC`,
    );
    return json({
      devices: rows.map((r) => ({
        ...r,
        scope: r.scope === "full" ? "full" : "read",
        current: who.kind === "device" && r.id === who.id,
        expires_at: deviceExpiresAt(env, r as { created_at: string; last_used_at: string | null }),
      })),
      idle_days: deviceIdleDays(env),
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

// ---------------------------------------------------------------- hosted UI login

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
  if (dev === "expired") return applyAuthHeaders(expiredLogin(env));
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

const AUTH_ROUTES = new Set(["/pair/start", "/pair/poll", "/auth/login", "/auth/logout", "/auth/pair/start", "/auth/pair/poll"]);

/** The unauthenticated login and pairing endpoints (POST only), or null when `path` isn't one of them. */
export async function handleAuthRoute(req: Request, env: Env, path: string, ctx?: ExecutionContext): Promise<Response | null> {
  if (req.method !== "POST" || !AUTH_ROUTES.has(path)) return null;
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

// ---------------------------------------------------------------- inbound mail: who is trusted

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
export function authResults(parsed: Email): { spf: string; dkim: string; dmarc: string } {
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


/**
 * Trusted mail is from an ACCESS_EMAILS address and passed DMARC, as reported by Cloudflare's own
 * Authentication-Results header. Only trusted mail can approve a login.
 */
export function isTrustedSender(env: Env, fromAddr: string, auth: { dmarc: string }): boolean {
  return auth.dmarc === "pass" && matchesList(fromAddr, parseList(env.ACCESS_EMAILS));
}

// ---------------------------------------------------------------- tokens and crypto

/** Constant-time comparison: hashes both sides first, so neither length nor content leaks through timing. */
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

/** A token the API accepts: set, and not a short or placeholder value. */
export function tokenUsable(env: Env): boolean {
  const t = env.API_TOKEN ?? "";
  return t.length >= 16 && !/change-?me|example|placeholder/i.test(t);
}
