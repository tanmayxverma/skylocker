import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import ssh2, { type SFTPWrapper } from "ssh2";
import type { DatabaseSync } from "node:sqlite";
import { uploads as tgUploads } from "teleproto/client";
import type { AppConfig } from "./config.js";
import { lookupApiKey, type AuthenticatedApiKey } from "./apiKeys.js";
import { sanitizeFileName, sanitizeFolderName } from "./fileNames.js";
import { getDescendantFolderIds, type FolderTreeRow } from "./folderTree.js";
import {
  ENC_HEADER_SIZE,
  ENC_TAG_SIZE,
  decryptChunk,
  deriveFileKey,
  encryptFileRangeChunked,
  getFileEncryptionMasterKey,
  parseEncHeader,
} from "./cryptoFile.js";
import { runWithBotPool } from "./telegram/clientPool.js";
import { resumePendingMirrors } from "./mirrorBackup.js";

const { Server: SshServer, utils: sshUtils } = ssh2;

// Standard SFTP status codes (RFC draft-ietf-secsh-filexfer-02)
const SFTP_OK = 0;
const SFTP_EOF = 1;
const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;
const SFTP_FAILURE = 4;

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

export interface SftpHooks {
  /** Optional override for reading a saved file's bytes (used by automated tests). */
  readFileBytes?: (fileId: number, userId: number) => Promise<Buffer>;
  /** Optional override for persisting an uploaded temp file (used by automated tests). */
  storeUploadedFile?: (opts: {
    userId: number;
    folderId: number | null;
    name: string;
    tempPath: string;
    size: number;
  }) => Promise<number>;
}

/**
 * Safely normalizes an SFTP path into segments.
 * Rejects "..", backslashes, and control characters.
 */
export function normalizeSftpPath(rawPath: string): string[] | null {
  if (typeof rawPath !== "string") return null;
  if (rawPath.includes("\\") || /[\x00-\x1f\x7f]/.test(rawPath)) return null;
  const parts = rawPath.split("/").filter((s) => s.length > 0 && s !== ".");
  for (const p of parts) {
    if (p === "..") return null;
  }
  return parts;
}

function getOrCreateHostKey(dataDir: string): Buffer {
  fs.mkdirSync(dataDir, { recursive: true });
  const keyPath = path.join(dataDir, "sftp_host_key");
  if (fs.existsSync(keyPath)) {
    return fs.readFileSync(keyPath);
  }
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  fs.writeFileSync(keyPath, privateKey, { mode: 0o600 });
  return Buffer.from(privateKey, "utf8");
}

interface SftpFolderRow {
  id: number;
  name: string;
  parentId: number | null;
  createdAt: number;
}

interface SftpFileRow {
  id: number;
  name: string;
  folderId: number | null;
  size: number;
  encrypted: number;
  createdAt: number;
}

function listVisibleFolders(
  db: DatabaseSync,
  userId: number,
  parentId: number | null,
): SftpFolderRow[] {
  return (
    parentId === null
      ? db
          .prepare(
            `SELECT id, name, parent_id AS parentId, created_at AS createdAt
             FROM folders
             WHERE user_id = ? AND parent_id IS NULL
               AND deleted_at IS NULL AND COALESCE(encrypted, 0) = 0
             ORDER BY name ASC`,
          )
          .all(userId)
      : db
          .prepare(
            `SELECT id, name, parent_id AS parentId, created_at AS createdAt
             FROM folders
             WHERE user_id = ? AND parent_id = ?
               AND deleted_at IS NULL AND COALESCE(encrypted, 0) = 0
             ORDER BY name ASC`,
          )
          .all(userId, parentId)
  ) as unknown as SftpFolderRow[];
}

function listVisibleFiles(
  db: DatabaseSync,
  userId: number,
  folderId: number | null,
): SftpFileRow[] {
  return (
    folderId === null
      ? db
          .prepare(
            `SELECT id, name, folder_id AS folderId, size,
                    COALESCE(encrypted, 0) AS encrypted, created_at AS createdAt
             FROM files
             WHERE user_id = ? AND folder_id IS NULL
               AND status = 'saved' AND COALESCE(client_encrypted, 0) = 0
             ORDER BY name ASC`,
          )
          .all(userId)
      : db
          .prepare(
            `SELECT id, name, folder_id AS folderId, size,
                    COALESCE(encrypted, 0) AS encrypted, created_at AS createdAt
             FROM files
             WHERE user_id = ? AND folder_id = ?
               AND status = 'saved' AND COALESCE(client_encrypted, 0) = 0
             ORDER BY name ASC`,
          )
          .all(userId, folderId)
  ) as unknown as SftpFileRow[];
}

