import crypto from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "./config.js";
import {
  createRateLimiter,
  hashPassword,
  parseCookies,
  requireAuth,
  sha256Hex,
  verifyPassword,
} from "./auth.js";
import { parseSingleRange, streamTelegramFile } from "./streamDownload.js";
import { openFileId, sealFileId } from "./sealedIds.js";
import { getSafePreviewMime } from "./files.js";

const RESUME_GRANT_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours for resuming an allowed download
const SHARE_AUTH_TTL_MS = 15 * 60 * 1000; // 15 minutes for unlocked password-protected shares
// Sentinel timestamp representing "Never expires" while keeping expires_at INTEGER NOT NULL.
export const NEVER_EXPIRES_AT = 253402300799000; // 9999-12-31T23:59:59Z
// Unique reporter threshold before a file's share links are auto-disabled (never exposed to users).
const REPORT_DISABLE_THRESHOLD = 5;

function resolveShareExpiry(
  body: Record<string, unknown> | undefined,
  now: number,
): { ok: true; expiresAt: number; neverExpires: boolean } | { ok: false; error: string } {
  if (body?.never === true) {
    return { ok: true, expiresAt: NEVER_EXPIRES_AT, neverExpires: true };
  }
  if (body?.expiresAt !== undefined && body?.expiresAt !== null && body?.expiresAt !== "") {
    const ts = Number(body.expiresAt);
    if (!Number.isFinite(ts) || ts <= now + 60_000) {
      return { ok: false, error: "Expiry date must be at least 1 minute in the future." };
    }
    const clamped = Math.min(Math.round(ts), NEVER_EXPIRES_AT);
    return { ok: true, expiresAt: clamped, neverExpires: clamped >= NEVER_EXPIRES_AT };
  }
  const expiresHours = Number(body?.expiresHours ?? 24);
  if (!Number.isFinite(expiresHours) || expiresHours <= 0 || expiresHours > 24 * 365 * 10) {
    return { ok: false, error: "Expiry must be between 1 hour and 10 years, or choose Never." };
  }
  const expiresAt = now + Math.round(expiresHours * 60 * 60 * 1000);
  return { ok: true, expiresAt, neverExpires: false };
}

function shareAuthCookieName(tokenHash: string): string {
  return `sl_sa_${tokenHash.slice(0, 12)}`;
}

function signShareCookie(secret: string, tokenHash: string, expiresAt: number): string {
  const payload = `${tokenHash.slice(0, 16)}.${expiresAt}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyShareCookie(
  req: Request,
  cookieName: string,
  secret: string,
  tokenHash: string,
): boolean {
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[cookieName];
  if (!raw) return false;

  const parts = raw.split(".");
  if (parts.length !== 3) return false;
  const [prefix, expiresStr, sig] = parts;
  if (prefix !== tokenHash.slice(0, 16)) return false;

  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${prefix}.${expiresStr}`)
    .digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expectedBuf);
}

function hasValidShareAuthCookie(req: Request, secret: string, tokenHash: string): boolean {
  return verifyShareCookie(req, shareAuthCookieName(tokenHash), secret, tokenHash);
}

function setShareAuthCookie(
  req: Request,
  res: Response,
  secret: string,
  tokenHash: string,
  shareToken: string,
): void {
  const expiresAt = Date.now() + SHARE_AUTH_TTL_MS;
  const isProduction = process.env.NODE_ENV === "production";
  res.cookie(shareAuthCookieName(tokenHash), signShareCookie(secret, tokenHash, expiresAt), {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction || req.secure,
    maxAge: SHARE_AUTH_TTL_MS,
    path: `/api/shares/${encodeURIComponent(shareToken)}`,
  });
}

function resumeCookieName(tokenHash: string): string {
  return `sl_dl_${tokenHash.slice(0, 12)}`;
}

function signResumeGrant(secret: string, tokenHash: string, expiresAt: number): string {
  const payload = `${tokenHash.slice(0, 16)}.${expiresAt}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function hasValidResumeGrant(req: Request, secret: string, tokenHash: string): boolean {
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[resumeCookieName(tokenHash)];
  if (!raw) return false;

  const parts = raw.split(".");
  if (parts.length !== 3) return false;
  const [prefix, expiresStr, sig] = parts;
  if (prefix !== tokenHash.slice(0, 16)) return false;

  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${prefix}.${expiresStr}`)
    .digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expectedBuf);
}

function setResumeGrantCookie(
  req: Request,
  res: Response,
  secret: string,
  tokenHash: string,
  shareToken: string,
): void {
  const expiresAt = Date.now() + RESUME_GRANT_TTL_MS;
  const value = signResumeGrant(secret, tokenHash, expiresAt);
  const isProduction = process.env.NODE_ENV === "production";
  res.cookie(resumeCookieName(tokenHash), value, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction || req.secure,
    maxAge: RESUME_GRANT_TTL_MS,
    path: `/api/shares/${encodeURIComponent(shareToken)}/download`,
  });
}

