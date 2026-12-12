import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { MAX_WAITERS, MAX_WAIT_MS } from "../src/mailbox";
import { api, apiJson, db, deliver, eml, insertRow, makeEnv } from "./helpers";
import type { Env } from "../src/index";

const CF_PASS = "mx.cloudflare.net; dkim=pass header.d=example.org; spf=pass smtp.mailfrom=example.org; dmarc=pass header.from=example.org";

async function clear(e: Env) {
  await db(e).batch(["DELETE FROM messages"], ["DELETE FROM pairings"], ["DELETE FROM devices"]);
}

/** The query `clanker-mail wait` sends, held open for `waitMs`. Resolves to [ms taken, ids]. */
async function waitList(e: Env, params: Record<string, string>, waitMs: number): Promise<[number, string[], number]> {
  const started = Date.now();
  const q = new URLSearchParams({ folder: "inbox", unread: "1", limit: "200", ...params, wait_ms: String(waitMs) });
  const res = await api(e, "GET", `/api/messages?${q}`);
  const data: any = await res.json();
  return [Date.now() - started, (data.messages ?? []).map((m: any) => m.id), res.status];
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("GET /api/messages?wait_ms (the wait feature)", () => {
  const { env } = makeEnv();
  beforeEach(() => clear(env));

  it("is held open and answers as soon as a matching mail is stored", async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const pending = waitList(env, { subject: "code", since }, 20_000);
    await tick(100);
    await deliver(env, eml({ subject: "Weekly news" })); // stored, but not a match: keeps waiting
    await tick(100);
    await deliver(env, eml({ subject: "Your code is 4711" }));
    const [ms, ids, status] = await pending;
    expect(status).toBe(200);
    expect(ids).toHaveLength(1);
    expect((await db(env).first<any>("SELECT subject FROM messages WHERE id = ?", ids[0])).subject).toBe("Your code is 4711");
    expect(ms).toBeLessThan(5000);
  });

  it("waits for the entire long subject even when a prefix already matches", async () => {
    const prefix = "a".repeat(65);
    const subject = prefix + "b";
    const created_at = new Date().toISOString();
    await insertRow(env, { id: "prefix1111", created_at, subject: prefix + "c" });
    const pending = waitList(env, { subject }, 3000);
    await tick(100);
    await insertRow(env, { id: "match11111", created_at, subject });
    const [, ids, status] = await pending;
    expect(status).toBe(200);
    expect(ids).toEqual(["match11111"]);
  });

  it("answers at once when something already matches, newest first", async () => {
    const since = new Date(Date.now() - 60_000).toISOString();
    await insertRow(env, { id: "older11111", created_at: new Date(Date.now() - 2000).toISOString(), subject: "code 1" });
    await insertRow(env, { id: "newer11111", created_at: new Date(Date.now() - 1000).toISOString(), subject: "code 2" });
    const [ms, ids] = await waitList(env, { subject: "code", since }, 20_000);
    expect(ids).toEqual(["newer11111", "older11111"]);
    expect(ms).toBeLessThan(5000);
  });

  it("returns an empty list when the time runs out", async () => {
    const [ms, ids, status] = await waitList(env, { from: "nobody@example.net", since: new Date().toISOString() }, 300);
    expect(status).toBe(200);
    expect(ids).toEqual([]);
    expect(ms).toBeGreaterThanOrEqual(250);
  });

  it("only counts mail newer than since (server clock), and unread", async () => {
    await insertRow(env, { id: "before1111", created_at: new Date(Date.now() - 60_000).toISOString(), subject: "code" });
    const since = new Date(Date.now() - 1000).toISOString();
    const pending = waitList(env, { subject: "code", since }, 20_000);
    await tick(100);
    // Marking an old match unread again is a write, but it's older than since: still waiting.
    await db(env).run("UPDATE messages SET is_read = 0 WHERE id = 'before1111'");
    await tick(100);
    await deliver(env, eml({ subject: "code 2" }));
    const [, ids] = await pending;
    expect(ids).toHaveLength(1);
    expect(ids).not.toContain("before1111");
  });

  it(`holds at most ${MAX_WAITERS} requests; past that, a wait answers at once`, async () => {
    const since = new Date().toISOString();
    const held = Array.from({ length: MAX_WAITERS }, () => waitList(env, { from: "held@example.net", since }, 1500));
    await tick(200);
    const [ms, ids] = await waitList(env, { from: "extra@example.net", since }, 1500);
    expect(ids).toEqual([]);
    expect(ms).toBeLessThan(1000);
    await Promise.all(held);
  });

  it("rejects a bad wait_ms", async () => {
    const r = await apiJson(env, "GET", "/api/messages?wait_ms=soon");
    expect(r.__status).toBe(400);
    expect((await apiJson(env, "GET", "/api/messages?wait_ms=1000&q=invoice")).__status).toBe(400);
    expect(MAX_WAIT_MS).toBe(60_000);
  });
});