type ResolvedTarget =
  | { kind: "root" }
  | { kind: "folder"; folder: SftpFolderRow }
  | { kind: "file"; file: SftpFileRow };

function resolvePath(
  db: DatabaseSync,
  userId: number,
  segments: string[],
): ResolvedTarget | null {
  if (segments.length === 0) return { kind: "root" };
  let parentId: number | null = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    const folders = listVisibleFolders(db, userId, parentId);
    const folderMatch = folders.find((f) => f.name.toLowerCase() === seg.toLowerCase());
    if (folderMatch) {
      if (isLast) return { kind: "folder", folder: folderMatch };
      parentId = folderMatch.id;
      continue;
    }
    if (isLast) {
      const files = listVisibleFiles(db, userId, parentId);
      const fileMatch = files.find((f) => f.name.toLowerCase() === seg.toLowerCase());
      if (fileMatch) return { kind: "file", file: fileMatch };
    }
    return null;
  }
  return null;
}

function makeAttrs(kind: "dir" | "file", size: number, mtimeMs: number) {
  const sec = Math.floor(Math.max(0, mtimeMs) / 1000);
  return {
    mode: kind === "dir" ? S_IFDIR | 0o755 : S_IFREG | 0o644,
    uid: 0,
    gid: 0,
    size: kind === "dir" ? 0 : size,
    atime: sec,
    mtime: sec,
  };
}

function formatLongname(kind: "dir" | "file", name: string, size: number, mtimeMs: number): string {
  const perm = kind === "dir" ? "drwxr-xr-x" : "-rw-r--r--";
  const d = new Date(Math.max(0, mtimeMs));
  const mon = d.toLocaleString("en-US", { month: "short" });
  const day = String(d.getUTCDate()).padStart(2, " ");
  const yr = d.getUTCFullYear();
  return `${perm} 1 skylocker skylocker ${String(size).padStart(10, " ")} ${mon} ${day} ${yr} ${name}`;
}

async function defaultReadFileBytes(
  db: DatabaseSync,
  config: AppConfig,
  fileId: number,
  userId: number,
): Promise<Buffer> {
  const fileRow = db
    .prepare(
      "SELECT id, size, COALESCE(encrypted, 0) AS encrypted FROM files WHERE id = ? AND user_id = ? AND status = 'saved' AND COALESCE(client_encrypted, 0) = 0",
    )
    .get(fileId, userId) as { id: number; size: number; encrypted: number } | undefined;
  if (!fileRow) throw new Error("File not found.");

  const parts = db
    .prepare(
      `SELECT "index", main_message_id, backup_message_id, size
       FROM parts WHERE file_id = ? ORDER BY "index" ASC`,
    )
    .all(fileId) as Array<{
    index: number;
    main_message_id: number;
    backup_message_id: number;
    size: number;
  }>;
  if (parts.length === 0) return Buffer.alloc(0);

  const client = await runWithBotPool(config, "sftp-read", async (c) => c);
  const masterKey = getFileEncryptionMasterKey(config.dbBackupKey);
  const out: Buffer[] = [];

  for (const p of parts) {
    let msg: any = null;
    const mainMsgs = await client.getMessages(config.mainChannelId, { ids: [p.main_message_id] });
    if (mainMsgs[0]?.media) msg = mainMsgs[0];
    else if (p.backup_message_id > 0) {
      const bakMsgs = await client.getMessages(config.backupChannelId, {
        ids: [p.backup_message_id],
      });
      if (bakMsgs[0]?.media) msg = bakMsgs[0];
    }
    if (!msg) throw new Error("Could not find file part in Telegram.");

    const rawChunks: Buffer[] = [];
    for await (const c of client.iterDownload(msg, {})) {
      rawChunks.push(Buffer.from(c));
    }
    const raw = Buffer.concat(rawChunks);
    if (fileRow.encrypted) {
      const header = parseEncHeader(raw.subarray(0, ENC_HEADER_SIZE));
      const key = deriveFileKey(masterKey, header.salt);
      let pos = ENC_HEADER_SIZE;
      let idx = 0;
      let remaining = p.size;
      while (remaining > 0 && pos < raw.length) {
        const plainLen = Math.min(header.chunkPlainSize, remaining);
        const encLen = ENC_TAG_SIZE + plainLen;
        out.push(decryptChunk(key, header, idx, raw.subarray(pos, pos + encLen)));
        pos += encLen;
        remaining -= plainLen;
        idx++;
      }
    } else {
      out.push(raw.subarray(0, p.size));
    }
  }

  return Buffer.concat(out);
}

