import express, { type NextFunction, type Request, type Response, type Router } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "./config.js";
import { generateInviteCode, requireAuth, sha256Hex } from "./auth.js";
import { revokeAllApiKeysForUser } from "./apiKeys.js";
import { deleteFileSafely } from "./deleteFile.js";
import { getBotPoolStatus, testAllBots } from "./telegram/clientPool.js";

function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (!req.user || req.user.role !== "owner") {
    res.status(403).json({ error: "Owner access required." });
    return;
  }
  next();
}

export function createAdminRouter(db: DatabaseSync, config: AppConfig): Router {
  const router = express.Router();
  const auth = requireAuth(db);

  router.get("/admin/overview", auth, requireOwner, (_req, res) => {
    const users = db
      .prepare(
        `SELECT u.id, u.email, u.role, u.quota_bytes AS quotaBytes, u.blocked, u.created_at AS createdAt,
                COALESCE((
                  SELECT SUM(p.size)
                  FROM files f
                  JOIN parts p ON p.file_id = f.id
                  WHERE f.user_id = u.id AND f.status = 'saved'
                ), 0) AS usedBytes,
                (
                  SELECT COUNT(DISTINCT f.id)
                  FROM files f
                  JOIN parts p ON p.file_id = f.id
                  WHERE f.user_id = u.id AND f.status = 'saved'
                ) AS fileCount
         FROM users u
         ORDER BY u.created_at ASC`,
      )
      .all();

    const files = db
      .prepare(
        `SELECT f.id, f.name, SUM(p.size) AS size, f.status,
                f.share_blocked AS shareBlocked, f.created_at AS createdAt, u.email AS ownerEmail
         FROM files f
         JOIN parts p ON p.file_id = f.id
         JOIN users u ON u.id = f.user_id
         WHERE f.status IN ('saved', 'deleting')
         GROUP BY f.id
         ORDER BY f.created_at DESC`,
      )
      .all();

    const reports = db
      .prepare(
        `SELECT r.id, r.reason, r.created_at AS createdAt,
                f.id AS fileId, f.name AS fileName, u.email AS ownerEmail,
                (
                  SELECT COUNT(DISTINCT COALESCE(r2.reporter_ip_hash, CAST(r2.id AS TEXT)))
                  FROM reports r2
                  JOIN shares s2 ON s2.token_hash = r2.share_token_hash
                  WHERE s2.file_id = f.id AND COALESCE(r2.resolved, 0) = 0
                ) AS uniqueReporters
         FROM reports r
         JOIN shares s ON s.token_hash = r.share_token_hash
         JOIN files f ON f.id = s.file_id
         JOIN users u ON u.id = f.user_id
         ORDER BY r.created_at DESC`,
      )
      .all();

    const invites = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN used_by IS NULL THEN 1 ELSE 0 END) AS unused
         FROM invites`,
      )
      .get() as { total: number; unused: number | null };

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const startToday = now - dayMs;
    const startWeek = now - 7 * dayMs;
    const start30 = now - 30 * dayMs;

    const allSavedFiles = files as Array<{
      id: number;
      name: string;
      size: number;
      createdAt: number;
    }>;
    let totalBytes = 0;
    let bytesToday = 0;
    let bytesThisWeek = 0;
    const categoryTotals: Record<string, number> = {
      Videos: 0,
      Photos: 0,
      Documents: 0,
      Music: 0,
      Archives: 0,
      Other: 0,
    };
    const dailyMap = new Map<string, { date: string; bytes: number; count: number }>();
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now - i * dayMs).toISOString().slice(0, 10);
      dailyMap.set(d, { date: d, bytes: 0, count: 0 });
    }

    for (const f of allSavedFiles) {
      const sz = Number(f.size ?? 0);
      totalBytes += sz;
      if (f.createdAt >= startToday) bytesToday += sz;
      if (f.createdAt >= startWeek) bytesThisWeek += sz;
      if (f.createdAt >= start30) {
        const dayKey = new Date(f.createdAt).toISOString().slice(0, 10);
        const bucket = dailyMap.get(dayKey);
        if (bucket) {
          bucket.bytes += sz;
          bucket.count += 1;
        }
      }
      const ext = (f.name.split(".").pop() ?? "").toLowerCase();
      if (["mp4", "mkv", "mov", "avi", "webm", "m4v"].includes(ext)) categoryTotals.Videos += sz;
      else if (["jpg", "jpeg", "png", "webp", "gif", "heic", "svg"].includes(ext))
        categoryTotals.Photos += sz;
      else if (["pdf", "doc", "docx", "txt", "md", "csv", "xls", "xlsx", "ppt", "pptx"].includes(ext))
        categoryTotals.Documents += sz;
      else if (["mp3", "wav", "flac", "m4a", "aac", "ogg"].includes(ext)) categoryTotals.Music += sz;
      else if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) categoryTotals.Archives += sz;
      else categoryTotals.Other += sz;
    }

    res.json({
      users,
      files,
      reports,
      invites: {
        total: Number(invites.total ?? 0),
        unused: Number(invites.unused ?? 0),
      },
      botPool: getBotPoolStatus(config),
      stats: {
        totalUsers: users.length,
        totalFiles: allSavedFiles.length,
        totalBytes,
        bytesToday,
        bytesThisWeek,
        dailyUploads: Array.from(dailyMap.values()),
        categoryBreakdown: Object.entries(categoryTotals).map(([label, bytes]) => ({
          label,
          bytes,
        })),
      },
    });
  });

  // Owner tests every configured bot token via Telegram getMe() (never exposes tokens).
  router.post("/admin/bots/test", auth, requireOwner, async (_req, res) => {
    try {
      const results = await testAllBots(config);
      res.json({ results });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Could not test bots.",
      });
    }
  });

  // Owner generates a one-time invite code right from the Admin UI.
  router.post("/admin/invites", auth, requireOwner, (_req, res) => {
    const code = generateInviteCode();
    const codeHash = sha256Hex(code);
    db.prepare("INSERT INTO invites (code_hash, created_at) VALUES (?, ?)").run(
      codeHash,
      Date.now(),
    );
    res.status(201).json({ code });
  });

  // Owner updates a user's storage quota in GB.
  router.patch("/admin/users/:id/quota", auth, requireOwner, (req, res) => {
    const targetId = Number(req.params.id);
    const quotaGb = Number(req.body?.quotaGb);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: "Invalid user ID." });
      return;
    }
    if (!Number.isFinite(quotaGb) || quotaGb < 0 || quotaGb > 1000) {
      res.status(400).json({ error: "Quota must be 0 (unlimited) or between 1 and 1000 GB." });
      return;
    }
    const target = db
      .prepare("SELECT role FROM users WHERE id = ?")
      .get(targetId) as { role: "owner" | "user" } | undefined;
    if (!target) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    if (target.role === "owner") {
      res.status(400).json({ error: "The owner account always has unlimited storage." });
      return;
    }
    const quotaBytes = quotaGb === 0 ? 0 : Math.round(quotaGb * 1024 * 1024 * 1024);
    db.prepare("UPDATE users SET quota_bytes = ? WHERE id = ?").run(quotaBytes, targetId);
    res.json({ ok: true, id: targetId, quotaBytes });
  });

  router.patch("/admin/users/:id/block", auth, requireOwner, (req, res) => {
    const targetId = Number(req.params.id);
    const blocked = Boolean(req.body?.blocked);

    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: "Invalid user ID." });
      return;
    }
    if (targetId === req.user!.id) {
      res.status(400).json({ error: "You cannot block your own owner account." });
      return;
    }

    const row = db
      .prepare("SELECT id FROM users WHERE id = ?")
      .get(targetId) as { id: number } | undefined;
    if (!row) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE users SET blocked = ? WHERE id = ?").run(blocked ? 1 : 0, targetId);
    if (blocked) {
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(targetId);
      revokeAllApiKeysForUser(db, targetId);
    }
    db.exec("COMMIT");

    res.json({ ok: true, id: targetId, blocked });
  });

  // Owner inspects metadata for one user's files (never decrypts browser-encrypted contents).
  router.get("/admin/users/:id/files", auth, requireOwner, (req, res) => {
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: "Invalid user ID." });
      return;
    }
    const files = db
      .prepare(
        `SELECT f.id, f.name, COALESCE(SUM(p.size), f.size) AS size, f.status,
                f.share_blocked AS shareBlocked,
                COALESCE(f.client_encrypted, 0) AS clientEncrypted,
                f.created_at AS createdAt
         FROM files f
         LEFT JOIN parts p ON p.file_id = f.id
         WHERE f.user_id = ? AND f.status IN ('saved', 'trash', 'deleting')
         GROUP BY f.id
         ORDER BY f.created_at DESC`,
      )
      .all(targetId);
    res.json({ files });
  });

  // Kill-switch: block sharing & immediately revoke all links for a specific file.
  router.patch("/admin/files/:id/block", auth, requireOwner, (req, res) => {
    const fileId = Number(req.params.id);
    const blocked = Boolean(req.body?.blocked);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }
    db.exec("BEGIN IMMEDIATE");
    const result = db
      .prepare("UPDATE files SET share_blocked = ? WHERE id = ?")
      .run(blocked ? 1 : 0, fileId);
    if (Number(result.changes) === 0) {
      db.exec("ROLLBACK");
      res.status(404).json({ error: "File not found." });
      return;
    }
    if (blocked) {
      db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(fileId);
    }
    db.exec("COMMIT");
    res.json({ ok: true, id: fileId, shareBlocked: blocked });
  });

  // Send an in-app warning banner to a specific user.
  router.post("/admin/users/:id/warn", auth, requireOwner, (req, res) => {
    const targetId = Number(req.params.id);
    const message =
      typeof req.body?.message === "string"
        ? req.body.message.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 500)
        : "";
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: "Invalid user ID." });
      return;
    }
    if (!message) {
      res.status(400).json({ error: "Please enter a warning message." });
      return;
    }
    const target = db.prepare("SELECT id, email FROM users WHERE id = ?").get(targetId) as
      | { id: number; email: string }
      | undefined;
    if (!target) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    const ins = db
      .prepare("INSERT INTO warnings (user_id, message, dismissed, created_at) VALUES (?, ?, 0, ?)")
      .run(targetId, message, Date.now());
    if (config.resendApiKey) {
      fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.resendApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: config.emailFrom,
          to: [target.email],
          subject: "Notice from SkyLocker",
          text: `Admin notice regarding your SkyLocker account:\n\n${message}`,
        }),
      }).catch(() => {});
    }
    res.status(201).json({ ok: true, id: Number(ins.lastInsertRowid) });
  });

  // Owner clears the report hold so a reviewed file can be shared again.
  router.patch("/admin/files/:id/review", auth, requireOwner, (req, res) => {
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    db.exec("BEGIN IMMEDIATE");
    const result = db
      .prepare("UPDATE files SET share_blocked = 0 WHERE id = ?")
      .run(fileId);
    if (Number(result.changes) === 0) {
      db.exec("ROLLBACK");
      res.status(404).json({ error: "File not found." });
      return;
    }
    // Mark prior reports resolved so a single new report after review won't immediately re-block.
    db.prepare(
      `UPDATE reports SET resolved = 1
       WHERE share_token_hash IN (SELECT token_hash FROM shares WHERE file_id = ?)`,
    ).run(fileId);
    db.exec("COMMIT");
    res.json({ ok: true, id: fileId, shareBlocked: false });
  });

  router.delete("/admin/files/:id", auth, requireOwner, async (req, res) => {
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    try {
      const outcome = await deleteFileSafely(db, config, fileId, null);
      if (outcome === "not_found") {
        res.status(404).json({ error: "File not found." });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      console.error("[admin delete] error:", err instanceof Error ? err.message : err);
      res.status(502).json({
        error: "File shares were revoked and deletion started, but Telegram failed. Safe to retry delete.",
      });
    }
  });

  return router;
}
