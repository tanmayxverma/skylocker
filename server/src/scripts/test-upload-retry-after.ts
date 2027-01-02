import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { createRateLimiter, createSession, SESSION_COOKIE_NAME } from "../auth.js";
import { openDatabase } from "../db.js";
import { createFilesRouter } from "../files.js";
import type { AppConfig } from "../config.js";

async function main() {
  const priorCap = process.env.MAX_UPLOADS_PER_HOUR_PER_USER;
  process.env.MAX_UPLOADS_PER_HOUR_PER_USER = "10";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-retry-after-"));
  const db = openDatabase(tmp);
  const config: AppConfig = {
    apiId: 1, apiHash: "test", botToken: "test",
    mainChannelId: "-1001", backupChannelId: "-1002",
    sessionSecret: "test-session", dbBackupKey: "test-backup", ownerEmail: null,
    resendApiKey: null, emailFrom: "SkyLocker <test@example.test>", port: 0,
    dataDir: tmp, tmpDir: path.join(tmp, "tmp"),
  };
  const start = Date.now();
  let now = start;
  const realNow = Date.now;
  Date.now = () => now;
  const newUser = (email: string, role: "user" | "owner") => Number(db.prepare(
    "INSERT INTO users (email,password_hash,role,created_at,email_verified) VALUES (?,'x',?,?,1)",
  ).run(email, role, now).lastInsertRowid);
  const user = newUser("rate@example.test", "user");
  const owner = newUser("owner@example.test", "owner");
  const cookie = (id: number) => `${SESSION_COOKIE_NAME}=${encodeURIComponent(createSession(db, id).token)}`;
  const userCookie = cookie(user);
  const ownerCookie = cookie(owner);
  let serial = 0;
  function seed(userId: number, createdAt: number) {
    const id = Number(db.prepare(
      "INSERT INTO files (user_id,name,size,status,created_at) VALUES (?, ?, 4, 'failed', ?)",
    ).run(userId, "synthetic-" + serial, createdAt).lastInsertRowid);
    db.prepare(
      `INSERT INTO uploads (id,user_id,file_id,name,total_size,chunk_size,stage,temp_path,expires_at,created_at)
       VALUES (?,?,?,'seed.data',4,16,'failed',?,?,?)`,
    ).run("seed-" + serial++, userId, id, path.join(tmp, "synthetic"), createdAt + 86400000, createdAt);
  }

  const app = express();
  app.use(express.json());
  app.get("/middleware", createRateLimiter({ windowMs: 1500, maxRequests: 2, message: "Synthetic limit" }),
    (_req, res) => res.sendStatus(204));
  // Separate limiter instances let each test observe just the intended window.
  app.use("/account", createFilesRouter(db, config));
  app.use("/network", createFilesRouter(db, config));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (route: string, token: string) => fetch(`${base}/${route}/uploads/init`, {
    method: "POST", headers: { cookie: token, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "synthetic.data", size: 4 }),
  });
  async function rejected(response: Response, seconds: number, message?: RegExp) {
    assert.equal(response.status, 429, await response.clone().text());
    assert.equal(response.headers.get("Retry-After"), String(seconds));
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const body = await response.json() as { error: string; retryAfterSeconds: number };
    assert.equal(body.retryAfterSeconds, seconds);
    if (message) assert.match(body.error, message);
  }
  try {
    assert.equal((await fetch(base + "/middleware")).status, 204);
    assert.equal((await fetch(base + "/middleware")).status, 204);
    await rejected(await fetch(base + "/middleware"), 2);
    now = start + 1499;
    await rejected(await fetch(base + "/middleware"), 1);
    await rejected(await fetch(base + "/middleware"), 1);
    now = start + 1500;
    assert.equal((await fetch(base + "/middleware")).status, 204);

    now = start;
    // Existing upload history can exceed a newly lowered cap; wait until
    // enough entries have expired, not merely the oldest one.
    seed(user, start - 59 * 60000);
    seed(user, start - 58 * 60000);
    for (let i = 0; i < 9; i++) seed(user, start - 60000);
    seed(owner, start);
    await rejected(await post("account", userCookie), 121, /Hourly account upload limit/);
    now = start + 120000;
    await rejected(await post("account", userCookie), 1);
    now = start + 120001;
    const permitted = await post("account", userCookie);
    assert.equal(permitted.status, 201, await permitted.clone().text());
    assert.equal(permitted.headers.get("Retry-After"), null);

    // Observe the real upload route's separate network limit. All requests
    // are local, authenticated, and use synthetic metadata; no file is sent.
    now = start;
    for (let i = 0; i < 60; i++) {
      const response = await post("network", userCookie);
      assert.equal(response.status, 429);
      assert.match((await response.json() as { error: string }).error, /Hourly account upload limit/);
    }
    await rejected(await post("network", userCookie), 900, /Upload request limit.*network/);
    now = start + 899999;
    await rejected(await post("network", userCookie), 1);
    await rejected(await post("network", userCookie), 1);
    now = start + 900000;
    const afterWait = await post("network", ownerCookie);
    assert.equal(afterWait.status, 201, await afterWait.clone().text());
    assert.equal(afterWait.headers.get("Retry-After"), null);
    console.log("PASS: rolling network and account windows, rounded Retry-After, unchanged admission boundaries.");
  } finally {
    Date.now = realNow;
    if (priorCap === undefined) delete process.env.MAX_UPLOADS_PER_HOUR_PER_USER;
    else process.env.MAX_UPLOADS_PER_HOUR_PER_USER = priorCap;
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