async function defaultStoreUploadedFile(
  db: DatabaseSync,
  config: AppConfig,
  opts: { userId: number; folderId: number | null; name: string; tempPath: string; size: number },
): Promise<number> {
  const encPath = `${opts.tempPath}.enc`;
  try {
    const masterKey = getFileEncryptionMasterKey(config.dbBackupKey);
    const { encryptedSize } = await encryptFileRangeChunked(
      opts.tempPath,
      0,
      opts.size,
      encPath,
      masterKey,
    );

    const createdAt = Date.now();
    const ins = db
      .prepare(
        `INSERT INTO files (user_id, folder_id, name, size, status, encrypted, client_encrypted, created_at)
         VALUES (?, ?, ?, ?, 'uploading', 1, 0, ?)`,
      )
      .run(opts.userId, opts.folderId, opts.name, opts.size, createdAt);
    const fileId = Number(ins.lastInsertRowid);

    const opaqueName = `sl_u${opts.userId}_f${fileId}_p0.bin`;
    const caption = `SkyLocker · User #${opts.userId} · File #${fileId} · Part 0\n#u${opts.userId} #f${fileId}`;
    const customFile = new tgUploads.CustomFile(opaqueName, encryptedSize, encPath);

    try {
      const mainId = await runWithBotPool(config, "sftp-put", async (client) => {
        const msg = await client.sendFile(config.mainChannelId, {
          file: customFile,
          forceDocument: true,
          caption,
        });
        if (!msg?.id) throw new Error("Telegram did not confirm SFTP upload.");
        return msg.id;
      });

      db.exec("BEGIN IMMEDIATE");
      db.prepare(
        `INSERT INTO parts (file_id, "index", main_message_id, backup_message_id, size, mirror_status)
         VALUES (?, 0, ?, 0, ?, 'pending')`,
      ).run(fileId, mainId, opts.size);
      db.prepare("UPDATE files SET status = 'saved' WHERE id = ?").run(fileId);
      db.exec("COMMIT");

      // Mirror to backup channel in the background so SFTP uploads feel fast.
      void resumePendingMirrors(db, config);
      return fileId;
    } catch (err) {
      db.prepare("DELETE FROM files WHERE id = ?").run(fileId);
      throw err;
    }
  } finally {
    await fsp.rm(encPath, { force: true }).catch(() => {});
  }
}

interface DirHandle {
  kind: "dir";
  entries: Array<{ filename: string; longname: string; attrs: ReturnType<typeof makeAttrs> }>;
  sent: boolean;
}

interface ReadHandle {
  kind: "read";
  data: Buffer;
}

interface WriteHandle {
  kind: "write";
  tempPath: string;
  fd: fs.promises.FileHandle;
  folderId: number | null;
  name: string;
  size: number;
}

type SftpHandle = DirHandle | ReadHandle | WriteHandle;

export interface RunningSftpServer {
  server: InstanceType<typeof SshServer>;
  port: number;
  close: () => Promise<void>;
}

/**
 * Starts the built-in SkyLocker SFTP server side-by-side with HTTP/WebDAV.
 * Auth: SSH password auth where username = email, password = sl_... access key (NEVER account password).
 */
