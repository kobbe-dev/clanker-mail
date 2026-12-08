import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { api, apiJson, db, deliver, eml, latest, makeEnv, runScheduled } from "./helpers";
import type { Env } from "../src/index";

const pass = (d: string) => `mx.cloudflare.net; dkim=pass header.d=${d}; spf=pass smtp.mailfrom=${d}; dmarc=pass header.from=${d}`;
const DASH = "https://dash.cloudflare.com/?to=/:account/email-service/";

async function clear(e: Env) {
  await db(e).batch(["DELETE FROM messages"], ["DELETE FROM devices"], ["DELETE FROM setup_checks"]);
}

/** A device row approved by `approvedBy`; returns its bearer token. */
async function device(e: Env, approvedBy: string): Promise<string> {
  const res = await api(e, "POST", "/api/devices", { name: "box" });
  const d: any = await res.json();
  await db(e).run("UPDATE devices SET approved_by = ? WHERE id = ?", approvedBy, d.device_id);
  return d.token;
}

async function reply(e: Env, from: string, subject: string, o: { dmarc?: boolean; inReplyTo?: string } = {}) {
  const domain = from.split("@")[1];
  await deliver(
    e,
    eml({
      from,
      subject,
      inReplyTo: o.inReplyTo,
      authHeaders: [o.dmarc === false ? `mx.cloudflare.net; dmarc=fail header.from=${domain}` : pass(domain)],
      text: "works",
    }),
    { from, to: "claude@agent.example.com" },
  );
}

describe("setup page deep links", () => {
  it("links each dashboard step to its Cloudflare page and names this Worker, without settings or DB reads", async () => {
    const { env } = makeEnv({ AGENT_EMAIL: "claude@agent.mydomain.dev" });
    // The page must render without touching the mailbox.
    const noDb = { ...env, MAILBOX: new Proxy({}, { get: () => { throw new Error("mailbox read on the public page"); } }) } as unknown as Env;
    const res = await worker.fetch(new Request("https://clanker-mail.someone.workers.dev/"), noDb);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain(`href="${DASH}sending"`);
    expect(html).toContain(`href="${DASH}routing"`);
    expect(html).toContain("<code>clanker-mail</code> (this Worker)");
    expect(html).toContain("<b>Routing Rules → Create address</b>");
    expect(html).toContain("just for the agent");
    expect(html).toContain("clanker-mail setup-check");
    expect(html).not.toContain("mydomain.dev");
  });

  it("doesn't guess the Worker's name from a preview URL", async () => {
    const { env } = makeEnv();
    const html = await (await worker.fetch(new Request("https://abcd1234-clanker-mail.someone.workers.dev/"), env)).text();
    expect(html).not.toContain("<code>abcd1234-clanker-mail</code>");
    expect(html).toContain("→ this Worker.");
  });

  it("links the secrets page from a missing setting, and says 'this Worker' on a custom domain", async () => {
    const { env } = makeEnv({ AGENT_EMAIL: "none" });
    const html = await (await api(env, "GET", "/", undefined, null)).text();
    expect(html).toContain('href="https://dash.cloudflare.com/?to=/:account/workers-and-pages"');
    expect(html).toContain("→ this Worker.");
    expect(html).not.toContain("(this Worker)");
  });
});

