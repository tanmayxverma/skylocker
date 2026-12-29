import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ssh2, { type SFTPWrapper } from "ssh2";
import { openDatabase } from "../db.js";
import { generateAccessKey } from "../apiKeys.js";
import { normalizeSftpPath, startSftpServer } from "../sftp.js";
import type { AppConfig } from "../config.js";

const { Client } = ssh2;

function connectSftp(port: number, username: string, password: string): Promise<{ client: InstanceType<typeof Client>; sftp: SFTPWrapper }> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.once("ready", () => {
      client.sftp((err, sftp) => {
        if (err) {
          client.end();
          return reject(err);
        }
        resolve({ client, sftp });
      });
    });
    client.once("error", reject);
    client.connect({ host: "127.0.0.1", port, username, password });
  });
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skylocker-sftp-"));
try {
  // 0. Path traversal guard
  assert.equal(normalizeSftpPath("../secret"), null);
  assert.equal(normalizeSftpPath("/a/../../b"), null);
  assert.equal(normalizeSftpPath("a\\b"), null);
  assert.deepEqual(normalizeSftpPath("/Photos/trip.jpg"), ["Photos", "trip.jpg"]);

  const db = openDatabase(tmpDir);
  const fakeConfig: AppConfig = {
    port: 0,
    apiId: 1,
    apiHash: "hash",
    botToken: "tok",
    botTokens: ["tok"],
    mainChannelId: "-1001",
    backupChannelId: "-1002",
    sessionSecret: "a".repeat(64),
    dbBackupKey: "b".repeat(64),
    ownerEmail: "alice@example.com",
    resendApiKey: "",
    emailFrom: "test@example.com",
    dataDir: tmpDir,
    tmpDir,
  };

  // Seed Alice (with read + read_write + revoked keys) and Bob (isolated user)
  const now = Date.now();
  db.prepare(
    "INSERT INTO users (email, password_hash, role, quota_bytes, blocked, created_at) VALUES ('alice@example.com', 'pw-hash-alice', 'user', 0, 0, ?)",
  ).run(now);
  const aliceId = Number((db.prepare("SELECT id FROM users WHERE email = 'alice@example.com'").get() as { id: number }).id);

  db.prepare(
    "INSERT INTO users (email, password_hash, role, quota_bytes, blocked, created_at) VALUES ('bob@example.com', 'pw-hash-bob', 'user', 0, 0, ?)",
  ).run(now);
  const bobId = Number((db.prepare("SELECT id FROM users WHERE email = 'bob@example.com'").get() as { id: number }).id);

  const roKey = generateAccessKey();
  const rwKey = generateAccessKey();
  const revokedKey = generateAccessKey();

  db.prepare(
    "INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scope, revoked, created_at) VALUES (?, 'ro', ?, ?, 'read', 0, ?)",
  ).run(aliceId, roKey.keyPrefix, roKey.keyHash, now);
  db.prepare(
    "INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scope, revoked, created_at) VALUES (?, 'rw', ?, ?, 'read_write', 0, ?)",
  ).run(aliceId, rwKey.keyPrefix, rwKey.keyHash, now);
  db.prepare(
    "INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scope, revoked, created_at) VALUES (?, 'rev', ?, ?, 'read_write', 1, ?)",
  ).run(aliceId, revokedKey.keyPrefix, revokedKey.keyHash, now);

  // In-memory backing store for SFTP test files
  const store = new Map<number, Buffer>();
  db.prepare(
    "INSERT INTO files (user_id, name, size, status, client_encrypted, created_at) VALUES (?, 'hello.txt', 12, 'saved', 0, ?)",
  ).run(aliceId, now);
  const helloId = Number((db.prepare("SELECT id FROM files WHERE name = 'hello.txt'").get() as { id: number }).id);
  store.set(helloId, Buffer.from("hello world!", "utf8"));

  // Hidden browser-encrypted file + Bob's private file
  db.prepare(
    "INSERT INTO files (user_id, name, size, status, client_encrypted, created_at) VALUES (?, 'secret.enc', 10, 'saved', 1, ?)",
  ).run(aliceId, now);
  db.prepare(
    "INSERT INTO files (user_id, name, size, status, client_encrypted, created_at) VALUES (?, 'bob.txt', 5, 'saved', 0, ?)",
  ).run(bobId, now);

  const sftpSrv = await startSftpServer(db, fakeConfig, {
    port: 0,
    host: "127.0.0.1",
    hooks: {
      async readFileBytes(fileId) {
        return store.get(fileId) ?? Buffer.alloc(0);
      },
      async storeUploadedFile({ userId, folderId, name, tempPath, size }) {
        const buf = fs.readFileSync(tempPath);
        const ins = db
          .prepare(
            "INSERT INTO files (user_id, folder_id, name, size, status, encrypted, client_encrypted, created_at) VALUES (?, ?, ?, ?, 'saved', 1, 0, ?)",
          )
          .run(userId, folderId, name, size, Date.now());
        const id = Number(ins.lastInsertRowid);
        store.set(id, buf);
        return id;
      },
    },
  });

  try {
    // 1. Account password, wrong email, and revoked key must all be rejected.
    await assert.rejects(() => connectSftp(sftpSrv.port, "alice@example.com", "pw-hash-alice"));
    await assert.rejects(() => connectSftp(sftpSrv.port, "bob@example.com", roKey.rawKey));
    await assert.rejects(() => connectSftp(sftpSrv.port, "alice@example.com", revokedKey.rawKey));

    // 2. Read-only key lists Alice's visible file (not E2EE, not Bob's), reads it, blocks mkdir.
    const ro = await connectSftp(sftpSrv.port, "alice@example.com", roKey.rawKey);
    const list = await new Promise<string[]>((resolve, reject) => {
      ro.sftp.readdir("/", (err, items) => {
        if (err) return reject(err);
        resolve(items.map((i) => i.filename));
      });
    });
    assert.deepEqual(list, ["hello.txt"]);

    const readBuf = await new Promise<Buffer>((resolve, reject) => {
      const stream = ro.sftp.createReadStream("/hello.txt");
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
    assert.equal(readBuf.toString("utf8"), "hello world!");

    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          ro.sftp.mkdir("/blocked-dir", (err) => (err ? reject(err) : resolve()));
        }),
    );
    ro.client.end();

    // 3. Read-write key creates folder, uploads file, reads it back, deletes to Trash.
    const rw = await connectSftp(sftpSrv.port, "alice@example.com", rwKey.rawKey);
    await new Promise<void>((resolve, reject) => {
      rw.sftp.mkdir("/Docs", (err) => (err ? reject(err) : resolve()));
    });
    await new Promise<void>((resolve, reject) => {
      const ws = rw.sftp.createWriteStream("/Docs/note.txt");
      ws.on("error", reject);
      ws.on("close", resolve);
      ws.end(Buffer.from("uploaded via sftp", "utf8"));
    });
    const noteBuf = await new Promise<Buffer>((resolve, reject) => {
      const rs = rw.sftp.createReadStream("/Docs/note.txt");
      const chunks: Buffer[] = [];
      rs.on("data", (c: Buffer) => chunks.push(c));
      rs.on("error", reject);
      rs.on("end", () => resolve(Buffer.concat(chunks)));
    });
    assert.equal(noteBuf.toString("utf8"), "uploaded via sftp");

    await new Promise<void>((resolve, reject) => {
      rw.sftp.unlink("/Docs/note.txt", (err) => (err ? reject(err) : resolve()));
    });
    const trashed = db
      .prepare("SELECT status FROM files WHERE name = 'note.txt' AND user_id = ?")
      .get(aliceId) as { status: string };
    assert.equal(trashed.status, "trash", "SFTP unlink must move to Trash, not hard delete");
    rw.client.end();

    console.log("PASS: Built-in SFTP (auth rejections, read-only enforcement, E2EE/isolation hidden, mkdir/upload/read/trash).");
  } finally {
    await sftpSrv.close();
  }

  db.close();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
