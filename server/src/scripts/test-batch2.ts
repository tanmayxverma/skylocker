import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDatabase } from "../db.js";
import { resumePendingMirrors } from "../mirrorBackup.js";
import { deleteFileSafely } from "../deleteFile.js";
import { buildZipBuffer, crc32 } from "../zipStream.js";
import type { AppConfig } from "../config.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skylocker-batch2-"));
try {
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
    ownerEmail: "owner@example.com",
    resendApiKey: "",
    emailFrom: "test@example.com",
    dataDir: tmpDir,
    tmpDir,
  };

  // 1. Create a user + file + pending part.
  db.prepare(
    "INSERT INTO users (email, password_hash, role, quota_bytes, blocked, created_at) VALUES (?, ?, 'owner', 0, 0, ?)",
  ).run("owner@example.com", "hash", Date.now());
  const userId = Number((db.prepare("SELECT id FROM users LIMIT 1").get() as { id: number }).id);

  db.prepare(
    "INSERT INTO files (user_id, name, size, status, created_at) VALUES (?, 'doc.pdf', 1024, 'saved', ?)",
  ).run(userId, Date.now());
  const fileId = Number((db.prepare("SELECT id FROM files LIMIT 1").get() as { id: number }).id);

  db.prepare(
    `INSERT INTO parts (file_id, "index", main_message_id, backup_message_id, size, mirror_status)
     VALUES (?, 0, 555, 0, 1024, 'pending')`,
  ).run(fileId);

  // 2. First mirror attempt fails -> must stay pending.
  const res1 = await resumePendingMirrors(db, fakeConfig, async () => {
    throw new Error("Simulated transient Telegram error");
  });
  assert.equal(res1.attempted, 1);
  assert.equal(res1.completed, 0);
  assert.equal(res1.failed, 1);
  const afterFail = db
    .prepare("SELECT backup_message_id, mirror_status FROM parts WHERE file_id = ?")
    .get(fileId) as { backup_message_id: number; mirror_status: string };
  assert.equal(afterFail.mirror_status, "pending");
  assert.equal(afterFail.backup_message_id, 0);

  // 3. Delete an unmirrored file safely (must skip backup channel delete cleanly).
  db.prepare(
    "INSERT INTO files (user_id, name, size, status, created_at) VALUES (?, 'unmirrored.txt', 10, 'saved', ?)",
  ).run(userId, Date.now());
  const f2 = Number(
    (db.prepare("SELECT id FROM files WHERE name = 'unmirrored.txt'").get() as { id: number }).id,
  );
  db.prepare(
    `INSERT INTO parts (file_id, "index", main_message_id, backup_message_id, size, mirror_status)
     VALUES (?, 0, 666, 0, 10, 'pending')`,
  ).run(f2);
  const deletedChannels: string[] = [];
  const delOutcome = await deleteFileSafely(db, fakeConfig, f2, userId, {
    async deleteMessages(ch) {
      deletedChannels.push(ch);
    },
  });
  assert.equal(delOutcome, "deleted");
  assert.deepEqual(deletedChannels, [fakeConfig.mainChannelId]);

  // 4. Second mirror attempt succeeds -> backup_message_id set, mirror_status = 'done'.
  const res2 = await resumePendingMirrors(db, fakeConfig, async (r) => {
    assert.equal(r.main_message_id, 555);
    return 999;
  });
  assert.equal(res2.completed, 1);
  assert.equal(res2.failed, 0);
  const afterOk = db
    .prepare("SELECT backup_message_id, mirror_status FROM parts WHERE file_id = ?")
    .get(fileId) as { backup_message_id: number; mirror_status: string };
  assert.equal(afterOk.mirror_status, "done");
  assert.equal(afterOk.backup_message_id, 999);

  // 5. Verify zero-dep PKZIP writer output.
  const hello = Buffer.from("hello skylocker", "utf8");
  const zip = buildZipBuffer([
    { name: "metadata.json", data: Buffer.from('{"ok":true}', "utf8") },
    { name: "files/hello.txt", data: hello },
  ]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50, "local file header magic");
  assert.equal(zip.readUInt32LE(14), crc32(Buffer.from('{"ok":true}', "utf8")), "crc32 match");
  assert.ok(zip.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])), "EOCD marker");
  assert.ok(zip.includes(hello), "payload present");

  db.close();
  console.log("PASS: Batch 2 (background mirror fail+retry, unmirrored delete, zero-dep PKZIP archive).");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
