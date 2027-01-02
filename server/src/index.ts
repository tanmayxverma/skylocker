import "./logRedact.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import {
  clearSessionCookie,
  createRateLimiter,
  createSession,
  deleteSession,
  getSessionUser,
  hashPassword,
  parseCookies,
  setSessionCookie,
  sha256Hex,
  verifyPassword,
} from "./auth.js";
import {
  GOOGLE_NONCE_COOKIE_NAME,
  GOOGLE_NONCE_TTL_MS,
  createGoogleNonce,
  isValidGoogleIssuer,
  verifyGoogleNonceCookie,
} from "./googleAuth.js";
import {
  cleanupExpiredFiles,
  cleanupExpiredUploads,
  createFilesRouter,
} from "./files.js";
import { createSharesRouter } from "./shares.js";
import { createAdminRouter } from "./admin.js";
import { createApiKeysRouter, revokeAllApiKeysForUser } from "./apiKeys.js";
import { createApiV1Router } from "./apiV1.js";
import { createWebDavRouter } from "./webdav.js";
import { issueAndSendOtp, verifyOtpCode } from "./emailOtp.js";
import { runDatabaseBackup } from "./backup.js";
import { BACKUP_CHECK_INTERVAL_MS, BackupScheduler, backupDestinationTag, readBackupState, runRecordedBackup } from "./backupSchedule.js";
import { retryPendingDeletes, deleteFileSafely } from "./deleteFile.js";
import { resumePendingMirrors } from "./mirrorBackup.js";
import { startSftpServer } from "./sftp.js";
import { buildZipBuffer, type ZipEntry } from "./zipStream.js";
import { runWithBotPool } from "./telegram/clientPool.js";
import { decryptChunk, deriveFileKey, ENC_HEADER_SIZE, ENC_TAG_SIZE, getFileEncryptionMasterKey, parseEncHeader } from "./cryptoFile.js";

// Refuse to start if any required secret is missing.
const config = loadConfig();
const db = openDatabase(config.dataDir);

const app = express();
app.disable("x-powered-by");
if (process.env.NODE_ENV === "production") {
  // Trust Caddy reverse proxy so req.secure and req.ip reflect the real HTTPS visitor.
  app.set("trust proxy", 1);
}
app.use(express.json({ limit: "64kb" }));

// Browser security headers (aligned with client-side-security guidance).
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' https://accounts.google.com https://apis.google.com; style-src 'self' 'unsafe-inline' https://accounts.google.com; img-src 'self' data: blob: https://*.googleusercontent.com; media-src 'self' blob:; frame-src 'self' blob: https://accounts.google.com https://docs.google.com https://drive.google.com; font-src 'self'; connect-src 'self' wss://*.web.telegram.org https://accounts.google.com https://www.googleapis.com https://content.googleapis.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  next();
});

const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 20,
  message: "Too many attempts. Please wait a few minutes and try again.",
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const found = getSessionUser(db, req);
  if (!found) {
    res.status(401).json({ error: "Not signed in." });
    return;
  }
  res.json({
    user: {
      id: found.user.id,
      email: found.user.email,
      role: found.user.role,
      quotaBytes: found.user.quota_bytes,
    },
  });
});

