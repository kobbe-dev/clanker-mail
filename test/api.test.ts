import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { api, apiJson, clearDb, db, deliver, eml, insertRow, latest, makeEnv } from "./helpers";

describe("auth + status", () => {
  const { env } = makeEnv();

  it("rejects missing or wrong tokens", async () => {
    expect((await api(env, "GET", "/api/status", undefined, null)).status).toBe(401);
    expect((await api(env, "GET", "/api/status", undefined, "nope")).status).toBe(401);
  });

  it("reports api_version and features", async () => {
    const s = await apiJson(env, "GET", "/api/status");
    expect(s.api_version).toBe(7);
    expect(s.features).toEqual([
      "filters",
      "cursor",
      "attachments",
      "forward",
      "trash",
      "bulk",
      "addresses",
      "address-list",
      "devices",
      "setup-check",
      "wait",
      "drafts",
      "webhooks",
      "scopes",
      "mcp",
      "doctor",
      "idempotency",
    ]);
    expect(s.drafts).toBe(0);
    expect(s.webhooks).toBe(0);
    expect(s.webhook_configured).toBe(false);
    expect(s.webhook_signed).toBe(false);
    expect(s.from_name).toBe("Claude");
  });

  it("rejects a malformed JSON body with 400", async () => {
    const res = await worker.fetch(
      new Request("https://w/api/send", { method: "POST", headers: { authorization: "Bearer testtoken-0123456789" }, body: "{" }),
      env,
    );
    expect(res.status).toBe(400);
  });
});

describe("list filters", () => {
  const { env } = makeEnv();
  beforeEach(async () => {
    await clearDb(env);
    await deliver(env, eml({ from: "Vend <account@vend.example>", subject: "Your code 1234", text: "code inside" }));
    await deliver(env, eml({ from: "news@shop.example", subject: "Sale", text: "big sale, code SAVE" }));
    await deliver(
      env,
      eml({ from: "boss@example.org", subject: "Report", attachments: [{ filename: "r.pdf", type: "application/pdf", content: "%PDF" }] }),
    );
  });
  const ids = async (qs: string) => (await apiJson(env, "GET", `/api/messages?${qs}`)).messages.map((m: any) => m.subject);

  it("from= filters on sender address, case-insensitively", async () => {
    expect(await ids("from=VEND")).toEqual(["Your code 1234"]);
  });

  it("subject= only matches the subject, not the body", async () => {
    expect(await ids("subject=code")).toEqual(["Your code 1234"]);
    expect((await ids("q=code")).sort()).toEqual(["Sale", "Your code 1234"]);
  });

  it.each([48, 49, 66])("matches the full %i-character subject substring", async (length) => {
    const term = "a".repeat(length - 1) + "b";
    const subject = "Before " + term + " after";
    await deliver(env, eml({ subject }));
    expect(await ids("subject=" + term.toUpperCase())).toEqual([subject]);
    expect(await ids("subject=" + term.slice(0, -1) + "c")).toEqual([]);
  });

  it("keeps Unicode case and treats %, _ and backslash literally in subject and search", async () => {
    const term = "雪".repeat(17) + "É%_\\End";
    await insertRow(env, { id: "literal001", created_at: new Date().toISOString(), subject: term });
    for (const key of ["subject", "q"]) {
      const match = (value: string) => ids(new URLSearchParams({ [key]: value }).toString());
      expect(await match(term.replace("End", "END"))).toEqual([term]);
      expect(await match(term.replace("É", "é"))).toEqual([]);
      expect(await match(term.replace("nd", "%d"))).toEqual([]);
      expect(await match(term.replace("nd", "_d"))).toEqual([]);
      expect(await match(term.replace("\\", ""))).toEqual([]);
    }
  });

  it("combines a long sender substring and a long quoted body phrase", async () => {
    const sender = "a".repeat(50) + "_team";
    const phrase = "invoice number " + "4".repeat(50);
    await deliver(env, eml({ from: sender + "@example.net", subject: "Invoice", text: phrase }));
    const search = (from: string, text: string) => ids(new URLSearchParams({ from, q: '"' + text + '"' }).toString());
    expect(await search(sender.toUpperCase(), phrase)).toEqual(["Invoice"]);
    expect(await search(sender + "x", phrase)).toEqual([]);
    expect(await search(sender, phrase + "5")).toEqual([]);
  });

  it("q= needs every word somewhere, in any order and field; quotes keep a phrase", async () => {
    expect(await ids("q=sale%20news")).toEqual(["Sale"]); // body word + sender
    expect(await ids("q=SAVE%20big")).toEqual(["Sale"]); // out of order
    expect(await ids("q=code%20boss")).toEqual([]);
    expect(await ids(`q=${encodeURIComponent('"big sale"')}`)).toEqual(["Sale"]);
    expect(await ids(`q=${encodeURIComponent('"sale big"')}`)).toEqual([]);
    expect(await ids(`q=${encodeURIComponent('"big sale')}`)).toEqual(["Sale"]); // a stray opening quote is dropped
    expect(await ids(`q=${encodeURIComponent('sale"')}`)).toEqual([]); // a quote inside a word is searched for
    expect(await ids(`q=${encodeURIComponent('sale" "big')}`)).toEqual([]); // both kept: "big has no closing quote...
    expect(await ids(`q=${encodeURIComponent('news "big')}`)).toEqual(["Sale"]); // ...so its opening quote goes
  });

  it("filters combine with AND", async () => {
    expect(await ids("q=code&from=shop")).toEqual(["Sale"]);
    expect(await ids("q=code&from=boss")).toEqual([]);
  });

  it("has_attachment=1", async () => {
    expect(await ids("has_attachment=1")).toEqual(["Report"]);
  });

  it("since= keeps newer rows only", async () => {
    expect(await ids(`since=${new Date(Date.now() + 60_000).toISOString()}`)).toEqual([]);
    expect((await ids(`since=2000-01-01T00:00:00Z`)).length).toBe(3);
  });

  it("trashed messages leave every folder except trash", async () => {
    const r = await latest(env);
    expect((await api(env, "DELETE", `/api/messages/${r.id}`)).status).toBe(200);
    for (const f of ["inbox", "all", "archived", "sent"]) expect(await ids(`folder=${f}`)).not.toContain(r.subject);
    expect(await ids("folder=trash")).toEqual([r.subject]);
    expect((await apiJson(env, "GET", `/api/threads/${r.thread_id}`)).__status).toBe(404);
    expect((await apiJson(env, "GET", `/api/threads/${r.thread_id}?include_deleted=1`)).messages.length).toBe(1);
  });

  it("rejects an unknown folder", async () => {
    expect((await api(env, "GET", "/api/messages?folder=spam")).status).toBe(400);
  });
});

