import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { openDatabase } from "../db.js";
import { createSession, SESSION_COOKIE_NAME } from "../auth.js";
import { createFilesRouter } from "../files.js";
import { createAdminRouter } from "../admin.js";
import { claimTempSpace, clearAllTempClaims, releaseTempSpace } from "../diskSpace.js";
import type { AppConfig } from "../config.js";

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-safety-"));
  const db = openDatabase(tmp);
  const config: AppConfig = {
    apiId: 1,
    apiHash: "x",
    botToken: "x",
    mainChannelId: "-1001",
    backupChannelId: "-1002",
    sessionSecret: "test-session-secret-for-safety-suite",
    dbBackupKey: "test-backup-key",
    ownerEmail: null,
    resendApiKey: null,
    emailFrom: "SkyLocker <onboarding@resend.dev>",
    port: 0,
    dataDir: tmp,
    tmpDir: path.join(tmp, "tmp"),
  };

  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use("/api", createFilesRouter(db, config));
  app.use("/api", createAdminRouter(db, config));

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Could not bind test port.");
  const base = `http://127.0.0.1:${addr.port}`;

  const req = async (
    method: string,
    p: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ) => {
    const r = await fetch(base + p, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-JSON
    }
    return { status: r.status, json, text };
  };

  clearAllTempClaims();
  try {
    const now = Date.now();
    const ownerId = Number(
      db
        .prepare("INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, 'owner', ?)")
        .run("owner@example.com", "h", now).lastInsertRowid,
    );
    const userId = Number(
      db
        .prepare("INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, 'user', ?)")
        .run("user@example.com", "h", now).lastInsertRowid,
    );

    const ownerRow = db
      .prepare("SELECT quota_bytes FROM users WHERE id = ?")
      .get(ownerId) as { quota_bytes: number };
    const userRow = db
      .prepare("SELECT quota_bytes FROM users WHERE id = ?")
      .get(userId) as { quota_bytes: number };
    assert.equal(ownerRow.quota_bytes, 0, "Owner starts unlimited");
    assert.equal(userRow.quota_bytes, 0, "New users stay unlimited by default");

    const ownerCookie = `${SESSION_COOKIE_NAME}=${createSession(db, ownerId).token}`;
    const userCookie = `${SESSION_COOKIE_NAME}=${createSession(db, userId).token}`;

    // 1. The owner account cannot be given a storage limit.
    const ownerQuota = await req(
      "PATCH",
      `/api/admin/users/${ownerId}/quota`,
      { Cookie: ownerCookie },
      { quotaGb: 2 },
    );
    assert.equal(ownerQuota.status, 400);
    const afterOwnerQuota = db
      .prepare("SELECT quota_bytes FROM users WHERE id = ?")
      .get(ownerId) as { quota_bytes: number };
    assert.equal(afterOwnerQuota.quota_bytes, 0);

    // Even if an old database row has an owner quota value, the owner stays unlimited.
    db.prepare("UPDATE users SET quota_bytes = 1 WHERE id = ?").run(ownerId);
    const ownerFiles = await req("GET", "/api/files", { Cookie: ownerCookie });
    assert.equal(ownerFiles.status, 200);
    assert.equal(ownerFiles.json.quotaBytes, 0, "Owner quota is always reported as unlimited");
    db.prepare("UPDATE users SET quota_bytes = 0 WHERE id = ?").run(ownerId);

    // 2. A normal upload starts cleanly when the server has room.
    const initOk = await req(
      "POST",
      "/api/uploads/init",
      { Cookie: userCookie },
      { name: "small.txt", size: 1024 },
    );
    assert.equal(initOk.status, 201, initOk.text);
    const uploadId = String(initOk.json.uploadId);
    const cancel = await req("DELETE", `/api/uploads/${uploadId}`, { Cookie: userCookie });
    assert.equal(cancel.status, 200);

    // 3. Server-wide disk guard blocks a new upload when total temp space is already claimed,
    // even when the user has unlimited storage quota.
    const GB = 1024 * 1024 * 1024;
    const hog = await claimTempSpace("hog", 999, 20 * GB, path.join(tmp, "tmp"), {
      perUserBytes: 20 * GB,
      totalBytes: 20 * GB,
      reserveBytes: 0,
    });
    assert.equal(hog, null);
    const blocked = await req(
      "POST",
      "/api/uploads/init",
      { Cookie: userCookie },
      { name: "blocked.txt", size: 1024 },
    );
    assert.equal(blocked.status, 507, blocked.text);
    assert.match(String(blocked.json.error), /low on temporary disk space/i);
    releaseTempSpace("hog");

    // Once capacity is free again, a new upload works.
    const initAgain = await req(
      "POST",
      "/api/uploads/init",
      { Cookie: userCookie },
      { name: "again.txt", size: 1024 },
    );
    assert.equal(initAgain.status, 201, initAgain.text);
    await req("DELETE", `/api/uploads/${String(initAgain.json.uploadId)}`, {
      Cookie: userCookie,
    });

    console.log(
      "PASS: safety net (unlimited default quota, owner always unlimited, server disk guard blocks uploads).",
    );
  } finally {
    clearAllTempClaims();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