app.post("/api/auth/signup", authLimiter, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const inviteCode =
    typeof req.body?.inviteCode === "string" ? req.body.inviteCode.trim() : "";
  const acceptedTerms = req.body?.acceptedTerms === true;

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    res.status(400).json({ error: "Please enter a valid email address." });
    return;
  }
  if (password.length < 10) {
    res.status(400).json({ error: "Password must be at least 10 characters long." });
    return;
  }
  if (!acceptedTerms) {
    res.status(400).json({
      error: "You must accept the Terms of Service and Privacy Policy to create an account.",
    });
    return;
  }

  const passwordHash = await hashPassword(password);

  try {
    db.exec("BEGIN IMMEDIATE");

    let codeHash: string | null = null;
    if (inviteCode) {
      codeHash = sha256Hex(inviteCode);
      const invite = db
        .prepare("SELECT code_hash, used_by FROM invites WHERE code_hash = ?")
        .get(codeHash) as { code_hash: string; used_by: number | null } | undefined;

      if (!invite || invite.used_by !== null) {
        db.exec("ROLLBACK");
        res.status(400).json({ error: "This invite code is invalid or has already been used." });
        return;
      }
    }

    const existing = db
      .prepare("SELECT id FROM users WHERE email = ?")
      .get(email) as { id: number } | undefined;

    if (existing) {
      db.exec("ROLLBACK");
      res.status(409).json({ error: "An account with this email already exists." });
      return;
    }

    // If OWNER_EMAIL is set in .env, ONLY that email gets the owner role (even if someone else signs up first).
    // Otherwise, fall back to the first account created becoming the owner.
    let role: "owner" | "user";
    if (config.ownerEmail) {
      role = email === config.ownerEmail ? "owner" : "user";
    } else {
      const countRow = db
        .prepare("SELECT COUNT(*) as count FROM users")
        .get() as { count: number };
      role = countRow.count === 0 ? "owner" : "user";
    }
    const now = Date.now();

    const requireEmailOtp = Boolean(config.resendApiKey) && email !== config.ownerEmail;
    const emailVerified = requireEmailOtp ? 0 : 1;

    const inserted = db
      .prepare(
        "INSERT INTO users (email, password_hash, role, email_verified, terms_accepted_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(email, passwordHash, role, emailVerified, now, now);
    const userId = Number(inserted.lastInsertRowid);

    if (codeHash) {
      db.prepare(
        "UPDATE invites SET used_by = ?, used_at = ? WHERE code_hash = ?",
      ).run(userId, now, codeHash);
    }

    const createdUser = db
      .prepare("SELECT quota_bytes FROM users WHERE id = ?")
      .get(userId) as { quota_bytes: number };

    db.exec("COMMIT");

    if (requireEmailOtp) {
      await issueAndSendOtp(db, config, email);
      res.status(201).json({ requiresOtp: true, email });
      return;
    }

    const session = createSession(db, userId);
    setSessionCookie(req, res, session.token);

    res.status(201).json({
      user: {
        id: userId,
        email,
        role,
        quotaBytes: Number(createdUser.quota_bytes),
      },
    });
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if transaction already ended.
    }
    console.error("[auth] signup error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Could not create account. Please try again." });
  }
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";

  if (!email || !password) {
    res.status(400).json({ error: "Please enter both email and password." });
    return;
  }

  const row = db
    .prepare(
      "SELECT id, email, password_hash, role, quota_bytes, blocked, email_verified FROM users WHERE email = ?",
    )
    .get(email) as
    | {
        id: number;
        email: string;
        password_hash: string;
        role: "owner" | "user";
        quota_bytes: number;
        blocked: number;
        email_verified: number;
      }
    | undefined;

  if (!row) {
    res.status(401).json({ error: "Wrong email or password." });
    return;
  }

  const valid = await verifyPassword(password, row.password_hash);
  if (!valid) {
    res.status(401).json({ error: "Wrong email or password." });
    return;
  }

  if (row.blocked) {
    res.status(403).json({ error: "This account has been blocked by the owner." });
    return;
  }

  if (config.resendApiKey && !row.email_verified && row.role !== "owner") {
    try {
      await issueAndSendOtp(db, config, row.email, { enforceCooldown: true });
    } catch {
      // Even if on cooldown, still prompt for the existing valid OTP.
    }
    res.json({ requiresOtp: true, email: row.email });
    return;
  }

  const session = createSession(db, row.id);
  setSessionCookie(req, res, session.token);

  res.json({
    user: {
      id: row.id,
      email: row.email,
      role: row.role,
      quotaBytes: row.quota_bytes,
    },
  });
});

