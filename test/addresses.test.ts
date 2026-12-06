import { beforeEach, describe, expect, it } from "vitest";
import { apiJson, clearDb, deliver, eml, latest, makeEnv, row, SELF_ADDR } from "./helpers";

const DOMAIN = "agent.example.com";
const subjects = (r: any) => r.messages.map((m: any) => m.subject).sort();

/** Deliver one message to `envelopeTo` and return its stored row. */
async function receive(env: any, envelopeTo: string, o: Parameters<typeof eml>[0] = {}) {
  await deliver(env, eml(o), { from: "sender@example.net", to: envelopeTo });
  return latest(env);
}

describe("addresses: inbound", () => {
  beforeEach(() => clearDb(makeEnv().env));

  it("keeps all mail in one inbox and names the address only when it isn't FROM_ADDRESS", async () => {
    const { env } = makeEnv();
    await receive(env, SELF_ADDR, { subject: "mine" });
    await receive(env, `Research@${DOMAIN}`, { subject: "theirs" });
    const r = await apiJson(env, "GET", "/api/messages");
    expect(r.messages.map((m: any) => [m.subject, m.delivered_to])).toEqual([
      ["theirs", `research@${DOMAIN}`],
      ["mine", undefined],
    ]);
    expect(r.messages[0]).not.toHaveProperty("envelope_to");
    // Single messages and threads say so too.
    const id = r.messages[0].id;
    expect((await apiJson(env, "GET", `/api/messages/${id}`)).delivered_to).toBe(`research@${DOMAIN}`);
    expect((await apiJson(env, "GET", `/api/threads/${id}`)).messages[0].delivered_to).toBe(`research@${DOMAIN}`);
    expect((await apiJson(env, "GET", `/api/messages/${r.messages[1].id}`))).not.toHaveProperty("delivered_to");
  });

  it("to= matches an address and its +tags; a +tag matches only itself", async () => {
    const { env } = makeEnv();
    await receive(env, `research@${DOMAIN}`, { subject: "plain" });
    await receive(env, `research+signup@${DOMAIN}`, { subject: "tagged" });
    await receive(env, `researcher@${DOMAIN}`, { subject: "other" });
    await receive(env, SELF_ADDR, { subject: "self" });
    expect(subjects(await apiJson(env, "GET", `/api/messages?to=Research@${DOMAIN}`))).toEqual(["plain", "tagged"]);
    expect(subjects(await apiJson(env, "GET", `/api/messages?to=research%2Bsignup@${DOMAIN}`))).toEqual(["tagged"]);
    // LIKE metacharacters in the address are literal.
    expect(subjects(await apiJson(env, "GET", `/api/messages?to=r_search@${DOMAIN}`))).toEqual([]);
    expect((await apiJson(env, "GET", "/api/messages?to=research")).__status).toBe(400);
  });
});

describe("addresses: sending", () => {
  beforeEach(() => clearDb(makeEnv().env));
  const base = { to: "a@example.net", subject: "s", text: "t" };

  it("sends from FROM_ADDRESS by default and from any address on the domain on request", async () => {
    const { env, sent } = makeEnv();
    const a = await apiJson(env, "POST", "/api/send", base);
    expect(a.from).toBe(SELF_ADDR);
    const b = await apiJson(env, "POST", "/api/send", { ...base, from: `Research+gh@${DOMAIN}` });
    expect(b.from).toBe(`research+gh@${DOMAIN}`);
    expect(sent.map((m) => m.from)).toEqual([
      { email: SELF_ADDR, name: "Claude" },
      { email: `research+gh@${DOMAIN}`, name: "Claude" },
    ]);
    expect((await row(env, b.id)).from_addr).toBe(`research+gh@${DOMAIN}`);
  });

  it("refuses a from address outside the domain or malformed", async () => {
    const { env, sent } = makeEnv();
    for (const from of [
      "research@other.example",
      `research@attacker.example@${DOMAIN}`,
      `a b@${DOMAIN}`,
      `x\r\nBcc: v@${DOMAIN}`,
      `"q"@${DOMAIN}`,
      `.claude@${DOMAIN}`,
      `a..b@${DOMAIN}`,
      `claude.@${DOMAIN}`,
      DOMAIN,
    ]) {
      const r = await apiJson(env, "POST", "/api/send", { ...base, from });
      expect([from, r.__status, r.code]).toEqual([from, 403, "SENDER_NOT_ALLOWED"]);
    }
    expect(sent.length).toBe(0);
  });

  it("replies from the exact address the original was delivered to", async () => {
    const { env, sent } = makeEnv();
    const m = await receive(env, `research+signup@${DOMAIN}`);
    const r = await apiJson(env, "POST", "/api/send", { reply_to_id: m.id, text: "thanks" });
    expect([r.__status, r.from]).toEqual([200, `research+signup@${DOMAIN}`]);
    expect(sent[0].from.email).toBe(`research+signup@${DOMAIN}`);
    // A follow-up to our own reply keeps that address too.
    const r2 = await apiJson(env, "POST", "/api/send", { reply_to_id: r.id, text: "also" });
    expect(r2.from).toBe(`research+signup@${DOMAIN}`);
    // An explicit from wins.
    const r3 = await apiJson(env, "POST", "/api/send", { reply_to_id: m.id, from: SELF_ADDR, text: "x" });
    expect(r3.from).toBe(SELF_ADDR);
  });

  it("reply-all drops every address on our domain but keeps other people", async () => {
    const { env, sent } = makeEnv();
    const raw = eml({ from: "Boss <boss@example.org>" }).replace(
      `To: ${SELF_ADDR}`,
      `To: research@${DOMAIN}, Research+x@${DOMAIN}, ${SELF_ADDR}\r\nCc: sales@${DOMAIN}, pal@example.net, x@sub.${DOMAIN}`,
    );
    await deliver(env, raw, { from: "boss@example.org", to: `research@${DOMAIN}` });
    const m = await latest(env);
    const r = await apiJson(env, "POST", "/api/send", { reply_to_id: m.id, reply_all: true, text: "ok" });
    expect(r.from).toBe(`research@${DOMAIN}`);
    expect(sent[0].to).toEqual(["boss@example.org"]);
    expect(sent[0].cc).toEqual(["pal@example.net", `x@sub.${DOMAIN}`]);
  });
});
