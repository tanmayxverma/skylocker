import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { openDatabase } from "../db.js";
import { createSession, SESSION_COOKIE_NAME } from "../auth.js";
import { createFilesRouter } from "../files.js";
import type { AppConfig } from "../config.js";

// Exercise ordinary same-account Trash/Restore sequencing in the real HTTP
// router, without contacting Telegram. All records and responses are synthetic.
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-trash-state-"));
  const db = openDatabase(tmp);
  const config: AppConfig = {
    apiId: 1, apiHash: "offline-only", botToken: "offline-only", mainChannelId: "-1001", backupChannelId: "-1002",
    sessionSecret: "test", dbBackupKey: "test", ownerEmail: null, resendApiKey: null,
    emailFrom: "test@example.invalid", port: 0, dataDir: tmp, tmpDir: tmp,
  };
  const userId = Number(db.prepare("INSERT INTO users (email,password_hash,created_at) VALUES ('test@example.invalid','test',?)").run(Date.now()).lastInsertRowid);
  const file = (name: string, folderId: number | null = null) => {
    const id = Number(db.prepare("INSERT INTO files (user_id,folder_id,name,size,status,created_at) VALUES (?,?,?,6,'saved',?)").run(userId,folderId,name,Date.now()).lastInsertRowid);
    db.prepare(`INSERT INTO parts (file_id,"index",main_message_id,backup_message_id,size,mirror_status) VALUES (?,0,?,?,6,'done')`).run(id,id*2,id*2+1);
    return id;
  };
  const status = (id: number) => db.prepare("SELECT status FROM files WHERE id=?").get(id)?.status;
  let gateId = 0, retryId = 0, gateEntered!: () => void, releaseGate!: () => void;
  const entered = new Promise<void>(resolve => { gateEntered=resolve; });
  const gate = new Promise<void>(resolve => { releaseGate=resolve; });
  const remoteCalls: string[] = [];
  const mock = { async deleteMessages(channel: string, ids: number[]) {
    for (const id of ids) {
      remoteCalls.push(`${channel}:${id}`);
      if (channel===config.mainChannelId && id===gateId*2) { gateEntered(); await gate; }
      if (channel===config.mainChannelId && id===retryId*2) throw new Error("temporary mock failure");
    }
  } };
  const app = express();
  app.use(express.json());
  app.use("/api",createFilesRouter(db,config,{deleter:mock}));
  const server=await new Promise<http.Server>(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s));});
  const addr=server.address();assert.ok(addr && typeof addr!=="string");
  const base=`http://127.0.0.1:${addr.port}/api`;
  const cookie=`${SESSION_COOKIE_NAME}=${createSession(db,userId).token}`;
  const req=async(method:string,route:string,expected:number)=>{
    const r=await fetch(base+route,{method,headers:{Cookie:cookie},signal:AbortSignal.timeout(10_000)});
    assert.equal(r.status,expected,await r.clone().text());
    return await r.json();
  };
  let batch:Promise<unknown>|undefined;
  try {
    const restored=file("restored.txt");
    await req("POST",`/files/${restored}/trash`,200);
    await req("POST",`/files/${restored}/restore`,200);
    // A second tab can still be displaying the old Trash selection.
    await req("DELETE",`/files/${restored}`,404);
    assert.equal(status(restored),"saved");
    assert.ok(db.prepare("SELECT 1 FROM parts WHERE file_id=?").get(restored));
    assert.equal(remoteCalls.length,0);

    const pending=file("retry.txt");
    await req("POST",`/files/${pending}/trash`,200);
    retryId=pending;
    await req("DELETE",`/files/${pending}`,502);
    assert.equal(status(pending),"deleting");
    await req("POST",`/files/${pending}/restore`,404);
    retryId=0;
    await req("DELETE",`/files/${pending}`,200);
    assert.equal(status(pending),undefined);
    remoteCalls.length=0;

    const first=file("first.txt"), later=file("later.txt");
    const folder=Number(db.prepare("INSERT INTO folders(user_id,name,created_at) VALUES (?,'Folder',?)").run(userId,Date.now()).lastInsertRowid);
    const inside=file("inside.txt",folder);
    await req("POST",`/files/${first}/trash`,200);
    await req("POST",`/files/${later}/trash`,200);
    await req("POST",`/folders/${folder}/trash`,200);
    gateId=first;
    db.prepare("UPDATE files SET deleted_at=1 WHERE id=?").run(first);
    batch=req("DELETE","/files/trash",200);
    await Promise.race([entered,batch.then(()=>{throw new Error("Empty Trash finished before mock deletion was released.");})]);
    assert.equal(status(first),"deleting");
    await req("POST",`/files/${later}/restore`,200);
    await req("POST",`/folders/${folder}/restore`,200);
    releaseGate();
    const result=await batch as {deletedCount:number;remainingCount:number;failedCount:number};
    assert.deepEqual({deleted:result.deletedCount,remaining:result.remainingCount,failed:result.failedCount},{deleted:1,remaining:0,failed:0});
    assert.equal(status(first),undefined);
    for(const id of [later,inside,restored]) {
      assert.equal(status(id),"saved");
      assert.ok(db.prepare("SELECT 1 FROM parts WHERE file_id=?").get(id));
    }
    assert.deepEqual(remoteCalls,[`${config.mainChannelId}:${first*2}`,`${config.backupChannelId}:${first*2+1}`]);
    console.log("PASS: restored files stay saved when Trash selections become stale; Empty Trash respects concurrent restores; pending deletions remain retryable.");
  } finally {
    releaseGate();
    await batch?.catch(()=>{});
    await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});
    db.close();fs.rmSync(tmp,{recursive:true,force:true});
  }
}
void main().catch(err=>{console.error(err);process.exitCode=1;});