export function startSftpServer(
  db: DatabaseSync,
  config: AppConfig,
  options?: { port?: number; host?: string; hooks?: SftpHooks },
): Promise<RunningSftpServer> {
  const port = options?.port ?? Math.max(0, Number(process.env.SFTP_PORT || 2222));
  const host = options?.host ?? process.env.SFTP_HOST ?? "0.0.0.0";
  const hostKey = getOrCreateHostKey(config.dataDir);
  const readBytes =
    options?.hooks?.readFileBytes ??
    ((fileId: number, userId: number) => defaultReadFileBytes(db, config, fileId, userId));
  const storeFile =
    options?.hooks?.storeUploadedFile ??
    ((opts: { userId: number; folderId: number | null; name: string; tempPath: string; size: number }) =>
      defaultStoreUploadedFile(db, config, opts));

  const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
    let authed: AuthenticatedApiKey | null = null;

    client.on("authentication", (ctx) => {
      if (ctx.method !== "password") {
        ctx.reject(["password"]);
        return;
      }
      const email = String(ctx.username || "").trim().toLowerCase();
      const password = String(ctx.password || "");
      const found = lookupApiKey(db, password);
      if (!found || found.user.email.toLowerCase() !== email) {
        ctx.reject(["password"]);
        return;
      }
      authed = found;
      ctx.accept();
    });

    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("sftp", (acceptSftp) => {
          const sftp: SFTPWrapper = acceptSftp();
          const handles = new Map<string, SftpHandle>();
          let nextHandleId = 1;

          const allocHandle = (h: SftpHandle): Buffer => {
            const id = String(nextHandleId++);
            handles.set(id, h);
            return Buffer.from(id, "utf8");
          };

          const getHandle = (buf: Buffer): { id: string; h: SftpHandle } | null => {
            const id = buf.toString("utf8");
            const h = handles.get(id);
            return h ? { id, h } : null;
          };

          const canWrite = () => authed?.scope === "read_write";

          sftp.on("REALPATH", (reqid, reqPath) => {
            const segs = normalizeSftpPath(reqPath);
            if (segs === null) {
              sftp.status(reqid, SFTP_PERMISSION_DENIED, "Invalid path");
              return;
            }
            const clean = "/" + segs.join("/");
            sftp.name(reqid, [
              {
                filename: clean,
                longname: formatLongname("dir", clean, 0, Date.now()),
                attrs: makeAttrs("dir", 0, Date.now()),
              },
            ]);
          });

          const handleStat = (reqid: number, reqPath: string) => {
            if (!authed) return sftp.status(reqid, SFTP_PERMISSION_DENIED);
            const segs = normalizeSftpPath(reqPath);
            if (segs === null) return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Invalid path");
            const target = resolvePath(db, authed.user.id, segs);
            if (!target) return sftp.status(reqid, SFTP_NO_SUCH_FILE);
            if (target.kind === "root") sftp.attrs(reqid, makeAttrs("dir", 0, Date.now()));
            else if (target.kind === "folder")
              sftp.attrs(reqid, makeAttrs("dir", 0, target.folder.createdAt));
            else sftp.attrs(reqid, makeAttrs("file", target.file.size, target.file.createdAt));
          };

          sftp.on("STAT", handleStat);
          sftp.on("LSTAT", handleStat);
          sftp.on("FSTAT", (reqid, handleBuf) => {
            const found = getHandle(handleBuf);
            if (!found) return sftp.status(reqid, SFTP_FAILURE);
            if (found.h.kind === "dir") sftp.attrs(reqid, makeAttrs("dir", 0, Date.now()));
            else if (found.h.kind === "read")
              sftp.attrs(reqid, makeAttrs("file", found.h.data.length, Date.now()));
            else sftp.attrs(reqid, makeAttrs("file", found.h.size, Date.now()));
          });

          sftp.on("OPENDIR", (reqid, reqPath) => {
            if (!authed) return sftp.status(reqid, SFTP_PERMISSION_DENIED);
            const segs = normalizeSftpPath(reqPath);
            if (segs === null) return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Invalid path");
            const target = resolvePath(db, authed.user.id, segs);
            if (!target || target.kind === "file") return sftp.status(reqid, SFTP_NO_SUCH_FILE);

            const parentId = target.kind === "root" ? null : target.folder.id;
            const folders = listVisibleFolders(db, authed.user.id, parentId);
            const files = listVisibleFiles(db, authed.user.id, parentId);

            const entries = [
              ...folders.map((f) => ({
                filename: f.name,
                longname: formatLongname("dir", f.name, 0, f.createdAt),
                attrs: makeAttrs("dir", 0, f.createdAt),
              })),
              ...files.map((f) => ({
                filename: f.name,
                longname: formatLongname("file", f.name, f.size, f.createdAt),
                attrs: makeAttrs("file", f.size, f.createdAt),
              })),
            ];
            sftp.handle(reqid, allocHandle({ kind: "dir", entries, sent: false }));
          });

          sftp.on("READDIR", (reqid, handleBuf) => {
            const found = getHandle(handleBuf);
            if (!found || found.h.kind !== "dir") return sftp.status(reqid, SFTP_FAILURE);
            if (found.h.sent) return sftp.status(reqid, SFTP_EOF);
            found.h.sent = true;
            sftp.name(reqid, found.h.entries);
          });

          sftp.on("OPEN", async (reqid, reqPath, flags) => {
            if (!authed) return sftp.status(reqid, SFTP_PERMISSION_DENIED);
            const segs = normalizeSftpPath(reqPath);
            if (!segs || segs.length === 0) {
              return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Invalid path");
            }
            const openMode = sshUtils.sftp.OPEN_MODE;
            const wantsWrite =
              (flags & openMode.WRITE) !== 0 ||
              (flags & openMode.CREAT) !== 0 ||
              (flags & openMode.TRUNC) !== 0;

            if (wantsWrite) {
              if (!canWrite()) {
                return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Read-only access key.");
              }
              const parentSegs = segs.slice(0, -1);
              const parentTarget = resolvePath(db, authed.user.id, parentSegs);
              if (!parentTarget || parentTarget.kind === "file") {
                return sftp.status(reqid, SFTP_NO_SUCH_FILE);
              }
              const folderId = parentTarget.kind === "root" ? null : parentTarget.folder.id;
              const name = sanitizeFileName(segs[segs.length - 1]!);
              const tempDir = path.join(config.tmpDir, "sftp");
              fs.mkdirSync(tempDir, { recursive: true });
              const tempPath = path.join(tempDir, `${crypto.randomUUID()}.part`);
              try {
                const fd = await fsp.open(tempPath, "w+");
                sftp.handle(
                  reqid,
                  allocHandle({ kind: "write", tempPath, fd, folderId, name, size: 0 }),
                );
              } catch {
                sftp.status(reqid, SFTP_FAILURE);
              }
              return;
            }

            const target = resolvePath(db, authed.user.id, segs);
            if (!target || target.kind !== "file") {
              return sftp.status(reqid, SFTP_NO_SUCH_FILE);
            }
            try {
              const data = await readBytes(target.file.id, authed.user.id);
              sftp.handle(reqid, allocHandle({ kind: "read", data }));
            } catch {
              sftp.status(reqid, SFTP_FAILURE, "Could not read file.");
            }
          });

          sftp.on("READ", (reqid, handleBuf, offset, length) => {
            const found = getHandle(handleBuf);
            if (!found || found.h.kind !== "read") return sftp.status(reqid, SFTP_FAILURE);
            if (offset >= found.h.data.length) return sftp.status(reqid, SFTP_EOF);
            const slice = found.h.data.subarray(offset, offset + length);
            sftp.data(reqid, slice);
          });

          sftp.on("WRITE", async (reqid, handleBuf, offset, data) => {
            const found = getHandle(handleBuf);
            if (!found || found.h.kind !== "write") return sftp.status(reqid, SFTP_FAILURE);
            try {
              await found.h.fd.write(data, 0, data.length, offset);
              if (offset + data.length > found.h.size) found.h.size = offset + data.length;
              sftp.status(reqid, SFTP_OK);
            } catch {
              sftp.status(reqid, SFTP_FAILURE);
            }
          });

          sftp.on("CLOSE", async (reqid, handleBuf) => {
            const found = getHandle(handleBuf);
            if (!found) return sftp.status(reqid, SFTP_OK);
            handles.delete(found.id);
            if (found.h.kind === "write") {
              const wh = found.h;
              try {
                await wh.fd.close();
                if (authed) {
                  await storeFile({
                    userId: authed.user.id,
                    folderId: wh.folderId,
                    name: wh.name,
                    tempPath: wh.tempPath,
                    size: wh.size,
                  });
                }
                sftp.status(reqid, SFTP_OK);
              } catch {
                sftp.status(reqid, SFTP_FAILURE, "Could not save uploaded file.");
              } finally {
                await fsp.rm(wh.tempPath, { force: true }).catch(() => {});
              }
              return;
            }
            sftp.status(reqid, SFTP_OK);
          });

          sftp.on("MKDIR", (reqid, reqPath) => {
            if (!authed || !canWrite()) {
              return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Read-only access key.");
            }
            const segs = normalizeSftpPath(reqPath);
            if (!segs || segs.length === 0) {
              return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Invalid path");
            }
            const parent = resolvePath(db, authed.user.id, segs.slice(0, -1));
            if (!parent || parent.kind === "file") return sftp.status(reqid, SFTP_NO_SUCH_FILE);
            const parentId = parent.kind === "root" ? null : parent.folder.id;
            const name = sanitizeFolderName(segs[segs.length - 1]!);
            try {
              db.prepare(
                "INSERT INTO folders (user_id, name, parent_id, encrypted, created_at) VALUES (?, ?, ?, 0, ?)",
              ).run(authed.user.id, name, parentId, Date.now());
              sftp.status(reqid, SFTP_OK);
            } catch {
              sftp.status(reqid, SFTP_FAILURE);
            }
          });

          sftp.on("REMOVE", (reqid: number, reqPath: string) => {
            if (!authed || !canWrite()) {
              return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Read-only access key.");
            }
            const segs = normalizeSftpPath(reqPath);
            if (!segs || segs.length === 0) return sftp.status(reqid, SFTP_PERMISSION_DENIED);
            const target = resolvePath(db, authed.user.id, segs);
            if (!target || target.kind !== "file") return sftp.status(reqid, SFTP_NO_SUCH_FILE);
            // Safe delete: move to Trash, never permanently delete from SFTP.
            db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(target.file.id);
            db.prepare(
              "UPDATE files SET status = 'trash', deleted_at = ?, folder_id = NULL WHERE id = ? AND user_id = ?",
            ).run(Date.now(), target.file.id, authed.user.id);
            sftp.status(reqid, SFTP_OK);
          });

          sftp.on("RMDIR", (reqid, reqPath) => {
            if (!authed || !canWrite()) {
              return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Read-only access key.");
            }
            const segs = normalizeSftpPath(reqPath);
            if (!segs || segs.length === 0) return sftp.status(reqid, SFTP_PERMISSION_DENIED);
            const target = resolvePath(db, authed.user.id, segs);
            if (!target || target.kind !== "folder") return sftp.status(reqid, SFTP_NO_SUCH_FILE);
            const allFolders = db
              .prepare("SELECT id, parent_id FROM folders WHERE user_id = ? AND deleted_at IS NULL")
              .all(authed.user.id) as unknown as FolderTreeRow[];
            const ids = [target.folder.id, ...getDescendantFolderIds(allFolders, target.folder.id)];
            const now = Date.now();
            const markFolder = db.prepare(
              "UPDATE folders SET deleted_at = ?, trash_root_id = ? WHERE id = ? AND user_id = ?",
            );
            const markFiles = db.prepare(
              "UPDATE files SET status = 'trash', deleted_at = ? WHERE folder_id = ? AND user_id = ? AND status = 'saved'",
            );
            for (const id of ids) {
              markFolder.run(now, target.folder.id, id, authed.user.id);
              markFiles.run(now, id, authed.user.id);
            }
            sftp.status(reqid, SFTP_OK);
          });

          sftp.on("RENAME", (reqid, oldPath, newPath) => {
            if (!authed || !canWrite()) {
              return sftp.status(reqid, SFTP_PERMISSION_DENIED, "Read-only access key.");
            }
            const oldSegs = normalizeSftpPath(oldPath);
            const newSegs = normalizeSftpPath(newPath);
            if (!oldSegs || !newSegs || oldSegs.length === 0 || newSegs.length === 0) {
              return sftp.status(reqid, SFTP_PERMISSION_DENIED);
            }
            const src = resolvePath(db, authed.user.id, oldSegs);
            if (!src || src.kind === "root") return sftp.status(reqid, SFTP_NO_SUCH_FILE);
            const dstParent = resolvePath(db, authed.user.id, newSegs.slice(0, -1));
            if (!dstParent || dstParent.kind === "file") return sftp.status(reqid, SFTP_NO_SUCH_FILE);
            const newFolderId = dstParent.kind === "root" ? null : dstParent.folder.id;

            if (src.kind === "file") {
              const name = sanitizeFileName(newSegs[newSegs.length - 1]!);
              db.prepare("UPDATE files SET name = ?, folder_id = ? WHERE id = ? AND user_id = ?").run(
                name,
                newFolderId,
                src.file.id,
                authed.user.id,
              );
              sftp.status(reqid, SFTP_OK);
            } else {
              const name = sanitizeFolderName(newSegs[newSegs.length - 1]!);
              db.prepare(
                "UPDATE folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?",
              ).run(name, newFolderId, src.folder.id, authed.user.id);
              sftp.status(reqid, SFTP_OK);
            }
          });
        });
      });
    });

    client.on("error", () => {
      // Suppress noisy disconnect errors from aborted SFTP clients.
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        server,
        port: boundPort,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