app.post("/api/auth/verify-otp", authLimiter, (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";

  if (!email || !code) {
    res.status(400).json({ error: "Please enter your email and 6-digit code." });
    return;
  }

  const row = db
    .prepare("SELECT id, email, role, quota_bytes, blocked FROM users WHERE email = ?")
    .get(email) as
    | { id: number; email: string; role: "owner" | "user"; quota_bytes: number; blocked: number }
    | undefined;

  if (!row) {
    res.status(400).json({ error: "Invalid verification request." });
    return;
  }
  if (row.blocked) {
    res.status(403).json({ error: "This account has been blocked by the owner." });
    return;
  }

  const result = verifyOtpCode(db, email, code);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }

  db.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(row.id);

  const session = createSession(db, row.id);
  setSessionCookie(req, res, session.token);

  res.json({
    user: {
      id: row.id,
      email: row.email,
      role: row.role,
      quotaBytes: row.quota_bytes,
    },
  });
});

app.post("/api/auth/resend-otp", authLimiter, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!email || !config.resendApiKey) {
    res.status(400).json({ error: "Cannot resend code right now." });
    return;
  }

  const row = db
    .prepare("SELECT id, email_verified, blocked FROM users WHERE email = ?")
    .get(email) as { id: number; email_verified: number; blocked: number } | undefined;

  if (!row || row.blocked || row.email_verified) {
    // Always return neutral response so callers can't enumerate accounts.
    res.json({ ok: true });
    return;
  }

  try {
    const sent = await issueAndSendOtp(db, config, email, { enforceCooldown: true });
    if (!sent.ok) {
      res.status(429).json({
        error: `Please wait ${sent.retryAfterSec}s before requesting a new code.`,
      });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Could not resend verification code.",
    });
  }
});

app.post("/api/auth/change-password", authLimiter, async (req, res) => {
  const found = getSessionUser(db, req);
  if (!found) {
    res.status(401).json({ error: "Not signed in." });
    return;
  }

  const currentPassword =
    typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  const newPassword =
    typeof req.body?.newPassword === "string" ? req.body.newPassword : "";

  if (!currentPassword || !newPassword) {
    res.status(400).json({ error: "Enter both your current and new password." });
    return;
  }
  if (newPassword.length < 10) {
    res.status(400).json({ error: "New password must be at least 10 characters long." });
    return;
  }
  if (currentPassword === newPassword) {
    res.status(400).json({ error: "New password must be different from your current password." });
    return;
  }

  const row = db
    .prepare("SELECT password_hash FROM users WHERE id = ?")
    .get(found.user.id) as { password_hash: string } | undefined;

  if (!row) {
    res.status(404).json({ error: "Account not found." });
    return;
  }

  const valid = await verifyPassword(currentPassword, row.password_hash);
  if (!valid) {
    res.status(401).json({ error: "Current password is incorrect." });
    return;
  }

  const newHash = await hashPassword(newPassword);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(newHash, found.user.id);
  // Sign out other devices/sessions while keeping this current session active, and revoke all API keys.
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(
    found.user.id,
    found.tokenHash,
  );
  revokeAllApiKeysForUser(db, found.user.id);

  res.json({ ok: true });
});

// In-app admin warnings for the logged-in user.
app.get("/api/warnings", (req, res) => {
  const found = getSessionUser(db, req);
  if (!found) {
    res.status(401).json({ error: "Not signed in." });
    return;
  }
  const rows = db
    .prepare(
      `SELECT id, message, created_at AS createdAt
       FROM warnings
       WHERE user_id = ? AND dismissed = 0
       ORDER BY created_at DESC`,
    )
    .all(found.user.id);
  res.json({ warnings: rows });
});

app.post("/api/warnings/:id/dismiss", (req, res) => {
  const found = getSessionUser(db, req);
  if (!found) {
    res.status(401).json({ error: "Not signed in." });
    return;
  }
  const warningId = Number(req.params.id);
  if (!Number.isInteger(warningId) || warningId <= 0) {
    res.status(400).json({ error: "Invalid warning ID." });
    return;
  }
  db.prepare("UPDATE warnings SET dismissed = 1 WHERE id = ? AND user_id = ?").run(
    warningId,
    found.user.id,
  );
  res.json({ ok: true });
});

