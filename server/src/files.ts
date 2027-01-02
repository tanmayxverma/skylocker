import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import express, { type Router } from "express";
import type { DatabaseSync } from "node:sqlite";
import { uploads as tgUploads } from "teleproto/client";
import type { AppConfig } from "./config.js";
import { createRateLimiter, requireAuth } from "./auth.js";
import { getSharedBotClient, withFloodWaitOnce } from "./telegram/client.js";
import { runWithBotPool } from "./telegram/clientPool.js";
import { parseSingleRange, streamTelegramFile } from "./streamDownload.js";
import { deleteFileSafely, type DeleteChannelsFn } from "./deleteFile.js";
import { resumePendingMirrors } from "./mirrorBackup.js";
import { sanitizeFileName, sanitizeFolderName, uniqueFileName } from "./fileNames.js";
import { encryptFileRangeChunked, getFileEncryptionMasterKey } from "./cryptoFile.js";
import { claimTempSpace, releaseTempSpace, reserveBytesForRollingSlice } from "./diskSpace.js";
import { FairQueue, QueueFullError } from "./fairQueue.js";
import { normalizeFileSourceMetadata, isSourceImportFolderAllowed } from "./fileSourceMetadata.js";
import {
  getDescendantFolderIds,
  type FolderTreeRow,
  validateFolderPlacement,
} from "./folderTree.js";

import { GiB, MAX_SAFE_FILE_GIB, readStorageLimit } from "./storageLimits.js";

const telegramUploadQueue = new FairQueue<number>({
  running: readStorageLimit("UPLOAD_QUEUE_CONCURRENCY", 4, { min: 1, integer: true }),
  perUser: 1,
  waiting: 40,
  waitingPerUser: 10,
});

const MAX_FILE_SIZE_GB = readStorageLimit("MAX_FILE_SIZE_GB", 8, { min: 1, max: MAX_SAFE_FILE_GIB });
const MAX_FILE_SIZE = Math.floor(MAX_FILE_SIZE_GB * GiB); // Configurable, default 8 GB
// Peak server temp disk stays capped at one slice (1,900 MiB) even for 8 GB uploads.
export const PART_PLAIN_SIZE = 1900 * 1024 * 1024; // Safe below Telegram's 2,000 MiB bot limit
const CHUNK_SIZE = 16 * 1024 * 1024; // 16 MiB per HTTP chunk (4× fewer round trips, well under CF 100 MB cap)
const DISK_SAFETY_MARGIN = 64 * 1024 * 1024; // keep 64 MiB free buffer
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const FINISHED_UPLOAD_STATUS_TTL_MS = 60 * 60 * 1000; // keep status row 1h after finish

// Tracks uploads actively being pushed to Telegram by this running process.
const activeJobs = new Set<string>();

function logActivity(db: DatabaseSync, userId: number, action: string, targetName: string): void {
  try {
    db.prepare(
      "INSERT INTO activity (user_id, action, target_name, created_at) VALUES (?, ?, ?, ?)",
    ).run(userId, action, targetName.slice(0, 200), Date.now());
  } catch {
    // Activity logging should never break a real file operation.
  }
}

