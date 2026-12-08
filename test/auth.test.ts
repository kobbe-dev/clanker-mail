import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, apiJson, db, deliver, eml, latest, makeEnv, runScheduled, TOKEN } from "./helpers";
import type { Env } from "../src/index";

const CF_PASS = (d: string) => `mx.cloudflare.net; dkim=pass header.d=${d}; spf=pass smtp.mailfrom=${d}; dmarc=pass header.from=${d}`;

async function post(e: Env, path: string, body?: unknown, ip = "203.0.113.1") {
  const res = await worker.fetch(
    new Request(`https://worker.example${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    e,
  );
  const data: any = await res.json();
  data.__status = res.status;
  return data;
}

async function approve(
  e: Env,
  subject: string,
  from = "boss@example.org",
  extra: { inReplyTo?: string; dmarc?: boolean; headers?: string[]; fromHeader?: string } = {},
) {
  const domain = from.split("@")[1];
  await deliver(
    e,
    eml({
      from: extra.fromHeader ?? from,
      subject,
      inReplyTo: extra.inReplyTo,
      headers: extra.headers,
      authHeaders: [extra.dmarc === false ? `mx.cloudflare.net; dmarc=fail header.from=${domain}` : CF_PASS(domain)],
    }),
    { from, to: "claude@agent.example.com" },
  );
}

async function clear(e: Env) {
  await db(e).batch(["DELETE FROM messages"], ["DELETE FROM devices"], ["DELETE FROM pairings"], ["DELETE FROM webhooks"], ["DELETE FROM drafts"]);
}

describe("email login (pairing)", () => {
  const { env } = makeEnv();
  beforeEach(() => clear(env));

  it("start → trusted mail with the code → poll returns a device token once, which then works", async () => {
    const s = await post(env, "/pair/start", { name: "laptop" });
    expect(s.__status).toBe(200);
    expect(s.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(s.address).toBe("claude@agent.example.com");
    expect(s.device_name).toBe("laptop");

    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret })).status).toBe("pending");

    await approve(env, s.code.toLowerCase().replace("-", ""));
    expect(await latest(env)).toBeNull(); // the approval mail is consumed, not stored

    const p = await post(env, "/pair/poll", { poll_secret: s.poll_secret });
    expect(p.status).toBe("approved");
    expect(p.token).toMatch(/^cm_/);
    expect(p.device_name).toBe("laptop");
    expect(p.approved_by).toBe("boss@example.org");

    const again = await post(env, "/pair/poll", { poll_secret: s.poll_secret });
    expect(again.__status).toBe(410);

    const st = await api(env, "GET", "/api/status", undefined, p.token);
    expect(st.status).toBe(200);
    expect((await st.json() as any).auth).toEqual({ kind: "device", device_id: p.device_id, device_name: "laptop", scope: "full" });

    const row = await db(env).first<any>("SELECT * FROM devices");
    expect(row.token_hash).not.toContain(p.token.slice(4));
    expect(row.last_used_at).not.toBeNull();
  });

  it("mails the approving address that a machine logged in, and a failed notice doesn't stop the login", async () => {
    const { env: e, sent } = makeEnv();
    await clear(e);
    const s = await post(e, "/pair/start", { name: "laptop" }, "198.51.100.7");
    await approve(e, s.code);
    const p = await post(e, "/pair/poll", { poll_secret: s.poll_secret });
    expect(p.status).toBe("approved");
    expect(sent.length).toBe(1);
    expect(sent[0].to).toEqual(["boss@example.org"]);
    expect(sent[0].subject).toBe("New machine logged in to claude@agent.example.com");
    expect(sent[0].text).toContain("laptop");
    expect(sent[0].text).toContain(`clanker-mail devices revoke ${p.device_id}`);
    expect(sent[0].text).toContain("an email from boss@example.org");
    expect(sent[0].text).toContain("Scope:       full (read, send, manage)");
    expect(sent[0].text).toContain("Network:     198.51.100.7");
    expect(await db(e).first("SELECT id FROM messages WHERE direction = 'out'")).toBeNull(); // not the agent's mail

    const { env: broken } = makeEnv({}, { fail: true });
    await clear(broken);
    const s2 = await post(broken, "/pair/start", { name: "desk" });
    await approve(broken, s2.code);
    const p2 = await post(broken, "/pair/poll", { poll_secret: s2.poll_secret });
    expect(p2.status).toBe("approved");
    expect(p2.token).toMatch(/^cm_/);
  });

  it("accepts 'clanker-mail CODE' as the subject", async () => {
    const s = await post(env, "/pair/start", {});
    await approve(env, `clanker-mail ${s.code}`);
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret })).status).toBe("approved");
  });

  it("ignores untrusted senders, failed DMARC, replies, codes inside other text, and the agent's own domain", async () => {
    const s = await post(env, "/pair/start", { name: "x" });
    await approve(env, s.code, "stranger@evil.example");
    await approve(env, s.code, "boss@example.org", { dmarc: false });
    await approve(env, `Re: ${s.code}`);
    await approve(env, s.code, "boss@example.org", { inReplyTo: "earlier@example.org" });
    await approve(env, `please approve ${s.code} thanks`);
    const own = makeEnv({ ACCESS_EMAILS: "boss@example.org,agent.example.com" }).env;
    await approve(own, s.code, "claude@agent.example.com");
    await approve(own, s.code, "research@agent.example.com"); // the agent's domain: never a human
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret })).status).toBe("pending");
    // Mail that didn't approve anything is stored like any other.
    const n = await db(env).first<any>("SELECT COUNT(*) AS n FROM messages");
    expect(n.n).toBe(7);
  });

  it("ignores mailing-list mail and mail with more than one From", async () => {
    const s = await post(env, "/pair/start", {});
    // A list on a trusted domain rewrites From to itself, so the agent could post its own code there.
    await approve(env, s.code, "team@example.org", { headers: ["List-Id: <team.example.org>"] });
    await approve(env, s.code, "team@example.org", { headers: ["X-Original-From: claude@agent.example.com"] });
    await approve(env, s.code, "boss@example.org", { fromHeader: "boss@example.org, someone@evil.example" });
    await approve(env, s.code, "boss@example.org", { headers: ["From: someone@evil.example"] });
    await approve(env, s.code, "team@example.org", { headers: ["Precedence: list"] });
    await approve(env, s.code, "team@example.org", { headers: ["Mailing-List: contact team-help@example.org"] });
    await approve(env, s.code, "team@example.org", { headers: ["Sender: team-bounces@example.org"] });
    await approve(env, s.code, "team@example.org", { headers: ["Sender: list-bounces"] });
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret })).status).toBe("pending");
    // A Sender matching the From is fine.
    await approve(env, s.code, "boss@example.org", { headers: ["Sender: Boss <BOSS@example.org>"] });
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret })).status).toBe("approved");
  });

  it("keeps the approval when creating the device fails, so the next poll can retry", async () => {
    const s = await post(env, "/pair/start", {});
    await approve(env, s.code);
    await db(env).run("ALTER TABLE devices RENAME TO devices_off");
    try {
      expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret })).__status).toBe(500);
    } finally {
      await db(env).run("ALTER TABLE devices_off RENAME TO devices");
    }
    const p = await post(env, "/pair/poll", { poll_secret: s.poll_secret });
    expect(p.status).toBe("approved");
    expect(p.token).toMatch(/^cm_/);
    expect((await db(env).first<any>("SELECT COUNT(*) AS n FROM devices")).n).toBe(1);
    expect((await api(env, "GET", "/api/status", undefined, p.token)).status).toBe(200);
  });

  it("needs AGENT_EMAIL, and refuses non-object bodies with 400", async () => {
    const r = await post(makeEnv({ AGENT_EMAIL: "none" }).env, "/pair/start", {});
    expect(r.__status).toBe(409);
    expect(r.code).toBe("NOT_CONFIGURED");
    expect((await post(env, "/pair/start", null)).__status).toBe(400);
    expect((await post(env, "/pair/poll", null)).__status).toBe(400);
    expect((await post(env, "/pair/poll", [1])).__status).toBe(400);
  });

  it("expired pairings can't be approved or polled, and the cron removes them", async () => {
    const s = await post(env, "/pair/start", {});
    await db(env).run("UPDATE pairings SET expires_at = ?", new Date(Date.now() - 1000).toISOString());
    await approve(env, s.code);
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret })).__status).toBe(410);
    await runScheduled(env);
    expect((await db(env).first<any>("SELECT COUNT(*) AS n FROM pairings")).n).toBe(0);
  });

  it("caps pending logins per IP", async () => {
    for (let i = 0; i < 3; i++) expect((await post(env, "/pair/start", {}, "198.51.100.7")).__status).toBe(200);
    const r = await post(env, "/pair/start", {}, "198.51.100.7");
    expect(r.__status).toBe(429);
    expect(r.code).toBe("PAIRING_BUSY");
    expect((await post(env, "/pair/start", {}, "198.51.100.8")).__status).toBe(200);
  });

  it("counts an IPv6 /64 as one client", async () => {
    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2:aaaa::7", "2001:0db8:0001:0002:ffff:ffff:ffff:ffff"]) {
      expect((await post(env, "/pair/start", {}, ip)).__status).toBe(200);
    }
    expect((await post(env, "/pair/start", {}, "2001:db8:1:2::99")).__status).toBe(429);
    expect((await post(env, "/pair/start", {}, "2001:db8:1:3::1")).__status).toBe(200);
  });

  it("keys IPv4-mapped IPv6 clients by their IPv4 address", async () => {
    for (let i = 0; i < 3; i++) expect((await post(env, "/pair/start", {}, "::ffff:198.51.100.7")).__status).toBe(200);
    expect((await post(env, "/pair/start", {}, "198.51.100.7")).__status).toBe(429);
    expect((await post(env, "/pair/start", {}, "::ffff:198.51.100.9")).__status).toBe(200);
    // Other IPv6 forms with a dotted tail are still grouped by /64.
    for (const ip of ["2001:db8:9:9::198.51.100.1", "2001:db8:9:9::198.51.100.2", "2001:db8:9:9::198.51.100.3"]) {
      expect((await post(env, "/pair/start", {}, ip)).__status).toBe(200);
    }
    expect((await post(env, "/pair/start", {}, "2001:db8:9:9::198.51.100.4")).__status).toBe(429);
  });

  it("is off without trusted senders", async () => {
    const off = makeEnv({ ACCESS_EMAILS: "none" }).env;
    const r = await post(off, "/pair/start", {});
    expect(r.__status).toBe(409);
    expect(r.code).toBe("PAIRING_UNAVAILABLE");
  });

  it("rejects a poll without a secret, and an unknown secret is expired", async () => {
    expect((await post(env, "/pair/poll", {})).__status).toBe(400);
    expect((await post(env, "/pair/poll", { poll_secret: "cfp_nope" })).__status).toBe(410);
  });

  it("cleans control characters out of device names", async () => {
    const s = await post(env, "/pair/start", { name: "evil\x1b[31m\nname" + "x".repeat(100) });
    expect(s.device_name).toBe(("evil [31m name" + "x".repeat(100)).slice(0, 64));
  });
});

describe("devices", () => {
  const { env } = makeEnv();
  beforeEach(() => clear(env));

  const mint = async (name: string) => (await apiJson(env, "POST", "/api/devices", { name })) as any;

  it("the admin token mints devices; a device can't", async () => {
    const d = await mint("ci");
    expect(d.__status).toBe(201);
    expect(d.token).toMatch(/^cm_/);
    const r = await api(env, "POST", "/api/devices", { name: "more" }, d.token);
    expect(r.status).toBe(403);
    expect((await r.json() as any).code).toBe("ADMIN_ONLY");
  });

  it("a device minted with the admin token is reported to the first full trusted address", async () => {
    const { env: e, sent } = makeEnv();
    await clear(e);
    const d = (await apiJson(e, "POST", "/api/devices", { name: "ci" })) as any;
    expect(sent.map((m) => m.to)).toEqual([["boss@example.org"]]);
    expect(sent[0].text).toContain("the admin token (API_TOKEN)");
    expect(sent[0].text).toContain(d.device_id);

    const { env: none, sent: sentNone } = makeEnv({ ACCESS_EMAILS: "@trusted.example" } as any);
    expect(((await apiJson(none, "POST", "/api/devices", { name: "ci" })) as any).__status).toBe(201);
    expect(sentNone).toEqual([]); // a @domain entry names nobody to tell

    // Neither a used-up send quota nor an allowlist without the owner silences it.
    const { env: tight, sent: sentTight } = makeEnv({ ALLOWED_RECIPIENTS: "nobody@else.example", DAILY_SEND_LIMIT: "1" } as any);
    await apiJson(tight, "POST", "/api/send", { to: "nobody@else.example", subject: "fill quota", text: "x" });
    sentTight.length = 0;
    await apiJson(tight, "POST", "/api/devices", { name: "ci" });
    expect(sentTight.map((m) => m.to)).toEqual([["boss@example.org"]]);
    // ...but ALLOWED_RECIPIENTS=none turns all sending off, the notice included.
    const { env: off, sent: sentOff } = makeEnv({ ALLOWED_RECIPIENTS: "none" } as any);
    await apiJson(off, "POST", "/api/devices", { name: "ci" });
    expect(sentOff).toEqual([]);
  });

  it("lists devices, marking the caller's", async () => {
    const a = await mint("a");
    await mint("b");
    const r: any = await (await api(env, "GET", "/api/devices", undefined, a.token)).json();
    // Minted in the same millisecond, the two can list in either order (ties break on a random id).
    const listed = r.devices.map((d: any) => [d.name, d.current, d.approved_by]).sort();
    expect(listed).toEqual([["a", true, "admin-token"], ["b", false, "admin-token"]]);
    expect(JSON.stringify(r)).not.toContain("token_hash");
  });

  it("revoking a device stops its token without touching others", async () => {
    const a = await mint("a");
    const b = await mint("b");
    const r = await api(env, "DELETE", `/api/devices/${a.device_id}`, undefined, b.token);
    expect(r.status).toBe(200);
    expect((await api(env, "GET", "/api/status", undefined, a.token)).status).toBe(401);
    expect((await api(env, "GET", "/api/status", undefined, b.token)).status).toBe(200);
    expect((await api(env, "DELETE", `/api/devices/${a.device_id}`)).status).toBe(404);
  });

  it("DELETE /api/devices/self logs a device out; the admin token is not a device", async () => {
    const a = await mint("a");
    const r: any = await (await api(env, "DELETE", "/api/devices/self", undefined, a.token)).json();
    expect(r).toEqual({ revoked: a.device_id, self: true });
    expect((await api(env, "GET", "/api/status", undefined, a.token)).status).toBe(401);
    expect((await api(env, "DELETE", "/api/devices/self")).status).toBe(400);
  });

  it("device tokens work with no admin token configured", async () => {
    const d = await mint("a");
    const noAdmin = makeEnv({ API_TOKEN: undefined }).env;
    expect((await api(noAdmin, "GET", "/api/status", undefined, d.token)).status).toBe(200);
    expect((await api(noAdmin, "GET", "/api/status", undefined, TOKEN)).status).toBe(401);
    expect((await api(noAdmin, "GET", "/api/status", undefined, null)).status).toBe(401);
  });

  it("a weak admin token is refused with NOT_CONFIGURED, only to whoever presents it", async () => {
    const weak = makeEnv({ API_TOKEN: "changeme" }).env;
    const r = await api(weak, "GET", "/api/status", undefined, "changeme");
    expect(r.status).toBe(503);
    expect((await api(weak, "GET", "/api/status", undefined, "other")).status).toBe(401);
  });

  it("status reports admin auth", async () => {
    expect((await apiJson(env, "GET", "/api/status")).auth).toEqual({ kind: "admin", scope: "full" });
  });
});

describe("DEVICE_IDLE_DAYS", () => {
  const DAY = 86_400_000;
  const { env: off } = makeEnv({ DEVICE_IDLE_DAYS: "off" } as any);
  const { env } = makeEnv({ DEVICE_IDLE_DAYS: "30" } as any);
  beforeEach(() => clear(env));

  const mint = async (scope?: string) => (await apiJson(env, "POST", "/api/devices", { name: "box", ...(scope ? { scope } : {}) })) as any;
  const lastUsed = (id: string, msAgo: number | null, createdMsAgo = msAgo ?? 0) =>
    db(env).run(
      `UPDATE devices SET last_used_at = ?, created_at = ? WHERE id = ?`,
      msAgo === null ? null : new Date(Date.now() - msAgo).toISOString(),
      new Date(Date.now() - createdMsAgo).toISOString(),
      id,
    );

  it("keeps a device used within the window working, and refuses one unused past it with TOKEN_EXPIRED", async () => {
    const fresh = await mint();
    await lastUsed(fresh.device_id, 29 * DAY);
    expect((await api(env, "GET", "/api/status", undefined, fresh.token)).status).toBe(200);

    const stale = await mint();
    await lastUsed(stale.device_id, 31 * DAY);
    const r = await api(env, "GET", "/api/status", undefined, stale.token);
    expect(r.status).toBe(401);
    const body: any = await r.json();
    expect(body.code).toBe("TOKEN_EXPIRED");
    expect(body.error).toContain("30 days");
    // A refused request doesn't count as use.
    const row = await db(env).first<{ last_used_at: string }>(`SELECT last_used_at FROM devices WHERE id = ?`, stale.device_id);
    expect(Date.parse(row!.last_used_at)).toBeLessThan(Date.now() - 30 * DAY);
  });

  it("counts from creation for a device that was never used, with an hour of slack", async () => {
    const d = await mint();
    await lastUsed(d.device_id, null, 30 * DAY + 30 * 60_000); // past 30 days, within the slack
    expect((await api(env, "GET", "/api/status", undefined, d.token)).status).toBe(200);
    const e = await mint();
    await lastUsed(e.device_id, null, 30 * DAY + 2 * 3_600_000);
    expect((await api(env, "GET", "/api/status", undefined, e.token)).status).toBe(401);
  });

  it("defaults to 90 days, also for values it can't read, and can be turned off", async () => {
    const days = async (v: string | undefined) =>
      (await apiJson(makeEnv({ DEVICE_IDLE_DAYS: v } as any).env, "GET", "/api/status")).device_idle_days;
    for (const v of [undefined, "", "soon", "-5"]) expect(await days(v)).toBe(90);
    for (const v of ["off", "OFF", "never", "none", "false", "0", "0d", "000", "0 days"]) expect(await days(v)).toBeNull();
    expect(await days("7d")).toBe(7);
    // Huge values are capped rather than overflowing the expiry date and locking every device out.
    expect(await days("99999999")).toBe(36_500);
    const huge = makeEnv({ DEVICE_IDLE_DAYS: "99999999" } as any).env;
    const h = await mint();
    expect((await api(huge, "GET", "/api/status", undefined, h.token)).status).toBe(200);
    expect((await api(huge, "GET", "/api/devices", undefined, h.token)).status).toBe(200);

    const d = await mint();
    await lastUsed(d.device_id, 89 * DAY);
    expect((await api(makeEnv().env, "GET", "/api/status", undefined, d.token)).status).toBe(200);
    await lastUsed(d.device_id, 91 * DAY);
    expect((await api(makeEnv().env, "GET", "/api/status", undefined, d.token)).status).toBe(401);
    expect((await api(off, "GET", "/api/status", undefined, d.token)).status).toBe(200);
  });

  it("lists when each device expires", async () => {
    const d = await mint();
    await lastUsed(d.device_id, 10 * DAY);
    const r: any = await apiJson(env, "GET", "/api/devices");
    expect(r.idle_days).toBe(30);
    const exp = Date.parse(r.devices[0].expires_at);
    expect(Math.abs(exp - (Date.now() + 20 * DAY + 3_600_000))).toBeLessThan(60_000);
    expect((await apiJson(off, "GET", "/api/devices")).devices[0].expires_at).toBeNull();
  });

  it("the cron revokes expired devices and their webhooks, and nothing else", async () => {
    const stale = await mint();
    const fresh = await mint();
    for (const d of [stale, fresh]) {
      const w = await api(env, "POST", "/api/webhooks", { url: "https://hooks.example.com/x", secret: "whsec_" + btoa("0123456789abcdef0123") }, d.token);
      expect(w.status).toBe(201);
    }
    await lastUsed(stale.device_id, 31 * DAY);
    await runScheduled(env);
    const ids = (await db(env).all<{ id: string }>(`SELECT id FROM devices`)).map((r) => r.id);
    expect(ids).toEqual([fresh.device_id]);
    const hooks = await db(env).all<{ device_id: string }>(`SELECT device_id FROM webhooks`);
    expect(hooks.map((h) => h.device_id)).toEqual([fresh.device_id]);
    // Off: the cron leaves even very old devices alone.
    await lastUsed(fresh.device_id, 400 * DAY);
    await runScheduled(off);
    expect((await db(env).all(`SELECT id FROM devices`)).length).toBe(1);
  });

  it("a delivered webhook keeps its device alive; a failing one doesn't", async () => {
    const hook = async (d: any, url: string) =>
      expect((await api(env, "POST", "/api/webhooks", { url, secret: "whsec_" + btoa("0123456789abcdef0123") }, d.token)).status).toBe(201);
    const working = await mint("read");
    const broken = await mint("read");
    const expired = await mint("read");
    await hook(working, "https://hooks.example.com/ok");
    await hook(broken, "https://hooks.example.com/down");
    await hook(expired, "https://hooks.example.com/ok");
    // DEVICE_IDLE_DAYS is 30, so 20 days unused is still live; 31 days is expired but not yet purged.
    await lastUsed(working.device_id, 20 * DAY);
    await lastUsed(broken.device_id, 20 * DAY);
    await lastUsed(expired.device_id, 31 * DAY);
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => new Response(null, { status: String(input).endsWith("/ok") ? 204 : 500 }));
    try {
      await deliver(env, eml({ from: "alice@example.net", subject: "Hi", text: "Hello" }));
    } finally {
      spy.mockRestore();
    }
    const used = async (id: string) =>
      Date.parse((await db(env).first<{ last_used_at: string }>(`SELECT last_used_at FROM devices WHERE id = ?`, id))!.last_used_at);
    expect(await used(working.device_id)).toBeGreaterThan(Date.now() - 60_000);
    expect(await used(broken.device_id)).toBeLessThan(Date.now() - 19 * DAY);
    // A delivery doesn't bring back a login that has already expired.
    expect(await used(expired.device_id)).toBeLessThan(Date.now() - 30 * DAY);
    expect((await api(env, "GET", "/api/status", undefined, expired.token)).status).toBe(401);
  });

  it("refuses an expired token at the hosted UI login too", async () => {
    const d = await mint();
    await lastUsed(d.device_id, 31 * DAY);
    const res = await worker.fetch(
      new Request("https://worker.example/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://worker.example" },
        body: JSON.stringify({ token: d.token }),
      }),
      env,
    );
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).code).toBe("TOKEN_EXPIRED");
  });
});

describe("setup page", () => {
  it("is ready with access emails and no admin token", async () => {
    const e = makeEnv({ API_TOKEN: undefined, AGENT_EMAIL: "claude@agent.mydomain.dev" }).env;
    const html = await (await api(e, "GET", "/", undefined, null)).text();
    expect(html).toContain("Configured.");
  });

  it("asks for access emails or an admin token when neither is set", async () => {
    const e = makeEnv({ API_TOKEN: undefined, ACCESS_EMAILS: "none" }).env;
    const html = await (await api(e, "GET", "/", undefined, null)).text();
    expect(html).toContain("Access emails (login)");
    expect(html).toContain("A few settings are still missing.");
  });
});