// Permanently delete the logged-in user's own account and all data (both Telegram channels + SQLite).
app.delete("/api/auth/account", authLimiter, async (req, res) => {
  const found = getSessionUser(db, req);
  if (!found) {
    res.status(401).json({ error: "Not signed in." });
    return;
  }
  if (found.user.role === "owner") {
    res.status(400).json({
      error: "The owner account cannot self-delete here to avoid locking out administration.",
    });
    return;
  }

  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const confirmText = typeof req.body?.confirmText === "string" ? req.body.confirmText.trim() : "";
  if (confirmText !== "DELETE") {
    res.status(400).json({ error: 'Type DELETE exactly to confirm permanent account deletion.' });
    return;
  }
  if (!password) {
    res.status(400).json({ error: "Enter your current password to confirm deletion." });
    return;
  }

  const userRow = db
    .prepare("SELECT password_hash FROM users WHERE id = ?")
    .get(found.user.id) as { password_hash: string } | undefined;
  if (!userRow) {
    res.status(404).json({ error: "Account not found." });
    return;
  }
  const valid = await verifyPassword(password, userRow.password_hash);
  if (!valid) {
    res.status(401).json({ error: "Current password is incorrect." });
    return;
  }

  // Immediately revoke all API keys and share links so nothing stays accessible.
  revokeAllApiKeysForUser(db, found.user.id);
  db.prepare(
    `UPDATE shares SET revoked = 1
     WHERE file_id IN (SELECT id FROM files WHERE user_id = ?)`,
  ).run(found.user.id);
  db.prepare(
    `UPDATE folder_shares SET revoked = 1
     WHERE folder_id IN (SELECT id FROM folders WHERE user_id = ?)`,
  ).run(found.user.id);

  // Best-effort delete every stored file from both main + backup Telegram channels.
  const files = db
    .prepare("SELECT id FROM files WHERE user_id = ? AND status IN ('saved', 'trash', 'deleting')")
    .all(found.user.id) as Array<{ id: number }>;

  let deletedFiles = 0;
  let failedFiles = 0;
  for (const f of files) {
    try {
      const outcome = await deleteFileSafely(db, config, f.id, found.user.id);
      if (outcome !== "not_found") deletedFiles++;
    } catch {
      failedFiles++;
    }
  }

  // Cascade-delete user row (removes sessions, folders, files, warnings, api_keys, activity).
  db.prepare("DELETE FROM users WHERE id = ?").run(found.user.id);
  clearSessionCookie(req, res);

  // Log count only (never file names).
  console.log(
    `[account-delete] Deleted user #${found.user.id} (${deletedFiles} files removed, ${failedFiles} deferred).`,
  );

  // Best-effort confirmation email via Resend if configured.
  if (config.resendApiKey) {
    fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: config.emailFrom,
        to: [found.user.email],
        subject: "Your SkyLocker account has been deleted",
        text: `Your SkyLocker account (${found.user.email}) and ${deletedFiles} stored file(s) have been permanently deleted.`,
      }),
    }).catch(() => {});
  }

  res.json({ ok: true, deletedFiles, failedFiles });
});