async function detectMimeFromMagicBytes(filePath: string): Promise<string | null> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(filePath, "r");
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    const h = buf.subarray(0, bytesRead);
    if (h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return "image/jpeg";
    if (h.length >= 8 && h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47) return "image/png";
    if (h.length >= 4 && h.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
    if (h.length >= 12 && h.subarray(0, 4).toString("ascii") === "RIFF" && h.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
    if (h.length >= 4 && h.subarray(0, 4).toString("ascii") === "%PDF") return "application/pdf";
    if (h.length >= 4 && h[0] === 0x50 && h[1] === 0x4b && (h[2] === 0x03 || h[2] === 0x05)) return "application/zip";
    if (h.length >= 4 && h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return "video/webm";
    if (h.length >= 12 && h.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
    if (h.length >= 3 && h.subarray(0, 3).toString("ascii") === "ID3") return "audio/mpeg";
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export interface UserStorageStats {
  savedBytes: number;
  trashBytes: number;
  pendingBytes: number;
  usedBytes: number;
  quotaBytes: number;
  remainingBytes: number;
  fileCount: number;
  trashCount: number;
}

/**
 * Computes exact storage directly from verified database rows:
 * - savedBytes: sum of confirmed parts.size for files marked 'saved'
 * - trashBytes: sum of confirmed parts.size for files in 'trash' (still in Telegram until purged)
 * - pendingBytes: sum of active non-expired upload sizes
 * Failed or orphaned rows are never counted toward quota.
 */
export function getUserStorageStats(
  db: DatabaseSync,
  userId: number,
  quotaBytes: number,
): UserStorageStats {
  const savedRow = db
    .prepare(
      `SELECT COALESCE(SUM(p.size), 0) AS savedBytes,
              COUNT(DISTINCT f.id) AS fileCount
       FROM files f
       JOIN parts p ON p.file_id = f.id
       WHERE f.user_id = ? AND f.status = 'saved'`,
    )
    .get(userId) as { savedBytes: number; fileCount: number };

  const trashRow = db
    .prepare(
      `SELECT COALESCE(SUM(p.size), 0) AS trashBytes,
              COUNT(DISTINCT f.id) AS trashCount
       FROM files f
       JOIN parts p ON p.file_id = f.id
       WHERE f.user_id = ? AND f.status = 'trash'`,
    )
    .get(userId) as { trashBytes: number; trashCount: number };

  const pendingRow = db
    .prepare(
      `SELECT COALESCE(SUM(u.total_size), 0) AS pendingBytes
       FROM uploads u
       WHERE u.user_id = ?
         AND u.expires_at > ?
         AND u.stage IN ('uploading', 'flushing_part', 'queued', 'hashing', 'waiting_bot', 'encrypting', 'uploading_main', 'copying_backup')`,
    )
    .get(userId, Date.now()) as { pendingBytes: number };

  const savedBytes = Number(savedRow.savedBytes ?? 0);
  const trashBytes = Number(trashRow.trashBytes ?? 0);
  const pendingBytes = Number(pendingRow.pendingBytes ?? 0);
  const usedBytes = savedBytes + trashBytes + pendingBytes;
  // quotaBytes <= 0 means unlimited storage (no per-user cap).
  const remainingBytes =
    quotaBytes > 0 ? Math.max(0, quotaBytes - usedBytes) : Number.MAX_SAFE_INTEGER;

  return {
    savedBytes,
    trashBytes,
    pendingBytes,
    usedBytes,
    quotaBytes,
    remainingBytes,
    fileCount: Number(savedRow.fileCount ?? 0),
    trashCount: Number(trashRow.trashCount ?? 0),
  };
}

async function hasEnoughDiskSpace(dir: string, requiredBytes: number): Promise<boolean> {
  await fsp.mkdir(dir, { recursive: true });
  const stat = await fsp.statfs(dir);
  const freeBytes = Number(stat.bavail) * Number(stat.bsize);
  return freeBytes >= requiredBytes + DISK_SAFETY_MARGIN;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

export async function cleanupExpiredFiles(
  db: DatabaseSync,
  config: AppConfig,
): Promise<number> {
  const now = Date.now();
  const rows = db
    .prepare(
      `SELECT id
       FROM files
       WHERE expires_at IS NOT NULL
         AND expires_at <= ?
         AND status IN ('saved', 'trash')`,
    )
    .all(now) as Array<{ id: number }>;

  let deleted = 0;
  for (const row of rows) {
    try {
      const outcome = await deleteFileSafely(db, config, row.id, null);
      if (outcome === "deleted") deleted++;
    } catch (err) {
      console.error(
        `[expiry] Failed to auto-delete expired file #${row.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return deleted;
}

export async function cleanupExpiredUploads(
  db: DatabaseSync,
  tmpUploadsDir: string,
): Promise<void> {
  const now = Date.now();

  // Reconcile any interrupted background Telegram saves from a previous server restart.
  const interrupted = db
    .prepare(
      `SELECT id, file_id, temp_path
       FROM uploads
       WHERE stage IN ('flushing_part', 'queued', 'hashing', 'waiting_bot', 'encrypting', 'uploading_main', 'copying_backup')`,
    )
    .all() as Array<{ id: string; file_id: number; temp_path: string }>;

  for (const row of interrupted) {
    if (activeJobs.has(row.id)) continue;
    await fsp.rm(row.temp_path, { force: true }).catch(() => {});
    releaseTempSpace(row.id);
    db.prepare(
      "UPDATE uploads SET stage = 'failed', error_message = 'Server restarted before upload finished.' WHERE id = ?",
    ).run(row.id);
    db.prepare("UPDATE files SET status = 'failed' WHERE id = ? AND status != 'saved'").run(
      row.file_id,
    );
  }

  // Also reconcile any files stuck in 'saving' with no upload row.
  db.prepare(
    `UPDATE files
     SET status = 'failed'
     WHERE status = 'saving'
       AND id NOT IN (SELECT file_id FROM uploads WHERE stage IN ('flushing_part', 'queued', 'hashing', 'waiting_bot', 'encrypting', 'uploading_main', 'copying_backup'))`,
  ).run();

  // Expire abandoned chunk uploads after 24 hours.
  const expired = db
    .prepare("SELECT id, file_id, temp_path, stage FROM uploads WHERE expires_at <= ?")
    .all(now) as Array<{ id: string; file_id: number; temp_path: string; stage: string }>;

  for (const row of expired) {
    if (activeJobs.has(row.id)) continue;
    await fsp.rm(row.temp_path, { force: true }).catch(() => {});
    releaseTempSpace(row.id);
    db.prepare("DELETE FROM uploads WHERE id = ?").run(row.id);
    if (row.stage === "uploading") {
      db.prepare("DELETE FROM files WHERE id = ? AND status = 'uploading'").run(row.file_id);
    }
  }

  // Prune completed/failed upload status records older than 1 hour.
  db.prepare(
    `DELETE FROM uploads
     WHERE stage IN ('saved', 'failed') AND created_at <= ?`,
  ).run(now - FINISHED_UPLOAD_STATUS_TTL_MS);

  // Remove orphaned temp files not referenced by any active upload row.
  await fsp.mkdir(tmpUploadsDir, { recursive: true });
  const entries = await fsp.readdir(tmpUploadsDir).catch(() => [] as string[]);
  const active = new Set(
    (
      db
        .prepare(
          "SELECT temp_path FROM uploads WHERE stage IN ('uploading', 'flushing_part', 'queued', 'hashing', 'waiting_bot', 'encrypting', 'uploading_main', 'copying_backup')",
        )
        .all() as Array<{ temp_path: string }>
    ).map((r) => path.resolve(r.temp_path)),
  );
  for (const entry of entries) {
    const fullPath = path.resolve(tmpUploadsDir, entry);
    if (active.has(fullPath)) continue;
    const st = await fsp.stat(fullPath).catch(() => null);
    if (st && now - st.mtimeMs > FINISHED_UPLOAD_STATUS_TTL_MS) {
      await fsp.rm(fullPath, { force: true }).catch(() => {});
    }
  }
}

async function deleteRecordedParts(
  db: DatabaseSync,
  config: AppConfig,
  fileId: number,
): Promise<void> {
  const rows = db
    .prepare("SELECT main_message_id, backup_message_id FROM parts WHERE file_id = ?")
    .all(fileId) as Array<{ main_message_id: number; backup_message_id: number }>;
  if (rows.length === 0) return;
  try {
    const client = await getSharedBotClient(config);
    const mainIds = rows.map((r) => r.main_message_id).filter((id) => id > 0);
    const backupIds = rows.map((r) => r.backup_message_id).filter((id) => id > 0);
    if (mainIds.length > 0) {
      await client.deleteMessages(config.mainChannelId, mainIds, { revoke: true }).catch(() => {});
    }
    if (backupIds.length > 0) {
      await client.deleteMessages(config.backupChannelId, backupIds, { revoke: true }).catch(() => {});
    }
  } catch {
    // ignore cleanup failures
  }
  db.prepare("DELETE FROM parts WHERE file_id = ?").run(fileId);
}

/**
 * Encrypts the current rolling slice file on disk, sends it to Telegram main + backup,
 * records it in `parts`, and truncates the temp file back to 0 bytes so peak server disk
 * stays capped at ~1.9 GB even for 8 GB+ uploads.
 */
async function flushSliceToTelegram(
  db: DatabaseSync,
  config: AppConfig,
  row: {
    id: string;
    user_id: number;
    file_id: number;
    total_size: number;
    flushed_bytes: number;
    next_part_index: number;
    temp_path: string;
  },
): Promise<void> {
  activeJobs.add(row.id);
  const partEncPath = `${row.temp_path}.p${row.next_part_index}.enc`;
  let uploadedMainId: number | null = null;
  let uploadedBackupId: number | null = null;
  let clientRef: any = null;
  try {
    const st = await fsp.stat(row.temp_path);
    if (st.size <= 0) {
      db.prepare("UPDATE uploads SET stage = 'uploading' WHERE id = ?").run(row.id);
      return;
    }

    // Detect MIME from the very first slice before flushing it away.
    if (row.next_part_index === 0) {
      const mimeType = await detectMimeFromMagicBytes(row.temp_path);
      if (mimeType) {
        db.prepare("UPDATE files SET mime_type = ? WHERE id = ?").run(mimeType, row.file_id);
      }
    }

    const masterKey = getFileEncryptionMasterKey(config.dbBackupKey);
    const { encryptedSize } = await encryptFileRangeChunked(
      row.temp_path,
      0,
      st.size,
      partEncPath,
      masterKey,
    );

    const totalPartsEst = Math.max(1, Math.ceil(row.total_size / PART_PLAIN_SIZE));
    const opaqueFileName = `sl_u${row.user_id}_f${row.file_id}_p${row.next_part_index}.bin`;
    const opaqueTag = `SkyLocker · User #${row.user_id} · File #${row.file_id} · Part ${row.next_part_index + 1}/${totalPartsEst}\n#u${row.user_id} #f${row.file_id}`;
    const customFile = new tgUploads.CustomFile(opaqueFileName, encryptedSize, partEncPath);

    const { mainId, backupId } = await runWithBotPool(
      config,
      `flush part ${row.next_part_index}`,
      async (client) => {
        clientRef = client;
        const mainMessage = await client.sendFile(config.mainChannelId, {
          file: customFile,
          forceDocument: true,
          caption: opaqueTag,
        });
        if (!mainMessage?.id || !mainMessage.media) {
          throw new Error(`Telegram did not confirm part ${row.next_part_index + 1}.`);
        }
        const backupMessage = await client.sendFile(config.backupChannelId, {
          file: mainMessage.media,
          caption: opaqueTag,
        });
        if (!backupMessage?.id) {
          throw new Error(`Telegram did not confirm backup for part ${row.next_part_index + 1}.`);
        }
        return { mainId: mainMessage.id, backupId: backupMessage.id };
      },
    );
    uploadedMainId = mainId;
    uploadedBackupId = backupId;

    const newFlushed = row.flushed_bytes + st.size;
    const newPartIndex = row.next_part_index + 1;

    db.exec("BEGIN IMMEDIATE");
    db.prepare(
      `INSERT INTO parts (file_id, "index", main_message_id, backup_message_id, size)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(row.file_id, row.next_part_index, uploadedMainId, uploadedBackupId, st.size);
    db.prepare(
      `UPDATE uploads
       SET flushed_bytes = ?, next_part_index = ?, tg_uploaded_bytes = ?, stage = 'uploading', error_message = NULL
       WHERE id = ?`,
    ).run(newFlushed, newPartIndex, newFlushed, row.id);
    db.exec("COMMIT");

    // Truncate the temp buffer back to 0 so the next slice reuses the exact same disk budget.
    await fsp.truncate(row.temp_path, 0);
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    if (clientRef) {
      if (uploadedMainId) {
        await clientRef.deleteMessages(config.mainChannelId, [uploadedMainId], { revoke: true }).catch(() => {});
      }
      if (uploadedBackupId) {
        await clientRef.deleteMessages(config.backupChannelId, [uploadedBackupId], { revoke: true }).catch(() => {});
      }
    }
    await deleteRecordedParts(db, config, row.file_id);
    const message = err instanceof Error ? err.message : "Could not save part to Telegram.";
    db.prepare("UPDATE files SET status = 'failed' WHERE id = ?").run(row.file_id);
    db.prepare("UPDATE uploads SET stage = 'failed', error_message = ? WHERE id = ?").run(
      message,
      row.id,
    );
    releaseTempSpace(row.id);
    await fsp.rm(row.temp_path, { force: true }).catch(() => {});
    console.error("[uploads] slice flush error:", message);
  } finally {
    activeJobs.delete(row.id);
    await fsp.rm(partEncPath, { force: true }).catch(() => {});
  }
}

const uploadRuntimeMeta = new Map<
  string,
  { cooldownUntilMs: number | null; stageUpdatedAt: number; queued: boolean }
>();

export function setUploadRuntimeMeta(
  uploadId: string,
  cooldownUntilMs: number | null,
  queued = false,
  now = Date.now(),
): void {
  uploadRuntimeMeta.set(uploadId, { cooldownUntilMs, stageUpdatedAt: now, queued });
}

export function getUploadRuntimeMeta(
  uploadId: string,
): { cooldownUntilMs: number | null; stageUpdatedAt: number; queued: boolean } | undefined {
  return uploadRuntimeMeta.get(uploadId);
}

async function runTelegramSaveJob(
  db: DatabaseSync,
  config: AppConfig,
  row: {
    id: string;
    user_id: number;
    file_id: number;
    name: string;
    total_size: number;
    flushed_bytes?: number;
    next_part_index?: number;
    temp_path: string;
  },
): Promise<void> {
  activeJobs.add(row.id);
  const flushedBytes = row.flushed_bytes ?? 0;
  const startPartIndex = row.next_part_index ?? 0;
  const uploadedMainIds: number[] = [];
  const uploadedBackupIds: number[] = [];
  let currentPartEncPath: string | null = null;
  let clientRef: any = null;
  try {
    const st = await fsp.stat(row.temp_path);
    if (flushedBytes + st.size !== row.total_size) {
      throw new Error("Temporary upload file size does not match expected size.");
    }

    db.prepare("UPDATE files SET status = 'saving' WHERE id = ?").run(row.file_id);
    db.prepare(
      "UPDATE uploads SET stage = 'hashing', tg_uploaded_bytes = ?, error_message = NULL WHERE id = ?",
    ).run(flushedBytes, row.id);
    setUploadRuntimeMeta(row.id, null);

    // Single-part files compute exact SHA-256 directly; rolled multi-part files keep MIME from slice 0.
    const sha256 = flushedBytes === 0 ? await computeFileSha256(row.temp_path) : null;
    const detectedMime =
      startPartIndex === 0 ? await detectMimeFromMagicBytes(row.temp_path) : null;

    const masterKey = getFileEncryptionMasterKey(config.dbBackupKey);
    // Select the least-busy healthy bot from the multi-bot pool (falls back to single bot).
    // Report bot cooldown stage and exact deadline instead of staying on "hashing".
    const client = await runWithBotPool(config, "upload-job", async (pooledClient) => pooledClient, {
      onWait: (_waitMs, cooldownUntilMs) => {
        db.prepare("UPDATE uploads SET stage = 'waiting_bot' WHERE id = ?").run(row.id);
        setUploadRuntimeMeta(row.id, cooldownUntilMs);
      },
    });
    setUploadRuntimeMeta(row.id, null);
    clientRef = client;

    // Upload the remaining buffer (normally 1 final slice ≤ 1,900 MiB, or multiple if > 1,900 MiB).
    const sliceParts = Math.max(1, Math.ceil(st.size / PART_PLAIN_SIZE));
    const totalPartsEst = startPartIndex + sliceParts;
    const insertedParts: Array<{ index: number; mainId: number; backupId: number; size: number }> = [];
    let completedPlainBytes = flushedBytes;
    let lastReportedBytes = flushedBytes - 1;

    for (let i = 0; i < sliceParts; i++) {
      const partIndex = startPartIndex + i;
      const partOffset = i * PART_PLAIN_SIZE;
      const partPlainSize = Math.min(PART_PLAIN_SIZE, st.size - partOffset);
      currentPartEncPath = `${row.temp_path}.p${partIndex}.enc`;

      db.prepare("UPDATE uploads SET stage = 'encrypting' WHERE id = ?").run(row.id);
      setUploadRuntimeMeta(row.id, null);

      const { encryptedSize } = await encryptFileRangeChunked(
        row.temp_path,
        partOffset,
        partPlainSize,
        currentPartEncPath,
        masterKey,
      );

      db.prepare(
        "UPDATE uploads SET stage = 'uploading_main', tg_uploaded_bytes = ? WHERE id = ?",
      ).run(completedPlainBytes, row.id);
      setUploadRuntimeMeta(row.id, null);

      const opaqueFileName = `sl_u${row.user_id}_f${row.file_id}_p${partIndex}.bin`;
      const opaqueTag =
        totalPartsEst === 1
          ? `SkyLocker · User #${row.user_id} · File #${row.file_id} · Part 0\n#u${row.user_id} #f${row.file_id}`
          : `SkyLocker · User #${row.user_id} · File #${row.file_id} · Part ${partIndex + 1}/${totalPartsEst}\n#u${row.user_id} #f${row.file_id}`;
      const customFile = new tgUploads.CustomFile(
        opaqueFileName,
        encryptedSize,
        currentPartEncPath,
      );

      const mainMessage = await withFloodWaitOnce(
        `upload part ${partIndex}`,
        () => {
          setUploadRuntimeMeta(row.id, null);
          return client.sendFile(config.mainChannelId, {
            file: customFile,
            forceDocument: true,
            caption: opaqueTag,
            progressCallback: (fraction) => {
              const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
              const bytes = completedPlainBytes + Math.round(clamped * partPlainSize);
              if (bytes > lastReportedBytes) {
                lastReportedBytes = bytes;
                db.prepare("UPDATE uploads SET tg_uploaded_bytes = ? WHERE id = ?").run(
                  bytes,
                  row.id,
                );
              }
            },
          });
        },
        {
          onFloodWait: (_waitSeconds, cooldownUntilMs) => {
            setUploadRuntimeMeta(row.id, cooldownUntilMs);
          },
        },
      );

      if (!mainMessage?.id || !mainMessage.media) {
        throw new Error(`Telegram did not confirm uploaded part ${partIndex + 1}/${totalPartsEst}.`);
      }
      uploadedMainIds.push(mainMessage.id);

      await fsp.rm(currentPartEncPath, { force: true }).catch(() => {});
      currentPartEncPath = null;

      insertedParts.push({
        index: partIndex,
        mainId: mainMessage.id,
        backupId: 0,
        size: partPlainSize,
      });
      completedPlainBytes += partPlainSize;
    }

    db.exec("BEGIN IMMEDIATE");
    const insertPartStmt = db.prepare(
      `INSERT INTO parts (file_id, "index", main_message_id, backup_message_id, size, mirror_status)
       VALUES (?, ?, ?, ?, ?, 'pending')`,
    );
    for (const p of insertedParts) {
      insertPartStmt.run(row.file_id, p.index, p.mainId, p.backupId, p.size);
    }
    if (detectedMime) {
      db.prepare(
        "UPDATE files SET status = 'saved', sha256 = ?, mime_type = ?, encrypted = 1 WHERE id = ?",
      ).run(sha256, detectedMime, row.file_id);
    } else {
      db.prepare(
        "UPDATE files SET status = 'saved', sha256 = COALESCE(?, sha256), encrypted = 1 WHERE id = ?",
      ).run(sha256, row.file_id);
    }

    // Safe Replace: only move the old file to Trash AFTER the new file is completely saved.
    const replaceMeta = db
      .prepare("SELECT replace_file_id AS replaceFileId FROM uploads WHERE id = ?")
      .get(row.id) as { replaceFileId: number | null } | undefined;
    if (replaceMeta?.replaceFileId) {
      const oldFile = db
        .prepare(
          "SELECT id, name, folder_id AS folderId FROM files WHERE id = ? AND user_id = ? AND status = 'saved'",
        )
        .get(replaceMeta.replaceFileId, row.user_id) as
        | { id: number; name: string; folderId: number | null }
        | undefined;
      if (oldFile && oldFile.id !== row.file_id) {
        db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(oldFile.id);
        db.prepare(
          "UPDATE files SET status = 'trash', deleted_at = ?, folder_id = NULL WHERE id = ? AND user_id = ?",
        ).run(Date.now(), oldFile.id, row.user_id);
        // Restore the target's exact name onto the replacement file now that the slot is free.
        db.prepare("UPDATE files SET name = ? WHERE id = ? AND user_id = ?").run(
          oldFile.name,
          row.file_id,
          row.user_id,
        );
      }
    }

    db.prepare(
      "UPDATE uploads SET stage = 'saved', tg_uploaded_bytes = ?, error_message = NULL WHERE id = ?",
    ).run(row.total_size, row.id);
    db.exec("COMMIT");
    logActivity(db, row.user_id, "uploaded", row.name);
    // Copy newly uploaded parts to BACKUP_CHANNEL_ID in the background so users never wait.
    void resumePendingMirrors(db, config);
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    if (clientRef) {
      if (uploadedMainIds.length > 0) {
        await clientRef
          .deleteMessages(config.mainChannelId, uploadedMainIds, { revoke: true })
          .catch(() => {});
      }
      if (uploadedBackupIds.length > 0) {
        await clientRef
          .deleteMessages(config.backupChannelId, uploadedBackupIds, { revoke: true })
          .catch(() => {});
      }
    }
    await deleteRecordedParts(db, config, row.file_id);
    const message =
      err instanceof Error ? err.message : "Upload to Telegram failed. No file was saved.";
    db.prepare("UPDATE files SET status = 'failed' WHERE id = ?").run(row.file_id);
    db.prepare("UPDATE uploads SET stage = 'failed', error_message = ? WHERE id = ?").run(
      message,
      row.id,
    );
    console.error("[uploads] background save error:", message);
  } finally {
    activeJobs.delete(row.id);
    uploadRuntimeMeta.delete(row.id);
    releaseTempSpace(row.id);
    await fsp.rm(row.temp_path, { force: true }).catch(() => {});
    if (currentPartEncPath) {
      await fsp.rm(currentPartEncPath, { force: true }).catch(() => {});
    }
  }
}

export function getSafePreviewMime(name: string, detectedMime: string | null): string | null {
  const mime = (detectedMime || "").toLowerCase();
  const safeDirect = new Set([
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "video/mp4",
    "video/webm",
    "audio/mpeg",
    "application/pdf",
  ]);
  if (safeDirect.has(mime)) return mime;

  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const byExt: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    mov: "video/mp4",
    mkv: "video/x-matroska",
    ogv: "video/ogg",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    m4a: "audio/mp4",
    flac: "audio/flac",
    pdf: "application/pdf",
    txt: "text/plain; charset=utf-8",
    md: "text/plain; charset=utf-8",
    csv: "text/plain; charset=utf-8",
    json: "text/plain; charset=utf-8",
    log: "text/plain; charset=utf-8",
  };
  return byExt[ext] ?? null;
}

export function createFilesRouter(
  db: DatabaseSync,
  config: AppConfig,
  options?: { deleter?: DeleteChannelsFn },
): Router {
  const router = express.Router();
  const auth = requireAuth(db);
  const tmpUploadsDir = path.join(config.tmpDir, "uploads");
  fs.mkdirSync(tmpUploadsDir, { recursive: true });
  const deleter = options?.deleter;

  const activeFileNamesInFolder = (
    userId: number,
    folderId: number | null,
    excludeFileId?: number,
  ): string[] => {
    const exclude = excludeFileId ?? -1;
    const rows = (
      folderId === null
        ? db
            .prepare(
              `SELECT name FROM files
               WHERE user_id = ? AND folder_id IS NULL AND id != ?
                 AND status NOT IN ('trash', 'deleting')`,
            )
            .all(userId, exclude)
        : db
            .prepare(
              `SELECT name FROM files
               WHERE user_id = ? AND folder_id = ? AND id != ?
                 AND status NOT IN ('trash', 'deleting')`,
            )
            .all(userId, folderId, exclude)
    ) as Array<{ name: string }>;
    return rows.map((row) => row.name);
  };

  const resolveUniqueFileName = (
    userId: number,
    folderId: number | null,
    desired: string,
    excludeFileId?: number,
  ): string =>
    uniqueFileName(desired, activeFileNamesInFolder(userId, folderId, excludeFileId));

  const uploadInitLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 60,
    message: "Upload request limit reached for this network. Please wait before trying again.",
  });

  // List logged-in user's folders with verified file counts.
  const DEFAULT_FOLDERS = ["Photos", "Videos", "Documents", "Music"] as const;

  function getUserFolderTree(userId: number): FolderTreeRow[] {
    return db
      .prepare("SELECT id, parent_id AS parentId FROM folders WHERE user_id = ? AND deleted_at IS NULL")
      .all(userId) as unknown as FolderTreeRow[];
  }

  function parseParentId(raw: unknown): number | null | "invalid" {
    if (raw === null || raw === undefined || raw === "") return null;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : "invalid";
  }

  router.get("/folders", auth, (req, res) => {
    const user = req.user!;
    // Seed pre-made default folders ONCE per user so deleting one later keeps it deleted.
    const seedRow = db
      .prepare("SELECT default_folders_seeded AS seeded FROM users WHERE id = ?")
      .get(user.id) as { seeded: number } | undefined;
    if (seedRow && !seedRow.seeded) {
      db.exec("BEGIN IMMEDIATE");
      const now = Date.now();
      const existsStmt = db.prepare(
        "SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL AND LOWER(name) = LOWER(?)",
      );
      const insertStmt = db.prepare(
        "INSERT INTO folders (user_id, name, parent_id, created_at) VALUES (?, ?, NULL, ?)",
      );
      for (const name of DEFAULT_FOLDERS) {
        if (!existsStmt.get(user.id, name)) {
          insertStmt.run(user.id, name, now);
        }
      }
      db.prepare("UPDATE users SET default_folders_seeded = 1 WHERE id = ?").run(user.id);
      db.exec("COMMIT");
    }

    const folders = db
      .prepare(
        `SELECT f.id, f.name, f.parent_id AS parentId, f.created_at AS createdAt, f.pinned AS pinned,
                f.encrypted AS encrypted, f.enc_verify AS encVerify,
                (SELECT COUNT(DISTINCT fl.id)
                 FROM files fl
                 JOIN parts p ON p.file_id = fl.id
                 WHERE fl.folder_id = f.id AND fl.status = 'saved') AS fileCount,
                (SELECT COUNT(*) FROM folders c
                 WHERE c.parent_id = f.id AND c.user_id = f.user_id AND c.deleted_at IS NULL) AS subfolderCount
         FROM folders f
         WHERE f.user_id = ? AND f.deleted_at IS NULL
         ORDER BY LOWER(f.name) ASC`,
      )
      .all(user.id) as Array<{
      id: number;
      name: string;
      parentId: number | null;
      createdAt: number;
      pinned: number;
      encrypted: number;
      encVerify: string | null;
      fileCount: number;
      subfolderCount: number;
    }>;
    res.json({
      folders: folders.map((f) => ({
        ...f,
        pinned: Boolean(f.pinned),
        encrypted: Boolean(f.encrypted),
      })),
    });
  });

  router.post("/folders", auth, (req, res) => {
    const user = req.user!;
    const name = typeof req.body?.name === "string" ? sanitizeFolderName(req.body.name) : "";
    if (!name) {
      res.status(400).json({ error: "Please enter a folder name." });
      return;
    }

    const parsedParent = parseParentId(req.body?.parentId);
    if (parsedParent === "invalid") {
      res.status(400).json({ error: "Invalid parent folder ID." });
      return;
    }
    const parentId = parsedParent;
    const rows = getUserFolderTree(user.id);
    if (parentId !== null && !rows.some((r) => r.id === parentId)) {
      res.status(404).json({ error: "Parent folder not found." });
      return;
    }
    const placement = validateFolderPlacement(rows, { folderId: null, parentId });
    if (!placement.ok) {
      res.status(400).json({ error: placement.error });
      return;
    }

    const existing = db
      .prepare(
        "SELECT id FROM folders WHERE user_id = ? AND parent_id IS ? AND LOWER(name) = LOWER(?)",
      )
      .get(user.id, parentId, name) as { id: number } | undefined;
    if (existing) {
      res.status(409).json({ error: "You already have a folder with that name here." });
      return;
    }

    const encrypted = req.body?.encrypted === true ? 1 : 0;
    const rawVerify =
      encrypted && typeof req.body?.encVerify === "string" ? req.body.encVerify.trim() : null;
    if (encrypted && (!rawVerify || rawVerify.length > 2048)) {
      res.status(400).json({ error: "Missing folder encryption verifier." });
      return;
    }

    const now = Date.now();
    const inserted = db
      .prepare(
        "INSERT INTO folders (user_id, name, parent_id, encrypted, enc_verify, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(user.id, name, parentId, encrypted, rawVerify, now);
    res.status(201).json({
      folder: {
        id: Number(inserted.lastInsertRowid),
        name,
        parentId,
        createdAt: now,
        fileCount: 0,
        subfolderCount: 0,
        pinned: false,
        encrypted: Boolean(encrypted),
        encVerify: rawVerify,
      },
    });
  });

  router.patch("/folders/:id", auth, (req, res) => {
    const user = req.user!;
    const folderId = Number(req.params.id);
    const hasName = typeof req.body?.name === "string";
    const hasPinned = typeof req.body?.pinned === "boolean";
    const hasParent = Object.prototype.hasOwnProperty.call(req.body ?? {}, "parentId");
    const name = hasName ? sanitizeFolderName(req.body.name) : "";
    if (!Number.isInteger(folderId) || folderId <= 0) {
      res.status(400).json({ error: "Invalid folder ID." });
      return;
    }
    if (!hasName && !hasPinned && !hasParent) {
      res.status(400).json({ error: "Nothing to update." });
      return;
    }
    if (hasName && !name) {
      res.status(400).json({ error: "Please enter a folder name." });
      return;
    }

    const folder = db
      .prepare("SELECT id, name, pinned, parent_id AS parentId FROM folders WHERE id = ? AND user_id = ?")
      .get(folderId, user.id) as
      | { id: number; name: string; pinned: number; parentId: number | null }
      | undefined;
    if (!folder) {
      res.status(404).json({ error: "Folder not found." });
      return;
    }

    const rows = getUserFolderTree(user.id);
    let nextParentId = folder.parentId;
    if (hasParent) {
      const parsedParent = parseParentId(req.body?.parentId);
      if (parsedParent === "invalid") {
        res.status(400).json({ error: "Invalid parent folder ID." });
        return;
      }
      if (parsedParent !== null && !rows.some((r) => r.id === parsedParent)) {
        res.status(404).json({ error: "Parent folder not found." });
        return;
      }
      const placement = validateFolderPlacement(rows, {
        folderId,
        parentId: parsedParent,
      });
      if (!placement.ok) {
        res.status(400).json({ error: placement.error });
        return;
      }
      nextParentId = parsedParent;
    }

    const nextName = hasName ? name : folder.name;
    if (hasName || hasParent) {
      const duplicate = db
        .prepare(
          "SELECT id FROM folders WHERE user_id = ? AND parent_id IS ? AND LOWER(name) = LOWER(?) AND id != ?",
        )
        .get(user.id, nextParentId, nextName, folderId) as { id: number } | undefined;
      if (duplicate) {
        res.status(409).json({ error: "You already have a folder with that name here." });
        return;
      }
    }

    const nextPinned = hasPinned ? (req.body.pinned ? 1 : 0) : folder.pinned;
    db.prepare(
      "UPDATE folders SET name = ?, pinned = ?, parent_id = ? WHERE id = ? AND user_id = ?",
    ).run(nextName, nextPinned, nextParentId, folderId, user.id);
    res.json({
      ok: true,
      id: folderId,
      name: nextName,
      pinned: Boolean(nextPinned),
      parentId: nextParentId,
    });
  });

  router.delete("/folders/:id", auth, (req, res) => {
    const user = req.user!;
    const folderId = Number(req.params.id);
    const deleteFiles = req.query.deleteFiles === "1" || req.query.deleteFiles === "true";
    if (!Number.isInteger(folderId) || folderId <= 0) {
      res.status(400).json({ error: "Invalid folder ID." });
      return;
    }

    db.exec("BEGIN IMMEDIATE");
    const folder = db
      .prepare("SELECT id, name, parent_id AS parentId FROM folders WHERE id = ? AND user_id = ?")
      .get(folderId, user.id) as
      | { id: number; name: string; parentId: number | null }
      | undefined;
    if (!folder) {
      db.exec("ROLLBACK");
      res.status(404).json({ error: "Folder not found." });
      return;
    }

    // Child folders stay safe by moving up to the deleted folder's parent (or top level).
    db.prepare("UPDATE folders SET parent_id = ? WHERE user_id = ? AND parent_id = ?").run(
      folder.parentId,
      user.id,
      folderId,
    );
    db.prepare("UPDATE folder_shares SET revoked = 1 WHERE folder_id = ?").run(folderId);

    let trashedCount = 0;
    if (deleteFiles) {
      const now = Date.now();
      const inside = db
        .prepare(
          "SELECT id FROM files WHERE user_id = ? AND folder_id = ? AND status = 'saved'",
        )
        .all(user.id, folderId) as Array<{ id: number }>;
      const revokeStmt = db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?");
      const trashStmt = db.prepare(
        "UPDATE files SET status = 'trash', deleted_at = ?, folder_id = NULL WHERE id = ? AND user_id = ?",
      );
      for (const f of inside) {
        revokeStmt.run(f.id);
        trashStmt.run(now, f.id, user.id);
        trashedCount++;
      }
      // Files already in Trash stay in Trash. Saved files whose folder was deleted
      // move up to the deleted folder's parent (or top level).
      db.prepare(
        "UPDATE files SET folder_id = ? WHERE user_id = ? AND folder_id = ? AND status != 'trash'",
      ).run(folder.parentId, user.id, folderId);
    } else {
      db.prepare("UPDATE files SET folder_id = ? WHERE user_id = ? AND folder_id = ?").run(
        folder.parentId,
        user.id,
        folderId,
      );
    }

    db.prepare("DELETE FROM folders WHERE id = ? AND user_id = ?").run(folderId, user.id);
    db.exec("COMMIT");

    res.json({ ok: true, trashedCount });
  });

  // List trashed root folders for the logged-in user (whole-tree Trash).
  router.get("/folders/trash", auth, (req, res) => {
    const user = req.user!;
    const rows = db
      .prepare(
        `SELECT f.id, f.name, f.parent_id AS parentId, f.deleted_at AS deletedAt,
                (SELECT COUNT(*) FROM folders c WHERE c.user_id = f.user_id AND c.trash_root_id = f.id AND c.id != f.id) AS subfolderCount,
                (SELECT COUNT(*) FROM files fl WHERE fl.user_id = f.user_id AND fl.status = 'trash' AND fl.folder_id IN (
                  SELECT c2.id FROM folders c2 WHERE c2.user_id = f.user_id AND c2.trash_root_id = f.id
                )) AS fileCount
         FROM folders f
         WHERE f.user_id = ? AND f.deleted_at IS NOT NULL AND f.trash_root_id = f.id
         ORDER BY f.deleted_at DESC`,
      )
      .all(user.id);
    res.json({ folders: rows });
  });

  // Move a folder and its entire subtree (child folders + saved files) to Trash.
  router.post("/folders/:id/trash", auth, (req, res) => {
    const user = req.user!;
    const folderId = Number(req.params.id);
    if (!Number.isInteger(folderId) || folderId <= 0) {
      res.status(400).json({ error: "Invalid folder ID." });
      return;
    }

    db.exec("BEGIN IMMEDIATE");
    const folder = db
      .prepare("SELECT id, name FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
      .get(folderId, user.id) as { id: number; name: string } | undefined;
    if (!folder) {
      db.exec("ROLLBACK");
      res.status(404).json({ error: "Folder not found." });
      return;
    }

    const activeRows = getUserFolderTree(user.id);
    const treeIds = [folderId, ...getDescendantFolderIds(activeRows, folderId)];
    const now = Date.now();

    const trashFolderStmt = db.prepare(
      "UPDATE folders SET deleted_at = ?, trash_root_id = ?, pinned = 0 WHERE id = ? AND user_id = ?",
    );
    const revokeFolderShareStmt = db.prepare(
      "UPDATE folder_shares SET revoked = 1 WHERE folder_id = ?",
    );
    const filesInFolderStmt = db.prepare(
      "SELECT id FROM files WHERE user_id = ? AND folder_id = ? AND status = 'saved'",
    );
    const revokeFileShareStmt = db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?");
    const trashFileStmt = db.prepare(
      "UPDATE files SET status = 'trash', deleted_at = ? WHERE id = ? AND user_id = ?",
    );

    let trashedFiles = 0;
    for (const fid of treeIds) {
      trashFolderStmt.run(now, folderId, fid, user.id);
      revokeFolderShareStmt.run(fid);
      const inside = filesInFolderStmt.all(user.id, fid) as Array<{ id: number }>;
      for (const f of inside) {
        revokeFileShareStmt.run(f.id);
        trashFileStmt.run(now, f.id, user.id);
        trashedFiles++;
      }
    }
    db.exec("COMMIT");
    logActivity(db, user.id, "trashed", folder.name);
    res.json({ ok: true, trashedFolders: treeIds.length, trashedFiles });
  });

  // Restore a trashed folder tree back to its original parent (or top level if parent is gone/trashed).
  router.post("/folders/:id/restore", auth, (req, res) => {
    const user = req.user!;
    const folderId = Number(req.params.id);
    if (!Number.isInteger(folderId) || folderId <= 0) {
      res.status(400).json({ error: "Invalid folder ID." });
      return;
    }

    db.exec("BEGIN IMMEDIATE");
    const root = db
      .prepare(
        "SELECT id, name, parent_id AS parentId FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL",
      )
      .get(folderId, user.id) as { id: number; name: string; parentId: number | null } | undefined;
    if (!root) {
      db.exec("ROLLBACK");
      res.status(404).json({ error: "Trashed folder not found." });
      return;
    }

    // If original parent is missing or still in Trash, restore to top level.
    let targetParentId: number | null = root.parentId;
    if (targetParentId !== null) {
      const parentAlive = db
        .prepare("SELECT id FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
        .get(targetParentId, user.id) as { id: number } | undefined;
      if (!parentAlive) targetParentId = null;
    }

    // Avoid duplicate sibling name where it's restored.
    let nextRootName = root.name;
    const siblingExists = db
      .prepare(
        "SELECT id FROM folders WHERE user_id = ? AND deleted_at IS NULL AND parent_id IS ? AND LOWER(name) = LOWER(?) AND id != ?",
      )
      .get(user.id, targetParentId, nextRootName, root.id) as { id: number } | undefined;
    if (siblingExists) {
      for (let i = 2; i < 1000; i++) {
        const candidate = `${root.name} (${i})`.slice(0, 80);
        const dup = db
          .prepare(
            "SELECT id FROM folders WHERE user_id = ? AND deleted_at IS NULL AND parent_id IS ? AND LOWER(name) = LOWER(?)",
          )
          .get(user.id, targetParentId, candidate) as { id: number } | undefined;
        if (!dup) {
          nextRootName = candidate;
          break;
        }
      }
    }

    const subtree = db
      .prepare("SELECT id FROM folders WHERE user_id = ? AND trash_root_id = ?")
      .all(user.id, root.id) as Array<{ id: number }>;
    const subtreeIds = subtree.length > 0 ? subtree.map((r) => r.id) : [root.id];

    const restoreFolderStmt = db.prepare(
      "UPDATE folders SET deleted_at = NULL, trash_root_id = NULL WHERE id = ? AND user_id = ?",
    );
    const restoreFilesStmt = db.prepare(
      "UPDATE files SET status = 'saved', deleted_at = NULL WHERE user_id = ? AND folder_id = ? AND status = 'trash'",
    );

    let restoredFiles = 0;
    for (const fid of subtreeIds) {
      restoreFolderStmt.run(fid, user.id);
      const r = restoreFilesStmt.run(user.id, fid);
      restoredFiles += Number(r.changes ?? 0);
    }
    db.prepare("UPDATE folders SET parent_id = ?, name = ? WHERE id = ? AND user_id = ?").run(
      targetParentId,
      nextRootName,
      root.id,
      user.id,
    );
    db.exec("COMMIT");

    res.json({
      ok: true,
      restoredToTopLevel: targetParentId === null && root.parentId !== null,
      restoredFolders: subtreeIds.length,
      restoredFiles,
      name: nextRootName,
    });
  });

  // Recent activity feed for the logged-in user (last 30 events).
  router.get("/activity", auth, (req, res) => {
    const user = req.user!;
    const items = db
      .prepare(
        `SELECT id, action, target_name AS targetName, created_at AS createdAt
         FROM activity
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT 30`,
      )
      .all(user.id);
    res.json({ activity: items });
  });

  // Clear all recent activity events for the logged-in user only.
  router.delete("/activity", auth, (req, res) => {
    const user = req.user!;
    db.prepare("DELETE FROM activity WHERE user_id = ?").run(user.id);
    res.json({ ok: true });
  });

  // List verified saved files + exact quota breakdown.
  router.get("/files", auth, (req, res) => {
    const user = req.user!;
    const folderParam = typeof req.query.folderId === "string" ? req.query.folderId : "";

    let files;
    if (folderParam === "trash") {
      files = db
        .prepare(
          `SELECT f.id, f.folder_id AS folderId, f.name,
                  SUM(p.size) AS size, f.sha256, f.mime_type AS mimeType, f.status,
                  f.created_at AS createdAt, f.deleted_at AS deletedAt, f.expires_at AS expiresAt,
                  f.client_encrypted AS clientEncrypted,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.source_modified_at END AS sourceModifiedAt,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.captured_at END AS capturedAt,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.capture_source END AS captureSource
           FROM files f
           JOIN parts p ON p.file_id = f.id
           WHERE f.user_id = ? AND f.status IN ('trash', 'deleting')
           GROUP BY f.id
           ORDER BY COALESCE(f.deleted_at, f.created_at) DESC`,
        )
        .all(user.id);
    } else if (folderParam === "root") {
      files = db
        .prepare(
          `SELECT f.id, f.folder_id AS folderId, f.name,
                  SUM(p.size) AS size, f.sha256, f.mime_type AS mimeType, f.status,
                  f.created_at AS createdAt, f.expires_at AS expiresAt,
                  f.client_encrypted AS clientEncrypted,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.source_modified_at END AS sourceModifiedAt,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.captured_at END AS capturedAt,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.capture_source END AS captureSource
           FROM files f
           JOIN parts p ON p.file_id = f.id
           WHERE f.user_id = ? AND f.status = 'saved' AND f.folder_id IS NULL
           GROUP BY f.id
           ORDER BY f.created_at DESC`,
        )
        .all(user.id);
    } else if (folderParam && /^\d+$/.test(folderParam)) {
      files = db
        .prepare(
          `SELECT f.id, f.folder_id AS folderId, f.name,
                  SUM(p.size) AS size, f.sha256, f.mime_type AS mimeType, f.status,
                  f.created_at AS createdAt, f.expires_at AS expiresAt,
                  f.client_encrypted AS clientEncrypted,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.source_modified_at END AS sourceModifiedAt,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.captured_at END AS capturedAt,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.capture_source END AS captureSource
           FROM files f
           JOIN parts p ON p.file_id = f.id
           WHERE f.user_id = ? AND f.status = 'saved' AND f.folder_id = ?
           GROUP BY f.id
           ORDER BY f.created_at DESC`,
        )
        .all(user.id, Number(folderParam));
    } else {
      files = db
        .prepare(
          `SELECT f.id, f.folder_id AS folderId, f.name,
                  SUM(p.size) AS size, f.sha256, f.mime_type AS mimeType, f.status,
                  f.created_at AS createdAt, f.expires_at AS expiresAt,
                  f.client_encrypted AS clientEncrypted,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.source_modified_at END AS sourceModifiedAt,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.captured_at END AS capturedAt,
                  CASE WHEN f.client_encrypted = 1 THEN NULL ELSE f.capture_source END AS captureSource
           FROM files f
           JOIN parts p ON p.file_id = f.id
           WHERE f.user_id = ? AND f.status = 'saved'
           GROUP BY f.id
           ORDER BY f.created_at DESC`,
        )
        .all(user.id);
    }

    files = (files as Array<Record<string, unknown>>).map((f) => ({
      ...f,
      clientEncrypted: Boolean(f.clientEncrypted),
    }));

    // The owner account always has unlimited storage.
    const quotaBytes = user.role === "owner" ? 0 : user.quota_bytes;
    const stats = getUserStorageStats(db, user.id, quotaBytes);
    res.json({
      files,
      ...stats,
      maxFileSize: MAX_FILE_SIZE,
    });
  });

  // Metadata-only rename and/or move a saved file (never re-uploads to Telegram).
  router.patch("/files/:id", auth, (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    const fileRow = db
      .prepare("SELECT id, name, folder_id FROM files WHERE id = ? AND user_id = ? AND status = 'saved'")
      .get(fileId, user.id) as { id: number; name: string; folder_id: number | null } | undefined;
    if (!fileRow) {
      res.status(404).json({ error: "File not found." });
      return;
    }

    let desiredName = fileRow.name;
    let explicitRename = false;
    if (req.body?.name !== undefined) {
      if (typeof req.body.name !== "string" || !req.body.name.trim()) {
        res.status(400).json({ error: "Please enter a valid file name." });
        return;
      }
      desiredName = sanitizeFileName(req.body.name);
      explicitRename = desiredName !== fileRow.name;
    }

    let nextFolderId: number | null = fileRow.folder_id;
    if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "folderId")) {
      const rawFolderId = req.body?.folderId;
      if (rawFolderId === null || rawFolderId === undefined || rawFolderId === "") {
        nextFolderId = null;
      } else {
        const parsed = Number(rawFolderId);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          res.status(400).json({ error: "Invalid folder ID." });
          return;
        }
        const folder = db
          .prepare("SELECT id FROM folders WHERE id = ? AND user_id = ?")
          .get(parsed, user.id) as { id: number } | undefined;
        if (!folder) {
          res.status(404).json({ error: "Target folder not found." });
          return;
        }
        nextFolderId = parsed;
      }
    }

    let nextName: string;
    if (explicitRename) {
      const collision = activeFileNamesInFolder(user.id, nextFolderId, fileId).some(
        (existing) => existing.trim().toLowerCase() === desiredName.trim().toLowerCase(),
      );
      if (collision) {
        res.status(409).json({
          error: `A file named "${desiredName}" already exists in this folder. Please choose another name.`,
        });
        return;
      }
      nextName = desiredName;
    } else if (nextFolderId !== fileRow.folder_id) {
      // Moving into a folder that already has this name: auto-rename safely.
      nextName = resolveUniqueFileName(user.id, nextFolderId, desiredName, fileId);
    } else {
      nextName = fileRow.name;
    }

    db.prepare("UPDATE files SET name = ?, folder_id = ? WHERE id = ? AND user_id = ?").run(
      nextName,
      nextFolderId,
      fileId,
      user.id,
    );
    if (nextName !== fileRow.name) {
      logActivity(db, user.id, "renamed", nextName);
    }
    if (nextFolderId !== fileRow.folder_id) {
      logActivity(db, user.id, "moved", nextName);
    }
    res.json({
      ok: true,
      id: fileId,
      name: nextName,
      originalName: fileRow.name,
      renamed: nextName !== fileRow.name,
      folderId: nextFolderId,
    });
  });

  // Soft-delete: move file to Trash and revoke all active shares immediately.
  router.post("/files/:id/trash", auth, (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    db.exec("BEGIN IMMEDIATE");
    const fileRow = db
      .prepare("SELECT id, name FROM files WHERE id = ? AND user_id = ? AND status = 'saved'")
      .get(fileId, user.id) as { id: number; name: string } | undefined;
    if (!fileRow) {
      db.exec("ROLLBACK");
      res.status(404).json({ error: "File not found." });
      return;
    }

    db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(fileId);
    db.prepare("UPDATE files SET status = 'trash', deleted_at = ? WHERE id = ?").run(
      Date.now(),
      fileId,
    );
    db.exec("COMMIT");
    logActivity(db, user.id, "trashed", fileRow.name);

    res.json({ ok: true });
  });

  // Restore a file from Trash back to active saved files.
  router.post("/files/:id/restore", auth, (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    // Restore and permanent deletion use the same transactional state change;
    // once deletion begins a concurrent restore must not write back 'saved'.
    db.exec("BEGIN IMMEDIATE");
    let targetRow: { id: number; name: string; folder_id: number | null } | undefined;
    let nextName: string;
    try {
      targetRow = db
        .prepare("SELECT id, name, folder_id FROM files WHERE id = ? AND user_id = ? AND status = 'trash'")
        .get(fileId, user.id) as { id: number; name: string; folder_id: number | null } | undefined;
      if (!targetRow) {
        db.exec("ROLLBACK");
        res.status(404).json({ error: "File not found in Trash." });
        return;
      }
      nextName = resolveUniqueFileName(user.id, targetRow.folder_id, targetRow.name, fileId);
      db.prepare("UPDATE files SET status = 'saved', name = ?, deleted_at = NULL WHERE id = ? AND user_id = ? AND status = 'trash'")
        .run(nextName, fileId, user.id);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    logActivity(db, user.id, "restored", nextName);

    res.json({
      ok: true,
      name: nextName,
      originalName: targetRow.name,
      renamed: nextName !== targetRow.name,
    });
  });

  // Empty Trash: permanently delete all trashed + retry-pending rows, continuing past failures.
  router.delete("/files/trash", auth, async (req, res) => {
    const user = req.user!;
    const rows = db
      .prepare(
        `SELECT id FROM files
         WHERE user_id = ? AND status IN ('trash', 'deleting')
         ORDER BY COALESCE(deleted_at, created_at) ASC, id ASC`,
      )
      .all(user.id) as Array<{ id: number }>;

    let deletedCount = 0;
    const failedIds: number[] = [];
    for (const row of rows) {
      try {
        const outcome = await deleteFileSafely(db, config, row.id, user.id, deleter, { trashOnly: true });
        if (outcome === "deleted") deletedCount++;
      } catch (err) {
        failedIds.push(row.id);
        console.error(
          `[empty-trash] file #${row.id} could not be deleted yet:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    const remaining = db
      .prepare(
        "SELECT COUNT(*) AS count FROM files WHERE user_id = ? AND status IN ('trash', 'deleting')",
      )
      .get(user.id) as { count: number };
    const remainingCount = Number(remaining.count);
    const failedCount = failedIds.length;
    const message =
      failedCount > 0
        ? `Deleted ${deletedCount} ${deletedCount === 1 ? "file" : "files"}. ${failedCount} could not be deleted yet and can be retried.`
        : deletedCount > 0
          ? `Emptied Trash: deleted ${deletedCount} ${deletedCount === 1 ? "file" : "files"}.`
          : "Trash is already empty.";

    res.json({
      ok: failedCount === 0,
      deletedCount,
      failedCount,
      failedIds,
      remainingCount,
      message,
    });
  });

  // Permanently delete a trashed file safely: revoke shares + mark 'deleting' first, then delete from BOTH Telegram channels.
  router.delete("/files/:id", auth, async (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    try {
      const outcome = await deleteFileSafely(db, config, fileId, user.id, deleter, { trashOnly: true });
      if (outcome === "not_found") {
        res.status(404).json({ error: "File not found in Trash or deletion already completed." });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      console.error("[delete] error:", err instanceof Error ? err.message : err);
      res.status(502).json({
        error: "File shares were revoked and deletion started, but Telegram failed. Safe to retry delete.",
      });
    }
  });

  // Pre-flight duplicate check by SHA-256 for the signed-in user's saved files.
  router.post("/uploads/check-duplicate", auth, (req, res) => {
    const user = req.user!;
    const raw = typeof req.body?.sha256 === "string" ? req.body.sha256.trim().toLowerCase() : "";
    if (!/^[a-f0-9]{64}$/.test(raw)) {
      res.status(400).json({ error: "Invalid SHA-256 hash." });
      return;
    }
    const existing = db
      .prepare(
        `SELECT id, name, size, created_at AS createdAt
         FROM files
         WHERE user_id = ? AND status = 'saved' AND sha256 = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(user.id, raw) as
      | { id: number; name: string; size: number; createdAt: number }
      | undefined;
    res.json({ duplicate: existing ?? null });
  });

  // Start a resumable chunked upload with atomic quota check.
  router.post("/uploads/init", auth, uploadInitLimiter, async (req, res) => {
    const user = req.user!;
    const rawName = typeof req.body?.name === "string" ? req.body.name : "";
    const size = Number(req.body?.size);

    if (!rawName.trim()) {
      res.status(400).json({ error: "Missing file name." });
      return;
    }
    if (!Number.isInteger(size) || size <= 0) {
      res.status(400).json({ error: "File size must be a positive integer." });
      return;
    }
    if (size > MAX_FILE_SIZE) {
      res.status(400).json({ error: `File is larger than the ${MAX_FILE_SIZE_GB} GB limit.` });
      return;
    }

    // Explicit source-date imports are separate, non-resuming, keep-both
    // transfers. A pinned account protects a batch against session changes.
    const clientEncrypted = req.body?.clientEncrypted === true ? 1 : 0;
    const sourceImport = req.body?.sourceMetadata !== undefined && req.body.sourceMetadata !== null;
    let sourceMetadata;
    try {
      sourceMetadata = normalizeFileSourceMetadata(req.body?.sourceMetadata, Boolean(clientEncrypted));
      if (sourceImport && (clientEncrypted || (req.body?.conflictMode ?? "keep_both") !== "keep_both")) {
        throw new Error("Source-date import only supports unencrypted, keep-both uploads.");
      }
      if (sourceImport && size > PART_PLAIN_SIZE) {
        throw new Error("Source-date imports currently support one 1,900 MiB slice per file.");
      }
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Invalid source metadata." });
      return;
    }
    if (sourceImport && req.body?.sourceImportUserId !== user.id) {
      res.status(409).json({ error: "Source-date import account changed. Reopen the import." });
      return;
    }

    // Per-user hourly upload count sanity limit (env-configurable, generous default 120/hr).
    const maxUploadsPerHour = Math.max(
      10,
      Number(process.env.MAX_UPLOADS_PER_HOUR_PER_USER || 120),
    );
    if (user.role !== "owner") {
      const checkAt = Date.now();
      const windowMs = 60 * 60 * 1000;
      const cutoff = checkAt - windowMs;
      const recentCount = Number(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS c FROM uploads WHERE user_id = ? AND created_at >= ?",
            )
            .get(user.id, cutoff) as { c: number }
        ).c,
      );
      if (recentCount >= maxUploadsPerHour) {
        // More than one record may need to leave the window before there is a
        // slot (e.g. after a lower configured limit). The cutoff is inclusive.
        const limiting = db.prepare(
          `SELECT created_at FROM uploads WHERE user_id = ? AND created_at >= ?
           ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?`,
        ).get(user.id, cutoff, Math.ceil(maxUploadsPerHour) - 1) as { created_at: number } | undefined;
        const retryAfterSeconds = limiting
          ? Math.max(1, Math.ceil((limiting.created_at + windowMs + 1 - checkAt) / 1000))
          : undefined;
        res.setHeader("Cache-Control", "no-store");
        if (retryAfterSeconds !== undefined && Number.isSafeInteger(retryAfterSeconds)) {
          res.setHeader("Retry-After", String(retryAfterSeconds));
        }
        res.status(429).json({
          error: `Hourly account upload limit reached (${maxUploadsPerHour} uploads/hour). Please wait before uploading more.`,
          ...(retryAfterSeconds !== undefined && Number.isSafeInteger(retryAfterSeconds)
            ? { retryAfterSeconds } : {}),
        });
        return;
      }
    }

    // Rolling buffer: reserve disk for at most one 1,900 MiB slice AND the temporary
    // encrypted copy created while that slice is sent to Telegram.
    const reserveSize = reserveBytesForRollingSlice(Math.min(size, PART_PLAIN_SIZE));
    try {
      const okDisk = await hasEnoughDiskSpace(tmpUploadsDir, reserveSize);
      if (!okDisk) {
        res.status(507).json({
          error: "The server does not have enough temporary disk space right now.",
        });
        return;
      }
    } catch {
      res.status(500).json({ error: "Could not check server disk space." });
      return;
    }

    const rawFolderId = req.body?.folderId;
    let folderId: number | null = null;
    if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== "") {
      const parsed = Number(rawFolderId);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        res.status(400).json({ error: "Invalid folder ID." });
        return;
      }
      const folder = db
        .prepare("SELECT id FROM folders WHERE id = ? AND user_id = ?")
        .get(parsed, user.id) as { id: number } | undefined;
      if (!folder) {
        res.status(404).json({ error: "Target folder not found." });
        return;
      }
      folderId = parsed;
    }

    const desiredName = sanitizeFileName(rawName);
    const uploadId = crypto.randomBytes(16).toString("hex");
    const tempPath = path.join(tmpUploadsDir, `${uploadId}.part`);
    const now = Date.now();

    let fileExpiresAt: number | null = null;
    const rawExpiresHours = req.body?.expiresHours;
    if (rawExpiresHours !== null && rawExpiresHours !== undefined && rawExpiresHours !== "" && Number(rawExpiresHours) !== 0) {
      const hours = Number(rawExpiresHours);
      if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
        res.status(400).json({ error: "Self-destruct timer must be between 1 hour and 365 days." });
        return;
      }
      fileExpiresAt = now + Math.round(hours * 60 * 60 * 1000);
    }

    // Reserve temp space for one rolling slice plus its encrypted copy (≤ ~3.8 GiB)
    // so an 8 GB upload never ties up 8 GB of VPS disk. The server-wide total claim
    // and free-disk reserve keep any one user from filling the whole server disk.
    const denied = await claimTempSpace(uploadId, user.id, reserveSize, tmpUploadsDir, {
      filePath: tempPath,
    });
    if (denied === "user") {
      res.status(429).json({
        error: "Your unfinished uploads are using too much temporary space. Finish or cancel one first.",
      });
      return;
    }
    if (denied === "server") {
      res.status(507).json({
        error: "The server is low on temporary disk space right now. Please try again shortly.",
      });
      return;
    }

    try {
      await fsp.writeFile(tempPath, Buffer.alloc(0));

      db.exec("BEGIN IMMEDIATE");
      // Recheck after all awaits, before saving any plaintext source dates.
      if (sourceImport && !isSourceImportFolderAllowed(db, user.id, folderId)) {
        db.exec("ROLLBACK");
        releaseTempSpace(uploadId);
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        res.status(409).json({ error: "Source-date imports require an active, unencrypted destination folder." });
        return;
      }
      const quotaBytes = user.role === "owner" ? 0 : user.quota_bytes;
      const stats = getUserStorageStats(db, user.id, quotaBytes);
      if (quotaBytes > 0 && size > stats.remainingBytes) {
        db.exec("ROLLBACK");
        releaseTempSpace(uploadId);
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        res.status(413).json({
          error: "Not enough storage quota left for this file.",
          ...stats,
        });
        return;
      }

      const rawConflictMode = typeof req.body?.conflictMode === "string" ? req.body.conflictMode : "keep_both";
      const conflictMode =
        rawConflictMode === "ask" || rawConflictMode === "replace" || rawConflictMode === "keep_both"
          ? rawConflictMode
          : "keep_both";

      const existingSameName = (
        folderId === null
          ? db
              .prepare(
                `SELECT id, name FROM files
                 WHERE user_id = ? AND folder_id IS NULL AND LOWER(name) = LOWER(?)
                   AND status = 'saved'
                 LIMIT 1`,
              )
              .get(user.id, desiredName)
          : db
              .prepare(
                `SELECT id, name FROM files
                 WHERE user_id = ? AND folder_id = ? AND LOWER(name) = LOWER(?)
                   AND status = 'saved'
                 LIMIT 1`,
              )
              .get(user.id, folderId, desiredName)
      ) as { id: number; name: string } | undefined;

      if (conflictMode === "ask" && existingSameName) {
        db.exec("ROLLBACK");
        releaseTempSpace(uploadId);
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        res.status(409).json({
          conflict: true,
          existingFileId: existingSameName.id,
          existingName: existingSameName.name,
          error: `A file named "${existingSameName.name}" already exists in this folder.`,
        });
        return;
      }

      const replaceFileId =
        conflictMode === "replace" && existingSameName ? existingSameName.id : null;
      const finalName = resolveUniqueFileName(user.id, folderId, desiredName);
      const fileInsert = db
        .prepare(
          `INSERT INTO files (user_id, folder_id, name, size, sha256, status, expires_at, client_encrypted, created_at,
                             source_modified_at, captured_at, capture_source)
           VALUES (?, ?, ?, ?, NULL, 'uploading', ?, ?, ?, ?, ?, ?)`,
        )
        .run(user.id, folderId, finalName, size, fileExpiresAt, clientEncrypted, now,
          sourceMetadata.sourceModifiedAt, sourceMetadata.capturedAt, sourceMetadata.captureSource);
      const fileId = Number(fileInsert.lastInsertRowid);

      db.prepare(
        `INSERT INTO uploads (id, user_id, file_id, name, total_size, chunk_size, received_bytes, stage, tg_uploaded_bytes, error_message, temp_path, replace_file_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'uploading', 0, NULL, ?, ?, ?, ?)`,
      ).run(uploadId, user.id, fileId, finalName, size, CHUNK_SIZE, tempPath, replaceFileId, now + UPLOAD_TTL_MS, now);
      db.exec("COMMIT");

      res.status(201).json({
        uploadId,
        fileId,
        chunkSize: CHUNK_SIZE,
        receivedBytes: 0,
        stage: "uploading",
        tgUploadedBytes: 0,
        ...(sourceImport ? { sourceMetadata, sourceImportUserId: user.id, sourceFolderId: folderId } : {}),
      });
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      releaseTempSpace(uploadId);
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      console.error("[uploads] init error:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Could not start upload." });
    }
  });

  // List the logged-in user's pending/incomplete uploads so they can be resumed or discarded.
  router.get("/uploads", auth, (req, res) => {
    const user = req.user!;
    const rows = db
      .prepare(
        `SELECT id, file_id AS fileId, name, total_size AS totalSize,
                received_bytes AS receivedBytes, stage, tg_uploaded_bytes AS tgUploadedBytes,
                error_message AS errorMessage, expires_at AS expiresAt
         FROM uploads
         WHERE user_id = ?
           AND stage IN ('uploading', 'flushing_part', 'queued', 'hashing', 'waiting_bot', 'encrypting', 'uploading_main', 'copying_backup', 'failed')
           AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(user.id, Date.now());
    res.json({ uploads: rows });
  });

  // Check real upload + Telegram transfer progress (verifies actual disk size for chunks).
  router.get("/uploads/:uploadId", auth, async (req, res) => {
    const user = req.user!;
    const row = db
      .prepare(
        `SELECT id, file_id, name, total_size, chunk_size, received_bytes, flushed_bytes, stage, tg_uploaded_bytes, error_message, temp_path, expires_at
         FROM uploads
         WHERE id = ? AND user_id = ?`,
      )
      .get(String(req.params.uploadId), user.id) as
      | {
          id: string;
          file_id: number;
          name: string;
          total_size: number;
          chunk_size: number;
          received_bytes: number;
          flushed_bytes: number;
          stage: string;
          tg_uploaded_bytes: number;
          error_message: string | null;
          temp_path: string;
          expires_at: number;
        }
      | undefined;

    if (!row || (row.stage === "uploading" && row.expires_at <= Date.now())) {
      res.status(404).json({ error: "Upload not found or expired." });
      return;
    }

    let verifiedReceived = row.received_bytes;
    if (row.stage === "uploading") {
      const st = await fsp.stat(row.temp_path).catch(() => null);
      if (!st) {
        res.status(404).json({ error: "Temporary upload file is missing. Please restart." });
        return;
      }
      const actualLogical = row.flushed_bytes + st.size;
      if (actualLogical !== row.received_bytes) {
        verifiedReceived = actualLogical;
        db.prepare("UPDATE uploads SET received_bytes = ? WHERE id = ?").run(
          verifiedReceived,
          row.id,
        );
      }
    }

    const meta = getUploadRuntimeMeta(row.id);
    // Dates are returned only for this authenticated upload's own file,
    // allowing explicit imports to check the same metadata again at save.
    const sourceRow = db.prepare(`SELECT folder_id AS folderId, client_encrypted AS clientEncrypted,
        CASE WHEN client_encrypted = 1 THEN NULL ELSE source_modified_at END AS sourceModifiedAt,
        CASE WHEN client_encrypted = 1 THEN NULL ELSE captured_at END AS capturedAt,
        CASE WHEN client_encrypted = 1 THEN NULL ELSE capture_source END AS captureSource
      FROM files WHERE id = ? AND user_id = ?`).get(row.file_id, user.id) as
        { folderId: number | null; clientEncrypted: number; sourceModifiedAt: number | null; capturedAt: number | null; captureSource: string | null } | undefined;
    const sourceAck = sourceRow && !sourceRow.clientEncrypted && isSourceImportFolderAllowed(db, user.id, sourceRow.folderId) ? {
      sourceMetadata: { sourceModifiedAt: sourceRow.sourceModifiedAt, capturedAt: sourceRow.capturedAt, captureSource: sourceRow.captureSource },
      sourceImportUserId: user.id,
      sourceFolderId: sourceRow.folderId,
    } : {};
    res.json({
      uploadId: row.id,
      fileId: row.file_id,
      name: row.name,
      totalSize: row.total_size,
      chunkSize: row.chunk_size,
      receivedBytes: verifiedReceived,
      stage: row.stage,
      tgUploadedBytes: row.tg_uploaded_bytes,
      errorMessage: row.error_message,
      cooldownUntilMs: meta?.cooldownUntilMs ?? null,
      stageUpdatedAt: meta?.stageUpdatedAt ?? null,
      queued: meta?.queued ?? row.stage === "queued",
      ...sourceAck,
    });
  });

  // Append one streamed chunk to the temp file on disk (never buffered in memory).
  router.put("/uploads/:uploadId/chunk", auth, async (req, res) => {
    const user = req.user!;
    const uploadId = String(req.params.uploadId);
    const offset = Number(req.query.offset);

    const row = db
      .prepare(
        `SELECT id, user_id, file_id, total_size, chunk_size, received_bytes, flushed_bytes, next_part_index, stage, temp_path, expires_at
         FROM uploads
         WHERE id = ? AND user_id = ?`,
      )
      .get(uploadId, user.id) as
      | {
          id: string;
          user_id: number;
          file_id: number;
          total_size: number;
          chunk_size: number;
          received_bytes: number;
          flushed_bytes: number;
          next_part_index: number;
          stage: string;
          temp_path: string;
          expires_at: number;
        }
      | undefined;

    if (!row || row.stage !== "uploading" || row.expires_at <= Date.now()) {
      res.status(404).json({ error: "Upload not found or expired." });
      return;
    }

    if (!Number.isInteger(offset) || offset !== row.received_bytes) {
      res.status(409).json({
        error: "Chunk offset mismatch.",
        receivedBytes: row.received_bytes,
      });
      return;
    }

    const sliceOffset = row.received_bytes - row.flushed_bytes;
    const remaining = row.total_size - row.received_bytes;
    const maxAllowed = Math.min(row.chunk_size, remaining, PART_PLAIN_SIZE - sliceOffset);
    if (maxAllowed <= 0) {
      res.json({ receivedBytes: row.received_bytes, stage: row.stage });
      return;
    }

    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > maxAllowed) {
      res.status(413).json({
        error: "Chunk exceeds allowed size.",
        receivedBytes: row.received_bytes,
      });
      return;
    }

    let written = 0;
    const out = fs.createWriteStream(row.temp_path, { flags: "a" });

    try {
      await new Promise<void>((resolve, reject) => {
        let failed = false;

        const fail = (err: Error) => {
          if (failed) return;
          failed = true;
          out.destroy();
          reject(err);
        };

        out.on("error", fail);
        req.on("error", fail);
        req.on("aborted", () => fail(new Error("Client aborted chunk upload.")));

        req.on("data", (chunk: Buffer) => {
          if (failed) return;
          written += chunk.length;
          if (written > maxAllowed) {
            fail(new Error("Chunk exceeds allowed size."));
            return;
          }
          if (!out.write(chunk)) {
            req.pause();
            out.once("drain", () => {
              if (!failed) req.resume();
            });
          }
        });

        req.on("end", () => {
          if (failed) return;
          out.end(() => resolve());
        });
      });

      if (written === 0) {
        res.status(400).json({ error: "Empty chunk received." });
        return;
      }

      const nextReceived = row.received_bytes + written;
      const nextSliceSize = nextReceived - row.flushed_bytes;
      const shouldFlushSlice = nextReceived < row.total_size && nextSliceSize >= PART_PLAIN_SIZE;

      if (shouldFlushSlice) {
        db.prepare(
          "UPDATE uploads SET received_bytes = ?, stage = 'flushing_part', error_message = NULL WHERE id = ?",
        ).run(nextReceived, uploadId);

        void telegramUploadQueue
          .run(row.user_id, () =>
            flushSliceToTelegram(db, config, {
              id: row.id,
              user_id: row.user_id,
              file_id: row.file_id,
              total_size: row.total_size,
              flushed_bytes: row.flushed_bytes,
              next_part_index: row.next_part_index,
              temp_path: row.temp_path,
            }),
          )
          .catch((err) => {
            if (err instanceof QueueFullError) {
              db.prepare("UPDATE files SET status = 'failed' WHERE id = ?").run(row.file_id);
              db.prepare("UPDATE uploads SET stage = 'failed', error_message = ? WHERE id = ?").run(
                err.message,
                row.id,
              );
            }
          });

        res.json({ receivedBytes: nextReceived, stage: "flushing_part" });
        return;
      }

      db.prepare("UPDATE uploads SET received_bytes = ? WHERE id = ?").run(
        nextReceived,
        uploadId,
      );

      res.json({ receivedBytes: nextReceived, stage: "uploading" });
    } catch (err) {
      await fsp.truncate(row.temp_path, Math.max(0, row.received_bytes - row.flushed_bytes)).catch(() => {});
      const message = err instanceof Error ? err.message : "Failed to save chunk.";
      res.status(400).json({ error: message, receivedBytes: row.received_bytes });
    }
  });

  // Start background Telegram save and return 202 immediately so client polls REAL progress.
  router.post("/uploads/:uploadId/complete", auth, (req, res) => {
    const user = req.user!;
    const uploadId = String(req.params.uploadId);

    const row = db
      .prepare(
        `SELECT id, user_id, file_id, name, total_size, received_bytes, flushed_bytes, next_part_index, stage, tg_uploaded_bytes, error_message, temp_path
         FROM uploads
         WHERE id = ? AND user_id = ?`,
      )
      .get(uploadId, user.id) as
      | {
          id: string;
          user_id: number;
          file_id: number;
          name: string;
          total_size: number;
          received_bytes: number;
          flushed_bytes: number;
          next_part_index: number;
          stage: string;
          tg_uploaded_bytes: number;
          error_message: string | null;
          temp_path: string;
        }
      | undefined;

    if (!row) {
      res.status(404).json({ error: "Upload not found." });
      return;
    }

    if (row.stage === "saved") {
      res.json({ uploadId: row.id, stage: "saved", tgUploadedBytes: row.total_size });
      return;
    }
    if (row.stage === "failed") {
      res.status(502).json({ error: row.error_message || "Upload failed." });
      return;
    }
    if (row.stage !== "uploading") {
      res.status(202).json({
        uploadId: row.id,
        stage: row.stage,
        tgUploadedBytes: row.tg_uploaded_bytes,
      });
      return;
    }
    if (row.received_bytes !== row.total_size) {
      res.status(400).json({
        error: "Upload is not finished yet.",
        receivedBytes: row.received_bytes,
        totalSize: row.total_size,
      });
      return;
    }

    db.prepare("UPDATE uploads SET stage = 'queued', error_message = NULL WHERE id = ?").run(
      row.id,
    );
    setUploadRuntimeMeta(row.id, null, true);

    const st = telegramUploadQueue.stats();
    if (st.waiting >= 40) {
      uploadRuntimeMeta.delete(row.id);
      res.status(503).json({
        error: "Upload queue is busy right now. Please try again in a minute.",
      });
      return;
    }

    void telegramUploadQueue
      .run(row.user_id, () => runTelegramSaveJob(db, config, row))
      .catch((err) => {
        if (err instanceof QueueFullError) {
          uploadRuntimeMeta.delete(row.id);
          db.prepare("UPDATE files SET status = 'failed' WHERE id = ?").run(row.file_id);
          db.prepare("UPDATE uploads SET stage = 'failed', error_message = ? WHERE id = ?").run(
            err.message,
            row.id,
          );
        }
      });

    res.status(202).json({
      uploadId: row.id,
      stage: "queued",
      tgUploadedBytes: 0,
      queued: true,
    });
  });

  // Cancel an unfinished chunk upload and remove its temp file immediately.
  router.delete("/uploads/:uploadId", auth, async (req, res) => {
    const user = req.user!;
    const uploadId = String(req.params.uploadId);

    const row = db
      .prepare("SELECT id, file_id, stage, temp_path FROM uploads WHERE id = ? AND user_id = ?")
      .get(uploadId, user.id) as
      | { id: string; file_id: number; stage: string; temp_path: string }
      | undefined;

    if (!row) {
      res.status(404).json({ error: "Upload not found." });
      return;
    }
    if (row.stage !== "uploading" && row.stage !== "failed") {
      res.status(409).json({ error: "Cannot cancel after Telegram upload has started." });
      return;
    }

    await fsp.rm(row.temp_path, { force: true }).catch(() => {});
    releaseTempSpace(row.id);
    await deleteRecordedParts(db, config, row.file_id);
    db.prepare("DELETE FROM uploads WHERE id = ?").run(row.id);
    db.prepare("DELETE FROM files WHERE id = ? AND status IN ('uploading', 'failed')").run(
      row.file_id,
    );
    res.json({ ok: true });
  });

  // Safe inline preview endpoint (images, video, audio, PDF, plain text only — never HTML/SVG).
  router.get("/files/:id/preview", auth, async (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    const fileRow = db
      .prepare(
        `SELECT f.id, f.name, f.mime_type AS mimeType, f.encrypted, f.client_encrypted AS clientEncrypted, SUM(p.size) AS size
         FROM files f
         JOIN parts p ON p.file_id = f.id
         WHERE f.id = ? AND f.user_id = ? AND f.status = 'saved'
         GROUP BY f.id`,
      )
      .get(fileId, user.id) as
      | { id: number; name: string; mimeType: string | null; encrypted: number; clientEncrypted: number; size: number }
      | undefined;

    if (!fileRow) {
      res.status(404).json({ error: "File not found." });
      return;
    }
    if (fileRow.clientEncrypted) {
      res.status(415).json({ error: "Preview is disabled for end-to-end encrypted files." });
      return;
    }

    const safeMime = getSafePreviewMime(fileRow.name, fileRow.mimeType);
    if (!safeMime) {
      res.status(415).json({ error: "Preview is not available for this file type." });
      return;
    }

    const parts = db
      .prepare(
        `SELECT "index", size, main_message_id, backup_message_id
         FROM parts
         WHERE file_id = ?
         ORDER BY "index" ASC`,
      )
      .all(fileId) as Array<{
      index: number;
      size: number;
      main_message_id: number;
      backup_message_id: number;
    }>;

    if (parts.length === 0) {
      res.status(404).json({ error: "File data is missing." });
      return;
    }

    const totalSize = Number(fileRow.size);
    const parsedRange = parseSingleRange(req.headers.range, totalSize);
    if (parsedRange === "invalid") {
      res.setHeader("Content-Range", `bytes */${totalSize}`);
      res.status(416).end();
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
      cacheControl: safeMime.startsWith("image/") ? "private, max-age=3600" : "no-store",
    });
  });

  // Authenticated streaming download with HTTP Range support.
  router.get("/files/:id/download", auth, async (req, res) => {
    const user = req.user!;
    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      res.status(400).json({ error: "Invalid file ID." });
      return;
    }

    const fileRow = db
      .prepare(
        `SELECT f.id, f.name, f.encrypted, SUM(p.size) AS size
         FROM files f
         JOIN parts p ON p.file_id = f.id
         WHERE f.id = ? AND f.user_id = ? AND f.status = 'saved'
         GROUP BY f.id`,
      )
      .get(fileId, user.id) as
      | { id: number; name: string; encrypted: number; size: number }
      | undefined;

    if (!fileRow) {
      res.status(404).json({ error: "File not found." });
      return;
    }

    const parts = db
      .prepare(
        `SELECT "index", size, main_message_id, backup_message_id
         FROM parts
         WHERE file_id = ?
         ORDER BY "index" ASC`,
      )
      .all(fileId) as Array<{
      index: number;
      size: number;
      main_message_id: number;
      backup_message_id: number;
    }>;

    if (parts.length === 0) {
      res.status(404).json({ error: "File data is missing." });
      return;
    }

    const totalSize = Number(fileRow.size);
    const parsedRange = parseSingleRange(req.headers.range, totalSize);
    if (parsedRange === "invalid") {
      res.setHeader("Content-Range", `bytes */${totalSize}`);
      res.status(416).end();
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
    });
  });

  return router;
}