async function post(e: Env, path: string, body?: unknown) {
  const res = await worker.fetch(
    new Request(`https://worker.example${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    e,
  );
  const data: any = await res.json();
  data.__status = res.status;
  return data;
}

describe("POST /pair/poll with wait_ms", () => {
  const { env } = makeEnv();
  beforeEach(() => clear(env));

  it("advertises max_wait_ms, holds the poll, and hands out the token the moment the code is approved", async () => {
    const s = await post(env, "/pair/start", { name: "laptop" });
    expect(s.max_wait_ms).toBe(MAX_WAIT_MS);
    const started = Date.now();
    const poll = post(env, "/pair/poll", { poll_secret: s.poll_secret, wait_ms: 20_000 });
    await tick(150);
    await deliver(env, eml({ from: "boss@example.org", subject: s.code, authHeaders: [CF_PASS] }), {
      from: "boss@example.org",
      to: "claude@agent.example.com",
    });
    const p = await poll;
    expect(p.status).toBe("approved");
    expect(p.token).toMatch(/^cm_/);
    expect(p.approved_by).toBe("boss@example.org");
    expect(Date.now() - started).toBeLessThan(5000);
    // Claimed exactly once.
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret, wait_ms: 1000 })).__status).toBe(410);
  });

  it("a newer poll replaces a held one, which then never claims (its client may be gone)", async () => {
    const s = await post(env, "/pair/start", { name: "laptop" });
    // A held poll whose connection got cut on the way: the Worker doesn't know, and keeps it waiting.
    const orphan = post(env, "/pair/poll", { poll_secret: s.poll_secret, wait_ms: 20_000 });
    await tick(150);
    // The CLI asks again (here polling, with wait_ms 0).
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret, wait_ms: 0 })).status).toBe("pending");
    const o = await orphan;
    expect(o).toMatchObject({ status: "pending", superseded: true });
    await deliver(env, eml({ from: "boss@example.org", subject: s.code, authHeaders: [CF_PASS] }), {
      from: "boss@example.org",
      to: "claude@agent.example.com",
    });
    // The token is still there for the client that's asking.
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret, wait_ms: 0 })).status).toBe("approved");
  });

  it("returns pending when the wait runs out", async () => {
    const s = await post(env, "/pair/start", { name: "laptop" });
    const started = Date.now();
    const p = await post(env, "/pair/poll", { poll_secret: s.poll_secret, wait_ms: 300 });
    expect(p.status).toBe("pending");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });

  it("doesn't wait on an unknown or expired login", async () => {
    const started = Date.now();
    const p = await post(env, "/pair/poll", { poll_secret: "cfp_nope", wait_ms: 20_000 });
    expect(p.__status).toBe(410);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("without wait_ms answers at once, as before", async () => {
    const s = await post(env, "/pair/start", { name: "laptop" });
    const started = Date.now();
    expect((await post(env, "/pair/poll", { poll_secret: s.poll_secret })).status).toBe("pending");
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
