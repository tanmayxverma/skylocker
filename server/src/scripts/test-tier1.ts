import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { openDatabase } from "../db.js";
import { createSession, hashPassword, SESSION_COOKIE_NAME } from "../auth.js";
import { createAdminRouter } from "../admin.js";
import { createApiKeysRouter, revokeAllApiKeysForUser } from "../apiKeys.js";
import type { AppConfig } from "../config.js";

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-tier1-"));
  const db = openDatabase(tmp);
  const config: AppConfig = {
    apiId: 1,
    apiHash: "x",
    botToken: "x",
    mainChannelId: "-1001",
    backupChannelId: "-1002",
    sessionSecret: "test-secret-tier1",
    dbBackupKey: "test-backup-tier1",
    ownerEmail: null,
    resendApiKey: null,
    emailFrom: "SkyLocker <onboarding@resend.dev>",
    port: 0,
    dataDir: tmp,
    tmpDir: path.join(tmp, "tmp"),
  };

  const now = Date.now();
  const pwHash = await hashPassword("secret-pass-123");
  const ownerId = Number(
    db
      .prepare("INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, 'owner', ?)")
      .run("owner@example.com", pwHash, now).lastInsertRowid,
  );
  const userId = Number(
    db
      .prepare("INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, 'user', ?)")
      .run("user@example.com", pwHash, now).lastInsertRowid,
  );

  // Seed a saved file + part + active share link
  const fileId = Number(
    db
      .prepare("INSERT INTO files (user_id, name, size, status, created_at) VALUES (?, 'movie.mp4', 5000, 'saved', ?)")
      .run(userId, now).lastInsertRowid,
  );
  db.prepare(
    'INSERT INTO parts (file_id, "index", main_message_id, backup_message_id, size) VALUES (?, 0, 10, 20, 5000)',
  ).run(fileId);
  db.prepare(
    "INSERT INTO shares (token_hash, file_id, expires_at, revoked, created_at) VALUES ('tok1', ?, ?, 0, ?)",
  ).run(fileId, now + 60_000, now);

  const ownerSess = createSession(db, ownerId);
  const ownerCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(ownerSess.token)}`;

  const app = express();
  app.use(express.json());
  app.use("/api", createApiKeysRouter(db));
  app.use("/api", createAdminRouter(db, config));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // 1) Admin overview includes stats, 30-day chart, and category breakdown
    const ovRes = await fetch(`${base}/api/admin/overview`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(ovRes.status, 200);
    const ov = (await ovRes.json()) as any;
    assert.equal(ov.stats.totalUsers, 2);
    assert.equal(ov.stats.totalFiles, 1);
    assert.equal(ov.stats.totalBytes, 5000);
    assert.equal(ov.stats.dailyUploads.length, 30);
    assert.ok(ov.stats.categoryBreakdown.some((c: any) => c.label === "Videos" && c.bytes === 5000));

    // 2) Admin user files detail endpoint (metadata only)
    const ufRes = await fetch(`${base}/api/admin/users/${userId}/files`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(ufRes.status, 200);
    const uf = (await ufRes.json()) as any;
    assert.equal(uf.files.length, 1);
    assert.equal(uf.files[0].name, "movie.mp4");

    // 3) Admin kill-switch blocks file and immediately revokes shares
    const blkRes = await fetch(`${base}/api/admin/files/${fileId}/block`, {
      method: "PATCH",
      headers: { cookie: ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ blocked: true }),
    });
    assert.equal(blkRes.status, 200);
    const shareRow = db.prepare("SELECT revoked FROM shares WHERE token_hash = 'tok1'").get() as { revoked: number };
    assert.equal(shareRow.revoked, 1);

    // 4) Admin warning created & retrievable
    const warnRes = await fetch(`${base}/api/admin/users/${userId}/warn`, {
      method: "POST",
      headers: { cookie: ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Please review our Terms of Service." }),
    });
    assert.equal(warnRes.status, 201);
    const warnRow = db.prepare("SELECT id, dismissed FROM warnings WHERE user_id = ?").get(userId) as { id: number; dismissed: number };
    assert.equal(warnRow.dismissed, 0);

    // 5) Account deletion revokes API keys and cascades cleanly
    db.prepare(
      "INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scope, revoked, created_at) VALUES (?, 'k', 'sl_abc', 'hash1', 'read', 0, ?)",
    ).run(userId, now);
    revokeAllApiKeysForUser(db, userId);
    const keyRow = db.prepare("SELECT revoked FROM api_keys WHERE user_id = ?").get(userId) as { revoked: number };
    assert.equal(keyRow.revoked, 1);

    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM warnings WHERE user_id = ?").get(userId) as { c: number }).c,
      0,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM api_keys WHERE user_id = ?").get(userId) as { c: number }).c,
      0,
    );

    console.log(
      "PASS: Tier 1 (Admin stats/30-day/categories, user file detail, kill-switch revokes shares, warnings, account cascade cleanup).",
    );
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

void main();