describe("cursor paging", () => {
  const { env } = makeEnv();
  beforeEach(async () => {
    await clearDb(env);
    // Five rows, three sharing one millisecond: `before=` alone would skip some.
    const t = "2026-12-01T10:00:00.000Z";
    for (const id of ["aaaa", "bbbb", "cccc"]) await insertRow(env, { id, created_at: t });
    await insertRow(env, { id: "dddd", created_at: "2026-12-01T11:00:00.000Z" });
    await insertRow(env, { id: "eeee", created_at: "2026-12-01T09:00:00.000Z" });
  });

  it("walks every row exactly once across same-ms ties", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const r = await apiJson(env, "GET", `/api/messages?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      seen.push(...r.messages.map((m: any) => m.id));
      cursor = r.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(["dddd", "cccc", "bbbb", "aaaa", "eeee"]);
  });

  it("omits next_cursor on a short page", async () => {
    const r = await apiJson(env, "GET", "/api/messages?limit=50");
    expect(r.messages.length).toBe(5);
    expect(r.next_cursor).toBeUndefined();
  });

  it("cursor takes precedence over before", async () => {
    const r = await apiJson(
      env,
      "GET",
      `/api/messages?before=2000-01-01T00:00:00Z&cursor=${encodeURIComponent("2026-12-01T10:00:00.000Z|bbbb")}`,
    );
    expect(r.messages.map((m: any) => m.id)).toEqual(["aaaa", "eeee"]);
  });

  it("before= still works alone", async () => {
    const r = await apiJson(env, "GET", `/api/messages?before=2026-12-01T10:00:00.000Z`);
    expect(r.messages.map((m: any) => m.id)).toEqual(["eeee"]);
  });

  it("rejects a malformed cursor", async () => {
    expect((await api(env, "GET", "/api/messages?cursor=nope")).status).toBe(400);
  });
});

describe("trash + bulk", () => {
  const { env } = makeEnv();
  beforeEach(() => clearDb(env));

  it("DELETE is idempotent and PATCH deleted:false restores", async () => {
    await insertRow(env, { id: "t1", created_at: new Date().toISOString() });
    const a = await apiJson(env, "DELETE", "/api/messages/t1");
    expect(a.deleted_at).toBeTruthy();
    const b = await apiJson(env, "DELETE", "/api/messages/t1");
    expect(b.deleted_at).toBe(a.deleted_at);
    const c = await apiJson(env, "PATCH", "/api/messages/t1", { deleted: false });
    expect(c.deleted_at).toBeNull();
    expect((await api(env, "DELETE", "/api/messages/missing")).status).toBe(404);
  });

  it("bulk updates in chunks and reports missing ids", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) {
      const id = `bulk${String(i).padStart(3, "0")}`;
      ids.push(id);
      await insertRow(env, { id, created_at: new Date(Date.now() - i).toISOString() });
    }
    const r = await apiJson(env, "POST", "/api/messages/bulk", { ids: [...ids, "nosuch"], set: { is_read: true, archived: true } });
    expect(r).toMatchObject({ updated: 120, missing: ["nosuch"] });
    const n = await db(env).first<any>("SELECT COUNT(*) AS n FROM messages WHERE is_read = 1 AND archived = 1");
    expect(n.n).toBe(120);
    const d = await apiJson(env, "POST", "/api/messages/bulk", { ids: ids.slice(0, 3), set: { deleted: true } });
    expect(d.updated).toBe(3);
    expect((await apiJson(env, "GET", "/api/messages?folder=trash")).messages.length).toBe(3);
  });

  it("bulk validates input", async () => {
    expect((await api(env, "POST", "/api/messages/bulk", { ids: [], set: { is_read: true } })).status).toBe(400);
    expect((await api(env, "POST", "/api/messages/bulk", { ids: ["a"], set: {} })).status).toBe(400);
    const many = Array.from({ length: 501 }, (_, i) => `id${i}`);
    expect((await api(env, "POST", "/api/messages/bulk", { ids: many, set: { is_read: true } })).status).toBe(400);
  });
});

describe("drafts", () => {
  const { env, sent } = makeEnv();
  beforeEach(async () => {
    sent.length = 0;
    await clearDb(env);
  });

  it("creates, lists, reads, updates, deletes, and counts drafts in status", async () => {
    const created = await apiJson(env, "POST", "/api/drafts", {
      to: "Alice@Example.com, bob@example.com",
      subject: "Q4 notes",
      text: "First draft body",
    });
    expect(created.id).toMatch(/^[a-km-np-z2-9]{10}$/);
    expect(created.to).toEqual(["alice@example.com", "bob@example.com"]);
    expect(created.subject).toBe("Q4 notes");
    expect(created.text).toBe("First draft body");

    const st = await apiJson(env, "GET", "/api/status");
    expect(st.drafts).toBe(1);

    const list = await apiJson(env, "GET", "/api/drafts");
    expect(list.drafts).toHaveLength(1);
    expect(list.drafts[0].id).toBe(created.id);
    expect(list.drafts[0].snippet).toContain("First draft body");
    expect(list.drafts[0].text).toBeUndefined();

    const full = await apiJson(env, "GET", `/api/drafts/${created.id}`);
    expect(full.text).toBe("First draft body");

    const updated = await apiJson(env, "PATCH", `/api/drafts/${created.id}`, {
      subject: "Q4 final",
      text: "Updated body",
    });
    expect(updated.subject).toBe("Q4 final");
    expect(updated.text).toBe("Updated body");
    expect(updated.to).toEqual(["alice@example.com", "bob@example.com"]);

    const del = await apiJson(env, "DELETE", `/api/drafts/${created.id}`);
    expect(del).toMatchObject({ deleted: created.id, __status: 200 });
    expect((await api(env, "GET", `/api/drafts/${created.id}`)).status).toBe(404);
    expect((await apiJson(env, "GET", "/api/status")).drafts).toBe(0);
  });

  it("validates draft fields and rejects invalid types or oversized html", async () => {
    expect((await api(env, "POST", "/api/drafts", { to: 123 })).status).toBe(400);
    expect((await api(env, "POST", "/api/drafts", { to: [123] })).status).toBe(400);
    expect((await api(env, "POST", "/api/drafts", { subject: { bad: true } })).status).toBe(400);
    expect((await api(env, "POST", "/api/drafts", { reply_to_id: "a", forward_id: "b" })).status).toBe(400);
    expect((await api(env, "POST", "/api/drafts", { html: "x".repeat(500_001) })).status).toBe(413);
  });

  it("sends a draft and deletes it on success, or restores it on failure", async () => {
    const incomplete = await apiJson(env, "POST", "/api/drafts", { subject: "No recipient", text: "hi" });
    expect((await api(env, "POST", `/api/drafts/${incomplete.id}/send`, {})).status).toBe(400);
    // Draft must still exist after a failed send.
    expect((await api(env, "GET", `/api/drafts/${incomplete.id}`)).status).toBe(200);

    await apiJson(env, "PATCH", `/api/drafts/${incomplete.id}`, { to: "alice@example.com" });
    const res = await apiJson(env, "POST", `/api/drafts/${incomplete.id}/send`, {});
    expect(res.to).toEqual(["alice@example.com"]);
    expect(sent).toHaveLength(1);
    // Draft is deleted after successful send.
    expect((await api(env, "GET", `/api/drafts/${incomplete.id}`)).status).toBe(404);
  });
});

it("doctor checks R2 without sending or exposing object names", async () => {
  const { env, sent } = makeEnv();
  expect(await apiJson(env, "GET", "/api/doctor")).toEqual({ r2: true, __status: 200 });
  const unavailable = { async list() { throw new Error("offline"); } } as unknown as R2Bucket;
  expect((await apiJson({ ...env, BUCKET: unavailable }, "GET", "/api/doctor")).r2).toBe(false);
  expect(sent).toHaveLength(0);
});
