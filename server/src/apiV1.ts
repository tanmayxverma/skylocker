import express, { type NextFunction, type Request, type Response, type Router } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "./config.js";
import { createRateLimiter } from "./auth.js";
import {
  lookupApiKey,
  parseBearerKey,
  requireApiKeyScope,
  type AuthenticatedApiKey,
} from "./apiKeys.js";
import { sanitizeFileName, sanitizeFolderName, uniqueFileName } from "./fileNames.js";
import { getDescendantFolderIds, validateFolderPlacement, type FolderTreeRow } from "./folderTree.js";
import { parseSingleRange, streamTelegramFile } from "./streamDownload.js";

interface ApiRequest extends Request {
  apiAuth?: AuthenticatedApiKey;
}

function parsePaging(req: Request): { page: number; limit: number; offset: number } {
  const page = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
  const limit = Math.min(200, Math.max(1, Number.parseInt(String(req.query.limit ?? "50"), 10) || 50));
  return { page, limit, offset: (page - 1) * limit };
}

/**
 * Public HTTP API mounted at /api/v1.
 * Accepts ONLY `Authorization: Bearer <access_key>`.
 * Hides browser-encrypted files and folders.
 * No permanent delete, no sharing, no admin, no key management.
 */
export function createApiV1Router(db: DatabaseSync, config: AppConfig): Router {
  const router = express.Router();

  const failedLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 60,
    message: "Too many failed API authentication attempts.",
  });
  const generalLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 120,
    message: "API rate limit exceeded. Please slow down.",
  });

  const requireBearer = (req: ApiRequest, res: Response, next: NextFunction) => {
    const rawKey = parseBearerKey(req);
    if (!rawKey) {
      failedLimiter(req, res, () => {
        res.status(401).json({ error: "Missing Authorization: Bearer <access_key> header." });
      });
      return;
    }
    const found = lookupApiKey(db, rawKey);
    if (!found) {
      failedLimiter(req, res, () => {
        res.status(401).json({ error: "Invalid or revoked access key." });
      });
      return;
    }
    req.apiAuth = found;
    next();
  };

  router.use(generalLimiter);
  router.use(requireBearer);

  const activeFolderRows = (userId: number): FolderTreeRow[] =>
    db
      .prepare(
        "SELECT id, parent_id AS parentId FROM folders WHERE user_id = ? AND deleted_at IS NULL AND encrypted = 0",
      )
      .all(userId) as unknown as FolderTreeRow[];

  // GET /api/v1/files (paged, hides client-encrypted files & files inside encrypted folders)
  router.get("/files", (req: ApiRequest, res) => {
    const user = req.apiAuth!.user;
    const { page, limit, offset } = parsePaging(req);
    const hasFolderFilter = req.query.folderId !== undefined && req.query.folderId !== "";
    let folderId: number | null = null;
    if (hasFolderFilter) {
      if (String(req.query.folderId) === "root") {
        folderId = null;
      } else {
        const parsed = Number(req.query.folderId);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          res.status(400).json({ error: "Invalid folderId." });
          return;
        }
        folderId = parsed;
      }
    }

    const baseWhere = `f.user_id = ? AND f.status = 'saved' AND COALESCE(f.client_encrypted, 0) = 0
      AND (f.folder_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM folders fd WHERE fd.id = f.folder_id AND (fd.encrypted = 1 OR fd.deleted_at IS NOT NULL)
      ))`;

    const where = hasFolderFilter
      ? folderId === null
        ? `${baseWhere} AND f.folder_id IS NULL`
        : `${baseWhere} AND f.folder_id = ?`
      : baseWhere;

    const params = hasFolderFilter && folderId !== null ? [user.id, folderId] : [user.id];

    const total = Number(
      (db.prepare(`SELECT COUNT(*) AS c FROM files f WHERE ${where}`).get(...params) as { c: number }).c,
    );
    const files = db
      .prepare(
        `SELECT f.id, f.folder_id AS folderId, f.name, f.size, f.sha256,
                f.mime_type AS mimeType, f.created_at AS createdAt
         FROM files f
         WHERE ${where}
         ORDER BY f.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);

    res.json({ files, page, limit, total });
  });

  // GET /api/v1/files/:id
  router.get("/files/:id", (req: ApiRequest, res) => {
    const user = req.apiAuth!.user;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }
    const row = db
      .prepare(
        `SELECT f.id, f.folder_id AS folderId, f.name, f.size, f.sha256,
                f.mime_type AS mimeType, f.created_at AS createdAt
         FROM files f
         WHERE f.id = ? AND f.user_id = ? AND f.status = 'saved'
           AND COALESCE(f.client_encrypted, 0) = 0
           AND (f.folder_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM folders fd WHERE fd.id = f.folder_id AND (fd.encrypted = 1 OR fd.deleted_at IS NOT NULL)
           ))`,
      )
      .get(fileId, user.id);
    if (!row) {
      res.status(404).json({ error: "File not found." });
      return;
    }
    res.json({ file: row });
  });

  // GET /api/v1/files/:id/download (with HTTP Range support)
  router.get("/files/:id/download", async (req: ApiRequest, res) => {
    const user = req.apiAuth!.user;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }
    const file = db
      .prepare(
        `SELECT f.id, f.name, f.size, f.mime_type AS mimeType, f.encrypted
         FROM files f
         WHERE f.id = ? AND f.user_id = ? AND f.status = 'saved'
           AND COALESCE(f.client_encrypted, 0) = 0
           AND (f.folder_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM folders fd WHERE fd.id = f.folder_id AND (fd.encrypted = 1 OR fd.deleted_at IS NOT NULL)
           ))`,
      )
      .get(fileId, user.id) as
      | { id: number; name: string; size: number; mimeType: string | null; encrypted: number }
      | undefined;
    if (!file) {
      res.status(404).json({ error: "File not found." });
      return;
    }

    const parts = db
      .prepare(
        `SELECT "index", main_message_id, backup_message_id, size
         FROM parts WHERE file_id = ? ORDER BY "index" ASC`,
      )
      .all(file.id) as Array<{
      index: number;
      main_message_id: number;
      backup_message_id: number;
      size: number;
    }>;
    if (parts.length === 0) {
      res.status(404).json({ error: "File data is missing." });
      return;
    }

    const parsedRange = parseSingleRange(req.headers.range, file.size);
    if (parsedRange === "invalid") {
      res.status(416).setHeader("Content-Range", `bytes */${file.size}`).end();
      return;
    }

    await streamTelegramFile({
      req,
      res,
      config,
      fileName: file.name,
      totalSize: file.size,
      parts,
      parsedRange,
      encrypted: Boolean(file.encrypted),
      contentType: file.mimeType || "application/octet-stream",
    });
  });

  // GET /api/v1/folders (paged, hides encrypted & trashed folders)
  router.get("/folders", (req: ApiRequest, res) => {
    const user = req.apiAuth!.user;
    const { page, limit, offset } = parsePaging(req);
    const total = Number(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM folders WHERE user_id = ? AND deleted_at IS NULL AND encrypted = 0",
          )
          .get(user.id) as { c: number }
      ).c,
    );
    const folders = db
      .prepare(
        `SELECT f.id, f.name, f.parent_id AS parentId, f.created_at AS createdAt
         FROM folders f
         WHERE f.user_id = ? AND f.deleted_at IS NULL AND f.encrypted = 0
         ORDER BY LOWER(f.name) ASC
         LIMIT ? OFFSET ?`,
      )
      .all(user.id, limit, offset);
    res.json({ folders, page, limit, total });
  });

  // POST /api/v1/folders (read_write only)
  router.post("/folders", (req: ApiRequest, res) => {
    if (!requireApiKeyScope(req.apiAuth!, "read_write", res)) return;
    const user = req.apiAuth!.user;
    const name = typeof req.body?.name === "string" ? sanitizeFolderName(req.body.name) : "";
    if (!name) {
      res.status(400).json({ error: "Please enter a folder name." });
      return;
    }
    const parentId =
      req.body?.parentId === null || req.body?.parentId === undefined || req.body?.parentId === ""
        ? null
        : Number(req.body.parentId);
    if (parentId !== null && (!Number.isInteger(parentId) || parentId <= 0)) {
      res.status(400).json({ error: "Invalid parentId." });
      return;
    }
    const rows = activeFolderRows(user.id);
    if (parentId !== null && !rows.some((r) => r.id === parentId)) {
      res.status(404).json({ error: "Parent folder not found." });
      return;
    }
    const placement = validateFolderPlacement(rows, { folderId: null, parentId });
    if (!placement.ok) {
      res.status(400).json({ error: placement.error });
      return;
    }
    const dup = db
      .prepare(
        "SELECT id FROM folders WHERE user_id = ? AND deleted_at IS NULL AND parent_id IS ? AND LOWER(name) = LOWER(?)",
      )
      .get(user.id, parentId, name);
    if (dup) {
      res.status(409).json({ error: "A folder with that name already exists here." });
      return;
    }
    const now = Date.now();
    const ins = db
      .prepare(
        "INSERT INTO folders (user_id, name, parent_id, encrypted, created_at) VALUES (?, ?, ?, 0, ?)",
      )
      .run(user.id, name, parentId, now);
    res.status(201).json({
      folder: { id: Number(ins.lastInsertRowid), name, parentId, createdAt: now },
    });
  });

  // PATCH /api/v1/folders/:id (rename/move, read_write only)
  router.patch("/folders/:id", (req: ApiRequest, res) => {
    if (!requireApiKeyScope(req.apiAuth!, "read_write", res)) return;
    const user = req.apiAuth!.user;
    const folderId = Number(req.params.id);
    if (!Number.isInteger(folderId) || folderId <= 0) {
      res.status(400).json({ error: "Invalid folder ID." });
      return;
    }
    const existing = db
      .prepare(
        "SELECT id, name, parent_id AS parentId FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND encrypted = 0",
      )
      .get(folderId, user.id) as { id: number; name: string; parentId: number | null } | undefined;
    if (!existing) {
      res.status(404).json({ error: "Folder not found." });
      return;
    }
    const nextName =
      typeof req.body?.name === "string" ? sanitizeFolderName(req.body.name) : existing.name;
    if (!nextName) {
      res.status(400).json({ error: "Invalid folder name." });
      return;
    }
    const hasParent = req.body !== null && typeof req.body === "object" && "parentId" in req.body;
    const nextParentId = hasParent
      ? req.body.parentId === null || req.body.parentId === ""
        ? null
        : Number(req.body.parentId)
      : existing.parentId;
    if (nextParentId !== null && (!Number.isInteger(nextParentId) || nextParentId <= 0)) {
      res.status(400).json({ error: "Invalid parentId." });
      return;
    }
    const rows = activeFolderRows(user.id);
    if (nextParentId !== null && !rows.some((r) => r.id === nextParentId)) {
      res.status(404).json({ error: "Target parent folder not found." });
      return;
    }
    const placement = validateFolderPlacement(rows, { folderId, parentId: nextParentId });
    if (!placement.ok) {
      res.status(400).json({ error: placement.error });
      return;
    }
    const dup = db
      .prepare(
        "SELECT id FROM folders WHERE user_id = ? AND deleted_at IS NULL AND parent_id IS ? AND LOWER(name) = LOWER(?) AND id != ?",
      )
      .get(user.id, nextParentId, nextName, folderId);
    if (dup) {
      res.status(409).json({ error: "A folder with that name already exists here." });
      return;
    }
    db.prepare("UPDATE folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?").run(
      nextName,
      nextParentId,
      folderId,
      user.id,
    );
    res.json({ ok: true, folder: { id: folderId, name: nextName, parentId: nextParentId } });
  });

  // DELETE /api/v1/folders/:id (moves whole folder tree to Trash; NO permanent delete)
  router.delete("/folders/:id", (req: ApiRequest, res) => {
    if (!requireApiKeyScope(req.apiAuth!, "read_write", res)) return;
    const user = req.apiAuth!.user;
    const folderId = Number(req.params.id);
    if (!Number.isInteger(folderId) || folderId <= 0) {
      res.status(400).json({ error: "Invalid folder ID." });
      return;
    }
    const exists = db
      .prepare(
        "SELECT id FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND encrypted = 0",
      )
      .get(folderId, user.id);
    if (!exists) {
      res.status(404).json({ error: "Folder not found." });
      return;
    }
    const rows = activeFolderRows(user.id);
    const treeIds = [folderId, ...getDescendantFolderIds(rows, folderId)];
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    for (const fid of treeIds) {
      db.prepare(
        "UPDATE folders SET deleted_at = ?, trash_root_id = ?, pinned = 0 WHERE id = ? AND user_id = ?",
      ).run(now, folderId, fid, user.id);
      db.prepare("UPDATE folder_shares SET revoked = 1 WHERE folder_id = ?").run(fid);
      const files = db
        .prepare("SELECT id FROM files WHERE user_id = ? AND folder_id = ? AND status = 'saved'")
        .all(user.id, fid) as Array<{ id: number }>;
      for (const f of files) {
        db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(f.id);
        db.prepare("UPDATE files SET status = 'trash', deleted_at = ? WHERE id = ? AND user_id = ?").run(
          now,
          f.id,
          user.id,
        );
      }
    }
    db.exec("COMMIT");
    res.json({ ok: true, trashed: true, trashedFolders: treeIds.length });
  });

  // PATCH /api/v1/files/:id (rename/move, read_write only)
  router.patch("/files/:id", (req: ApiRequest, res) => {
    if (!requireApiKeyScope(req.apiAuth!, "read_write", res)) return;
    const user = req.apiAuth!.user;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }
    const existing = db
      .prepare(
        `SELECT id, name, folder_id AS folderId FROM files
         WHERE id = ? AND user_id = ? AND status = 'saved' AND COALESCE(client_encrypted, 0) = 0`,
      )
      .get(fileId, user.id) as { id: number; name: string; folderId: number | null } | undefined;
    if (!existing) {
      res.status(404).json({ error: "File not found." });
      return;
    }
    const hasFolder = req.body !== null && typeof req.body === "object" && "folderId" in req.body;
    const nextFolderId = hasFolder
      ? req.body.folderId === null || req.body.folderId === ""
        ? null
        : Number(req.body.folderId)
      : existing.folderId;
    if (nextFolderId !== null) {
      if (!Number.isInteger(nextFolderId) || nextFolderId <= 0) {
        res.status(400).json({ error: "Invalid folderId." });
        return;
      }
      const target = db
        .prepare(
          "SELECT id FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND encrypted = 0",
        )
        .get(nextFolderId, user.id);
      if (!target) {
        res.status(404).json({ error: "Target folder not found." });
        return;
      }
    }
    const desiredName =
      typeof req.body?.name === "string" ? sanitizeFileName(req.body.name) : existing.name;
    const siblings = (
      nextFolderId === null
        ? db
            .prepare(
              "SELECT name FROM files WHERE user_id = ? AND folder_id IS NULL AND id != ? AND status = 'saved'",
            )
            .all(user.id, fileId)
        : db
            .prepare(
              "SELECT name FROM files WHERE user_id = ? AND folder_id = ? AND id != ? AND status = 'saved'",
            )
            .all(user.id, nextFolderId, fileId)
    ) as Array<{ name: string }>;
    const nextName = uniqueFileName(
      desiredName,
      siblings.map((s) => s.name),
    );
    db.prepare("UPDATE files SET name = ?, folder_id = ? WHERE id = ? AND user_id = ?").run(
      nextName,
      nextFolderId,
      fileId,
      user.id,
    );
    res.json({ ok: true, file: { id: fileId, name: nextName, folderId: nextFolderId } });
  });

  // DELETE /api/v1/files/:id (moves to Trash; NO permanent delete)
  router.delete("/files/:id", (req: ApiRequest, res) => {
    if (!requireApiKeyScope(req.apiAuth!, "read_write", res)) return;
    const user = req.apiAuth!.user;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }
    const existing = db
      .prepare(
        `SELECT id FROM files
         WHERE id = ? AND user_id = ? AND status = 'saved' AND COALESCE(client_encrypted, 0) = 0`,
      )
      .get(fileId, user.id);
    if (!existing) {
      res.status(404).json({ error: "File not found." });
      return;
    }
    db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(fileId);
    db.prepare("UPDATE files SET status = 'trash', deleted_at = ? WHERE id = ? AND user_id = ?").run(
      Date.now(),
      fileId,
      user.id,
    );
    res.json({ ok: true, trashed: true });
  });

  return router;
}
