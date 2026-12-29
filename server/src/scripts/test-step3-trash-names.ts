import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { openDatabase } from "../db.js";
import { createFilesRouter } from "../files.js";
import { createSession, SESSION_COOKIE_NAME } from "../auth.js";
import { sanitizeFileName, sanitizeFolderName, uniqueFileName } from "../fileNames.js";
import type { AppConfig } from "../config.js";

async function main() {
  // 1) Shared Windows-safe file & folder naming rules
  assert.equal(sanitizeFileName("CON"), "_CON");
  assert.equal(sanitizeFileName("aux.txt"), "_aux.txt");
  assert.equal(sanitizeFileName("LPT1.pdf"), "_LPT1.pdf");
  assert.equal(sanitizeFileName("report.txt..   "), "report.txt");
  assert.equal(sanitizeFileName("bad<name>:here?.pdf"), "bad_name__here_.pdf");
  assert.equal(sanitizeFileName(".env"), ".env");
  const longName = `${"a".repeat(250)}.mp4`;
  const truncated = sanitizeFileName(longName);
  assert.equal(truncated.length, 200);
  assert.ok(truncated.endsWith(".mp4"));
  assert.equal(sanitizeFolderName("CON"), "_CON");
  assert.equal(sanitizeFolderName("My Folder...  "), "My Folder");
  assert.equal(sanitizeFolderName("A:B/C*D"), "A_B_C_D");
  assert.equal(uniqueFileName("report.txt", ["Report.txt", "report (2).txt"]), "report (3).txt");

  // 2) Idempotent migration check
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-step3-"));
  let db = openDatabase(tmp);
  db.close();
  db = openDatabase(tmp);

  const config: AppConfig = {
    apiId: 1,
    apiHash: "x",
    botToken: "x",
    mainChannelId: "-1001",
    backupChannelId: "-1002",
    sessionSecret: "test-secret-step3",
    dbBackupKey: "test-backup-step3",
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
      .prepare("INSERT INTO users (email, password_hash, role, created_at) VALUES (?, 'x', 'user', ?)")
      .run("alice@example.com", now).lastInsertRowid,
  );
  const u2 = Number(
    db
      .prepare("INSERT INTO users (email, password_hash, role, created_at) VALUES (?, 'x', 'user', ?)")
      .run("bob@example.com", now).lastInsertRowid,
  );
  const s1 = createSession(db, u1);
  const s2 = createSession(db, u2);
  const c1 = `${SESSION_COOKIE_NAME}=${encodeURIComponent(s1.token)}`;
  const c2 = `${SESSION_COOKIE_NAME}=${encodeURIComponent(s2.token)}`;

  const app = express();
  app.use(express.json());
  app.use("/api", createFilesRouter(db, config));
  const server = app.listen(0);
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  const req = async (method: string, url: string, cookie: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: {
        cookie,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as any;
    return { status: res.status, data };
  };

  try {
    // 3) Folder Windows-safe naming on create
    const fCon = await req("POST", "/api/folders", c1, { name: "CON" });
    assert.equal(fCon.status, 201);
    assert.equal(fCon.data.folder.name, "_CON");

    // 4) Whole-tree Trash & Restore
    const rootP = (await req("POST", "/api/folders", c1, { name: "Outer" })).data.folder;
    const midP = (await req("POST", "/api/folders", c1, { name: "Middle", parentId: rootP.id })).data.folder;
    const leafP = (await req("POST", "/api/folders", c1, { name: "Leaf", parentId: midP.id })).data.folder;

    const fileId = Number(
      db
        .prepare("INSERT INTO files (user_id, folder_id, name, size, status, created_at) VALUES (?, ?, 'notes.txt', 100, 'saved', ?)")
        .run(u1, leafP.id, now).lastInsertRowid,
    );
    db.prepare("INSERT INTO parts (file_id, \"index\", main_message_id, backup_message_id, size) VALUES (?, 0, 1, 2, 100)").run(fileId);

    // Ownership isolation: Bob cannot trash Alice's folder.
    const bobTrash = await req("POST", `/api/folders/${midP.id}/trash`, c2);
    assert.equal(bobTrash.status, 404);

    // Alice trashes Middle (moves Middle + Leaf + notes.txt to Trash).
    const trashRes = await req("POST", `/api/folders/${midP.id}/trash`, c1);
    assert.equal(trashRes.status, 200);
    assert.equal(trashRes.data.trashedFolders, 2);
    assert.equal(trashRes.data.trashedFiles, 1);

    // Active folders no longer list Middle or Leaf.
    const active = await req("GET", "/api/folders", c1);
    assert.ok(!active.data.folders.some((f: any) => f.id === midP.id || f.id === leafP.id));

    // Trash folder list shows Middle root.
    const trashed = await req("GET", "/api/folders/trash", c1);
    assert.equal(trashed.data.folders.length, 1);
    assert.equal(trashed.data.folders[0].id, midP.id);
    assert.equal(trashed.data.folders[0].subfolderCount, 1);
    assert.equal(trashed.data.folders[0].fileCount, 1);

    // Restore Middle while Outer still exists -> restores back under Outer!
    const rest1 = await req("POST", `/api/folders/${midP.id}/restore`, c1);
    assert.equal(rest1.status, 200);
    assert.equal(rest1.data.restoredFolders, 2);
    assert.equal(rest1.data.restoredFiles, 1);
    assert.equal(rest1.data.restoredToTopLevel, false);

    // Now trash Middle, then trash Outer (parent is in Trash), then restore Middle -> goes to top level!
    await req("POST", `/api/folders/${midP.id}/trash`, c1);
    db.prepare("UPDATE folders SET deleted_at = ?, trash_root_id = ? WHERE id = ?").run(now, rootP.id, rootP.id);
    const rest2 = await req("POST", `/api/folders/${midP.id}/restore`, c1);
    assert.equal(rest2.status, 200);
    assert.equal(rest2.data.restoredToTopLevel, true);
    const midRow = db.prepare("SELECT parent_id AS parentId FROM folders WHERE id = ?").get(midP.id) as { parentId: number | null };
    assert.equal(midRow.parentId, null);

    // Also test hard-deleted parent case (ON DELETE SET NULL keeps parentId null safely)
    await req("POST", `/api/folders/${midP.id}/trash`, c1);
    db.prepare("UPDATE folders SET deleted_at = NULL, trash_root_id = NULL WHERE id = ?").run(rootP.id);
    db.prepare("DELETE FROM folders WHERE id = ?").run(rootP.id);
    const rest3 = await req("POST", `/api/folders/${midP.id}/restore`, c1);
    assert.equal(rest3.status, 200);
    const midRow2 = db.prepare("SELECT parent_id AS parentId FROM folders WHERE id = ?").get(midP.id) as { parentId: number | null };
    assert.equal(midRow2.parentId, null);

    // 5) Duplicate upload conflictMode: ask / keep_both / replace
    const askRes = await req("POST", "/api/uploads/init", c1, {
      name: "notes.txt",
      size: 50,
      folderId: leafP.id,
      conflictMode: "ask",
    });
    assert.equal(askRes.status, 409);
    assert.equal(askRes.data.conflict, true);
    assert.equal(askRes.data.existingFileId, fileId);

    const keepRes = await req("POST", "/api/uploads/init", c1, {
      name: "notes.txt",
      size: 50,
      folderId: leafP.id,
      conflictMode: "keep_both",
    });
    assert.equal(keepRes.status, 201);
    const keepFile = db.prepare("SELECT name FROM files WHERE id = ?").get(keepRes.data.fileId) as { name: string };
    assert.equal(keepFile.name, "notes (2).txt");

    const repRes = await req("POST", "/api/uploads/init", c1, {
      name: "notes.txt",
      size: 50,
      folderId: leafP.id,
      conflictMode: "replace",
    });
    assert.equal(repRes.status, 201);
    const upRow = db.prepare("SELECT replace_file_id AS replaceFileId FROM uploads WHERE id = ?").get(repRes.data.uploadId) as { replaceFileId: number | null };
    assert.equal(upRow.replaceFileId, fileId);
    // Old file is STILL 'saved' until the replacement upload completes!
    const oldStillSaved = db.prepare("SELECT status FROM files WHERE id = ?").get(fileId) as { status: string };
    assert.equal(oldStillSaved.status, "saved");

    console.log("PASS: Step 3 (Windows-safe names, whole-tree folder Trash/Restore, conflictMode ask/keep_both/replace, isolation).");
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

void main();
