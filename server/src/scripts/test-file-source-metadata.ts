import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { openDatabase } from "../db.js";
import { createSession, SESSION_COOKIE_NAME } from "../auth.js";
import { createFilesRouter } from "../files.js";
import { normalizeFileSourceMetadata } from "../fileSourceMetadata.js";
import type { AppConfig } from "../config.js";

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-source-metadata-"));
  let db = openDatabase(tmp);
  const config: AppConfig = {
    apiId: 1, apiHash: "test", botToken: "test",
    mainChannelId: "-1001", backupChannelId: "-1002",
    sessionSecret: "test-session", dbBackupKey: "test-backup",
    ownerEmail: null, resendApiKey: null, emailFrom: "SkyLocker <test@example.test>",
    port: 0, dataDir: tmp, tmpDir: path.join(tmp, "tmp"),
  };
  const now = Date.now();
  const userId = Number(db.prepare("INSERT INTO users (email,password_hash,role,created_at) VALUES ('test@example.test','x','owner',?)").run(now).lastInsertRowid);
  const otherUserId = Number(db.prepare("INSERT INTO users (email,password_hash,role,created_at) VALUES ('other@example.test','x','user',?)").run(now).lastInsertRowid);
  const old = Number(db.prepare("INSERT INTO files (user_id,name,size,status,created_at) VALUES (?,'legacy.jpg',4,'saved',?)").run(userId, now).lastInsertRowid);
  db.prepare('INSERT INTO parts (file_id,"index",main_message_id,backup_message_id,size) VALUES (?,0,1,2,4)').run(old);
  // Simulate a pre-feature DB and exercise actual idempotent migration with an old row.
  for (const column of ["source_modified_at", "captured_at", "capture_source"]) db.exec(`ALTER TABLE files DROP COLUMN ${column}`);
  db.close();
  db = openDatabase(tmp);
  const oldRow = db.prepare("SELECT name,source_modified_at,captured_at,capture_source FROM files WHERE id=?").get(old);
  assert.equal(oldRow?.name, "legacy.jpg");
  assert.equal(oldRow?.source_modified_at, null);
  assert.equal(oldRow?.captured_at, null);
  assert.equal(oldRow?.capture_source, null);

  const session = createSession(db, userId);
  const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(session.token)}`;
  const otherSession = createSession(db, otherUserId);
  const otherCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(otherSession.token)}`;
  const app = express();
  app.use(express.json());
  app.use("/api", createFilesRouter(db, config));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const addr = server.address() as {port: number};
  const base = `http://127.0.0.1:${addr.port}`;
  const post = (body: object) => fetch(base + "/api/uploads/init", {
    method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify({ sourceImportUserId: userId, ...body }),
  });
  try {
    const metadata = { sourceModifiedAt: 1700000000000, capturedAt: 1668959449000, captureSource: "google_takeout" };
    const valid = await post({ name: "media.jpg", size: 4, sourceMetadata: metadata });
    assert.equal(valid.status, 201, await valid.clone().text());
    const validResult = await valid.json() as {uploadId: string; fileId: number; sourceMetadata: typeof metadata; sourceImportUserId: number; sourceFolderId: number | null};
    assert.equal(validResult.sourceImportUserId,userId);
    assert.equal(validResult.sourceFolderId,null);
    assert.deepEqual(validResult.sourceMetadata, metadata, "server acknowledges exact source metadata before bytes");
    const row = db.prepare("SELECT source_modified_at AS sourceModifiedAt,captured_at AS capturedAt,capture_source AS captureSource,created_at AS createdAt FROM files WHERE id = ?").get(validResult.fileId);
    assert.ok(row);
    assert.deepEqual({ sourceModifiedAt: row.sourceModifiedAt, capturedAt: row.capturedAt, captureSource: row.captureSource }, metadata);
    assert.notEqual(row.createdAt, metadata.capturedAt, "upload time is separate from capture");
    // Exercise the real byte endpoint; the metadata must not rewrite any media bytes.
    const bytes = new Uint8Array([0, 255, 17, 128]);
    const raw = await fetch(`${base}/api/uploads/${validResult.uploadId}/chunk?offset=0`, {
      method: "PUT", headers: { cookie, "Content-Type": "application/octet-stream" }, body: bytes,
    });
    assert.equal(raw.status, 200, await raw.clone().text());
    assert.deepEqual(await raw.json(),{receivedBytes:4,stage:"uploading"});
    const tempPath = db.prepare("SELECT temp_path FROM uploads WHERE id=?").get(validResult.uploadId)?.temp_path as string;
    assert.deepEqual(fs.readFileSync(tempPath), Buffer.from(bytes));
    const initialStatus = await fetch(`${base}/api/uploads/${validResult.uploadId}`, {headers:{cookie}});
    assert.equal(initialStatus.status,200);
    const initialAck=await initialStatus.json() as typeof validResult;
    assert.deepEqual(initialAck.sourceMetadata,metadata);
    assert.equal(initialAck.sourceImportUserId,userId);
    assert.equal(initialAck.sourceFolderId,null);
    const foreignStatus=await fetch(`${base}/api/uploads/${validResult.uploadId}`,{headers:{cookie:otherCookie}});
    assert.equal(foreignStatus.status,404);
    await foreignStatus.text();
    // Synthetic saved row; no actual Telegram calls.
    db.prepare("UPDATE files SET status='saved' WHERE id=?").run(validResult.fileId);
    db.prepare("UPDATE uploads SET stage='saved' WHERE id=?").run(validResult.uploadId);
    const finalStatus=await fetch(`${base}/api/uploads/${validResult.uploadId}`,{headers:{cookie}});
    const finalAck=await finalStatus.json() as typeof validResult & {stage:string};
    assert.equal(finalAck.stage,"saved");
    assert.equal(finalAck.fileId,validResult.fileId);
    assert.deepEqual(finalAck.sourceMetadata,metadata);
    db.prepare('INSERT INTO parts (file_id,"index",main_message_id,backup_message_id,size) VALUES (?,0,3,4,4)').run(validResult.fileId);
    const response = await fetch(base + "/api/files", { headers: { cookie } });
    assert.equal(response.status, 200);
    const { files } = await response.json() as { files: Array<Record<string, unknown>> };
    const listed = files.find(f => f.id === validResult.fileId);
    assert.ok(listed);
    for (const [field, value] of Object.entries(metadata)) assert.equal(listed[field], value);
    assert.equal((files.find(f => f.id === old))?.capturedAt, null);
    const other = await fetch(base + "/api/files", { headers: { cookie: otherCookie } });
    assert.equal(other.status, 200);
    assert.equal(((await other.json()) as {files: unknown[]}).files.length, 0);

    for (const sourceMetadata of [
      { capturedAt: 10 }, { captureSource: "google_takeout" }, { sourceModifiedAt: "1700000000000" },
      { capturedAt: 1e16, captureSource: "google_takeout" }, { capturedAt: 1, captureSource: "guessed" },
      { sourceModifiedAt: 1700000000000, geoData: { latitude: 1 } },
    ]) {
      const invalid = await post({ name: "invalid.jpg", size: 4, sourceMetadata });
      assert.equal(invalid.status, 400, await invalid.clone().text());
    }
    const countBefore = db.prepare("SELECT COUNT(*) AS n FROM files").get()?.n;
    const wrongAccount=await post({name:"wrong-account.jpg",size:4,sourceMetadata:metadata,sourceImportUserId:otherUserId});
    assert.equal(wrongAccount.status,409); await wrongAccount.text();
    const replace=await post({name:"legacy.jpg",size:4,sourceMetadata:metadata,conflictMode:"replace"});
    assert.equal(replace.status,400); await replace.text();
    const oversized=await post({name:"large.mov",size:1900*1024*1024+1,sourceMetadata:metadata});
    assert.equal(oversized.status,400); await oversized.text();
    const folder=(name:string,parentId:number|null,encrypted=0,deletedAt:number|null=null,owner=userId)=>Number(db.prepare("INSERT INTO folders(user_id,name,parent_id,encrypted,deleted_at,created_at) VALUES (?,?,?,?,?,?)").run(owner,name,parentId,encrypted,deletedAt,now).lastInsertRowid);
    const secret=folder("secret",null,1), nested=folder("nested",secret), trashed=folder("trash",null,0,now), belowTrash=folder("below",trashed), foreignFolder=folder("other",null,0,null,otherUserId);
    for (const folderId of [secret,nested,trashed,belowTrash,foreignFolder]) {
      const blocked=await post({name:"blocked.jpg",size:4,folderId,sourceMetadata:metadata});
      assert.equal(blocked.status,folderId===foreignFolder?404:409,await blocked.clone().text()); await blocked.text();
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM files").get()?.n,countBefore,"invalid imports must not create file rows");
    const plain=folder("plain",null), child=folder("child",plain);
    const folderImport=await post({name:"plain.jpg",size:4,folderId:child,sourceMetadata:{sourceModifiedAt:null}});
    assert.equal(folderImport.status,201,await folderImport.clone().text());
    const folderResult=await folderImport.json() as typeof validResult;
    assert.equal(folderResult.sourceFolderId,child);
    assert.deepEqual(folderResult.sourceMetadata,{sourceModifiedAt:null,capturedAt:null,captureSource:null});
    // A later protected move must not keep returning a positive destination acknowledgment.
    db.prepare("UPDATE folders SET parent_id=? WHERE id=?").run(secret,plain);
    const protectedStatus=await fetch(`${base}/api/uploads/${folderResult.uploadId}`,{headers:{cookie}});
    assert.equal(protectedStatus.status,200);
    assert.equal((await protectedStatus.json() as {sourceMetadata?:unknown}).sourceMetadata,undefined);
    const privacy = await post({ name: "cipher.bin", size: 4, clientEncrypted: true, sourceMetadata: metadata });
    assert.equal(privacy.status, 400);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM files WHERE name='cipher.bin'").get() as {n:number}).n, 0);
    const encrypted = await post({ name: "cipher.bin", size: 4, clientEncrypted: true });
    assert.equal(encrypted.status, 201, await encrypted.clone().text());
    const encryptedResult = await encrypted.json() as {fileId:number; uploadId:string};
    const encryptedId = encryptedResult.fileId;
    const privateRow = db.prepare("SELECT source_modified_at,captured_at,capture_source FROM files WHERE id=?").get(encryptedId);
    assert.equal(privateRow?.source_modified_at, null);
    assert.equal(privateRow?.captured_at, null);
    assert.equal(privateRow?.capture_source, null);
    // Even malformed legacy/manual timestamp columns on an encrypted row
    // must not disclose source dates over the normal file-list/status endpoints.
    db.prepare("UPDATE files SET status='saved',captured_at=?,source_modified_at=?,capture_source='google_takeout' WHERE id=?").run(metadata.capturedAt,metadata.sourceModifiedAt,encryptedId);
    db.prepare('INSERT INTO parts (file_id,"index",main_message_id,backup_message_id,size) VALUES (?,0,5,6,4)').run(encryptedId);
    const privateList=await fetch(base+"/api/files",{headers:{cookie}});
    const encryptedListed=(await privateList.json() as {files:Array<Record<string,unknown>>}).files.find(f=>f.id===encryptedId);
    assert.ok(encryptedListed);
    assert.equal(encryptedListed.sourceModifiedAt,null);
    assert.equal(encryptedListed.capturedAt,null);
    assert.equal(encryptedListed.captureSource,null);
    const encryptedStatus=await fetch(`${base}/api/uploads/${encryptedResult.uploadId}`,{headers:{cookie}});
    assert.equal(encryptedStatus.status,200);
    assert.equal((await encryptedStatus.json() as {sourceMetadata?:unknown}).sourceMetadata,undefined);
    // A same-name explicit import must keep the already saved original.
    const kept=await post({name:"legacy.jpg",size:4,sourceMetadata:metadata});
    assert.equal(kept.status,201,await kept.clone().text());
    const keptId=(await kept.json() as {fileId:number}).fileId;
    const keptRow=db.prepare("SELECT name,status FROM files WHERE id=?").get(keptId);
    assert.notEqual(keptRow?.name,"legacy.jpg");
    assert.equal(db.prepare("SELECT status FROM files WHERE id=?").get(old)?.status,"saved");
    assert.deepEqual(normalizeFileSourceMetadata({ capturedAt: 0, captureSource: "google_takeout" }, false), {sourceModifiedAt: null, capturedAt: 0, captureSource: "google_takeout"});
    console.log("PASS: SQLite upgrade, authenticated init/list/status, exact unchanged media bytes, pinned account/folder, size and replacement guards, unknown dates and E2EE privacy.");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
