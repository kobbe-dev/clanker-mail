import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { TOKEN, api, apiJson, b64, clearDb, db, deliver, eml, latest, makeEnv, row, runScheduled } from "./helpers";

const count = async (env: any, where = "1=1") =>
  (await db(env).first<{ n: number }>(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`))!.n;

describe("send: quota, failures, allowlist", () => {
  beforeEach(() => clearDb(makeEnv().env));

  it("reserves quota atomically under concurrency", async () => {
    const { env, sent } = makeEnv({ DAILY_SEND_LIMIT: "5" });
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        api(env, "POST", "/api/send", { to: `r${i}@example.net`, subject: "s", text: "t" }).then((r) => r.status),
      ),
    );
    expect(results.filter((s) => s === 200).length).toBe(5);
    expect(results.filter((s) => s === 429).length).toBe(5);
    expect(sent.length).toBe(5);
  });

  it("releases the reserved row when sending fails", async () => {
    const { env } = makeEnv({}, { fail: true });
    const r = await apiJson(env, "POST", "/api/send", { to: "a@example.net", subject: "s", text: "t" });
    expect(r.__status).toBe(502);
    expect(r.code).toBe("E_TEST_FAIL");
    expect(await count(env)).toBe(0);
  });

  it("enforces the recipient allowlist before sending", async () => {
    const { env, sent } = makeEnv({ ALLOWED_RECIPIENTS: "@ok.example" });
    const r = await apiJson(env, "POST", "/api/send", { to: "x@bad.example", subject: "s", text: "t" });
    expect(r.__status).toBe(403);
    expect(r.code).toBe("RECIPIENT_NOT_ALLOWED");
    expect(sent.length).toBe(0);
  });
});

describe("send: attachments", () => {
  beforeEach(() => clearDb(makeEnv().env));

  it("passes attachments to Email Sending and stores a copy", async () => {
    const { env, sent } = makeEnv();
    const r = await apiJson(env, "POST", "/api/send", {
      to: "a@example.net",
      subject: "files",
      text: "see attached",
      attachments: [{ filename: "notes.txt", type: "text/plain", content_b64: b64("hello file") }, { filename: "data.zip", content_b64: b64("xyz") }],
    });
    expect(r.__status).toBe(200);
    expect(r.attachments).toBe(2);
    const att = sent[0].attachments;
    expect(att.map((a: any) => [a.disposition, a.filename, a.type])).toEqual([
      ["attachment", "notes.txt", "text/plain"],
      ["attachment", "data.zip", "application/octet-stream"],
    ]);
    expect(new TextDecoder().decode(att[0].content)).toBe("hello file");
    expect(JSON.parse((await row(env, r.id)).attachments)).toEqual([
      { filename: "notes.txt", mime: "text/plain", size: 10 },
      { filename: "data.zip", mime: "application/octet-stream", size: 3 },
    ]);
    expect(new TextDecoder().decode(await (await api(env, "GET", `/api/messages/${r.id}/attachments/0`)).arrayBuffer())).toBe("hello file");
  });

  const bad: [string, any, number, string][] = [
    ["too many", Array.from({ length: 33 }, (_, i) => ({ filename: `f${i}.txt`, content_b64: b64("x") })), 400, "TOO_MANY_ATTACHMENTS"],
    ["too large", [{ filename: "big.pdf", content_b64: "A".repeat(Math.ceil((19 * 1024 * 1024 * 4) / 3)) }], 413, "ATTACHMENTS_TOO_LARGE"],
    ["path in filename", [{ filename: "../etc/passwd", content_b64: b64("x") }], 400, "BAD_ATTACHMENT"],
    ["invisible/bidi chars in filename", [{ filename: "run.exe\u200b", content_b64: b64("x") }], 400, "BAD_ATTACHMENT"],
    ["no content", [{ filename: "a.txt" }], 400, "BAD_ATTACHMENT"],
    ["broken base64", [{ filename: "a.txt", content_b64: "abcde" }], 400, "BAD_ATTACHMENT"],
  ];
  for (const [name, attachments, status, code] of bad) {
    it(`rejects ${name} before reserving quota`, async () => {
      const { env, sent } = makeEnv();
      const r = await apiJson(env, "POST", "/api/send", { to: "a@example.net", subject: "s", text: "t", attachments });
      expect([r.__status, r.code]).toEqual([status, code]);
      expect(sent.length).toBe(0);
      expect(await count(env)).toBe(0);
    });
  }

  it("allows all attachment extensions by default, and enforces ALLOWED_ATTACHMENT_EXT and BLOCKED_ATTACHMENT_EXT", async () => {
    const def = makeEnv().env;
    const okDef = await apiJson(def, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t",
      attachments: [{ filename: "tool.EXE", content_b64: b64("MZ") }, { filename: "README", content_b64: b64("hi") }],
    });
    expect(okDef.__status).toBe(200);

    for (const val of ["*", "all", "-"]) {
      const env = makeEnv({ ALLOWED_ATTACHMENT_EXT: val }).env;
      const ok = await apiJson(env, "POST", "/api/send", {
        to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "tool.exe", content_b64: b64("MZ") }],
      });
      expect(ok.__status).toBe(200);
    }

    const onlyPdf = makeEnv({ ALLOWED_ATTACHMENT_EXT: ".pdf" }).env;
    const okPdf = await apiJson(onlyPdf, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "doc.PDF", content_b64: b64("%PDF") }],
    });
    expect(okPdf.__status).toBe(200);
    const badTxt = await apiJson(onlyPdf, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "notes.txt", content_b64: b64("hi") }],
    });
    expect([badTxt.__status, badTxt.code]).toEqual([400, "ATTACHMENT_TYPE_BLOCKED"]);
    const badNoExt = await apiJson(onlyPdf, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "README", content_b64: b64("hi") }],
    });
    expect([badNoExt.__status, badNoExt.code]).toEqual([400, "ATTACHMENT_TYPE_BLOCKED"]);

    const none = makeEnv({ ALLOWED_ATTACHMENT_EXT: "none" }).env;
    const badPdf = await apiJson(none, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "doc.pdf", content_b64: b64("%PDF") }],
    });
    expect([badPdf.__status, badPdf.code]).toEqual([400, "ATTACHMENT_TYPE_BLOCKED"]);

    const blocked = makeEnv({ BLOCKED_ATTACHMENT_EXT: "exe, .bat" }).env;
    for (const name of ["run.EXE", "script.bat", "run.exe.", "run.exe ", "run.exe. ", ".exe"]) {
      const r = await apiJson(blocked, "POST", "/api/send", {
        to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: name, content_b64: b64("MZ") }],
      });
      expect([r.__status, r.code]).toEqual([400, "ATTACHMENT_TYPE_BLOCKED"]);
    }
    const okUnblocked = await apiJson(blocked, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t",
      attachments: [{ filename: "notes.txt", content_b64: b64("hi") }, { filename: "README", content_b64: b64("hi") }, { filename: ".gitignore", content_b64: b64("*") }],
    });
    expect(okUnblocked.__status).toBe(200);

    for (const val of ["none", "-"]) {
      const env = makeEnv({ BLOCKED_ATTACHMENT_EXT: val }).env;
      const ok = await apiJson(env, "POST", "/api/send", {
        to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "run.exe", content_b64: b64("MZ") }],
      });
      expect(ok.__status).toBe(200);
    }

    const blockAll = makeEnv({ BLOCKED_ATTACHMENT_EXT: "*" }).env;
    const badBlockAll = await apiJson(blockAll, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "README", content_b64: b64("hi") }],
    });
    expect([badBlockAll.__status, badBlockAll.code]).toEqual([400, "ATTACHMENT_TYPE_BLOCKED"]);

    const both = makeEnv({ ALLOWED_ATTACHMENT_EXT: "pdf,txt", BLOCKED_ATTACHMENT_EXT: "txt" }).env;
    const blockedWins = await apiJson(both, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "notes.txt", content_b64: b64("hi") }],
    });
    expect([blockedWins.__status, blockedWins.code]).toEqual([400, "ATTACHMENT_TYPE_BLOCKED"]);
    const allowedPasses = await apiJson(both, "POST", "/api/send", {
      to: "a@example.net", subject: "s", text: "t", attachments: [{ filename: "doc.pdf", content_b64: b64("%PDF") }],
    });
    expect(allowedPasses.__status).toBe(200);
  });
});

describe("forward", () => {
  beforeEach(() => clearDb(makeEnv().env));

  async function inbound(env: any, subject = "Invoice 42") {
    await deliver(
      env,
      eml({
        from: "Billing <billing@vendor.example>",
        subject,
        text: "Please pay.",
        html: "<p>Please <b>pay</b>.</p>",
        messageId: "orig@vendor.example",
        attachments: [{ filename: "invoice.pdf", type: "application/pdf", content: "%PDF-1.4 fake" }],
      }),
    );
    return latest(env);
  }

  it("forwards text, html and attachments as a new thread", async () => {
    const { env, sent } = makeEnv();
    const orig = await inbound(env);
    const r = await apiJson(env, "POST", "/api/send", { forward_id: orig.id, to: "boss@example.org", text: "FYI <see below>" });
    expect(r.__status).toBe(200);
    expect(r).toMatchObject({ subject: "Fwd: Invoice 42", attachments: 1, forwarded_from: orig.id, thread_id: r.id });
    const m = sent[0];
    expect(m.headers).toBeUndefined(); // no In-Reply-To / References
    expect(m.text).toBe(
      "FYI <see below>\n\n---------- Forwarded message ----------\nFrom: Billing <billing@vendor.example>\n" +
        `Date: ${orig.date}\nSubject: Invoice 42\nTo: claude@agent.example.com\n\nPlease pay.`,
    );
    expect(m.html).toContain("<p>FYI &lt;see below&gt;</p>");
    expect(m.html).toContain("<blockquote><p>Please <b>pay</b>.</p></blockquote>");
    expect(m.attachments[0].filename).toBe("invoice.pdf");
    expect(new TextDecoder().decode(m.attachments[0].content)).toBe("%PDF-1.4 fake");
    expect((await row(env, r.id)).forwarded_from).toBe(orig.id);
  });

  it("does not double the Fwd: prefix and can drop attachments", async () => {
    const { env, sent } = makeEnv();
    const orig = await inbound(env, "Fwd: Old news");
    const r = await apiJson(env, "POST", "/api/send", { forward_id: orig.id, to: "a@example.net", include_attachments: false });
    expect(r.subject).toBe("Fwd: Old news");
    expect(r.attachments).toBe(0);
    expect(sent[0].attachments).toBeUndefined();
    expect(sent[0].text.startsWith("---------- Forwarded message ----------")).toBe(true);
  });

  it("keeps an HTML-only note, also in the text part and for text-only originals", async () => {
    const { env, sent } = makeEnv();
    await deliver(env, eml({ from: "a@vendor.example", subject: "Plain", text: "Just text.", html: "" }));
    const orig = await latest(env);
    const r = await apiJson(env, "POST", "/api/send", { forward_id: orig.id, to: "a@example.net", html: "<p>FYI see below</p>" });
    expect(r.__status).toBe(200);
    expect(sent[0].text.startsWith("FYI see below\n\n---------- Forwarded message")).toBe(true);
    expect(sent[0].html).toContain("<p>FYI see below</p>");
    expect(sent[0].html).toContain("<blockquote>Just text.</blockquote>");
  });

  it("tells the caller to drop attachments when a forwarded one is blocked", async () => {
    const { env, sent } = makeEnv({ BLOCKED_ATTACHMENT_EXT: "js" });
    await deliver(env, eml({ from: "a@vendor.example", attachments: [{ filename: "run.js", type: "text/javascript", content: "x" }] }));
    const orig = await latest(env);
    const r = await apiJson(env, "POST", "/api/send", { forward_id: orig.id, to: "a@example.net" });
    expect([r.__status, r.code]).toEqual([400, "ATTACHMENT_TYPE_BLOCKED"]);
    expect(r.error).toContain("include_attachments=false");
    expect(sent.length).toBe(0);
    expect((await apiJson(env, "POST", "/api/send", { forward_id: orig.id, to: "a@example.net", include_attachments: false })).__status).toBe(200);
  });

  it("refuses oversized originals with FORWARD_TOO_LARGE", async () => {
    const { env, sent } = makeEnv();
    const orig = await inbound(env);
    const huge = [{ filename: "huge.bin", mime: "application/octet-stream", size: 19 * 1024 * 1024 }];
    await db(env).run("UPDATE messages SET attachments = ? WHERE id = ?", JSON.stringify(huge), orig.id);
    const r = await apiJson(env, "POST", "/api/send", { forward_id: orig.id, to: "a@example.net" });
    expect([r.__status, r.code]).toEqual([413, "FORWARD_TOO_LARGE"]);
    expect(r.error).toContain("include_attachments=false");
    expect(sent.length).toBe(0);
  });

  it("requires to and goes through the allowlist", async () => {
    const { env } = makeEnv({ ALLOWED_RECIPIENTS: "@ok.example" });
    const orig = await inbound(env);
    expect((await apiJson(env, "POST", "/api/send", { forward_id: orig.id })).__status).toBe(400);
    const r = await apiJson(env, "POST", "/api/send", { forward_id: orig.id, to: "evil@bad.example" });
    expect(r.code).toBe("RECIPIENT_NOT_ALLOWED");
    expect((await apiJson(env, "POST", "/api/send", { forward_id: orig.id, reply_to_id: orig.id, to: "x@ok.example" })).__status).toBe(400);
  });
});

describe("trash vs quota, purge", () => {
  beforeEach(() => clearDb(makeEnv().env));

  it("trashing sent mail does not refund quota", async () => {
    const { env } = makeEnv();
    const r = await apiJson(env, "POST", "/api/send", { to: "a@example.net", cc: "b@example.net,c@example.net", subject: "s", text: "t" });
    expect((await apiJson(env, "GET", "/api/status")).recipients_24h).toBe(3);
    await api(env, "DELETE", `/api/messages/${r.id}`);
    const s = await apiJson(env, "GET", "/api/status");
    expect(s.recipients_24h).toBe(3);
    expect(s.sent).toBe(0);
  });

  it("purges old trash: inbound rows go, outbound rows stay blank, recent trash is kept", async () => {
    const { env } = makeEnv();
    await deliver(env, eml({ subject: "old", attachments: [{ filename: "a.txt", type: "text/plain", content: "x" }] }));
    const oldIn = await latest(env);
    await deliver(env, eml({ subject: "recent" }));
    const recentIn = await latest(env);
    const out = await apiJson(env, "POST", "/api/send", { to: "a@example.net", subject: "s", text: "body", html: "<p>body</p>" });
    const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
    for (const id of [oldIn.id, out.id]) await db(env).run("UPDATE messages SET deleted_at = ? WHERE id = ?", old, id);
    await api(env, "DELETE", `/api/messages/${recentIn.id}`);

    await runScheduled(env);
    await runScheduled(env); // second run must be a no-op, not a loop

    expect(await row(env, oldIn.id)).toBeNull();
    expect(await env.BUCKET.get(`raw/${oldIn.id}.eml`)).toBeNull();
    expect(await env.BUCKET.get(`att/${oldIn.id}/0`)).toBeNull();
    const o = await row(env, out.id);
    expect(o).toMatchObject({ text_body: "", snippet: "", has_html: 0, recipient_count: 1 });
    expect(await env.BUCKET.get(`html/${out.id}.html`)).toBeNull();
    expect((await apiJson(env, "GET", "/api/status")).recipients_24h).toBe(1);
    expect(await row(env, recentIn.id)).not.toBeNull();
    expect(await env.BUCKET.get(`raw/${recentIn.id}.eml`)).not.toBeNull();
  });
});

describe("idempotent sends", () => {
  const body = { to: "a@example.net", subject: "Test", text: "Hello", idempotency_key: "order-1" };
  beforeEach(() => clearDb(makeEnv().env));

  it("serializes concurrent sends, replays the receipt, and rejects changed content", async () => {
    const { env, sent } = makeEnv({ DAILY_SEND_LIMIT: "1" });
    const send = () => apiJson(env, "POST", "/api/send", body);
    const results = await Promise.all([send(), send()]);
    const receipt = results.find((r) => r.__status === 200);
    expect(receipt.id).toBeTruthy();
    expect(results.every((r) => r.id === receipt.id || r.code === "SEND_PENDING")).toBe(true);
    expect(await send()).toEqual(receipt);
    expect((await apiJson(env, "POST", "/api/send", { ...body, text: "changed" })).code).toBe("IDEMPOTENCY_CONFLICT");
    expect(sent).toHaveLength(1);
  });

  it("releases validation failures and expires old keys", async () => {
    const { env, sent } = makeEnv();
    expect((await api(env, "POST", "/api/send", { ...body, to: "" })).status).toBe(400);
    expect((await api(env, "POST", "/api/send", body)).status).toBe(200);
    await db(env).run("UPDATE send_keys SET created_at = '2000-01-01'");
    expect((await api(env, "POST", "/api/send", body)).status).toBe(200);
    expect(sent).toHaveLength(2);
  });

  it("allows a retry after configuration is repaired before dispatch", async () => {
    const { env, sent } = makeEnv();
    expect((await api({ ...env, AGENT_EMAIL: "" }, "POST", "/api/send", body)).status).toBe(500);
    expect((await api(env, "POST", "/api/send", body)).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("never converts a string false to reply-all", async () => {
    const { env, sent } = makeEnv();
    expect((await api(env, "POST", "/api/send", { ...body, reply_all: "false" })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });
});

it("retains the key if dispatch fails with an uncertain outcome", async () => {
  const { env } = makeEnv({}, { fail: true });
  const body = { to: "a@example.net", subject: "Test", text: "Hi", idempotency_key: "uncertain" };
  expect((await api(env, "POST", "/api/send", body)).status).toBe(502);
  expect((await apiJson(env, "POST", "/api/send", body)).code).toBe("SEND_PENDING");
});

it("shares a key across header and JSON requests only for the same caller", async () => {
  const { env, sent } = makeEnv();
  await clearDb(env);
  const body = { to: "a@example.net", subject: "Test", text: "Hello" };
  const res = await worker.fetch(new Request("https://worker.example/api/send", {
    method: "POST",
    headers: { authorization: "Bearer " + TOKEN, "Idempotency-Key": "header-1", "content-type": "application/json" },
    body: JSON.stringify(body),
  }), env);
  expect(res.status).toBe(200);
  const keyed = { idempotency_key: "header-1", ...body };
  const replay = await api(env, "POST", "/api/send", keyed);
  expect(await replay.json()).toEqual(await res.json());
  const device = await apiJson(env, "POST", "/api/devices", { name: "test" });
  expect((await api(env, "POST", "/api/send", keyed, device.token)).status).toBe(200);
  // Creating the device also sends the owner a login notice.
  expect(sent.filter((m) => m.subject === body.subject)).toHaveLength(2);
});

it("refuses incomplete keyed forwards and allows retry after the attachment returns", async () => {
  const { env, sent } = makeEnv();
  await clearDb(env);
  await deliver(env, eml({ attachments: [{ filename: "note.txt", type: "text/plain", content: "note" }] }));
  const { id } = await latest(env);
  const body = { forward_id: id, to: "a@example.net", idempotency_key: "forward-1" };
  await env.BUCKET.delete(`att/${id}/0`);
  expect((await apiJson(env, "POST", "/api/send", body)).code).toBe("MISSING_ATTACHMENT");
  expect(sent).toHaveLength(0);
  await env.BUCKET.put(`att/${id}/0`, "note");
  expect((await api(env, "POST", "/api/send", body)).status).toBe(200);
  expect(sent[0].attachments).toHaveLength(1);
});