// Export the logged-in user's own metadata (folders, files, share links, activity) as JSON.
app.get("/api/export/metadata", (req, res) => {
  const found = getSessionUser(db, req);
  if (!found) {
    res.status(401).json({ error: "Not signed in." });
    return;
  }
  const userId = found.user.id;
  const folders = db
    .prepare(
      `SELECT id, name, parent_id AS parentId, pinned, encrypted, deleted_at AS deletedAt, created_at AS createdAt
       FROM folders WHERE user_id = ? ORDER BY created_at ASC`,
    )
    .all(userId);
  const files = db
    .prepare(
      `SELECT id, folder_id AS folderId, name, size, sha256, mime_type AS mimeType,
              status, COALESCE(client_encrypted, 0) AS clientEncrypted,
              deleted_at AS deletedAt, expires_at AS expiresAt, created_at AS createdAt,
              CASE WHEN client_encrypted = 1 THEN NULL ELSE source_modified_at END AS sourceModifiedAt,
              CASE WHEN client_encrypted = 1 THEN NULL ELSE captured_at END AS capturedAt,
              CASE WHEN client_encrypted = 1 THEN NULL ELSE capture_source END AS captureSource
       FROM files WHERE user_id = ? ORDER BY created_at ASC`,
    )
    .all(userId);
  const activity = db
    .prepare(
      `SELECT id, action, target_name AS targetName, created_at AS createdAt
       FROM activity WHERE user_id = ? ORDER BY created_at DESC LIMIT 200`,
    )
    .all(userId);

  const payload = {
    exportedAt: new Date().toISOString(),
    account: {
      email: found.user.email,
      role: found.user.role,
    },
    folders,
    files,
    activity,
  };
  const dateStamp = new Date().toISOString().slice(0, 10);
  res
    .setHeader("Content-Type", "application/json; charset=utf-8")
    .setHeader("Content-Disposition", `attachment; filename="skylocker-export-${dateStamp}.json"`)
    .setHeader("Cache-Control", "no-store")
    .send(JSON.stringify(payload, null, 2));
});