describe("setup check", () => {
  const { env, sent } = makeEnv();
  beforeEach(async () => {
    sent.length = 0;
    await clear(env);
  });

  it("needs a token: the public can't make the Worker send", async () => {
    expect((await api(env, "POST", "/api/setup-check", {}, null)).status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it("mails the first full trusted address, and a trusted reply ticks it off without reaching the inbox", async () => {
    const res = await api(env, "POST", "/api/setup-check", {});
    expect(res.status).toBe(201);
    const c: any = await res.json();
    expect(c).toMatchObject({ to: "boss@example.org", from: "claude@agent.example.com", status: "waiting" });
    expect(c.links.sending).toBe(`${DASH}sending`);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["boss@example.org"]);
    expect(sent[0].subject).toBe(c.subject);
    const code = c.subject.match(/setup check (\S+)$/)[1];
    expect((await latest(env, "out")).id).toBe(c.sent_id); // in sent, and on the quota

    await reply(env, "boss@example.org", `Re: clanker-mail setup check ${code}`);
    expect(await latest(env)).toBeNull(); // consumed
    const v = await apiJson(env, "GET", `/api/setup-check/${c.id}`);
    expect(v).toMatchObject({ status: "replied", reply: { from: "boss@example.org", dmarc: "pass", trusted: true } });
  });

  it("matches a reply by In-Reply-To when the subject lost the code", async () => {
    const c: any = await (await api(env, "POST", "/api/setup-check", {})).json();
    const row = await db(env).first<any>("SELECT message_id FROM setup_checks WHERE id = ?", c.id);
    await reply(env, "boss@example.org", "Re: your test", { inReplyTo: row.message_id });
    expect((await apiJson(env, "GET", `/api/setup-check/${c.id}`)).status).toBe("replied");
  });

  it("In-Reply-To alone doesn't count for mail that failed DMARC: it's stored as usual", async () => {
    const c: any = await (await api(env, "POST", "/api/setup-check", {})).json();
    const row = await db(env).first<any>("SELECT message_id FROM setup_checks WHERE id = ?", c.id);
    await reply(env, "boss@example.org", "Re: your test", { inReplyTo: row.message_id, dmarc: false });
    expect((await latest(env)).subject).toBe("Re: your test");
    expect((await apiJson(env, "GET", `/api/setup-check/${c.id}`)).status).toBe("waiting");
  });

  it("records a reply that failed DMARC as untrusted", async () => {
    const c: any = await (await api(env, "POST", "/api/setup-check", {})).json();
    const code = c.subject.match(/setup check (\S+)$/)[1];
    await reply(env, "boss@example.org", `Re: clanker-mail setup check ${code}`, { dmarc: false });
    expect(await apiJson(env, "GET", `/api/setup-check/${c.id}`)).toMatchObject({
      status: "replied",
      reply: { dmarc: "fail", trusted: false },
    });
  });

  it("counts a direct reply with the code from another ACCESS_EMAILS address, and says who replied", async () => {
    const c: any = await (await api(env, "POST", "/api/setup-check", {})).json();
    expect(c.to).toBe("boss@example.org");
    const code = c.subject.match(/setup check (\S+)$/)[1];
    const row = await db(env).first<any>("SELECT message_id FROM setup_checks WHERE id = ?", c.id);
    await reply(env, "someone@trusted.example", `VS: clanker-mail setup check ${code}`, { inReplyTo: row.message_id });
    expect(await latest(env)).toBeNull(); // consumed
    expect(await apiJson(env, "GET", `/api/setup-check/${c.id}`)).toMatchObject({
      status: "replied",
      reply: { from: "someone@trusted.example", dmarc: "pass", trusted: true },
    });
  });

  it("In-Reply-To alone counts only from the address the test went to", async () => {
    const c: any = await (await api(env, "POST", "/api/setup-check", {})).json();
    const row = await db(env).first<any>("SELECT message_id FROM setup_checks WHERE id = ?", c.id);
    await reply(env, "someone@trusted.example", "Re: a real question", { inReplyTo: row.message_id });
    expect((await latest(env)).subject).toBe("Re: a real question"); // stored, not swallowed
    expect((await apiJson(env, "GET", `/api/setup-check/${c.id}`)).status).toBe("waiting");
  });

  it("a reply to a forwarded test mail from another trusted address is real mail, not the check", async () => {
    const c: any = await (await api(env, "POST", "/api/setup-check", {})).json();
    const code = c.subject.match(/setup check (\S+)$/)[1];
    // Answers the forward (whatever its subject prefix, or none), not the test mail.
    for (const subject of [`Re: Fwd: clanker-mail setup check ${code}`, `Re: clanker-mail setup check ${code}`]) {
      await reply(env, "someone@trusted.example", subject, { inReplyTo: "<the-forward@trusted.example>" });
      expect((await latest(env)).subject).toBe(subject);
    }
    await reply(env, "someone@trusted.example", `Re: clanker-mail setup check ${code}`); // no In-Reply-To at all
    expect((await latest(env)).from_addr).toBe("someone@trusted.example");
    expect((await apiJson(env, "GET", `/api/setup-check/${c.id}`)).status).toBe("waiting");
    // The address the test went to still counts with just the code.
    await reply(env, "boss@example.org", `Re: Fwd: clanker-mail setup check ${code}`);
    expect((await apiJson(env, "GET", `/api/setup-check/${c.id}`)).status).toBe("replied");
  });

  it("ignores the code from an address outside ACCESS_EMAILS: that mail is stored as usual", async () => {
    const c: any = await (await api(env, "POST", "/api/setup-check", {})).json();
    const code = c.subject.match(/setup check (\S+)$/)[1];
    await reply(env, "stranger@else.example", `Re: clanker-mail setup check ${code}`);
    expect((await latest(env)).from_addr).toBe("stranger@else.example");
    expect((await apiJson(env, "GET", `/api/setup-check/${c.id}`)).status).toBe("waiting");
  });

  it("only mails addresses you already trust in full", async () => {
    for (const to of ["stranger@else.example", "someone@trusted.example", "claude@agent.example.com"]) {
      const res = await api(env, "POST", "/api/setup-check", { to });
      expect(res.status).toBe(400);
      expect(await res.json<any>()).toMatchObject({ code: "SETUP_CHECK_RECIPIENT", links: { routing: `${DASH}routing` } });
    }
    const none = await api(makeEnv({ ACCESS_EMAILS: "@trusted.example" }).env, "POST", "/api/setup-check", {});
    expect(none.status).toBe(409);
    expect(sent).toHaveLength(0);
  });

  it("defaults to the address that approved this machine, even under a @domain entry", async () => {
    const token = await device(env, "someone@trusted.example");
    const res = await api(env, "POST", "/api/setup-check", {}, token);
    expect(res.status).toBe(201);
    expect((await res.json<any>()).to).toBe("someone@trusted.example");
  });

  it("goes out at most once per 2 minutes", async () => {
    expect((await api(env, "POST", "/api/setup-check", {})).status).toBe(201);
    const again = await api(env, "POST", "/api/setup-check", {});
    expect(again.status).toBe(429);
    expect((await again.json<any>()).code).toBe("SETUP_CHECK_BUSY");
    expect(sent).toHaveLength(1);
  });

  it("caps the day at 10", async () => {
    const old = new Date(Date.now() - 3_600_000).toISOString();
    for (let i = 0; i < 10; i++) {
      await db(env).run(
        "INSERT INTO setup_checks (id, code, to_addr, requested_by, created_at, expires_at) VALUES (?, ?, 'boss@example.org', 'admin-token', ?, ?)",
        `old${i}`, `CODE${i}`, old, old,
      );
    }
    const res = await api(env, "POST", "/api/setup-check", {});
    expect(res.status).toBe(429);
    expect((await res.json<any>()).error).toMatch(/10 test mails a day/);
    // Still the daily cap, not "try again in Ns", when the last one was also recent.
    await db(env).run("UPDATE setup_checks SET created_at = ? WHERE id = 'old0'", new Date().toISOString());
    expect((await (await api(env, "POST", "/api/setup-check", {})).json<any>()).error).toMatch(/10 test mails a day/);
  });

  it("a failed send frees the slot and reports the binding's error code with the links", async () => {
    const failing = makeEnv({}, { fail: true }).env;
    const res = await api(failing, "POST", "/api/setup-check", {});
    expect(res.status).toBe(502);
    expect(await res.json<any>()).toMatchObject({ code: "E_TEST_FAIL", links: { sending: `${DASH}sending` } });
    expect((await api(env, "POST", "/api/setup-check", {})).status).toBe(201);
  });

  it("respects ALLOWED_RECIPIENTS", async () => {
    const res = await api(makeEnv({ ALLOWED_RECIPIENTS: "none" }).env, "POST", "/api/setup-check", {});
    expect(res.status).toBe(403);
    expect((await res.json<any>()).code).toBe("RECIPIENT_NOT_ALLOWED");
  });

  it("expired checks say so, unknown ids 404, and the cron purges old rows", async () => {
    const past = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await db(env).run(
      "INSERT INTO setup_checks (id, code, to_addr, requested_by, created_at, expires_at) VALUES ('gone', 'GONECODE', 'boss@example.org', 'admin-token', ?, ?)",
      past, past,
    );
    expect((await apiJson(env, "GET", "/api/setup-check/gone")).status).toBe("expired");
    expect((await api(env, "GET", "/api/setup-check/nope")).status).toBe(404);
    await runScheduled(env);
    expect((await api(env, "GET", "/api/setup-check/gone")).status).toBe(404);
  });
});
