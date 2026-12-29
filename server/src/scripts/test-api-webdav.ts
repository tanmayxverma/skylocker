import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { openDatabase } from "../db.js";
import { createSession, SESSION_COOKIE_NAME } from "../auth.js";
import { createApiKeysRouter, revokeAllApiKeysForUser } from "../apiKeys.js";
import { createApiV1Router } from "../apiV1.js";
import { createWebDavRouter, normalizeDavPath } from "../webdav.js";
import { createAdminRouter } from "../admin.js";
import type { AppConfig } from "../config.js";

async function main() {
  // 1) WebDAV path traversal guard unit tests
  assert.equal(normalizeDavPath("/../etc/passwd"), null);
  assert.equal(normalizeDavPath("/%2e%2e/secret"), null);
  assert.equal(normalizeDavPath("/Photos\\evil"), null);
  assert.equal(normalizeDavPath("/a/\x00/b"), null);
  assert.deepEqual(normalizeDavPath("/Photos/trip.jpg"), ["Photos", "trip.jpg"]);
  assert.deepEqual(normalizeDavPath("/"), []);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-api-dav-"));
  const db = openDatabase(tmp);
  const config: AppConfig = {
    apiId: 1,
    apiHash: "x",
    botToken: "x",
    mainChannelId: "-1001",
    backupChannelId: "-1002",
    sessionSecret: "test-secret-api-dav",
    dbBackupKey: "test-backup-api-dav",
    ownerEmail: null,
    resendApiKey: null,
    emailFrom: "SkyLocker <onboarding@resend.dev>",
    port: 0,
    dataDir: tmp,
    tmpDir: path.join(tmp, "tmp"),
  };

  const now = Date.now();
  const u1 = Number(
    db
      .prepare("INSERT INTO users (email, password_hash, role, created_at) VALUES (?, 'x', 'owner', ?)")
      .run("alice@example.com", now).lastInsertRowid,
  );
  const u2 = Number(
    db
      .prepare("INSERT INTO users (email, password_hash, role, created_at) VALUES (?, 'x', 'user', ?)")
      .run("bob@example.com", now).lastInsertRowid,
  );
  const s1 = createSession(db, u1);
  const c1 = `${SESSION_COOKIE_NAME}=${encodeURIComponent(s1.token)}`;

  const app = express();
  app.use(express.json());
  app.use("/api", createApiKeysRouter(db));
  app.use("/api", createAdminRouter(db, config));
  app.use("/api/v1", createApiV1Router(db, config));
  app.use("/dav", createWebDavRouter(db, config));

  const server = app.listen(0);
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 2) Create read-only and read-write keys via session auth
    const createRo = await fetch(`${base}/api/keys`, {
      method: "POST",
      headers: { cookie: c1, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Read script" }),
    });
    assert.equal(createRo.status, 201);
    const roData = (await createRo.json()) as { key: string; info: { id: number; scope: string } };
    assert.equal(roData.info.scope, "read");
    assert.ok(roData.key.startsWith("sl_"));

    // Confirm raw key is NOT stored in SQLite (only hash!)
    const storedRow = db.prepare("SELECT key_hash FROM api_keys WHERE id = ?").get(roData.info.id) as { key_hash: string };
    assert.notEqual(storedRow.key_hash, roData.key);

    const createRw = await fetch(`${base}/api/keys`, {
      method: "POST",
      headers: { cookie: c1, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "rclone RW", scope: "read_write" }),
    });
    const rwData = (await createRw.json()) as { key: string; info: { id: number; scope: string } };
    assert.equal(rwData.info.scope, "read_write");

    // 3) API key MUST NOT work on /api/keys or /api/admin
    const keyOnKeys = await fetch(`${base}/api/keys`, {
      headers: { Authorization: `Bearer ${rwData.key}` },
    });
    assert.equal(keyOnKeys.status, 401);

    const keyOnAdmin = await fetch(`${base}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${rwData.key}` },
    });
    assert.equal(keyOnAdmin.status, 401);

    // 4) Seed normal + client-encrypted files for Alice, and a file for Bob
    const normalFolder = Number(
      db.prepare("INSERT INTO folders (user_id, name, created_at) VALUES (?, 'Photos', ?)").run(u1, now).lastInsertRowid,
    );
    const encFolder = Number(
      db.prepare("INSERT INTO folders (user_id, name, encrypted, created_at) VALUES (?, 'Secret', 1, ?)").run(u1, now).lastInsertRowid,
    );
    const aliceFile = Number(
      db.prepare("INSERT INTO files (user_id, folder_id, name, size, status, client_encrypted, created_at) VALUES (?, ?, 'pic.jpg', 123, 'saved', 0, ?)").run(u1, normalFolder, now).lastInsertRowid,
    );
    const aliceEncFile = Number(
      db.prepare("INSERT INTO files (user_id, folder_id, name, size, status, client_encrypted, created_at) VALUES (?, ?, 'locked.bin', 99, 'saved', 1, ?)").run(u1, normalFolder, now).lastInsertRowid,
    );
    const bobFile = Number(
      db.prepare("INSERT INTO files (user_id, name, size, status, created_at) VALUES (?, 'bob.txt', 50, 'saved', ?)").run(u2, now).lastInsertRowid,
    );

    // 5) Read API hides browser-encrypted items and isolates Bob's files
    const listFiles = await fetch(`${base}/api/v1/files`, {
      headers: { Authorization: `Bearer ${roData.key}` },
    });
    assert.equal(listFiles.status, 200);
    const filesJson = (await listFiles.json()) as { files: Array<{ id: number }>; total: number };
    assert.equal(filesJson.total, 1);
    assert.equal(filesJson.files[0]!.id, aliceFile);

    const encGet = await fetch(`${base}/api/v1/files/${aliceEncFile}`, {
      headers: { Authorization: `Bearer ${roData.key}` },
    });
    assert.equal(encGet.status, 404);

    const bobGet = await fetch(`${base}/api/v1/files/${bobFile}`, {
      headers: { Authorization: `Bearer ${roData.key}` },
    });
    assert.equal(bobGet.status, 404);

    const listFolders = await fetch(`${base}/api/v1/folders`, {
      headers: { Authorization: `Bearer ${roData.key}` },
    });
    const foldersJson = (await listFolders.json()) as { folders: Array<{ id: number }>; total: number };
    assert.equal(foldersJson.total, 1);
    assert.ok(!foldersJson.folders.some((f) => f.id === encFolder));

    // 6) Read-only key CANNOT write via API or WebDAV
    const roWriteApi = await fetch(`${base}/api/v1/folders`, {
      method: "POST",
      headers: { Authorization: `Bearer ${roData.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Nope" }),
    });
    assert.equal(roWriteApi.status, 403);

    const roDavAuth = `Basic ${Buffer.from(`alice@example.com:${roData.key}`).toString("base64")}`;
    const rwDavAuth = `Basic ${Buffer.from(`alice@example.com:${rwData.key}`).toString("base64")}`;

    const roMkcol = await fetch(`${base}/dav/Nope`, {
      method: "MKCOL",
      headers: { Authorization: roDavAuth },
    });
    assert.equal(roMkcol.status, 403);

    // 7) WebDAV PROPFIND lists Photos (and hides Secret + locked.bin)
    const propfind = await fetch(`${base}/dav/`, {
      method: "PROPFIND",
      headers: { Authorization: roDavAuth, Depth: "1" },
    });
    assert.equal(propfind.status, 207);
    const xml = await propfind.text();
    assert.ok(xml.includes("Photos"));
    assert.ok(!xml.includes("Secret"));

    // WebDAV MKCOL + DELETE (to Trash) with read_write key
    const mkcol = await fetch(`${base}/dav/FromRclone`, {
      method: "MKCOL",
      headers: { Authorization: rwDavAuth },
    });
    assert.equal(mkcol.status, 201);

    const delDav = await fetch(`${base}/dav/Photos/pic.jpg`, {
      method: "DELETE",
      headers: { Authorization: rwDavAuth },
    });
    assert.equal(delDav.status, 204);
    const trashedStatus = db.prepare("SELECT status FROM files WHERE id = ?").get(aliceFile) as { status: string };
    assert.equal(trashedStatus.status, "trash");

    // 8) WebDAV wrong email rejected
    const wrongEmail = `Basic ${Buffer.from(`bob@example.com:${rwData.key}`).toString("base64")}`;
    const badDav = await fetch(`${base}/dav/`, {
      method: "PROPFIND",
      headers: { Authorization: wrongEmail },
    });
    assert.equal(badDav.status, 401);

    // 9) Revoke key -> rejected immediately
    const rev = await fetch(`${base}/api/keys/${roData.info.id}`, {
      method: "DELETE",
      headers: { cookie: c1 },
    });
    assert.equal(rev.status, 200);
    const afterRev = await fetch(`${base}/api/v1/files`, {
      headers: { Authorization: `Bearer ${roData.key}` },
    });
    assert.equal(afterRev.status, 401);

    // 10) revokeAllApiKeysForUser (called on change-password / block)
    revokeAllApiKeysForUser(db, u1);
    const afterRevAll = await fetch(`${base}/api/v1/files`, {
      headers: { Authorization: `Bearer ${rwData.key}` },
    });
    assert.equal(afterRevAll.status, 401);

    console.log(
      "PASS: Access keys, /api/v1 (read/write, isolation, E2EE hidden, read-only blocked, revoked blocked), and /dav WebDAV (PROPFIND/MKCOL/DELETE, traversal blocked).",
    );
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

void main();
