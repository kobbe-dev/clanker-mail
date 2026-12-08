import { describe, expect, it } from "vitest";
import { CLI, SKILL } from "../src/dist";
import { api, apiJson, clearDb, deliver, eml, makeEnv } from "./helpers";

async function shortHash(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("bundled CLI, skill and installer", () => {
  const { env } = makeEnv();

  it("bundles the real files and inlines cli/ui.html", () => {
    expect(CLI.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(CLI).not.toContain('"__CLANKER_MAIL_UI_HTML__"');
    expect(CLI).toContain("<!doctype html>");
    expect(SKILL).toMatch(/^---\nname: clanker-mail\n/);
  });

  it("serves /cli and /skill without auth, with their versions", async () => {
    const cli = await api(env, "GET", "/cli", undefined, null);
    expect(cli.status).toBe(200);
    const body = await cli.text();
    expect(body).toBe(CLI);
    expect(cli.headers.get("x-clanker-mail-cli")).toBe(await shortHash(CLI));
    const skill = await api(env, "GET", "/skill", undefined, null);
    expect(await skill.text()).toBe(SKILL);
    expect(skill.headers.get("x-clanker-mail-skill")).toBe(await shortHash(SKILL));
  });

  it("serves /og.png without auth and links it in the setup page OG tags", async () => {
    const res = await api(env, "GET", "/og.png", undefined, null);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(res.headers.get("content-length")).toBe(String(bytes.byteLength));
    // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
    expect(Array.from(bytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const head = await api(env, "HEAD", "/og.png", undefined, null);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    const html = await (await api(env, "GET", "/", undefined, null)).text();
    expect(html).toContain('<meta property="og:image" content="https://worker.example/og.png">');
    expect(html).toContain('<meta name="twitter:image" content="https://worker.example/og.png">');
  });

  it("serves an installer with this Worker's URL filled in", async () => {
    const res = await api(env, "GET", "/install", undefined, null);
    const sh = await res.text();
    expect(sh.startsWith("#!/bin/sh")).toBe(true);
    expect(sh).toContain('worker="https://worker.example"');
    expect(sh).not.toContain("__CLANKER_MAIL_WORKER_URL__");
  });

  it("tags API responses with the bundled versions, and status reports cli_version", async () => {
    const res = await api(env, "GET", "/api/status");
    expect(res.headers.get("x-clanker-mail-cli")).toBe(await shortHash(CLI));
    expect(res.headers.get("x-clanker-mail-skill")).toBe(await shortHash(SKILL));
    expect((await res.json<any>()).cli_version).toBe(await shortHash(CLI));
  });

  it("does not tag 401s (nothing leaks before auth)", async () => {
    const res = await api(env, "GET", "/api/status", undefined, null);
    expect(res.headers.get("x-clanker-mail-cli")).toBeNull();
  });

  it("tags authenticated error responses too, so an old CLI still updates", async () => {
    const res = await api(env, "GET", "/api/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("x-clanker-mail-cli")).toBe(await shortHash(CLI));
  });
});

describe("setup page", () => {
  it("shows what's missing without revealing values", async () => {
    const { env } = makeEnv({ AGENT_EMAIL: "none", API_TOKEN: "", ACCESS_EMAILS: "none" });
    await clearDb(env);
    const html = await (await api(env, "GET", "/", undefined, null)).text();
    expect(html).toContain("curl -fsSL https://worker.example/install | sh");
    expect(html).toContain("Help me finish setting up clanker-mail from https://worker.example — walk me through Cloudflare Email Sending &amp; Routing, then install the CLI, pair, and run setup-check.");
    expect(html).toContain("<b>Access emails (login)</b><p>");
    expect(html).toContain("Set the <code>AGENT_EMAIL</code> secret");
    expect(html).toContain("Email Routing");
    expect(html).toContain("Onboard Domain");
    expect(html).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  it("marks configured steps done and never prints settings", async () => {
    const { env } = makeEnv({ AGENT_EMAIL: "claude@agent.mydomain.dev" });
    await clearDb(env);
    await deliver(env, eml({ from: "boss@example.org", subject: "hi" }));
    const html = await (await api(env, "GET", "/", undefined, null)).text();
    expect(html).not.toContain("<b>Access emails (login)</b><p>");
    expect(html).not.toContain("Set the <code>AGENT_EMAIL</code> secret");
    for (const secret of ["testtoken-0123456789", "claude@agent.mydomain.dev", "boss@example.org", "trusted.example"]) {
      expect(html).not.toContain(secret);
    }
  });

  it("404s unknown public paths and non-GET", async () => {
    const { env } = makeEnv();
    expect((await api(env, "GET", "/nope", undefined, null)).status).toBe(404);
    expect((await api(env, "POST", "/install", {}, null)).status).toBe(404);
  });
});

describe("setting keywords", () => {
  it("ACCESS_EMAILS=none trusts nobody; ALLOWED_RECIPIENTS=anyone allows anyone", async () => {
    const { env, sent } = makeEnv({ ACCESS_EMAILS: "none", ALLOWED_RECIPIENTS: "anyone" });
    const s = await apiJson(env, "GET", "/api/status");
    expect(s.access_emails).toEqual([]);
    expect(s.daily_send_limit).toBeNull();
    expect(s.worker_version).toMatch(/^\d+\.\d+\.\d+/);
    expect(s.allowed_recipients).toEqual([]);
    expect(s.sending_disabled).toBeUndefined();
    expect((await apiJson(makeEnv({ ALLOWED_RECIPIENTS: "-" }).env, "GET", "/api/status")).sending_disabled).toBeUndefined();
    const res = await api(env, "POST", "/api/send", { to: "anyone@else.example", subject: "s", text: "t" });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("ALLOWED_RECIPIENTS=none disables sending instead of allowing anyone", async () => {
    const { env, sent } = makeEnv({ ALLOWED_RECIPIENTS: "none" });
    expect((await apiJson(env, "GET", "/api/status")).sending_disabled).toBe(true);
    const res = await api(env, "POST", "/api/send", { to: "anyone@else.example", subject: "s", text: "t" });
    expect(res.status).toBe(403);
    expect((await res.json<any>()).error).toMatch(/sending is disabled/);
    expect(sent).toHaveLength(0);
  });

  it("refuses an API_TOKEN that is short or a placeholder, and says why", async () => {
    for (const t of ["short", "change-me-change-me-123"]) {
      const { env } = makeEnv({ API_TOKEN: t, ACCESS_EMAILS: "none" });
      const res = await api(env, "GET", "/api/status", undefined, t);
      expect(res.status).toBe(503);
      expect((await res.json<any>()).code).toBe("NOT_CONFIGURED");
      const html = await (await api(env, "GET", "/", undefined, null)).text();
      expect(html).toContain("<b>Access emails (login)</b><p>");
    }
  });

  it("flags the example agent email on the setup page", async () => {
    const { env } = makeEnv({ AGENT_EMAIL: "claude@agent.example.com" });
    const html = await (await api(env, "GET", "/", undefined, null)).text();
    expect(html).toContain("Set the <code>AGENT_EMAIL</code> secret");
  });

  it("send fails clearly when AGENT_EMAIL is unset", async () => {
    const { env } = makeEnv({ AGENT_EMAIL: "none" });
    const res = await api(env, "POST", "/api/send", { to: "a@b.example", subject: "s", text: "t" });
    expect(res.status).toBe(500);
    expect((await res.json<any>()).code).toBe("NOT_CONFIGURED");
  });
});
