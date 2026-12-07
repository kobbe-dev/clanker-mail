import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { UI_HTML } from "../src/dist";
import { api, db, deliver, eml, makeEnv, TOKEN } from "./helpers";

const ORIGIN = "https://worker.example";
const CF_PASS = (d: string) =>
  `mx.cloudflare.net; dkim=pass header.d=${d}; spf=pass smtp.mailfrom=${d}; dmarc=pass header.from=${d}`;

async function clear(e: Env) {
  await db(e).batch(
    ["DELETE FROM messages"],
    ["DELETE FROM devices"],
    ["DELETE FROM pairings"],
    ["DELETE FROM webhooks"],
    ["DELETE FROM drafts"],
  );
}

function extractCookies(res: Response): string {
  const list = (res.headers as any).getSetCookie?.() as string[] | undefined;
  const raw = list?.length ? list : [res.headers.get("set-cookie") ?? ""].filter(Boolean);
  return raw
    .map((c) => c.split(";")[0].trim())
    .filter((kv) => !kv.endsWith("="))
    .join("; ");
}

function getSetCookies(res: Response): string[] {
  const list = (res.headers as any).getSetCookie?.() as string[] | undefined;
  return list?.length ? list : [res.headers.get("set-cookie") ?? ""].filter(Boolean);
}

function req(
  e: Env,
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    e,
  );
}

function b64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signRs256Jwt(
  privateKey: CryptoKey,
  kid: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = b64url(JSON.stringify(payload));
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(`${header}.${body}`)),
  );
  return `${header}.${body}.${b64url(sig)}`;
}

