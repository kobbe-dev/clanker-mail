import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { api, apiJson, clearDb, db, deliver, eml, latest, makeEnv, SELF_ADDR } from "./helpers";
import { decodeStandardSecret } from "../src/webhook";

interface CapturedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  rawBody: string;
  body: any;
}

function mockWebhookFetch(
  responder: (call: CapturedCall) => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ event_id: "evt_1" }), { status: 202 }),
) {
  const calls: CapturedCall[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const call: CapturedCall = {
      url,
      method: init?.method ?? "GET",
      headers,
      rawBody,
      body: rawBody ? JSON.parse(rawBody) : null,
    };
    calls.push(call);
    return responder(call);
  });
  return { calls, spy };
}

async function computeHmacBase64(keyBytes: Uint8Array, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
  let bin = "";
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function computeHmacHex(secret: string, msg: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function pairDevice(e: Env, name: string, scope?: "read" | "full") {
  const startRes = await worker.fetch(
    new Request("https://worker.example/pair/start", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
      body: JSON.stringify({ name, ...(scope ? { scope } : {}) }),
    }),
    e,
  );
  const s: any = await startRes.json();
  expect(startRes.status).toBe(200);
  await deliver(e, eml({ from: "boss@example.org", subject: s.code }), { from: "boss@example.org", to: SELF_ADDR });
  const pollRes = await worker.fetch(
    new Request("https://worker.example/pair/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ poll_secret: s.poll_secret }),
    }),
    e,
  );
  const p: any = await pollRes.json();
  expect(pollRes.status).toBe(200);
  expect(p.status).toBe("approved");
  return p as { device_id: string; device_name: string; scope: "read" | "full"; token: string };
}

// 32-byte synthetic Standard Webhooks secrets.
const STD_SECRET = "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
const STD_SECRET_2 = "whsec_ZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1NDMyMTA=";
const WEBHOOK_URL = "https://hooks.example.org/inbound/a";

describe("scoped pairing & read-only enforcement", () => {
  const { env, sent } = makeEnv();
  beforeEach(async () => {
    sent.length = 0;
    await clearDb(env);
    await db(env).batch(["DELETE FROM devices"], ["DELETE FROM pairings"]);
  });
  afterEach(() => vi.restoreAllMocks());

  it("pairs a read-scoped device, reports scope everywhere, and enforces read-only permissions", async () => {
    const dev = await pairDevice(env, "Reader App", "read");
    expect(dev.scope).toBe("read");
    // Alert email includes scope.
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("Scope:       read (inbox & webhooks only, no sending)");

    // /api/status reports scope + features.
    const stRes = await api(env, "GET", "/api/status", undefined, dev.token);
    expect(stRes.status).toBe(200);
    const st: any = await stRes.json();
    expect(st.auth).toEqual({ kind: "device", device_id: dev.device_id, device_name: "Reader App", scope: "read" });
    expect(st.features).toContain("webhooks");
    expect(st.features).toContain("scopes");

    // /api/devices lists scope.
    const listRes = await api(env, "GET", "/api/devices", undefined, dev.token);
    expect(listRes.status).toBe(200);
    const list: any = await listRes.json();
    expect(list.devices[0]).toMatchObject({ id: dev.device_id, scope: "read", current: true });

    // Deliver an inbound email and create a draft (via admin) to test read vs mutate.
    await deliver(env, eml({ from: "alice@example.net", subject: "Hi", text: "Hello" }));
    const msg = await latest(env);
    const draft = await apiJson(env, "POST", "/api/drafts", { to: "alice@example.net", subject: "Re: Hi", text: "Hey" });

    // GET /api/* allowed (and GET /api/messages/:id does not flip is_read for read-scoped device).
    expect((await api(env, "GET", "/api/messages", undefined, dev.token)).status).toBe(200);
    expect((await api(env, "GET", `/api/messages/${msg.id}`, undefined, dev.token)).status).toBe(200);
    expect((await latest(env)).is_read).toBe(0);
    expect((await api(env, "GET", `/api/threads/${msg.thread_id}`, undefined, dev.token)).status).toBe(200);
    expect((await api(env, "GET", "/api/drafts", undefined, dev.token)).status).toBe(200);
    expect((await api(env, "GET", `/api/drafts/${draft.id}`, undefined, dev.token)).status).toBe(200);

    // Mutations, sending, minting, and revoking other devices return 403 INSUFFICIENT_SCOPE.
    const other = await apiJson(env, "POST", "/api/devices", { name: "other" });
    const blocked: [string, string, unknown][] = [
      ["POST", "/api/send", { to: "alice@example.net", subject: "No", text: "Nope" }],
      ["POST", `/api/drafts/${draft.id}/send`, {}],
      ["POST", "/api/drafts", { subject: "No" }],
      ["PATCH", `/api/drafts/${draft.id}`, { subject: "Edit" }],
      ["DELETE", `/api/drafts/${draft.id}`, undefined],
      ["PATCH", `/api/messages/${msg.id}`, { is_read: true }],
      ["DELETE", `/api/messages/${msg.id}`, undefined],
      ["POST", "/api/messages/bulk", { ids: [msg.id], set: { archived: true } }],
      ["POST", "/api/devices", { name: "sneaky" }],
      ["DELETE", `/api/devices/${other.device_id}`, undefined],
      ["POST", "/api/setup-check", {}],
      ["POST", "/api/webhook/test", {}],
    ];
    for (const [m, p, b] of blocked) {
      const r = await api(env, m, p, b, dev.token);
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(((await r.json()) as any).code, `${m} ${p}`).toBe("INSUFFICIENT_SCOPE");
    }

    // Read-scoped device CAN manage its own webhooks and revoke itself.
    const whRes = await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: STD_SECRET }, dev.token);
    expect(whRes.status).toBe(201);
    const wh: any = await whRes.json();
    expect(wh.device_id).toBe(dev.device_id);

    const revRes = await api(env, "DELETE", "/api/devices/self", undefined, dev.token);
    expect(revRes.status).toBe(200);
    expect(await revRes.json()).toEqual({ revoked: dev.device_id, self: true });

    // Revoking the device also deleted its webhook.
    const adminWh = await apiJson(env, "GET", "/api/webhooks");
    expect(adminWh.webhooks).toEqual([]);
  });

  it("rejects invalid scope values in /pair/start", async () => {
    const res = await worker.fetch(
      new Request("https://worker.example/pair/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "bad", scope: "admin" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
  });
});

