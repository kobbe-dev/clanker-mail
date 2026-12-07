import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INSTALL_SH = fs.readFileSync(path.join(ROOT, "install.sh"), "utf8");

function startMockWorker() {
  return new Promise((resolve) => {
    let origin = "";
    const server = http.createServer((req, res) => {
      if (req.url === "/install") {
        res.writeHead(200, { "content-type": "text/x-shellscript" });
        res.end(INSTALL_SH.replace("__CLANKER_MAIL_WORKER_URL__", origin));
      } else if (req.url === "/cli") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end("#!/usr/bin/env node\nif (process.argv[2] === 'login') process.exit(1);\nconsole.log('mock-cli');\n");
      } else if (req.url === "/skill") {
        res.writeHead(200, { "content-type": "text/markdown" });
        res.end("---\nname: clanker-mail\n---\n");
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      origin = `http://127.0.0.1:${port}`;
      resolve({
        origin,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function runInstall(script, env) {
  return new Promise((resolve, reject) => {
    const child = execFile("sh", ["-c", script], { env, detached: true }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    child.stdin.end();
  });
}

test("install.sh pre-writes Worker URL to config.json with 0600 perms and updates tokenless configs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-install-test-"));
  const w1 = await startMockWorker();
  const w2 = await startMockWorker();
  try {
    const baseEnv = {
      ...process.env,
      HOME: tmp,
      XDG_CONFIG_HOME: path.join(tmp, "xdg"),
      CLANKER_MAIL_BIN_DIR: path.join(tmp, "bin"),
      CLANKER_MAIL_SKILL_DIR: path.join(tmp, "skill"),
    };
    delete baseEnv.CLANKER_MAIL_URL;
    delete baseEnv.CLANKER_MAIL_TOKEN;

    const cfgFile = path.join(tmp, "xdg", "clanker-mail", "config.json");

    // 1. Fresh install from Worker 1 saves URL and suggests bare `clanker-mail login`.
    const r1 = await runInstall(`curl -fsSL ${w1.origin}/install | sh`, baseEnv);
    assert.match(r1.stdout + r1.stderr, /clanker-mail login\s*$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, "utf8")), { url: w1.origin });
    assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(cfgFile)).mode & 0o777, 0o700);

    // 2. Re-installing from Worker 2 when not logged in updates the saved URL.
    const r2 = await runInstall(`curl -fsSL ${w2.origin}/install | sh`, baseEnv);
    assert.match(r2.stdout + r2.stderr, /clanker-mail login\s*$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, "utf8")), { url: w2.origin });

    // 3. Re-installing when already logged in preserves the existing config untouched.
    const loggedIn = { url: w1.origin, token: "cm_secret_token", device_id: "dev1" };
    fs.writeFileSync(cfgFile, JSON.stringify(loggedIn, null, 2) + "\n", { mode: 0o600 });
    const r3 = await runInstall(`curl -fsSL ${w2.origin}/install | sh`, baseEnv);
    assert.match(r3.stdout, /Already logged in/);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, "utf8")), loggedIn);
  } finally {
    await w1.close();
    await w2.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("install.sh rejects invalid URLs, non-local http URLs, and dangling symlinks", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-install-sec-"));
  const w1 = await startMockWorker();
  try {
    const baseEnv = {
      ...process.env,
      HOME: tmp,
      XDG_CONFIG_HOME: path.join(tmp, "xdg"),
      CLANKER_MAIL_BIN_DIR: path.join(tmp, "bin"),
      CLANKER_MAIL_SKILL_DIR: path.join(tmp, "skill"),
    };
    delete baseEnv.CLANKER_MAIL_TOKEN;

    const cfgFile = path.join(tmp, "xdg", "clanker-mail", "config.json");

    // Non-local http:// URL is rejected and not written to config.json.
    const rHttp = await runInstall(`curl -fsSL ${w1.origin}/install | sh`, {
      ...baseEnv,
      CLANKER_MAIL_URL: "http://example.com",
    });
    assert.match(rHttp.stdout + rHttp.stderr, /clanker-mail login --url http:\/\/example\.com/);
    assert.equal(fs.existsSync(cfgFile), false);

    // Malformed URL is rejected and not written to config.json.
    const rBad = await runInstall(`curl -fsSL ${w1.origin}/install | sh`, {
      ...baseEnv,
      CLANKER_MAIL_URL: "not-a-url",
    });
    assert.match(rBad.stdout + rBad.stderr, /clanker-mail login --url not-a-url/);
    assert.equal(fs.existsSync(cfgFile), false);

    // Dangling symlink at config.json is not followed.
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true, mode: 0o700 });
    const target = path.join(tmp, "should-not-be-created");
    fs.symlinkSync(target, cfgFile);
    const rSym = await runInstall(`curl -fsSL ${w1.origin}/install | sh`, {
      ...baseEnv,
      CLANKER_MAIL_URL: "https://clanker-mail.example.workers.dev/",
    });
    assert.match(rSym.stdout + rSym.stderr, /clanker-mail login --url https:\/\/clanker-mail\.example\.workers\.dev\//);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.lstatSync(cfgFile).isSymbolicLink(), true);
  } finally {
    await w1.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("install.sh installs skill to skills/clanker-mail and cleans up legacy clanker-mail skills/email", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-install-skill-"));
  const w1 = await startMockWorker();
  try {
    const baseEnv = {
      ...process.env,
      HOME: tmp,
      XDG_CONFIG_HOME: path.join(tmp, "xdg"),
      CLANKER_MAIL_BIN_DIR: path.join(tmp, "bin"),
    };
    delete baseEnv.CLANKER_MAIL_SKILL_DIR;
    delete baseEnv.CLANKER_MAIL_URL;
    delete baseEnv.CLANKER_MAIL_TOKEN;

    const claudeOld = path.join(tmp, ".claude", "skills", "email", "SKILL.md");
    const agentsOld = path.join(tmp, ".agents", "skills", "email", "SKILL.md");
    fs.mkdirSync(path.dirname(claudeOld), { recursive: true });
    fs.mkdirSync(path.dirname(agentsOld), { recursive: true });
    fs.writeFileSync(claudeOld, "---\nname: email\ndescription: via the `clanker-mail` CLI\n---\n");
    fs.writeFileSync(agentsOld, "---\nname: email\ndescription: personal Gmail, not clanker-mail\n---\n");

    const r = await runInstall(`curl -fsSL ${w1.origin}/install | sh`, baseEnv);
    assert.match(r.stdout, /~\/\.claude\/skills\/clanker-mail \+ ~\/\.agents\/skills\/clanker-mail/);
    assert.equal(fs.readFileSync(path.join(tmp, ".claude", "skills", "clanker-mail", "SKILL.md"), "utf8"), "---\nname: clanker-mail\n---\n");
    assert.equal(fs.readFileSync(path.join(tmp, ".agents", "skills", "clanker-mail", "SKILL.md"), "utf8"), "---\nname: clanker-mail\n---\n");
    assert.equal(fs.existsSync(path.dirname(claudeOld)), false, "legacy clanker-mail email skill dir removed");
    assert.equal(fs.readFileSync(agentsOld, "utf8"), "---\nname: email\ndescription: personal Gmail, not clanker-mail\n---\n");
  } finally {
    await w1.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
