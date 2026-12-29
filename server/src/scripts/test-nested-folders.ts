import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { openDatabase } from "../db.js";
import { createSession, SESSION_COOKIE_NAME, sha256Hex } from "../auth.js";
import { createFilesRouter } from "../files.js";
import { createSharesRouter } from "../shares.js";
import { sealFileId } from "../sealedIds.js";
import { MAX_FOLDER_DEPTH } from "../folderTree.js";
import type { AppConfig } from "../config.js";

function testMigration() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-migrate-"));
  try {
    const raw = new DatabaseSync(path.join(dir, "skylocker.db"));
    raw.exec(`
      CREATE TABLE folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE folder_shares (
        token_hash TEXT PRIMARY KEY,
        folder_id INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        max_downloads INTEGER,
        download_count INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      INSERT INTO folders (user_id, name, created_at) VALUES (7, 'Old Folder', 1234);
      INSERT INTO folder_shares (token_hash, folder_id, expires_at, created_at)
        VALUES ('oldtokenhash', 1, 9999999999999, 1234);
    `);
    raw.close();

    // Running openDatabase twice must be safe and preserve data both times.
    const db1 = openDatabase(dir);
    const cols1 = new Set(
      (db1.prepare("PRAGMA table_info(folders)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    assert.ok(cols1.has("parent_id"), "folders.parent_id added");
    const shareCols1 = new Set(
      (db1.prepare("PRAGMA table_info(folder_shares)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    assert.ok(shareCols1.has("include_subfolders"), "folder_shares.include_subfolders added");
    const oldFolder1 = db1
      .prepare("SELECT name, parent_id AS parentId FROM folders WHERE id = 1")
      .get() as { name: string; parentId: number | null };
    assert.equal(oldFolder1.name, "Old Folder");
    assert.equal(oldFolder1.parentId, null, "Existing folders become top-level");
    const oldShare1 = db1
      .prepare("SELECT include_subfolders AS includeSubfolders FROM folder_shares WHERE token_hash = 'oldtokenhash'")
      .get() as { includeSubfolders: number };
    assert.equal(oldShare1.includeSubfolders, 0, "Old folder shares keep direct files only");
    db1.close();

    const db2 = openDatabase(dir);
    const oldFolder2 = db2
      .prepare("SELECT name, parent_id AS parentId FROM folders WHERE id = 1")
      .get() as { name: string; parentId: number | null };
    assert.equal(oldFolder2.name, "Old Folder");
    assert.equal(oldFolder2.parentId, null);
    const fkList = db2.prepare("PRAGMA foreign_key_list(folders)").all() as Array<{
      from: string;
      table: string;
      on_delete: string;
    }>;
    assert.ok(
      fkList.some((fk) => fk.from === "parent_id" && fk.table === "folders" && fk.on_delete === "SET NULL"),
      "parent_id foreign key preserved after second migration",
    );
    db2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function testServerFolders() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-nested-"));
  const db = openDatabase(tmp);
  const config: AppConfig = {
    apiId: 1,
    apiHash: "x",
    botToken: "x",
    mainChannelId: "-1001",
    backupChannelId: "-1002",
    sessionSecret: "test-session-secret-for-nested-folders-suite",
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
  app.use("/api", createSharesRouter(db, config));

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

  try {
    const now = Date.now();
    const aliceId = Number(
      db
        .prepare("INSERT INTO users (email, password_hash, role, created_at, default_folders_seeded) VALUES (?, ?, 'owner', ?, 1)")
        .run("alice@example.com", "h", now).lastInsertRowid,
    );
    const bobId = Number(
      db
        .prepare("INSERT INTO users (email, password_hash, role, created_at, default_folders_seeded) VALUES (?, ?, 'user', ?, 1)")
        .run("bob@example.com", "h", now).lastInsertRowid,
    );
    const cookieAlice = { Cookie: `${SESSION_COOKIE_NAME}=${createSession(db, aliceId).token}` };
    const cookieBob = { Cookie: `${SESSION_COOKIE_NAME}=${createSession(db, bobId).token}` };

    const createFolder = async (name: string, parentId?: number | null, cookie = cookieAlice) => {
      const body: Record<string, unknown> = { name };
      if (parentId !== undefined) body.parentId = parentId;
      return req("POST", "/api/folders", cookie, body);
    };

    // Create A > B > C and top-level D.
    const aRes = await createFolder("A");
    assert.equal(aRes.status, 201, aRes.text);
    const A = (aRes.json.folder as { id: number }).id;
    const bRes = await createFolder("B", A);
    assert.equal(bRes.status, 201, bRes.text);
    const B = (bRes.json.folder as { id: number; parentId: number }).id;
    assert.equal((bRes.json.folder as { parentId: number }).parentId, A);
    const cRes = await createFolder("C", B);
    assert.equal(cRes.status, 201, cRes.text);
    const C = (cRes.json.folder as { id: number }).id;
    const dRes = await createFolder("D");
    assert.equal(dRes.status, 201, dRes.text);
    const D = (dRes.json.folder as { id: number }).id;

    // Listing exposes parentId and subfolderCount.
    const list = await req("GET", "/api/folders", cookieAlice);
    assert.equal(list.status, 200);
    const listed = list.json.folders as Array<{
      id: number;
      parentId: number | null;
      subfolderCount: number;
    }>;
    const aListed = listed.find((f) => f.id === A)!;
    const cListed = listed.find((f) => f.id === C)!;
    assert.equal(aListed.parentId, null);
    assert.equal(aListed.subfolderCount, 1, "A has one subfolder (B)");
    assert.equal(cListed.parentId, B);
    assert.equal(cListed.subfolderCount, 0);

    // Sibling-scoped, case-insensitive duplicate names.
    const dupSibling = await createFolder("b", A);
    assert.equal(dupSibling.status, 409, dupSibling.text);
    const dupTop = await createFolder("a");
    assert.equal(dupTop.status, 409, dupTop.text);
    const sameNameElsewhere = await createFolder("B", D);
    assert.equal(sameNameElsewhere.status, 201, sameNameElsewhere.text);
    const B2 = (sameNameElsewhere.json.folder as { id: number }).id;

    // Parent ownership and other-user isolation.
    const bobUnderAlice = await createFolder("Sneaky", A, cookieBob);
    assert.equal(bobUnderAlice.status, 404, bobUnderAlice.text);
    const bobMoveAlice = await req("PATCH", `/api/folders/${A}`, cookieBob, { parentId: null });
    assert.equal(bobMoveAlice.status, 404, bobMoveAlice.text);
    const bobDeleteAlice = await req("DELETE", `/api/folders/${A}`, cookieBob);
    assert.equal(bobDeleteAlice.status, 404, bobDeleteAlice.text);
    const missingParent = await createFolder("X", 99999);
    assert.equal(missingParent.status, 404, missingParent.text);

    // No loops: self-parent, parent into descendant.
    const selfMove = await req("PATCH", `/api/folders/${A}`, cookieAlice, { parentId: A });
    assert.equal(selfMove.status, 400, selfMove.text);
    assert.match(String(selfMove.json.error), /inside itself/i);
    const loopMove = await req("PATCH", `/api/folders/${A}`, cookieAlice, { parentId: C });
    assert.equal(loopMove.status, 400, loopMove.text);
    assert.match(String(loopMove.json.error), /subfolders/i);

    // Move B to top level, then back into A.
    const moveTop = await req("PATCH", `/api/folders/${B}`, cookieAlice, { parentId: null });
    assert.equal(moveTop.status, 200, moveTop.text);
    assert.equal(moveTop.json.parentId, null);
    const moveBack = await req("PATCH", `/api/folders/${B}`, cookieAlice, { parentId: A });
    assert.equal(moveBack.status, 200, moveBack.text);
    assert.equal(moveBack.json.parentId, A);
    const moveDup = await req("PATCH", `/api/folders/${B2}`, cookieAlice, { parentId: A });
    assert.equal(moveDup.status, 409, moveDup.text);

    // Depth limit: build a 20-level chain starting at B (depth 2) ... then attempt level 21.
    const chain: number[] = [A, B, C];
    while (chain.length < MAX_FOLDER_DEPTH) {
      const created = await createFolder(`L${chain.length + 1}`, chain[chain.length - 1]!);
      assert.equal(created.status, 201, created.text);
      chain.push((created.json.folder as { id: number }).id);
    }
    const tooDeep = await createFolder("L21", chain[MAX_FOLDER_DEPTH - 1]!);
    assert.equal(tooDeep.status, 400, tooDeep.text);
    assert.match(String(tooDeep.json.error), /20 levels deep/i);

    // Moving a subtree whose height would overflow depth is rejected too.
    const tRes = await createFolder("T");
    const T = (tRes.json.folder as { id: number }).id;
    const uRes = await createFolder("U", T);
    assert.equal(uRes.status, 201, uRes.text);
    const tooDeepMove = await req("PATCH", `/api/folders/${T}`, cookieAlice, {
      parentId: chain[MAX_FOLDER_DEPTH - 2]!,
    });
    assert.equal(tooDeepMove.status, 400, tooDeepMove.text);
    assert.match(String(tooDeepMove.json.error), /20 levels deep/i);

    // Depth helper confirms the chain depth.
    const rows = db
      .prepare("SELECT id, parent_id AS parentId FROM folders WHERE user_id = ?")
      .all(aliceId) as Array<{ id: number; parentId: number | null }>;
    assert.equal(
      new Set(rows.filter((r) => chain.includes(r.id)).map((r) => r.id)).size,
      MAX_FOLDER_DEPTH,
    );

    // Insert files directly (Telegram is not contacted for listing/access checks).
    const insertFile = (folderId: number, name: string, size = 64): number => {
      const id = Number(
        db
          .prepare(
            "INSERT INTO files (user_id, folder_id, name, size, status, created_at) VALUES (?, ?, ?, ?, 'saved', ?)",
          )
          .run(aliceId, folderId, name, size, now).lastInsertRowid,
      );
      db.prepare(
        'INSERT INTO parts (file_id, "index", main_message_id, backup_message_id, size) VALUES (?, 0, ?, ?, ?)',
      ).run(id, 1000 + id, 2000 + id, size);
      return id;
    };
    const directFile = insertFile(B, "inside.bin");
    const deepFile = insertFile(C, "deep.bin");
    const siblingFile = insertFile(D, "other.bin");

    // Folder share defaults: direct files only.
    const shareDirectRes = await req(
      "POST",
      `/api/folders/${B}/shares`,
      cookieAlice,
      { expiresHours: 24 },
    );
    assert.equal(shareDirectRes.status, 201, shareDirectRes.text);
    const shareDirect = shareDirectRes.json.share as {
      token: string;
      includeSubfolders: boolean;
    };
    assert.equal(shareDirect.includeSubfolders, false, "Subfolders are excluded by default");
    const shareDirectList = await req("GET", `/api/folders/${B}/shares`, cookieAlice);
    const directSummary = (shareDirectList.json.shares as Array<{
      includeSubfolders: boolean;
    }>)[0]!;
    assert.equal(directSummary.includeSubfolders, false);

    const publicDirect = await req("GET", `/api/shares/${shareDirect.token}`);
    assert.equal(publicDirect.status, 200, publicDirect.text);
    const directFolder = publicDirect.json.folder as {
      includeSubfolders: boolean;
      items: Array<{ name: string; folderPath?: string | null; id: string }>;
    };
    assert.equal(directFolder.includeSubfolders, false);
    assert.deepEqual(
      directFolder.items.map((i) => i.name),
      ["inside.bin"],
      "Excluded share lists only direct files",
    );
    assert.equal(directFolder.items[0]!.folderPath ?? null, null);

    // Deep file access under excluded share must be denied even with a valid sealed ID.
    const tokenHashDirect = sha256Hex(shareDirect.token);
    const sealedDeepForDirect = sealFileId(config.sessionSecret, tokenHashDirect, deepFile);
    const deniedDeepPreview = await req(
      "GET",
      `/api/shares/${shareDirect.token}/items/${encodeURIComponent(sealedDeepForDirect)}/preview`,
    );
    assert.equal(deniedDeepPreview.status, 404, deniedDeepPreview.text);
    const deniedDeepDownload = await req(
      "GET",
      `/api/shares/${shareDirect.token}/items/${encodeURIComponent(sealedDeepForDirect)}/download`,
    );
    assert.equal(deniedDeepDownload.status, 404, deniedDeepDownload.text);

    // Folder share with explicit subfolder opt-in.
    const shareDeepRes = await req(
      "POST",
      `/api/folders/${B}/shares`,
      cookieAlice,
      { expiresHours: 24, includeSubfolders: true },
    );
    assert.equal(shareDeepRes.status, 201, shareDeepRes.text);
    const shareDeep = shareDeepRes.json.share as { token: string; includeSubfolders: boolean };
    assert.equal(shareDeep.includeSubfolders, true);

    const allShares = await req("GET", "/api/shares", cookieAlice);
    assert.equal(allShares.status, 200);
    const shareRows = allShares.json.links as Array<{
      kind?: string;
      includeSubfolders?: boolean;
      targetId?: number;
    }>;
    assert.ok(
      shareRows.some(
        (s) => s.kind === "folder" && s.targetId === B && s.includeSubfolders === true,
      ),
      "Global share list exposes includeSubfolders",
    );

    const publicDeep = await req("GET", `/api/shares/${shareDeep.token}`);
    assert.equal(publicDeep.status, 200, publicDeep.text);
    const deepFolder = publicDeep.json.folder as {
      includeSubfolders: boolean;
      items: Array<{ name: string; folderPath?: string | null; id: string }>;
    };
    assert.equal(deepFolder.includeSubfolders, true);
    const byName = new Map(deepFolder.items.map((i) => [i.name, i]));
    assert.deepEqual([...byName.keys()].sort(), ["deep.bin", "inside.bin"]);
    assert.ok(!byName.has("other.bin"), "Files outside the shared tree are never listed");
    assert.equal(byName.get("inside.bin")!.folderPath ?? null, null);
    assert.equal(byName.get("deep.bin")!.folderPath, "C");

    // Included deep file passes access check (bin is not previewable -> 415), while
    // a file outside the tree is rejected with 404 even with a valid sealed ID.
    const deepPreview = await req(
      "GET",
      `/api/shares/${shareDeep.token}/items/${encodeURIComponent(byName.get("deep.bin")!.id)}/preview`,
    );
    assert.equal(deepPreview.status, 415, deepPreview.text);
    const tokenHashDeep = sha256Hex(shareDeep.token);
    const sealedSiblingForDeep = sealFileId(config.sessionSecret, tokenHashDeep, siblingFile);
    const deniedSibling = await req(
      "GET",
      `/api/shares/${shareDeep.token}/items/${encodeURIComponent(sealedSiblingForDeep)}/preview`,
    );
    assert.equal(deniedSibling.status, 404, deniedSibling.text);

    // Deeper path: add child E inside C with file, share B with subfolders -> path C/E.
    const eRes = await createFolder("E", C);
    assert.equal(eRes.status, 201, eRes.text);
    const E = (eRes.json.folder as { id: number }).id;
    const eFile = insertFile(E, "deepest.bin");
    const publicDeepAgain = await req("GET", `/api/shares/${shareDeep.token}`);
    const itemsAgain = (publicDeepAgain.json.folder as {
      items: Array<{ name: string; folderPath?: string | null }>;
    }).items;
    assert.equal(itemsAgain.find((i) => i.name === "deepest.bin")!.folderPath, "C/E");
    assert.ok(eFile > 0);

    // Delete C: child E and direct file deep.bin move up to B; folder share on C revoked.
    const shareCRes = await req("POST", `/api/folders/${C}/shares`, cookieAlice, {
      expiresHours: 24,
    });
    assert.equal(shareCRes.status, 201, shareCRes.text);
    const tokenC = (shareCRes.json.share as { token: string }).token;
    const delC = await req("DELETE", `/api/folders/${C}`, cookieAlice);
    assert.equal(delC.status, 200, delC.text);
    const eRow = db
      .prepare("SELECT parent_id AS parentId FROM folders WHERE id = ?")
      .get(E) as { parentId: number };
    assert.equal(eRow.parentId, B, "Child folder promoted to deleted folder's parent");
    const deepRow = db
      .prepare("SELECT folder_id AS folderId FROM files WHERE id = ?")
      .get(deepFile) as { folderId: number };
    assert.equal(deepRow.folderId, B, "Direct file promoted to deleted folder's parent");
    const revokedC = db
      .prepare("SELECT revoked FROM folder_shares WHERE token_hash = ?")
      .get(sha256Hex(tokenC)) as { revoked: number } | undefined;
    assert.ok(
      !revokedC || revokedC.revoked === 1,
      "Deleted folder's share is revoked or removed",
    );
    const publicC = await req("GET", `/api/shares/${tokenC}`);
    assert.equal(publicC.status, 410, publicC.text);

    // Delete with deleteFiles=1: direct files go to Trash, child folders promoted.
    const shareB = await req("POST", `/api/files/${directFile}/shares`, cookieAlice, {
      expiresHours: 24,
    });
    assert.equal(shareB.status, 201, shareB.text);
    const tokenDirectFile = (shareB.json.share as { token: string }).token;
    db.prepare("UPDATE files SET folder_id = ? WHERE id = ?").run(B, directFile);
    const delB = await req("DELETE", `/api/folders/${B}?deleteFiles=1`, cookieAlice);
    assert.equal(delB.status, 200, delB.text);
    assert.equal(delB.json.trashedCount, 2, "Both direct files in B go to Trash");
    const trashed = db
      .prepare("SELECT status, folder_id AS folderId FROM files WHERE id = ?")
      .get(directFile) as { status: string; folderId: number | null };
    assert.equal(trashed.status, "trash");
    assert.equal(trashed.folderId, null);
    const trashedDeep = db
      .prepare("SELECT status, folder_id AS folderId FROM files WHERE id = ?")
      .get(deepFile) as { status: string; folderId: number | null };
    assert.equal(trashedDeep.status, "trash");
    assert.equal(trashedDeep.folderId, null);
    const eRowAfterB = db
      .prepare("SELECT parent_id AS parentId FROM folders WHERE id = ?")
      .get(E) as { parentId: number };
    assert.equal(eRowAfterB.parentId, A, "Child folder promoted to B's parent A");
    const bCount = db
      .prepare("SELECT COUNT(*) AS n FROM folders WHERE id = ?")
      .get(B) as { n: number };
    assert.equal(bCount.n, 0);
    const publicDirectFile = await req("GET", `/api/shares/${tokenDirectFile}`);
    assert.equal(publicDirectFile.status, 410, "Trashed file's share is revoked");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function main() {
  testMigration();
  await testServerFolders();
  console.log(
    "PASS: nested folders (v2 migration twice, nesting/loops/depth/ownership/duplicates, delete promotion, subfolder shares include/exclude access).",
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