// Export the logged-in user's metadata + saved non-E2EE files (up to 100 MB) as a .zip archive.
app.get("/api/export/archive", async (req, res) => {
  const found = getSessionUser(db, req);
  if (!found) {
    res.status(401).json({ error: "Not signed in." });
    return;
  }
  const userId = found.user.id;
  const folders = db
    .prepare(
      `SELECT id, name, parent_id AS parentId, pinned, encrypted, deleted_at AS deletedAt, created_at AS createdAt
       FROM folders WHERE user_id = ? ORDER BY created_at ASC`,
    )
    .all(userId) as Array<{ id: number; name: string; parentId: number | null; encrypted: number; deletedAt: number | null; createdAt: number; pinned: number }>;
  const files = db
    .prepare(
      `SELECT id, folder_id AS folderId, name, size, sha256, mime_type AS mimeType,
              status, COALESCE(client_encrypted, 0) AS clientEncrypted,
              COALESCE(encrypted, 0) AS encrypted,
              deleted_at AS deletedAt, expires_at AS expiresAt, created_at AS createdAt,
              CASE WHEN client_encrypted = 1 THEN NULL ELSE source_modified_at END AS sourceModifiedAt,
              CASE WHEN client_encrypted = 1 THEN NULL ELSE captured_at END AS capturedAt,
              CASE WHEN client_encrypted = 1 THEN NULL ELSE capture_source END AS captureSource
       FROM files WHERE user_id = ? ORDER BY created_at ASC`,
    )
    .all(userId) as Array<{
    id: number;
    folderId: number | null;
    name: string;
    size: number;
    sha256: string | null;
    mimeType: string | null;
    status: string;
    clientEncrypted: number;
    encrypted: number;
    deletedAt: number | null;
    expiresAt: number | null;
    createdAt: number;
    sourceModifiedAt: number | null;
    capturedAt: number | null;
    captureSource: "google_takeout" | null;
  }>;
  const activity = db
    .prepare(
      `SELECT id, action, target_name AS targetName, created_at AS createdAt
       FROM activity WHERE user_id = ? ORDER BY created_at DESC LIMIT 200`,
    )
    .all(userId);

  const folderMap = new Map(folders.map((f) => [f.id, f]));
  const buildPath = (folderId: number | null): string => {
    const segs: string[] = [];
    let cur = folderId;
    const seen = new Set<number>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const f = folderMap.get(cur);
      if (!f) break;
      segs.unshift(f.name.replace(/[\\/:*?"<>|]/g, "_"));
      cur = f.parentId;
    }
    return segs.join("/");
  };

  const metadata = {
    exportedAt: new Date().toISOString(),
    account: { email: found.user.email, role: found.user.role },
    folders,
    files,
    activity,
  };

  const entries: ZipEntry[] = [
    { name: "metadata.json", data: Buffer.from(JSON.stringify(metadata, null, 2), "utf8") },
  ];
  const skippedNotes: string[] = [];
  const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
  let includedBytes = 0;
  const masterKey = getFileEncryptionMasterKey(config.dbBackupKey);

  try {
    const client = await runWithBotPool(config, "export-archive", async (c) => c);
    for (const f of files) {
      if (f.status !== "saved") continue;
      if (f.clientEncrypted) {
        skippedNotes.push(`Skipped (browser-encrypted E2EE): ${f.name}`);
        continue;
      }
      if (includedBytes + f.size > MAX_ARCHIVE_BYTES) {
        skippedNotes.push(`Skipped (exceeds 100 MB single-archive cap): ${f.name}`);
        continue;
      }
      const parts = db
        .prepare(
          `SELECT "index", main_message_id, backup_message_id, size
           FROM parts WHERE file_id = ? ORDER BY "index" ASC`,
        )
        .all(f.id) as Array<{ index: number; main_message_id: number; backup_message_id: number; size: number }>;
      if (parts.length === 0) continue;

      const fileChunks: Buffer[] = [];
      let failed = false;
      for (const p of parts) {
        let msg: any = null;
        try {
          const mainMsgs = await client.getMessages(config.mainChannelId, { ids: [p.main_message_id] });
          if (mainMsgs[0]?.media) msg = mainMsgs[0];
          else if (p.backup_message_id > 0) {
            const bakMsgs = await client.getMessages(config.backupChannelId, { ids: [p.backup_message_id] });
            if (bakMsgs[0]?.media) msg = bakMsgs[0];
          }
        } catch {
          failed = true;
          break;
        }
        if (!msg) {
          failed = true;
          break;
        }
        const rawBufs: Buffer[] = [];
        for await (const c of client.iterDownload(msg, {})) {
          rawBufs.push(Buffer.from(c));
        }
        const rawAll = Buffer.concat(rawBufs);
        if (f.encrypted) {
          const header = parseEncHeader(rawAll.subarray(0, ENC_HEADER_SIZE));
          const key = deriveFileKey(masterKey, header.salt);
          let pos = ENC_HEADER_SIZE;
          let idx = 0;
          let remaining = p.size;
          while (remaining > 0 && pos < rawAll.length) {
            const plainLen = Math.min(header.chunkPlainSize, remaining);
            const encLen = ENC_TAG_SIZE + plainLen;
            const dec = decryptChunk(key, header, idx, rawAll.subarray(pos, pos + encLen));
            fileChunks.push(dec);
            pos += encLen;
            remaining -= plainLen;
            idx++;
          }
        } else {
          fileChunks.push(rawAll.subarray(0, p.size));
        }
      }
      if (failed) {
        skippedNotes.push(`Skipped (could not fetch from Telegram): ${f.name}`);
        continue;
      }
      const folderPrefix = buildPath(f.folderId);
      const safeName = f.name.replace(/[\\/:*?"<>|]/g, "_");
      const entryName = folderPrefix ? `files/${folderPrefix}/${safeName}` : `files/${safeName}`;
      const data = Buffer.concat(fileChunks);
      entries.push({ name: entryName, data });
      includedBytes += data.length;
    }
  } catch (err) {
    skippedNotes.push(
      `Telegram fetch interrupted: ${err instanceof Error ? err.message : "unknown error"}`,
    );
  }

  const readmeLines = [
    "SkyLocker Export Archive",
    `Exported: ${metadata.exportedAt}`,
    `Included metadata: metadata.json`,
    `Included file bytes: ${includedBytes} bytes`,
    "",
    ...(skippedNotes.length > 0
      ? ["Notes / skipped items:", ...skippedNotes.map((s) => `- ${s}`)]
      : ["All eligible files were included."]),
  ];
  entries.push({ name: "README.txt", data: Buffer.from(readmeLines.join("\n"), "utf8") });

  const zipBuf = buildZipBuffer(entries);
  const dateStamp = new Date().toISOString().slice(0, 10);
  res
    .setHeader("Content-Type", "application/zip")
    .setHeader("Content-Disposition", `attachment; filename="skylocker-export-${dateStamp}.zip"`)
    .setHeader("Content-Length", String(zipBuf.length))
    .setHeader("Cache-Control", "no-store")
    .send(zipBuf);
});

// Issue a single-use CSRF/replay nonce for Google Identity Services Sign-In.
app.get("/api/auth/google/nonce", authLimiter, (_req, res) => {
  if (!config.googleClientId) {
    res.status(503).json({ error: "Google Sign-In is not configured on this server yet." });
    return;
  }
  const { nonce, cookieValue } = createGoogleNonce(config.sessionSecret);
  res.cookie(GOOGLE_NONCE_COOKIE_NAME, cookieValue, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/auth/google",
    maxAge: GOOGLE_NONCE_TTL_MS,
  });
  res.setHeader("Cache-Control", "no-store");
  res.json({ nonce });
});

// Google Sign-In: verifies ID token, issuer, and single-use nonce server-side
// and automatically links to an existing account with the exact same lowercase email.
app.post("/api/auth/google", authLimiter, async (req, res) => {
  if (!config.googleClientId) {
    res.status(503).json({ error: "Google Sign-In is not configured on this server yet." });
    return;
  }
  const nonceCookie = parseCookies(req.headers.cookie)[GOOGLE_NONCE_COOKIE_NAME];
  res.clearCookie(GOOGLE_NONCE_COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/auth/google",
  });
  const idToken = typeof req.body?.idToken === "string" ? req.body.idToken.trim() : "";
  if (!idToken || idToken.length > 4096) {
    res.status(400).json({ error: "Missing Google sign-in token." });
    return;
  }

  let email = "";
  try {
    const verifyRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
    );
    if (!verifyRes.ok) {
      res.status(401).json({ error: "Google sign-in could not be verified." });
      return;
    }
    const claims = (await verifyRes.json()) as {
      aud?: string;
      iss?: string;
      nonce?: string;
      email?: string;
      email_verified?: string | boolean;
    };
    if (!isValidGoogleIssuer(claims.iss)) {
      res.status(401).json({ error: "Google token issuer mismatch." });
      return;
    }
    if (claims.aud !== config.googleClientId) {
      res.status(401).json({ error: "Google token audience mismatch." });
      return;
    }
    if (!verifyGoogleNonceCookie(config.sessionSecret, nonceCookie, claims.nonce)) {
      res.status(401).json({ error: "Google sign-in session expired. Please try again." });
      return;
    }
    const isVerified = claims.email_verified === true || claims.email_verified === "true";
    if (!isVerified || !claims.email) {
      res.status(401).json({ error: "Your Google email must be verified to sign in." });
      return;
    }
    email = claims.email.trim().toLowerCase();
  } catch {
    res.status(502).json({ error: "Could not reach Google to verify sign-in." });
    return;
  }

  try {
    let userRow = db
      .prepare("SELECT id, email, role, quota_bytes, blocked, email_verified FROM users WHERE email = ?")
      .get(email) as
      | {
          id: number;
          email: string;
          role: "owner" | "user";
          quota_bytes: number;
          blocked: number;
          email_verified: number;
        }
      | undefined;

    if (userRow) {
      if (userRow.blocked) {
        res.status(403).json({ error: "This account has been blocked." });
        return;
      }
      if (!userRow.email_verified) {
        db.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(userRow.id);
      }
    } else {
      const randomPassword = await hashPassword(crypto.randomBytes(32).toString("hex"));
      const countRow = db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
      const role: "owner" | "user" = config.ownerEmail
        ? email === config.ownerEmail
          ? "owner"
          : "user"
        : Number(countRow.count) === 0
          ? "owner"
          : "user";
      const ins = db
        .prepare(
          `INSERT INTO users (email, password_hash, role, quota_bytes, blocked, email_verified, terms_accepted_at, created_at)
           VALUES (?, ?, ?, 0, 0, 1, ?, ?)`,
        )
        .run(email, randomPassword, role, Date.now(), Date.now());
      userRow = {
        id: Number(ins.lastInsertRowid),
        email,
        role,
        quota_bytes: 0,
        blocked: 0,
        email_verified: 1,
      };
    }

    const session = createSession(db, userRow.id);
    setSessionCookie(req, res, session.token);
    res.json({
      user: {
        id: userRow.id,
        email: userRow.email,
        role: userRow.role,
        quotaBytes: userRow.quota_bytes,
      },
    });
  } catch (err) {
    console.error("[google-auth] error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Could not complete Google sign-in." });
  }
});