describe("hosted /ui and cookie auth", () => {
  const { env } = makeEnv();
  beforeEach(() => clear(env));

  it("serves /ui with strict hash-based CSP and security headers, and can be disabled via HOSTED_UI=false", async () => {
    const res = await api(env, "GET", "/ui", undefined, null);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(csp).not.toContain("script-src 'unsafe-inline'");
    expect(await res.text()).toBe(UI_HTML);

    const disabled = makeEnv({ HOSTED_UI: "false" }).env;
    expect((await api(disabled, "GET", "/ui", undefined, null)).status).toBe(404);
    expect((await api(disabled, "GET", "/auth/info", undefined, null)).status).toBe(404);
    expect((await req(disabled, "POST", "/auth/login", { body: { token: TOKEN }, headers: { origin: ORIGIN } })).status).toBe(404);
    expect((await req(disabled, "POST", "/auth/logout", { body: {}, headers: { origin: ORIGIN } })).status).toBe(404);
    expect((await req(disabled, "POST", "/auth/pair/start", { body: { email: "boss@example.org" }, headers: { origin: ORIGIN } })).status).toBe(404);
    expect((await req(disabled, "POST", "/auth/pair/poll", { body: { poll_secret: "x" }, headers: { origin: ORIGIN } })).status).toBe(404);
    const setupDisabled = await (await api(disabled, "GET", "/", undefined, null)).text();
    expect(setupDisabled).not.toContain('href="/ui"');

    // Cookie auth is also disabled when HOSTED_UI=false, while Bearer auth still works
    const dev: any = await (await api(disabled, "POST", "/api/devices", { name: "cli" })).json();
    expect((await req(disabled, "GET", "/api/status", { headers: { cookie: `__Host-cm_session=${dev.token}` } })).status).toBe(401);
    expect((await api(disabled, "GET", "/api/status", undefined, dev.token)).status).toBe(200);
  });

  it("exposes /auth/info capabilities without leaking settings", async () => {
    const res = await api(env, "GET", "/auth/info", undefined, null);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.json()).toEqual({
      pairing: true,
      token_login: true,
      access_sso: false,
      hosted_ui: true,
    });
  });

  it("POST /auth/login with API_TOKEN mints a revocable __Host- device cookie, enforces CSRF, and logout revokes device + webhooks", async () => {
    const login = await req(env, "POST", "/auth/login", {
      body: { token: TOKEN, name: "Safari" },
      headers: { origin: ORIGIN },
    });
    expect(login.status).toBe(200);
    const cookies = getSetCookies(login);
    const sessHeader = cookies.find((c) => c.startsWith("__Host-cm_session=")) ?? "";
    expect(sessHeader).toContain("__Host-cm_session=cm_");
    expect(sessHeader).not.toContain(TOKEN);
    expect(sessHeader).toContain("HttpOnly");
    expect(sessHeader).toContain("Secure");
    expect(sessHeader).toContain("SameSite=Strict");
    expect(cookies.some((c) => c.startsWith("__Host-cm_web=1;"))).toBe(true);

    const data: any = await login.json();
    expect(data.ok).toBe(true);
    expect(data.minted).toBe(true);
    expect(data.auth.via).toBe("cookie");

    const cookie = extractCookies(login);
    const st = await req(env, "GET", "/api/status", { headers: { cookie } });
    expect(st.status).toBe(200);
    expect(st.headers.get("x-content-type-options")).toBe("nosniff");
    expect(st.headers.get("cache-control")).toBe("no-store");
    const stJson: any = await st.json();
    expect(stJson.auth).toEqual({
      kind: "device",
      device_id: data.auth.device_id,
      device_name: "Safari",
      scope: "full",
      via: "cookie",
    });

    // Invalid Bearer token must NOT fall back to a valid cookie
    const badBearer = await req(env, "GET", "/api/status", {
      headers: { authorization: "Bearer invalid-token", cookie },
    });
    expect(badBearer.status).toBe(401);

    // Register a webhook under this Web UI device to verify logout cleans it up
    const wh = await req(env, "POST", "/api/webhooks", {
      body: { url: "https://hooks.example.org/cb", secret: "whsec_" + btoa("0123456789abcdef0123456789abcdef"), events: ["email.received"] },
      headers: { cookie, origin: ORIGIN },
    });
    expect(wh.status).toBe(201);

    // Mutating request without Origin/Sec-Fetch-Site or cross-origin is blocked (CSRF)
    const noOrigin = await req(env, "POST", "/api/drafts", {
      body: { subject: "nope" },
      headers: { cookie },
    });
    expect(noOrigin.status).toBe(403);
    expect((await noOrigin.json<any>()).code).toBe("CSRF");

    const crossOrigin = await req(env, "POST", "/api/drafts", {
      body: { subject: "nope" },
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(crossOrigin.status).toBe(403);

    // Sec-Fetch-Site: same-origin works
    const sfs = await req(env, "POST", "/api/drafts", {
      body: { subject: "ok" },
      headers: { cookie, "sec-fetch-site": "same-origin" },
    });
    expect(sfs.status).toBe(201);

    // Logout without same-origin is blocked
    expect((await req(env, "POST", "/auth/logout", { body: {}, headers: { cookie } })).status).toBe(403);

    // Logout with empty body revokes web-minted device automatically (via __Host-cm_web marker) and deletes its webhooks
    const out = await req(env, "POST", "/auth/logout", {
      body: {},
      headers: { cookie, origin: ORIGIN },
    });
    expect(out.status).toBe(200);
    expect(getSetCookies(out).some((c) => c.startsWith("__Host-cm_session=;") && c.includes("Max-Age=0"))).toBe(true);
    expect((await out.json<any>()).revoked).toBe(true);
    expect((await db(env).all("SELECT id FROM webhooks")).length).toBe(0);

    // Old cookie no longer works
    const after = await req(env, "GET", "/api/status", { headers: { cookie } });
    expect(after.status).toBe(401);
  });

  it("POST /auth/login with an existing device token sets cookie without minting, enforces read scope, and logout keeps the device", async () => {
    const devRes = await api(env, "POST", "/api/devices", { name: "cli-reader", scope: "read" });
    const dev: any = await devRes.json();

    const login = await req(env, "POST", "/auth/login", {
      body: { token: dev.token },
      headers: { origin: ORIGIN },
    });
    expect(login.status).toBe(200);
    expect((await login.json<any>()).minted).toBe(false);
    const cookie = extractCookies(login);

    // Read-scoped cookie can read status but cannot create drafts
    expect((await req(env, "GET", "/api/status", { headers: { cookie } })).status).toBe(200);
    const mut = await req(env, "POST", "/api/drafts", {
      body: { subject: "nope" },
      headers: { cookie, origin: ORIGIN },
    });
    expect(mut.status).toBe(403);
    expect((await mut.json<any>()).code).toBe("INSUFFICIENT_SCOPE");

    const out = await req(env, "POST", "/auth/logout", {
      body: {},
      headers: { cookie, origin: ORIGIN },
    });
    expect(out.status).toBe(200);
    expect((await out.json<any>()).revoked).toBe(false);

    // Original CLI device token still works
    expect((await api(env, "GET", "/api/status", undefined, dev.token)).status).toBe(200);
  });

  it("POST /auth/pair/start requires a known access or agent email before revealing AGENT_EMAIL, and /auth/pair/poll sets HttpOnly cookie", async () => {
    // Cross-origin rejected
    expect((await req(env, "POST", "/auth/pair/start", { body: { email: "boss@example.org" } })).status).toBe(403);

    // Unrecognized email rejected without leaking AGENT_EMAIL
    const nope = await req(env, "POST", "/auth/pair/start", {
      body: { email: "stranger@other.example" },
      headers: { origin: ORIGIN },
    });
    expect(nope.status).toBe(403);
    expect(await nope.text()).not.toContain("claude@agent.example.com");

    // Agent's own email is accepted
    const byAgent = await req(env, "POST", "/auth/pair/start", {
      body: { email: "claude@agent.example.com", name: "Tablet" },
      headers: { origin: ORIGIN },
    });
    expect(byAgent.status).toBe(200);
    expect((await byAgent.json<any>()).address).toBe("claude@agent.example.com");

    // Trusted ACCESS_EMAILS address is accepted
    const startRes = await req(env, "POST", "/auth/pair/start", {
      body: { email: "boss@example.org", name: "Phone" },
      headers: { origin: ORIGIN },
    });
    expect(startRes.status).toBe(200);
    const started: any = await startRes.json();
    expect(started.address).toBe("claude@agent.example.com");

    await deliver(
      env,
      eml({
        from: "boss@example.org",
        subject: started.code,
        authHeaders: [CF_PASS("example.org")],
      }),
      { from: "boss@example.org", to: "claude@agent.example.com" },
    );

    // Cross-origin /auth/pair/poll is rejected
    const bad = await req(env, "POST", "/auth/pair/poll", {
      body: { poll_secret: started.poll_secret },
      headers: { origin: "https://evil.example" },
    });
    expect(bad.status).toBe(403);

    const poll = await req(env, "POST", "/auth/pair/poll", {
      body: { poll_secret: started.poll_secret },
      headers: { origin: ORIGIN },
    });
    expect(poll.status).toBe(200);
    const body: any = await poll.json();
    expect(body.status).toBe("approved");
    expect(body.token).toBeUndefined();
    const cookie = extractCookies(poll);
    expect(cookie).toContain("__Host-cm_session=cm_");
    expect(cookie).toContain("__Host-cm_web=1");

    const st = await req(env, "GET", "/api/status", { headers: { cookie } });
    expect(st.status).toBe(200);
    expect((await st.json<any>()).auth.device_name).toBe("Phone");
  });

  it("adds CSP sandbox to raw/html/attachment API endpoints", async () => {
    await deliver(
      env,
      eml({
        from: "boss@example.org",
        subject: "with html",
        html: "<p>hi</p>",
        attachments: [{ filename: "a.txt", type: "text/plain", content: "hello" }],
      }),
    );
    const list: any = await (await api(env, "GET", "/api/messages")).json();
    const id = list.messages[0].id;
    for (const p of [`/api/messages/${id}/html`, `/api/messages/${id}/raw`, `/api/messages/${id}/attachments/0`]) {
      const r = await api(env, "GET", p);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("rejects /auth/login without same-origin header, rejects invalid tokens, and rejects weak API_TOKEN with 503", async () => {
    const csrf = await req(env, "POST", "/auth/login", { body: { token: TOKEN } });
    expect(csrf.status).toBe(403);

    const bad = await req(env, "POST", "/auth/login", {
      body: { token: "nope" },
      headers: { origin: ORIGIN },
    });
    expect(bad.status).toBe(401);

    const weakEnv = makeEnv({ API_TOKEN: "short" }).env;
    const weak = await req(weakEnv, "POST", "/auth/login", {
      body: { token: "short" },
      headers: { origin: ORIGIN },
    });
    expect(weak.status).toBe(503);
    expect((await weak.json<any>()).code).toBe("NOT_CONFIGURED");
  });
});

describe("Cloudflare Access JWT SSO", () => {
  it("verifies RS256 Access JWT (header & CF_Authorization cookie), rejects tampered signatures, and enforces ACCESS_EMAILS + CSRF", async () => {
    const kp = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pubJwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
    const kid = "test-kid-1";
    const teamDomain = "test-team-sso.cloudflareaccess.com";
    const aud = "aud-tag-123456";

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `https://${teamDomain}/cdn-cgi/access/certs`) {
        return new Response(JSON.stringify({ keys: [{ ...pubJwk, kid, alg: "RS256", use: "sig" }] }), {
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    try {
      const { env } = makeEnv({
        ACCESS_TEAM_DOMAIN: `https://${teamDomain}/`,
        ACCESS_AUD: aud,
        ACCESS_EMAILS: "boss@example.org",
      });
      await clear(env);

      const now = Math.floor(Date.now() / 1000);
      const validJwt = await signRs256Jwt(kp.privateKey, kid, {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        email: "boss@example.org",
      });

      // Header authentication
      const st = await req(env, "GET", "/api/status", {
        headers: { "cf-access-jwt-assertion": validJwt },
      });
      expect(st.status).toBe(200);
      expect((await st.json<any>()).auth).toEqual({ kind: "access", email: "boss@example.org", scope: "full" });

      // CF_Authorization cookie fallback
      const viaCookie = await req(env, "GET", "/api/status", {
        headers: { cookie: `CF_Authorization=${validJwt}` },
      });
      expect(viaCookie.status).toBe(200);

      // Tampered signature is rejected
      const [h, p, s] = validJwt.split(".");
      const tampered = `${h}.${p}.${s.slice(0, -4)}AAAA`;
      expect((await req(env, "GET", "/api/status", { headers: { "cf-access-jwt-assertion": tampered } })).status).toBe(401);

      // CSRF enforced on mutating requests
      const noOrigin = await req(env, "POST", "/api/drafts", {
        body: { subject: "blocked" },
        headers: { "cf-access-jwt-assertion": validJwt },
      });
      expect(noOrigin.status).toBe(403);

      const withOrigin = await req(env, "POST", "/api/drafts", {
        body: { subject: "allowed" },
        headers: { "cf-access-jwt-assertion": validJwt, origin: ORIGIN },
      });
      expect(withOrigin.status).toBe(201);

      // Email not in ACCESS_EMAILS is rejected
      const outsiderJwt = await signRs256Jwt(kp.privateKey, kid, {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        email: "stranger@other.example",
      });
      expect((await req(env, "GET", "/api/status", { headers: { "cf-access-jwt-assertion": outsiderJwt } })).status).toBe(401);

      // Wrong audience is rejected
      const wrongAudJwt = await signRs256Jwt(kp.privateKey, kid, {
        iss: `https://${teamDomain}`,
        aud: ["other-aud"],
        exp: now + 300,
        email: "boss@example.org",
      });
      expect((await req(env, "GET", "/api/status", { headers: { "cf-access-jwt-assertion": wrongAudJwt } })).status).toBe(401);

      // Expired JWT is rejected
      const expiredJwt = await signRs256Jwt(kp.privateKey, kid, {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now - 10,
        email: "boss@example.org",
      });
      expect((await req(env, "GET", "/api/status", { headers: { "cf-access-jwt-assertion": expiredJwt } })).status).toBe(401);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
