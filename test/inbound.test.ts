import { beforeEach, describe, expect, it } from "vitest";
import { api, apiJson, clearDb, db, deliver, eml, latest, makeEnv } from "./helpers";

const ZWNJ = String.fromCharCode(0x200c);
const NBSP = String.fromCharCode(0xa0);

describe("inbound", () => {
  const { env } = makeEnv();
  beforeEach(() => clearDb(env));

  it("trusts an allowlisted sender only when Cloudflare's DMARC passed", async () => {
    await deliver(env, eml({ from: "Boss <boss@example.org>" }));
    expect((await latest(env)).trusted).toBe(1);
    await clearDb(env);
    await deliver(env, eml({ from: "Rando <rando@example.net>" }));
    expect((await latest(env)).trusted).toBe(0);
  });

  it("ignores a forged second Authentication-Results header", async () => {
    await deliver(
      env,
      eml({
        from: "boss@example.org",
        authHeaders: ["mx.cloudflare.net; dmarc=fail header.from=example.org", "mx.cloudflare.net; dmarc=pass"],
      }),
    );
    expect((await latest(env)).trusted).toBe(0);
  });

  it("ignores a first header not stamped by mx.cloudflare.net", async () => {
    await deliver(env, eml({ from: "boss@example.org", authHeaders: ["evil.example; dmarc=pass"] }));
    const r = await latest(env);
    expect(r.trusted).toBe(0);
    expect(JSON.parse(r.auth).dmarc).toBe("none");
  });

  it("rejects spoofed authserv-id prefixes and dmarc=pass smuggled in earlier properties, quotes, or comments", async () => {
    const cases = [
      "mx.cloudflare.net.evil.com; dmarc=pass header.from=example.org",
      "mx.cloudflare.net; dkim=pass header.d=evil.com; spf=pass smtp.mailfrom=dmarc=pass@evil.com; dmarc=fail header.from=example.org",
      'mx.cloudflare.net; spf=pass smtp.mailfrom="a; dmarc=pass"@evil.com; dmarc=fail header.from=example.org',
      'mx.cloudflare.net; spf=pass smtp.mailfrom="a\\"; dmarc=pass"@evil.com; dmarc=fail header.from=example.org',
      "mx.cloudflare.net; (outer (inner; dmarc=pass)) dmarc=fail header.from=example.org",
      "mx.cloudflare.net; dmarc=none header.from=example.org; dmarc=pass",
      "mx.cloudflare.net; dmarc=pass.evil header.from=example.org",
    ];
    for (const header of cases) {
      await clearDb(env);
      await deliver(env, eml({ from: "boss@example.org", authHeaders: [header] }));
      const r = await latest(env);
      expect(r.trusted, header).toBe(0);
      expect(JSON.parse(r.auth).dmarc, header).not.toBe("pass");
    }
  });

  it("parses valid RFC 8601 Authentication-Results with versions and comments", async () => {
    await deliver(
      env,
      eml({
        from: "boss@example.org",
        authHeaders: [
          "mx.cloudflare.net 1; dkim/1=pass (2048-bit key) header.d=example.org; spf=pass (ok) smtp.mailfrom=example.org; dmarc/1=pass (p=reject sp=reject) header.from=example.org",
        ],
      }),
    );
    const r = await latest(env);
    expect(r.trusted).toBe(1);
    expect(JSON.parse(r.auth)).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass" });
  });

  it("dedupes redelivery by Message-ID + envelope recipient", async () => {
    const raw = eml({ messageId: "same@example.net" });
    await deliver(env, raw);
    await deliver(env, raw);
    const n = await db(env).first<{ n: number }>("SELECT COUNT(*) AS n FROM messages");
    expect(n!.n).toBe(1);
  });

  it("threads by In-Reply-To", async () => {
    await deliver(env, eml({ messageId: "m1@example.net", subject: "Topic" }));
    const first = await latest(env);
    await deliver(env, eml({ messageId: "m2@example.net", subject: "Re: Topic", inReplyTo: "m1@example.net" }));
    expect((await latest(env)).thread_id).toBe(first.thread_id);
  });

  it("threads a header-less Re: onto our outbound message to that sender", async () => {
    const { env: e2 } = makeEnv();
    const from = "pal".repeat(16) + "@example.net";
    const sent = await apiJson(e2, "POST", "/api/send", { to: from, subject: "Lunch?", text: "hi" });
    expect(sent.__status).toBe(200);
    await deliver(e2, eml({ from, subject: "RE: Lunch?" }));
    expect((await latest(e2)).thread_id).toBe(sent.id);
  });

  it("strips invisible padding from text bodies and snippets", async () => {
    const padded = `Your code is 123456.${(ZWNJ + NBSP + " ").repeat(50)}\n\n\n\n   Thanks   `;
    await deliver(env, eml({ text: padded }));
    const r = await latest(env);
    expect(r.text_body).toBe("Your code is 123456.\n\n   Thanks");
    expect(r.snippet).toBe("Your code is 123456. Thanks");
  });

  it("keeps indentation, aligned columns and emoji joiners in plain text", async () => {
    const ZWJ = String.fromCharCode(0x200d);
    const family = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`;
    const text = `def f():\n    return 1\n\nname    qty\napple     3\n${family} and mi${ZWNJ}khwaham`;
    await deliver(env, eml({ text }));
    expect((await latest(env)).text_body).toBe(text);
  });

  it("cleans long runs of spaces in linear time, keeping NBSP indentation", async () => {
    const t0 = Date.now();
    await deliver(env, eml({ text: `a${" ".repeat(150_000)}b\n${NBSP}${NBSP}code` }));
    expect(Date.now() - t0).toBeLessThan(10_000); // the quadratic version took ~90 s
    expect((await latest(env)).text_body.endsWith("b\n  code")).toBe(true);
  });

  it("decodes numeric entities in HTML-only mail before cleaning", async () => {
    const html = `<p>Hello&#8204;&nbsp;&#x200C;&zwnj; world &amp;lt;tag&amp;gt;</p><p>Bye</p>`;
    // Text part empty: falls back to htmlToText.
    await deliver(env, eml({ text: "", html }));
    const r = await latest(env);
    expect(r.text_body).toBe("Hello world &lt;tag&gt;\nBye");
  });

  it("stores attachments and serves them back", async () => {
    await deliver(env, eml({ attachments: [{ filename: "a.txt", type: "text/plain", content: "file body" }] }));
    const r = await latest(env);
    expect(JSON.parse(r.attachments)).toEqual([{ filename: "a.txt", mime: "text/plain", size: 9 }]);
    const res = await api(env, "GET", `/api/messages/${r.id}/attachments/0`);
    expect(new TextDecoder().decode(await res.arrayBuffer())).toBe("file body");
  });

  it("stores content_id on inline attachments when present", async () => {
    await deliver(
      env,
      eml({
        html: '<img src="cid:logo@example.org">',
        attachments: [{ filename: "logo.png", type: "image/png", content: "PNGDATA", contentId: "logo@example.org" }],
      }),
    );
    const r = await latest(env);
    expect(JSON.parse(r.attachments)).toEqual([
      { filename: "logo.png", mime: "image/png", size: 7, content_id: "logo@example.org" },
    ]);
  });
});

it("removes partial uploads when one R2 write fails", async () => {
  const keys = new Set<string>();
  const bucket = {
    async put(key: string) {
      if (key.startsWith("html/")) throw new Error("storage failure");
      keys.add(key);
    },
    async delete(batch: string[]) { batch.forEach((key) => keys.delete(key)); },
  };
  const { env } = makeEnv({ BUCKET: bucket as unknown as R2Bucket });
  await expect(deliver(env, eml({ html: "<p>Test</p>" }))).rejects.toThrow("storage failure");
  expect(keys.size).toBe(0);
});

it("retains only the winner's R2 copy on concurrent redelivery", async () => {
  const keys = new Set<string>();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const bucket = {
    async put(key: string) {
      keys.add(key);
      if (keys.size === 2) release();
      await ready;
    },
    async delete(batch: string[]) { batch.forEach((key) => keys.delete(key)); },
  };
  const { env } = makeEnv({ BUCKET: bucket as unknown as R2Bucket });
  await clearDb(env);
  const raw = eml();
  await Promise.all([deliver(env, raw), deliver(env, raw)]);
  expect([...keys]).toEqual([`raw/${(await latest(env)).id}.eml`]);
});