describe("device-owned /api/webhooks & Standard Webhooks delivery", () => {
  const { env } = makeEnv();
  beforeEach(async () => {
    await clearDb(env);
    await db(env).batch(["DELETE FROM devices"], ["DELETE FROM pairings"]);
  });
  afterEach(() => vi.restoreAllMocks());

  it("creates, lists, isolates per device, delivers signed events, and deletes webhooks", async () => {
    const devA = await pairDevice(env, "Service A", "read");
    const devB = await pairDevice(env, "Service B", "full");

    // Validation checks: scheme, SSRF/private hosts, credentials, weak/oversized secrets, unknown events.
    for (const badUrl of [
      "ftp://bad",
      "http://hooks.example.org/plain",
      "https://user:pass@hooks.example.org/auth",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/hook",
      "https://192.168.1.1/hook",
      "https://[::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://service.internal/hook",
    ]) {
      expect((await api(env, "POST", "/api/webhooks", { url: badUrl, secret: STD_SECRET }, devA.token)).status, badUrl).toBe(400);
    }
    expect((await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: "not-whsec" }, devA.token)).status).toBe(400);
    expect((await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: "whsec_YQ==" }, devA.token)).status).toBe(400);
    expect(
      (await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: `whsec_${"A".repeat(300)}` }, devA.token)).status,
    ).toBe(400);
    expect((await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: STD_SECRET, events: ["bad.event"] }, devA.token)).status).toBe(400);

    // devA registers default events; devB registers email.received only.
    const whA = (await (await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: STD_SECRET }, devA.token)).json()) as any;
    expect(whA).toMatchObject({
      device_id: devA.device_id,
      url: WEBHOOK_URL,
      events: ["email.received", "draft.created", "draft.updated"],
    });
    expect(whA.secret).toBeUndefined();

    const urlB = "https://hooks.example.org/inbound/b";
    const whB = (await (
      await api(env, "POST", "/api/webhooks", { url: urlB, secret: STD_SECRET_2, events: ["email.received"] }, devB.token)
    ).json()) as any;

    // Isolation: devA only sees whA, cannot delete whB; admin sees both.
    expect(((await (await api(env, "GET", "/api/webhooks", undefined, devA.token)).json()) as any).webhooks.map((w: any) => w.id)).toEqual([whA.id]);
    expect((await api(env, "DELETE", `/api/webhooks/${whB.id}`, undefined, devA.token)).status).toBe(404);
    expect((await apiJson(env, "GET", "/api/webhooks")).webhooks).toHaveLength(2);

    // Inbound email fans out to both whA and whB with each webhook's own Standard Webhooks signature.
    const { calls } = mockWebhookFetch();
    await deliver(
      env,
      eml({
        from: "Boss Person <boss@example.org>",
        subject: "Quarterly Review",
        text: "Please check the attached report.",
        headers: ["Cc: team@example.org"],
        attachments: [{ filename: "q4.pdf", type: "application/pdf", content: "%PDF-1.4" }],
      }),
      { from: "boss@example.org", to: "claude+work@agent.example.com" },
    );

    expect(calls).toHaveLength(2);
    const stored = await latest(env);
    const callA = calls.find((c) => c.url === WEBHOOK_URL)!;
    const callB = calls.find((c) => c.url === urlB)!;
    expect(callA).toBeTruthy();
    expect(callB).toBeTruthy();

    for (const [call, secret] of [
      [callA, STD_SECRET],
      [callB, STD_SECRET_2],
    ] as const) {
      expect(call.headers["webhook-id"]).toBe(`email.received:${stored.id}`);
      expect(call.headers["idempotency-key"]).toBe(`email.received:${stored.id}`);
      expect(call.headers["webhook-timestamp"]).toMatch(/^\d+$/);
      expect(call.headers["x-clanker-mail-event"]).toBe("email.received");
      const key = decodeStandardSecret(secret)!;
      const expectedSig = `v1,${await computeHmacBase64(key, `${call.headers["webhook-id"]}.${call.headers["webhook-timestamp"]}.${call.rawBody}`)}`;
      expect(call.headers["webhook-signature"]).toBe(expectedSig);
      expect(call.headers["x-clanker-mail-signature"]).toBeUndefined();
      expect(call.body).toEqual({
        event: "email.received",
        id: stored.id,
        thread_id: stored.thread_id,
        from: "boss@example.org",
        from_name: "Boss Person",
        to: [SELF_ADDR],
        cc: ["team@example.org"],
        envelope_to: "claude+work@agent.example.com",
        subject: "Quarterly Review",
        text: "Please check the attached report.",
        snippet: "Please check the attached report.",
        trusted: true,
        dmarc: "pass",
        received_at: stored.created_at,
        attachments: [{ index: 0, filename: "q4.pdf", content_type: "application/pdf", size: 8 }],
      });
    }

    // Draft created/updated only goes to whA (whB only subscribed to email.received).
    calls.length = 0;
    const created = await apiJson(env, "POST", "/api/drafts", {
      reply_to_id: stored.id,
      to: "boss@example.org",
      cc: "team@example.org",
      subject: "Re: Quarterly Review",
      text: "Draft v1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(WEBHOOK_URL);
    expect(calls[0].body).toEqual({
      event: "draft.created",
      id: created.id,
      to: ["boss@example.org"],
      cc: ["team@example.org"],
      subject: "Re: Quarterly Review",
      text: "Draft v1",
      reply_to_id: stored.id,
      forward_id: null,
      created_at: created.created_at,
      updated_at: created.updated_at,
    });

    const updated = await apiJson(env, "PATCH", `/api/drafts/${created.id}`, { text: "Draft v2" });
    expect(calls).toHaveLength(2);
    expect(calls[1].headers["webhook-id"]).toMatch(new RegExp(`^draft\\.updated:${created.id}:`));
    expect(calls[1].body).toMatchObject({ event: "draft.updated", id: created.id, text: "Draft v2" });

    // POST /api/webhooks/:id/test works for owning device, 404 for another device, 502 on upstream failure.
    calls.length = 0;
    const testRes = await api(env, "POST", `/api/webhooks/${whA.id}/test`, undefined, devA.token);
    expect(testRes.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.event).toBe("webhook.test");
    expect((await api(env, "POST", `/api/webhooks/${whB.id}/test`, undefined, devA.token)).status).toBe(404);

    vi.restoreAllMocks();
    mockWebhookFetch(() => new Response("moved", { status: 307, headers: { location: "https://other.example.org" } }));
    const redirectRes = await api(env, "POST", `/api/webhooks/${whA.id}/test`, undefined, devA.token);
    expect(redirectRes.status).toBe(502);
    expect(((await redirectRes.json()) as any).status).toBe(307);

    // Device can delete its own webhook.
    expect((await api(env, "DELETE", `/api/webhooks/${whA.id}`, undefined, devA.token)).status).toBe(200);
    expect(((await (await api(env, "GET", "/api/webhooks", undefined, devA.token)).json()) as any).webhooks).toEqual([]);
  });

  it("does not fire duplicate webhooks on redelivery, retries once on 5xx, and does not retry on 4xx", async () => {
    const dev = await pairDevice(env, "Service", "read");
    await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: STD_SECRET }, dev.token);

    let attempt = 0;
    const { calls } = mockWebhookFetch(() => {
      attempt++;
      return new Response("err", { status: attempt === 1 ? 500 : 202 });
    });

    const raw = eml({ messageId: "once@example.net", subject: "Retry then dedupe" });
    await deliver(env, raw);
    expect(calls).toHaveLength(2);
    expect(calls[0].headers["webhook-id"]).toBe(calls[1].headers["webhook-id"]);

    // Redelivery is deduped and fires nothing.
    await deliver(env, raw);
    expect(calls).toHaveLength(2);

    // 4xx does not retry.
    vi.restoreAllMocks();
    const { calls: calls400 } = mockWebhookFetch(() => new Response("bad", { status: 400 }));
    await deliver(env, eml({ subject: "No retry 400" }));
    expect(calls400).toHaveLength(1);
  });

  it("also supports optional env WEBHOOK_URL / WEBHOOK_SECRET fallback and /api/webhook/test", async () => {
    const { env: envWh } = makeEnv({ WEBHOOK_URL, WEBHOOK_SECRET: "plain-secret-value" });
    const s = await apiJson(envWh, "GET", "/api/status");
    expect(s.webhook_configured).toBe(true);
    expect(s.webhook_signed).toBe(true);
    expect(JSON.stringify(s)).not.toContain(WEBHOOK_URL);

    const { calls } = mockWebhookFetch();
    await deliver(envWh, eml({ subject: "Env webhook" }));
    expect(calls).toHaveLength(1);
    expect(calls[0].headers["webhook-signature"]).toBeUndefined();
    expect(calls[0].headers["x-clanker-mail-signature"]).toBe(
      `sha256=${await computeHmacHex("plain-secret-value", calls[0].rawBody)}`,
    );

    const testOk = await apiJson(envWh, "POST", "/api/webhook/test");
    expect(testOk.__status).toBe(200);
    expect(testOk.ok).toBe(true);

    // Unconfigured env WEBHOOK_URL returns 409, and WEBHOOK_SECRET without WEBHOOK_URL reports webhook_signed: false.
    const { env: envSecretOnly } = makeEnv({ WEBHOOK_SECRET: "plain-secret-value" });
    const stOnly = await apiJson(envSecretOnly, "GET", "/api/status");
    expect(stOnly.webhook_configured).toBe(false);
    expect(stOnly.webhook_signed).toBe(false);
    expect((await api(envSecretOnly, "POST", "/api/webhook/test")).status).toBe(409);
  });

  it("enforces duplicate URL rejection, per-device limits, draft.sent/deleted events, and text truncation", async () => {
    const dev = await apiJson(env, "POST", "/api/devices", { name: "Admin-minted Reader", scope: "read" });
    expect(dev.scope).toBe("read");

    // Duplicate URL for same device returns 409.
    expect(
      (await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: STD_SECRET, events: ["email.received", "draft.sent", "draft.deleted"] }, dev.token))
        .status,
    ).toBe(201);
    expect((await api(env, "POST", "/api/webhooks", { url: WEBHOOK_URL, secret: STD_SECRET }, dev.token)).status).toBe(409);

    // Per-device cap (5) returns 429 WEBHOOK_LIMIT.
    for (let i = 2; i <= 5; i++) {
      expect((await api(env, "POST", "/api/webhooks", { url: `https://hooks.example.org/inbound/${i}`, secret: STD_SECRET }, dev.token)).status).toBe(201);
    }
    const over = await api(env, "POST", "/api/webhooks", { url: "https://hooks.example.org/inbound/6", secret: STD_SECRET }, dev.token);
    expect(over.status).toBe(429);
    expect(((await over.json()) as any).code).toBe("WEBHOOK_LIMIT");

    // draft.sent and draft.deleted events fire with expected payloads; long inbound text is truncated.
    const { calls } = mockWebhookFetch();
    const d1 = await apiJson(env, "POST", "/api/drafts", { to: "boss@example.org", subject: "Send me", text: "Body" });
    const sentRes = await apiJson(env, "POST", `/api/drafts/${d1.id}/send`, {});
    expect(sentRes.__status).toBe(200);
    expect(calls.some((c) => c.body.event === "draft.sent" && c.body.message_id === sentRes.id && c.body.thread_id === sentRes.thread_id)).toBe(true);

    const d2 = await apiJson(env, "POST", "/api/drafts", { to: "boss@example.org", subject: "Delete me", text: "Body" });
    await apiJson(env, "DELETE", `/api/drafts/${d2.id}`);
    expect(calls.some((c) => c.body.event === "draft.deleted" && c.body.id === d2.id)).toBe(true);

    calls.length = 0;
    await deliver(env, eml({ subject: "Huge", text: "x".repeat(60_000) }));
    const received = calls.find((c) => c.url === WEBHOOK_URL)!;
    expect(received.body.text.length).toBeLessThan(51_000);
    expect(received.body.text).toContain("[truncated — fetch GET /api/messages/");
  });
});