export function createSharesRouter(db: DatabaseSync, config: AppConfig): Router {
  const router = express.Router();
  const auth = requireAuth(db);

  const shareCreateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 60,
    message: "Too many share link requests. Please wait a few minutes.",
  });

  const shareAccessLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 120,
    message: "Too many share requests. Please wait a few minutes.",
  });

  const reportLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 20,
    message: "Too many reports from this address. Please wait a few minutes.",
  });

  /**
   * Returns every folder inside a shared folder (owned by the same user) with
   * its path relative to the shared root. Root itself has path "".
   */
  function getSharedFolderTree(
    folderId: number,
  ): { userId: number; paths: Map<number, string> } | null {
    const root = db
      .prepare("SELECT id, user_id AS userId FROM folders WHERE id = ?")
      .get(folderId) as { id: number; userId: number } | undefined;
    if (!root) return null;
    const rows = db
      .prepare(
        "SELECT id, parent_id AS parentId, name FROM folders WHERE user_id = ?",
      )
      .all(root.userId) as Array<{ id: number; parentId: number | null; name: string }>;
    const children = new Map<number, Array<{ id: number; name: string }>>();
    for (const row of rows) {
      if (row.parentId === null) continue;
      const list = children.get(row.parentId) ?? [];
      list.push({ id: row.id, name: row.name });
      children.set(row.parentId, list);
    }
    const paths = new Map<number, string>([[folderId, ""]]);
    const queue = [folderId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const base = paths.get(current) ?? "";
      for (const child of children.get(current) ?? []) {
        if (paths.has(child.id)) continue;
        paths.set(child.id, base ? `${base}/${child.name}` : child.name);
        queue.push(child.id);
      }
    }
    return { userId: root.userId, paths };
  }

  // List ALL share links (files + folders) created by the logged-in user.
  router.get("/shares", auth, (req, res) => {
    const user = req.user!;
    const now = Date.now();

    const fileRows = db
      .prepare(
        `SELECT s.token_hash AS tokenHash, s.file_id AS targetId, f.name AS targetName,
                f.status AS targetStatus, f.share_blocked AS shareBlocked,
                f.client_encrypted AS encrypted,
                s.expires_at AS expiresAt, s.max_downloads AS maxDownloads,
                s.download_count AS downloadCount, s.revoked,
                s.password_hash AS passwordHash, s.created_at AS createdAt
         FROM shares s
         JOIN files f ON f.id = s.file_id
         WHERE f.user_id = ?
         ORDER BY s.created_at DESC`,
      )
      .all(user.id) as Array<{
      tokenHash: string;
      targetId: number;
      targetName: string;
      targetStatus: string;
      shareBlocked: number;
      encrypted: number;
      expiresAt: number;
      maxDownloads: number | null;
      downloadCount: number;
      revoked: number;
      passwordHash: string | null;
      createdAt: number;
    }>;

    const folderRows = db
      .prepare(
        `SELECT fs.token_hash AS tokenHash, fs.folder_id AS targetId, fo.name AS targetName,
                fo.encrypted, fs.label, fs.allow_preview AS allowPreview,
                fs.allow_download AS allowDownload,
                fs.include_subfolders AS includeSubfolders,
                fs.expires_at AS expiresAt, fs.max_downloads AS maxDownloads,
                fs.download_count AS downloadCount, fs.revoked,
                fs.password_hash AS passwordHash, fs.created_at AS createdAt
         FROM folder_shares fs
         JOIN folders fo ON fo.id = fs.folder_id
         WHERE fo.user_id = ?
         ORDER BY fs.created_at DESC`,
      )
      .all(user.id) as Array<{
      tokenHash: string;
      targetId: number;
      targetName: string;
      encrypted: number;
      label: string | null;
      allowPreview: number;
      allowDownload: number;
      includeSubfolders: number;
      expiresAt: number;
      maxDownloads: number | null;
      downloadCount: number;
      revoked: number;
      passwordHash: string | null;
      createdAt: number;
    }>;

    const mappedFiles = fileRows.map((r) => {
      const restricted = Boolean(r.shareBlocked);
      const revoked = Boolean(r.revoked) || restricted;
      const expired = r.expiresAt <= now;
      const limitReached = r.maxDownloads !== null && r.downloadCount >= r.maxDownloads;
      return {
        kind: "file" as const,
        id: r.tokenHash.slice(0, 16),
        targetId: r.targetId,
        targetName: r.targetName,
        targetStatus: r.targetStatus,
        encrypted: Boolean(r.encrypted),
        label: null as string | null,
        expiresAt: r.expiresAt,
        neverExpires: r.expiresAt >= NEVER_EXPIRES_AT,
        maxDownloads: r.maxDownloads,
        downloadCount: r.downloadCount,
        revoked,
        expired,
        limitReached,
        restricted,
        revokedReason: restricted ? ("reports" as const) : r.revoked ? ("manual" as const) : null,
        hasPassword: Boolean(r.passwordHash),
        allowPreview: true,
        allowDownload: true,
        createdAt: r.createdAt,
      };
    });

    const mappedFolders = folderRows.map((r) => {
      const revoked = Boolean(r.revoked);
      const expired = r.expiresAt <= now;
      const limitReached = r.maxDownloads !== null && r.downloadCount >= r.maxDownloads;
      return {
        kind: "folder" as const,
        id: r.tokenHash.slice(0, 16),
        targetId: r.targetId,
        targetName: r.targetName,
        targetStatus: "active",
        encrypted: Boolean(r.encrypted),
        label: r.label,
        expiresAt: r.expiresAt,
        neverExpires: r.expiresAt >= NEVER_EXPIRES_AT,
        maxDownloads: r.maxDownloads,
        downloadCount: r.downloadCount,
        revoked,
        expired,
        limitReached,
        restricted: false,
        revokedReason: revoked ? ("manual" as const) : null,
        hasPassword: Boolean(r.passwordHash),
        allowPreview: Boolean(r.allowPreview),
        allowDownload: Boolean(r.allowDownload),
        includeSubfolders: Boolean(r.includeSubfolders),
        createdAt: r.createdAt,
      };
    });

    const links = [...mappedFiles, ...mappedFolders].sort((a, b) => b.createdAt - a.createdAt);
    res.json({ links });
  });

  // Bulk-revoke multiple share links owned by the logged-in user.
  router.post("/shares/bulk-revoke", auth, (req, res) => {
    const user = req.user!;
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (rawItems.length === 0 || rawItems.length > 200) {
      res.status(400).json({ error: "Select between 1 and 200 links to revoke." });
      return;
    }

    let revokedCount = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of rawItems) {
        const kind = item?.kind;
        const targetId = Number(item?.targetId);
        const prefix = String(item?.prefix ?? "");
        if (!Number.isInteger(targetId) || targetId <= 0 || !/^[a-f0-9]{16}$/.test(prefix)) {
          continue;
        }
        if (kind === "file") {
          const own = db
            .prepare("SELECT id FROM files WHERE id = ? AND user_id = ?")
            .get(targetId, user.id) as { id: number } | undefined;
          if (!own) continue;
          const info = db
            .prepare("UPDATE shares SET revoked = 1 WHERE file_id = ? AND token_hash LIKE ? AND revoked = 0")
            .run(targetId, `${prefix}%`);
          revokedCount += Number(info.changes ?? 0);
        } else if (kind === "folder") {
          const own = db
            .prepare("SELECT id FROM folders WHERE id = ? AND user_id = ?")
            .get(targetId, user.id) as { id: number } | undefined;
          if (!own) continue;
          const info = db
            .prepare("UPDATE folder_shares SET revoked = 1 WHERE folder_id = ? AND token_hash LIKE ? AND revoked = 0")
            .run(targetId, `${prefix}%`);
          revokedCount += Number(info.changes ?? 0);
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    res.json({ ok: true, revokedCount });
  });

  router.post("/files/:id/shares", auth, shareCreateLimiter, async (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    const fileRow = db
      .prepare(
        "SELECT id, name, share_blocked FROM files WHERE id = ? AND user_id = ? AND status = 'saved'",
      )
      .get(fileId, user.id) as { id: number; name: string; share_blocked: number } | undefined;
    if (!fileRow) {
      res.status(404).json({ error: "File not found." });
      return;
    }
    if (fileRow.share_blocked) {
      res.status(403).json({
        error: "This file was reported and cannot get new share links until the owner reviews it.",
      });
      return;
    }

    const now = Date.now();
    const expiry = resolveShareExpiry(req.body as Record<string, unknown> | undefined, now);
    if (!expiry.ok) {
      res.status(400).json({ error: expiry.error });
      return;
    }

    let maxDownloads: number | null = null;
    if (req.body?.maxDownloads !== undefined && req.body?.maxDownloads !== null && req.body?.maxDownloads !== "") {
      const parsed = Number(req.body.maxDownloads);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 10000) {
        res.status(400).json({ error: "Download limit must be a whole number between 1 and 10000." });
        return;
      }
      maxDownloads = parsed;
    }

    const rawPassword = typeof req.body?.password === "string" ? req.body.password : "";
    if (rawPassword && rawPassword.length > 200) {
      res.status(400).json({ error: "Share password is too long." });
      return;
    }
    const passwordHash = rawPassword ? await hashPassword(rawPassword) : null;

    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(token);
    const expiresAt = expiry.expiresAt;

    db.prepare(
      `INSERT INTO shares (token_hash, file_id, expires_at, max_downloads, download_count, revoked, password_hash, created_at)
       VALUES (?, ?, ?, ?, 0, 0, ?, ?)`,
    ).run(tokenHash, fileId, expiresAt, maxDownloads, passwordHash, now);

    res.status(201).json({
      share: {
        token,
        urlPath: `/s/${token}`,
        fileId,
        fileName: fileRow.name,
        expiresAt,
        neverExpires: expiry.neverExpires,
        maxDownloads,
        hasPassword: Boolean(passwordHash),
      },
    });
  });

  router.get("/files/:id/shares", auth, (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    const fileRow = db
      .prepare("SELECT id FROM files WHERE id = ? AND user_id = ?")
      .get(fileId, user.id) as { id: number } | undefined;
    if (!fileRow) {
      res.status(404).json({ error: "File not found." });
      return;
    }

    const rows = db
      .prepare(
        `SELECT token_hash AS tokenHash, expires_at AS expiresAt, max_downloads AS maxDownloads,
                download_count AS downloadCount, revoked, password_hash AS passwordHash, created_at AS createdAt
         FROM shares
         WHERE file_id = ?
         ORDER BY created_at DESC`,
      )
      .all(fileId) as Array<{
      tokenHash: string;
      expiresAt: number;
      maxDownloads: number | null;
      downloadCount: number;
      revoked: number;
      passwordHash: string | null;
      createdAt: number;
    }>;

    const now = Date.now();
    res.json({
      shares: rows.map((r) => ({
        id: r.tokenHash.slice(0, 16),
        expiresAt: r.expiresAt,
        neverExpires: r.expiresAt >= NEVER_EXPIRES_AT,
        maxDownloads: r.maxDownloads,
        downloadCount: r.downloadCount,
        revoked: Boolean(r.revoked),
        expired: r.expiresAt <= now,
        hasPassword: Boolean(r.passwordHash),
        createdAt: r.createdAt,
      })),
    });
  });

  router.delete("/files/:id/shares/:prefix", auth, (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    const prefix = String(req.params.prefix);
    if (!Number.isInteger(fileId) || fileId <= 0 || !/^[a-f0-9]{16}$/.test(prefix)) {
      res.status(400).json({ error: "Invalid share reference." });
      return;
    }

    const fileRow = db
      .prepare("SELECT id FROM files WHERE id = ? AND user_id = ?")
      .get(fileId, user.id) as { id: number } | undefined;
    if (!fileRow) {
      res.status(404).json({ error: "File not found." });
      return;
    }

    db.prepare(
      "UPDATE shares SET revoked = 1 WHERE file_id = ? AND token_hash LIKE ?",
    ).run(fileId, `${prefix}%`);
    res.json({ ok: true });
  });

  router.post("/folders/:id/shares", auth, shareCreateLimiter, async (req, res) => {
    const user = req.user!;
    const folderId = Number(req.params.id);
    if (!Number.isInteger(folderId) || folderId <= 0) {
      res.status(400).json({ error: "Invalid folder ID." });
      return;
    }

    const folderRow = db
      .prepare("SELECT id, name, encrypted FROM folders WHERE id = ? AND user_id = ?")
      .get(folderId, user.id) as { id: number; name: string; encrypted: number } | undefined;
    if (!folderRow) {
      res.status(404).json({ error: "Folder not found." });
      return;
    }

    const now = Date.now();
    const expiry = resolveShareExpiry(req.body as Record<string, unknown> | undefined, now);
    if (!expiry.ok) {
      res.status(400).json({ error: expiry.error });
      return;
    }

    let maxDownloads: number | null = null;
    if (req.body?.maxDownloads !== undefined && req.body?.maxDownloads !== null && req.body?.maxDownloads !== "") {
      const parsed = Number(req.body.maxDownloads);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 10000) {
        res.status(400).json({ error: "Download limit must be a whole number between 1 and 10000." });
        return;
      }
      maxDownloads = parsed;
    }

    const rawLabel = typeof req.body?.label === "string" ? req.body.label : "";
    const label = rawLabel.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80) || null;
    const includeSubfolders = req.body?.includeSubfolders === true;

    const allowPreview = req.body?.allowPreview === undefined ? true : Boolean(req.body.allowPreview);
    const isEncryptedFolder = Boolean(folderRow.encrypted);
    const allowDownload = isEncryptedFolder
      ? true
      : req.body?.allowDownload === undefined
        ? true
        : Boolean(req.body.allowDownload);

    if (!allowPreview && !allowDownload) {
      res.status(400).json({ error: "Enable at least preview or downloads." });
      return;
    }

    const rawPassword = typeof req.body?.password === "string" ? req.body.password : "";
    if (rawPassword && rawPassword.length > 200) {
      res.status(400).json({ error: "Share password is too long." });
      return;
    }
    const passwordHash = rawPassword ? await hashPassword(rawPassword) : null;

    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(token);
    const expiresAt = expiry.expiresAt;

    db.prepare(
      `INSERT INTO folder_shares (token_hash, folder_id, expires_at, max_downloads, download_count, revoked, password_hash, label, allow_preview, allow_download, include_subfolders, created_at)
       VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`,
    ).run(
      tokenHash,
      folderId,
      expiresAt,
      maxDownloads,
      passwordHash,
      label,
      allowPreview ? 1 : 0,
      allowDownload ? 1 : 0,
      includeSubfolders ? 1 : 0,
      now,
    );

    res.status(201).json({
      share: {
        token,
        urlPath: `/s/${token}`,
        folderId,
        folderName: folderRow.name,
        label,
        expiresAt,
        neverExpires: expiry.neverExpires,
        maxDownloads,
        hasPassword: Boolean(passwordHash),
        allowPreview,
        allowDownload,
        includeSubfolders,
        encrypted: isEncryptedFolder,
      },
    });
  });

  router.get("/folders/:id/shares", auth, (req, res) => {
    const user = req.user!;
    const folderId = Number(req.params.id);
    if (!Number.isInteger(folderId) || folderId <= 0) {
      res.status(400).json({ error: "Invalid folder ID." });
      return;
    }
    const folderRow = db
      .prepare("SELECT id FROM folders WHERE id = ? AND user_id = ?")
      .get(folderId, user.id) as { id: number } | undefined;
    if (!folderRow) {
      res.status(404).json({ error: "Folder not found." });
      return;
    }
    const rows = db
      .prepare(
        `SELECT token_hash AS tokenHash, expires_at AS expiresAt, max_downloads AS maxDownloads,
                download_count AS downloadCount, revoked, password_hash AS passwordHash,
                label, allow_preview AS allowPreview, allow_download AS allowDownload,
                include_subfolders AS includeSubfolders,
                created_at AS createdAt
         FROM folder_shares
         WHERE folder_id = ?
         ORDER BY created_at DESC`,
      )
      .all(folderId) as Array<{
      tokenHash: string;
      expiresAt: number;
      maxDownloads: number | null;
      downloadCount: number;
      revoked: number;
      passwordHash: string | null;
      label: string | null;
      allowPreview: number;
      allowDownload: number;
      includeSubfolders: number;
      createdAt: number;
    }>;
    const now = Date.now();
    res.json({
      shares: rows.map((r) => ({
        id: r.tokenHash.slice(0, 16),
        expiresAt: r.expiresAt,
        neverExpires: r.expiresAt >= NEVER_EXPIRES_AT,
        maxDownloads: r.maxDownloads,
        downloadCount: r.downloadCount,
        revoked: Boolean(r.revoked),
        expired: r.expiresAt <= now,
        hasPassword: Boolean(r.passwordHash),
        label: r.label,
        allowPreview: Boolean(r.allowPreview),
        allowDownload: Boolean(r.allowDownload),
        includeSubfolders: Boolean(r.includeSubfolders),
        createdAt: r.createdAt,
      })),
    });
  });

  router.delete("/folders/:id/shares/:prefix", auth, (req, res) => {
    const user = req.user!;
    const folderId = Number(req.params.id);
    const prefix = String(req.params.prefix);
    if (!Number.isInteger(folderId) || folderId <= 0 || !/^[a-f0-9]{16}$/.test(prefix)) {
      res.status(400).json({ error: "Invalid share reference." });
      return;
    }
    const folderRow = db
      .prepare("SELECT id FROM folders WHERE id = ? AND user_id = ?")
      .get(folderId, user.id) as { id: number } | undefined;
    if (!folderRow) {
      res.status(404).json({ error: "Folder not found." });
      return;
    }
    db.prepare("UPDATE folder_shares SET revoked = 1 WHERE folder_id = ? AND token_hash LIKE ?").run(
      folderId,
      `${prefix}%`,
    );
    res.json({ ok: true });
  });

  // Exchange share password for a 15-minute HttpOnly cookie (password never goes in the URL).
  router.post("/shares/:token/unlock", shareAccessLimiter, async (req, res) => {
    const token = String(req.params.token);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!token || token.length < 32) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }

    const tokenHash = sha256Hex(token);
    let row = db
      .prepare(
        `SELECT s.expires_at, s.revoked, s.password_hash
         FROM shares s
         JOIN files f ON f.id = s.file_id
         WHERE s.token_hash = ? AND f.status = 'saved'`,
      )
      .get(tokenHash) as
      | { expires_at: number; revoked: number; password_hash: string | null }
      | undefined;

    if (!row) {
      row = db
        .prepare(
          `SELECT fs.expires_at, fs.revoked, fs.password_hash
           FROM folder_shares fs
           JOIN folders fo ON fo.id = fs.folder_id
           WHERE fs.token_hash = ?`,
        )
        .get(tokenHash) as
        | { expires_at: number; revoked: number; password_hash: string | null }
        | undefined;
    }

    if (!row || row.revoked || row.expires_at <= Date.now()) {
      res.status(410).json({ error: "This share link is no longer active." });
      return;
    }
    if (!row.password_hash) {
      res.json({ ok: true });
      return;
    }
    const ok = await verifyPassword(password, row.password_hash);
    if (!ok) {
      res.status(403).json({ error: "Wrong password." });
      return;
    }

    setShareAuthCookie(req, res, config.sessionSecret, tokenHash, token);
    res.json({ ok: true });
  });

  router.get("/shares/:token", shareAccessLimiter, (req, res) => {
    const token = String(req.params.token);
    if (!token || token.length < 32) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }

    const tokenHash = sha256Hex(token);
    const row = db
      .prepare(
        `SELECT s.expires_at, s.max_downloads, s.download_count, s.revoked, s.password_hash,
                f.name, f.client_encrypted AS clientEncrypted, COALESCE(SUM(p.size), 0) AS size
         FROM shares s
         JOIN files f ON f.id = s.file_id
         JOIN parts p ON p.file_id = f.id
         WHERE s.token_hash = ? AND f.status = 'saved'
         GROUP BY s.token_hash`,
      )
      .get(tokenHash) as
      | {
          expires_at: number;
          max_downloads: number | null;
          download_count: number;
          revoked: number;
          password_hash: string | null;
          name: string;
          clientEncrypted: number;
          size: number;
        }
      | undefined;

    if (!row) {
      const folderRow = db
        .prepare(
          `SELECT fs.folder_id, fs.expires_at, fs.max_downloads, fs.download_count, fs.revoked, fs.password_hash,
                  fs.label, fs.allow_preview, fs.allow_download, fs.include_subfolders,
                  fo.name, fo.encrypted, fo.enc_verify
           FROM folder_shares fs
           JOIN folders fo ON fo.id = fs.folder_id
           WHERE fs.token_hash = ?`,
        )
        .get(tokenHash) as
        | {
            folder_id: number;
            expires_at: number;
            max_downloads: number | null;
            download_count: number;
            revoked: number;
            password_hash: string | null;
            label: string | null;
            allow_preview: number;
            allow_download: number;
            include_subfolders: number;
            name: string;
            encrypted: number;
            enc_verify: string | null;
          }
        | undefined;

      if (!folderRow || folderRow.revoked) {
        res.status(410).json({ error: "This share link is no longer active." });
        return;
      }
      if (folderRow.expires_at <= Date.now()) {
        res.status(410).json({ error: "This share link has expired." });
        return;
      }
      if (folderRow.max_downloads !== null && folderRow.download_count >= folderRow.max_downloads) {
        res.status(410).json({ error: "This share link has reached its download limit." });
        return;
      }

      const requiresPassword = Boolean(folderRow.password_hash);
      const unlocked =
        !requiresPassword || hasValidShareAuthCookie(req, config.sessionSecret, tokenHash);
      if (requiresPassword && !unlocked) {
        res.json({ kind: "folder", requiresPassword: true, unlocked: false });
        return;
      }

      const includeSubfolders = Boolean(folderRow.include_subfolders);
      const tree = getSharedFolderTree(folderRow.folder_id);
      if (!tree) {
        res.status(410).json({ error: "This share link is no longer active." });
        return;
      }
      const allowedFolderIds = includeSubfolders
        ? [...tree.paths.keys()]
        : [folderRow.folder_id];
      const placeholders = allowedFolderIds.map(() => "?").join(",");
      const fileRows = db
        .prepare(
          `SELECT f.id, f.folder_id AS folderId, f.name, COALESCE(SUM(p.size), 0) AS size,
                  f.mime_type AS mimeType, f.client_encrypted AS clientEncrypted
           FROM files f
           JOIN parts p ON p.file_id = f.id
           WHERE f.user_id = ? AND f.folder_id IN (${placeholders})
             AND f.status = 'saved' AND f.share_blocked = 0
           GROUP BY f.id
           ORDER BY f.name ASC`,
        )
        .all(tree.userId, ...allowedFolderIds) as Array<{
        id: number;
        folderId: number;
        name: string;
        size: number;
        mimeType: string | null;
        clientEncrypted: number;
      }>;

      res.json({
        kind: "folder",
        requiresPassword,
        unlocked: true,
        folder: {
          name: folderRow.name,
          label: folderRow.label,
          expiresAt: folderRow.expires_at,
          neverExpires: folderRow.expires_at >= NEVER_EXPIRES_AT,
          maxDownloads: folderRow.max_downloads,
          downloadCount: folderRow.download_count,
          allowPreview: Boolean(folderRow.allow_preview),
          allowDownload: Boolean(folderRow.allow_download),
          encrypted: Boolean(folderRow.encrypted),
          encVerify: folderRow.encrypted ? folderRow.enc_verify : null,
          includeSubfolders,
          items: fileRows.map((f) => ({
            // HMAC-sealed ID scoped to this exact share token — raw DB file_id is never leaked.
            id: sealFileId(config.sessionSecret, tokenHash, f.id),
            name: f.name,
            size: Number(f.size),
            mimeType: f.mimeType,
            folderPath:
              includeSubfolders && f.folderId !== folderRow.folder_id
                ? tree.paths.get(f.folderId) ?? null
                : null,
            clientEncrypted: Boolean(f.clientEncrypted),
          })),
        },
      });
      return;
    }

    if (row.revoked) {
      res.status(410).json({ error: "This share link is no longer active." });
      return;
    }
    if (row.expires_at <= Date.now()) {
      res.status(410).json({ error: "This share link has expired." });
      return;
    }
    if (row.max_downloads !== null && row.download_count >= row.max_downloads) {
      res.status(410).json({ error: "This share link has reached its download limit." });
      return;
    }

    const requiresPassword = Boolean(row.password_hash);
    const unlocked =
      !requiresPassword || hasValidShareAuthCookie(req, config.sessionSecret, tokenHash);

    if (requiresPassword && !unlocked) {
      res.json({
        kind: "file",
        requiresPassword: true,
        unlocked: false,
      });
      return;
    }

    res.json({
      kind: "file",
      requiresPassword,
      unlocked: true,
      file: {
        name: row.name,
        size: Number(row.size),
        expiresAt: row.expires_at,
        neverExpires: row.expires_at >= NEVER_EXPIRES_AT,
        maxDownloads: row.max_downloads,
        downloadCount: row.download_count,
        clientEncrypted: Boolean(row.clientEncrypted),
      },
    });
  });

  // Preview a single non-E2EE item from a shared folder (does not count toward download limit).
  router.get("/shares/:token/items/:sealedId/preview", shareAccessLimiter, async (req, res) => {
    const token = String(req.params.token);
    const sealedId = String(req.params.sealedId);
    if (!token || token.length < 32) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }

    const tokenHash = sha256Hex(token);
    const openedFileId = openFileId(config.sessionSecret, tokenHash, sealedId);
    if (openedFileId === null) {
      res.status(404).json({ error: "Shared file not found." });
      return;
    }

    const folderShare = db
      .prepare(
        `SELECT folder_id, expires_at, max_downloads, download_count, revoked, password_hash, allow_preview, include_subfolders
         FROM folder_shares
         WHERE token_hash = ?`,
      )
      .get(tokenHash) as
      | {
          folder_id: number;
          expires_at: number;
          max_downloads: number | null;
          download_count: number;
          revoked: number;
          password_hash: string | null;
          allow_preview: number;
          include_subfolders: number;
        }
      | undefined;

    if (!folderShare || folderShare.revoked || folderShare.expires_at <= Date.now()) {
      res.status(410).json({ error: "This share link is no longer active." });
      return;
    }
    if (
      folderShare.password_hash &&
      !hasValidShareAuthCookie(req, config.sessionSecret, tokenHash)
    ) {
      res.status(403).json({ error: "Password required to preview files from this folder." });
      return;
    }
    if (!folderShare.allow_preview) {
      res.status(403).json({ error: "Preview is disabled for this shared folder." });
      return;
    }

    const tree = getSharedFolderTree(folderShare.folder_id);
    const fileRow = tree
      ? (db
          .prepare(
            `SELECT f.id, f.folder_id AS folderId, f.name, f.mime_type AS mimeType,
                    f.encrypted, f.client_encrypted AS clientEncrypted, COALESCE(SUM(p.size), 0) AS size
             FROM files f
             JOIN parts p ON p.file_id = f.id
             WHERE f.id = ? AND f.user_id = ? AND f.status = 'saved' AND f.share_blocked = 0
             GROUP BY f.id`,
          )
          .get(openedFileId, tree.userId) as
          | {
              id: number;
              folderId: number | null;
              name: string;
              mimeType: string | null;
              encrypted: number;
              clientEncrypted: number;
              size: number;
            }
          | undefined)
      : undefined;

    if (
      !fileRow ||
      fileRow.folderId === null ||
      !tree ||
      (!folderShare.include_subfolders && fileRow.folderId !== folderShare.folder_id) ||
      (folderShare.include_subfolders && !tree.paths.has(fileRow.folderId))
    ) {
      res.status(404).json({ error: "Shared file not found." });
      return;
    }
    if (fileRow.clientEncrypted) {
      res.status(415).json({ error: "Decrypt this file in the browser to preview it." });
      return;
    }

    const safeMime = getSafePreviewMime(fileRow.name, fileRow.mimeType);
    if (!safeMime) {
      res.status(415).json({ error: "Preview is not available for this file type." });
      return;
    }

    const totalSize = Number(fileRow.size);
    const parsedRange = parseSingleRange(req.headers.range, totalSize);
    if (parsedRange === "invalid") {
      res.setHeader("Content-Range", `bytes */${totalSize}`);
      res.status(416).end();
      return;
    }

    const parts = db
      .prepare(
        `SELECT "index", size, main_message_id, backup_message_id
         FROM parts
         WHERE file_id = ?
         ORDER BY "index" ASC`,
      )
      .all(fileRow.id) as Array<{
      index: number;
      size: number;
      main_message_id: number;
      backup_message_id: number;
    }>;
    if (parts.length === 0) {
      res.status(404).json({ error: "File data is missing." });
      return;
    }

    await streamTelegramFile({
      req,
      res,
      config,
      fileName: fileRow.name,
      totalSize,
      parts,
      parsedRange,
      encrypted: Boolean(fileRow.encrypted),
      inline: true,
      contentType: safeMime,
      cacheControl: "no-store",
    });
  });

  // Download a single item from a shared folder using its HMAC-sealed ID.
  router.get("/shares/:token/items/:sealedId/download", shareAccessLimiter, async (req, res) => {
    const token = String(req.params.token);
    const sealedId = String(req.params.sealedId);
    if (!token || token.length < 32) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }

    const tokenHash = sha256Hex(token);
    const openedFileId = openFileId(config.sessionSecret, tokenHash, sealedId);
    if (openedFileId === null) {
      res.status(404).json({ error: "Shared file not found." });
      return;
    }

    const folderShare = db
      .prepare(
        `SELECT folder_id, expires_at, max_downloads, download_count, revoked, password_hash, allow_download, allow_preview, include_subfolders
         FROM folder_shares
         WHERE token_hash = ?`,
      )
      .get(tokenHash) as
      | {
          folder_id: number;
          expires_at: number;
          max_downloads: number | null;
          download_count: number;
          revoked: number;
          password_hash: string | null;
          allow_download: number;
          allow_preview: number;
          include_subfolders: number;
        }
      | undefined;

    if (!folderShare || folderShare.revoked || folderShare.expires_at <= Date.now()) {
      res.status(410).json({ error: "This share link is no longer active." });
      return;
    }
    if (
      folderShare.password_hash &&
      !hasValidShareAuthCookie(req, config.sessionSecret, tokenHash)
    ) {
      res.status(403).json({ error: "Password required to download files from this folder." });
      return;
    }

    const tree = getSharedFolderTree(folderShare.folder_id);
    const fileRow = tree
      ? (db
          .prepare(
            `SELECT f.id, f.folder_id AS folderId, f.name, f.encrypted,
                    f.client_encrypted AS clientEncrypted, COALESCE(SUM(p.size), 0) AS size
             FROM files f
             JOIN parts p ON p.file_id = f.id
             WHERE f.id = ? AND f.user_id = ? AND f.status = 'saved' AND f.share_blocked = 0
             GROUP BY f.id`,
          )
          .get(openedFileId, tree.userId) as
          | {
              id: number;
              folderId: number | null;
              name: string;
              encrypted: number;
              clientEncrypted: number;
              size: number;
            }
          | undefined)
      : undefined;

    if (
      !fileRow ||
      fileRow.folderId === null ||
      !tree ||
      (!folderShare.include_subfolders && fileRow.folderId !== folderShare.folder_id) ||
      (folderShare.include_subfolders && !tree.paths.has(fileRow.folderId))
    ) {
      res.status(404).json({ error: "Shared file not found." });
      return;
    }
    if (!folderShare.allow_download && !(fileRow.clientEncrypted && folderShare.allow_preview)) {
      res.status(403).json({ error: "Downloads are disabled for this shared folder." });
      return;
    }

    const totalSize = Number(fileRow.size);
    const parsedRange = parseSingleRange(req.headers.range, totalSize);
    if (parsedRange === "invalid") {
      res.setHeader("Content-Range", `bytes */${totalSize}`);
      res.status(416).end();
      return;
    }

    const parts = db
      .prepare(
        `SELECT "index", size, main_message_id, backup_message_id
         FROM parts
         WHERE file_id = ?
         ORDER BY "index" ASC`,
      )
      .all(fileRow.id) as Array<{
      index: number;
      size: number;
      main_message_id: number;
      backup_message_id: number;
    }>;
    if (parts.length === 0) {
      res.status(404).json({ error: "File data is missing." });
      return;
    }

    db.exec("BEGIN IMMEDIATE");
    const fresh = db
      .prepare(
        "SELECT revoked, expires_at, max_downloads, download_count FROM folder_shares WHERE token_hash = ?",
      )
      .get(tokenHash) as
      | {
          revoked: number;
          expires_at: number;
          max_downloads: number | null;
          download_count: number;
        }
      | undefined;

    if (!fresh || fresh.revoked || fresh.expires_at <= Date.now()) {
      db.exec("ROLLBACK");
      res.status(410).json({ error: "This share link is no longer active." });
      return;
    }
    const skipCount = parsedRange !== null && parsedRange.start > 0;
    if (!skipCount) {
      if (fresh.max_downloads !== null && fresh.download_count >= fresh.max_downloads) {
        db.exec("ROLLBACK");
        res.status(410).json({ error: "This share link has reached its download limit." });
        return;
      }
      db.prepare("UPDATE folder_shares SET download_count = download_count + 1 WHERE token_hash = ?").run(
        tokenHash,
      );
    }
    db.exec("COMMIT");

    await streamTelegramFile({
      req,
      res,
      config,
      fileName: fileRow.name,
      totalSize,
      parts,
      parsedRange,
      encrypted: Boolean(fileRow.encrypted),
    });
  });

  router.get("/shares/:token/download", shareAccessLimiter, async (req, res) => {
    const token = String(req.params.token);
    if (!token || token.length < 32) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }

    const tokenHash = sha256Hex(token);
    const row = db
      .prepare(
        `SELECT s.file_id, s.expires_at, s.max_downloads, s.download_count, s.revoked, s.password_hash,
                f.name, f.encrypted, COALESCE(SUM(p.size), 0) AS size
         FROM shares s
         JOIN files f ON f.id = s.file_id
         JOIN parts p ON p.file_id = f.id
         WHERE s.token_hash = ? AND f.status = 'saved'
         GROUP BY s.token_hash`,
      )
      .get(tokenHash) as
      | {
          file_id: number;
          expires_at: number;
          max_downloads: number | null;
          download_count: number;
          revoked: number;
          password_hash: string | null;
          name: string;
          encrypted: number;
          size: number;
        }
      | undefined;

    if (!row || row.revoked || row.expires_at <= Date.now()) {
      res.status(410).json({ error: "This share link is no longer active." });
      return;
    }

    if (row.password_hash && !hasValidShareAuthCookie(req, config.sessionSecret, tokenHash)) {
      res.status(403).json({ error: "Password required to download this shared file." });
      return;
    }

    const totalSize = Number(row.size);
    const parsedRange = parseSingleRange(req.headers.range, totalSize);
    if (parsedRange === "invalid") {
      res.setHeader("Content-Range", `bytes */${totalSize}`);
      res.status(416).end();
      return;
    }

    const parts = db
      .prepare(
        `SELECT "index", size, main_message_id, backup_message_id
         FROM parts
         WHERE file_id = ?
         ORDER BY "index" ASC`,
      )
      .all(row.file_id) as Array<{
      index: number;
      size: number;
      main_message_id: number;
      backup_message_id: number;
    }>;

    if (parts.length === 0) {
      res.status(404).json({ error: "File data is missing." });
      return;
    }

    const isResumeRequest = hasValidResumeGrant(req, config.sessionSecret, tokenHash);
    const startsAfterZero = parsedRange !== null && parsedRange.start > 0;
    // The resume cookie may skip counting ONLY for requests starting after byte 0.
    // Every other request (no cookie, OR full/byte=0 re-download even with cookie) counts.
    const skipCount = isResumeRequest && startsAfterZero;
    let shouldGrantResume = false;

    // Atomically enforce revoked/expired/download-limit for ALL requests.
    db.exec("BEGIN IMMEDIATE");
    const fresh = db
      .prepare("SELECT revoked, expires_at, max_downloads, download_count FROM shares WHERE token_hash = ?")
      .get(tokenHash) as
      | {
          revoked: number;
          expires_at: number;
          max_downloads: number | null;
          download_count: number;
        }
      | undefined;

    if (!fresh || fresh.revoked || fresh.expires_at <= Date.now()) {
      db.exec("ROLLBACK");
      res.status(410).json({ error: "This share link is no longer active." });
      return;
    }

    const limitExhausted =
      fresh.max_downloads !== null && fresh.download_count >= fresh.max_downloads;

    if (!skipCount) {
      if (limitExhausted) {
        db.exec("ROLLBACK");
        res.status(410).json({ error: "This share link has reached its download limit." });
        return;
      }
      db.prepare("UPDATE shares SET download_count = download_count + 1 WHERE token_hash = ?").run(
        tokenHash,
      );
      shouldGrantResume = true;
    }
    db.exec("COMMIT");

    if (shouldGrantResume) {
      setResumeGrantCookie(req, res, config.sessionSecret, tokenHash, token);
    }

    const wantsInline = req.query.inline === "1";
    const safeMime = wantsInline ? getSafePreviewMime(row.name, null) : null;

    await streamTelegramFile({
      req,
      res,
      config,
      fileName: row.name,
      totalSize,
      parts,
      parsedRange,
      encrypted: Boolean(row.encrypted),
      ...(safeMime ? { inline: true, contentType: safeMime } : {}),
    });
  });

  router.post("/shares/:token/report", reportLimiter, (req, res) => {
    const token = String(req.params.token);
    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";

    if (!token || token.length < 32) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }
    if (!reason) {
      res.status(400).json({ error: "Please include a short reason for the report." });
      return;
    }

    const tokenHash = sha256Hex(token);
    const exists = db
      .prepare("SELECT token_hash, file_id FROM shares WHERE token_hash = ?")
      .get(tokenHash) as { token_hash: string; file_id: number } | undefined;
    if (!exists) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }

    const reporterIpHash = crypto
      .createHmac("sha256", config.sessionSecret)
      .update(req.ip || req.socket.remoteAddress || "unknown")
      .digest("hex");

    db.exec("BEGIN IMMEDIATE");
    db.prepare(
      "INSERT INTO reports (share_token_hash, reason, reporter_ip_hash, resolved, created_at) VALUES (?, ?, ?, 0, ?)",
    ).run(tokenHash, reason, reporterIpHash, Date.now());

    const uniqueRow = db
      .prepare(
        `SELECT COUNT(DISTINCT r.reporter_ip_hash) AS count
         FROM reports r
         JOIN shares s ON s.token_hash = r.share_token_hash
         WHERE s.file_id = ? AND r.resolved = 0 AND r.reporter_ip_hash IS NOT NULL`,
      )
      .get(exists.file_id) as { count: number };

    if (uniqueRow.count >= REPORT_DISABLE_THRESHOLD) {
      db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(exists.file_id);
      db.prepare("UPDATE files SET share_blocked = 1 WHERE id = ?").run(exists.file_id);
    }
    db.exec("COMMIT");

    // Always return the same neutral response so reporters can't tell the threshold.
    res.json({ ok: true, message: "Thank you. Your report has been received for review." });
  });

  return router;
}