app.post("/api/auth/logout", (req, res) => {
  const found = getSessionUser(db, req);
  if (found) {
    deleteSession(db, found.tokenHash);
  }
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.use("/api", createApiKeysRouter(db));
app.use("/api", createFilesRouter(db, config));
app.use("/api", createSharesRouter(db, config));
app.use("/api", createAdminRouter(db, config));
app.use("/api/v1", createApiV1Router(db, config));
app.use("/dav", createWebDavRouter(db, config));

// Serve the built React frontend when web/dist exists (single-process production deploy).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDistDir = path.resolve(__dirname, "../../web/dist");
if (fs.existsSync(webDistDir)) {
  app.use(
    express.static(webDistDir, {
      setHeaders(res, filePath) {
        if (filePath.endsWith(".html")) {
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        }
      },
    }),
  );
  app.get(/^(?!\/api\/).*/, (_req, res) => {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.sendFile(path.join(webDistDir, "index.html"));
  });
}

const tmpUploadsDir = path.join(config.tmpDir, "uploads");
void cleanupExpiredUploads(db, tmpUploadsDir);
void cleanupExpiredFiles(db, config);
void retryPendingDeletes(db, config);
void resumePendingMirrors(db, config);
const cleanupTimer = setInterval(() => {
  void cleanupExpiredUploads(db, tmpUploadsDir);
  void cleanupExpiredFiles(db, config);
  void retryPendingDeletes(db, config);
  void resumePendingMirrors(db, config);
}, 60 * 60 * 1000);
cleanupTimer.unref();

// Check for a due encrypted database backup hourly and shortly after boot.
// Persist only an acknowledged success so frequent restarts do not defer it.
const backupTag = backupDestinationTag(config.backupChannelId, config.dbBackupKey);
const backupSchedule = new BackupScheduler(
  () => readBackupState(config.dataDir, backupTag),
  async () => {
    const result = await runRecordedBackup(config.dataDir, backupTag, () => runDatabaseBackup(db, config));
    console.log(
      `[backup] Daily encrypted backup uploaded (message #${result.messageId}, ${result.sizeBytes} bytes).`,
    );
    return result;
  },
);
const checkBackup = () => {
  void backupSchedule.check().catch((err) => {
    console.error("[backup] Daily backup failed:", err instanceof Error ? err.message : err);
  });
};
const initialBackupTimer = setTimeout(checkBackup, 60 * 1000);
initialBackupTimer.unref();
const backupTimer = setInterval(checkBackup, BACKUP_CHECK_INTERVAL_MS);
backupTimer.unref();

app.listen(config.port, () => {
  console.log(`SkyLocker server listening on http://localhost:${config.port}`);
});

if (process.env.SFTP_ENABLED !== "false") {
  void startSftpServer(db, config)
    .then((sftp) => {
      console.log(`SkyLocker SFTP server listening on sftp://localhost:${sftp.port}`);
    })
    .catch((err) => {
      console.error(
        "[sftp] Could not start SFTP server:",
        err instanceof Error ? err.message : err,
      );
    });
}
