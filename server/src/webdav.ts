import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import express, { type Request, type Response, type Router } from "express";
import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "./config.js";
import { createRateLimiter } from "./auth.js";
import { lookupApiKey, type AuthenticatedApiKey } from "./apiKeys.js";
import { sanitizeFileName, sanitizeFolderName } from "./fileNames.js";
import { getDescendantFolderIds, type FolderTreeRow } from "./folderTree.js";
import { parseSingleRange, streamTelegramFile } from "./streamDownload.js";
import { encryptFileRangeChunked, getFileEncryptionMasterKey } from "./cryptoFile.js";
import { runWithBotPool } from "./telegram/clientPool.js";
import { uploads as tgUploads } from "teleproto/client";

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Safely decodes and normalizes a WebDAV path.
 * Rejects path traversal ("..", "%2e%2e"), backslashes, and control characters.
 */
export function normalizeDavPath(rawPath: string): string[] | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes("\\") || /[\x00-\x1f\x7f]/.test(decoded)) {
    return null;
  }
  const rawSegments = decoded.split("/").filter((s) => s.length > 0);
  for (const seg of rawSegments) {
    if (seg === "." || seg === "..") {
      return null;
    }
  }
  return rawSegments;
}

function parseBasicAuth(req: Request): { email: string; key: string } | null {
  const header = req.headers.authorization;
  if (!header || !/^Basic\s+/i.test(header)) return null;
  const b64 = header.replace(/^Basic\s+/i, "").trim();
  let decoded = "";
  try {
    decoded = Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon === -1) return null;
  return {
    email: decoded.slice(0, colon).trim().toLowerCase(),
    key: decoded.slice(colon + 1),
  };
}

interface DavFolder {
  id: number;
  name: string;
  parentId: number | null;
  createdAt: number;
}

interface DavFile {
  id: number;
  name: string;
  displayName: string;
  folderId: number | null;
  size: number;
  mimeType: string | null;
  encrypted: number;
  createdAt: number;
}

function withDisambiguatedNames(
  files: Array<Omit<DavFile, "displayName">>,
): DavFile[] {
  const counts = new Map<string, number>();
  for (const f of files) {
    const k = f.name.toLowerCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return files.map((f) => {
    if ((counts.get(f.name.toLowerCase()) ?? 0) <= 1) {
      return { ...f, displayName: f.name };
    }
    const dot = f.name.lastIndexOf(".");
    const displayName =
      dot > 0
        ? `${f.name.slice(0, dot)} (${f.id})${f.name.slice(dot)}`
        : `${f.name} (${f.id})`;
    return { ...f, displayName };
  });
}

function encodeHref(segments: string[], trailingSlash = false): string {
  const base = "/dav/" + segments.map((s) => encodeURIComponent(s)).join("/");
  if (segments.length === 0) return "/dav/";
  return trailingSlash ? `${base}/` : base;
}

/**
 * WebDAV router mounted at /dav (compatible with rclone and desktop WebDAV clients).
 * Auth: HTTP Basic where username = account email, password = access key (NEVER account password).
 * Browser-encrypted files and folders are strictly hidden.
 */
export function createWebDavRouter(db: DatabaseSync, config: AppConfig): Router {
  const router = express.Router();
  const failedLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 60,
    message: "Too many failed WebDAV login attempts.",
  });

  const getFolders = (userId: number): DavFolder[] =>
    db
      .prepare(
        `SELECT id, name, parent_id AS parentId, created_at AS createdAt
         FROM folders
         WHERE user_id = ? AND deleted_at IS NULL AND encrypted = 0`,
      )
      .all(userId) as unknown as DavFolder[];

  const getFilesInFolder = (userId: number, folderId: number | null): DavFile[] => {
    const rows = (
      folderId === null
        ? db
            .prepare(
              `SELECT id, name, folder_id AS folderId, size, mime_type AS mimeType,
                      encrypted, created_at AS createdAt
               FROM files
               WHERE user_id = ? AND folder_id IS NULL AND status = 'saved'
                 AND COALESCE(client_encrypted, 0) = 0`,
            )
            .all(userId)
        : db
            .prepare(
              `SELECT id, name, folder_id AS folderId, size, mime_type AS mimeType,
                      encrypted, created_at AS createdAt
               FROM files
               WHERE user_id = ? AND folder_id = ? AND status = 'saved'
                 AND COALESCE(client_encrypted, 0) = 0`,
            )
            .all(userId, folderId)
    ) as unknown as Array<Omit<DavFile, "displayName">>;
    return withDisambiguatedNames(rows);
  };

  const resolvePath = (
    userId: number,
    segments: string[],
  ):
    | { kind: "root" }
    | { kind: "folder"; folder: DavFolder; segments: string[] }
    | { kind: "file"; file: DavFile; segments: string[] }
    | { kind: "missing" } => {
    if (segments.length === 0) return { kind: "root" };
    const folders = getFolders(userId);
    let currentParent: number | null = null;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const isLast = i === segments.length - 1;
      const folderMatch = folders.find(
        (f) => f.parentId === currentParent && f.name.toLowerCase() === seg.toLowerCase(),
      );
      if (folderMatch) {
        if (isLast) return { kind: "folder", folder: folderMatch, segments };
        currentParent = folderMatch.id;
        continue;
      }
      if (isLast) {
        const files = getFilesInFolder(userId, currentParent);
        const fileMatch = files.find(
          (f) => f.displayName.toLowerCase() === seg.toLowerCase(),
        );
        if (fileMatch) return { kind: "file", file: fileMatch, segments };
      }
      return { kind: "missing" };
    }
    return { kind: "missing" };
  };

  const authChallenge = (res: Response) => {
    res.setHeader("WWW-Authenticate", 'Basic realm="SkyLocker WebDAV"');
    res.status(401).send("Authentication required. Use email + access key.");
  };

  const authenticate = (req: Request, res: Response): AuthenticatedApiKey | null => {
    const creds = parseBasicAuth(req);
    if (!creds) {
      authChallenge(res);
      return null;
    }
    const found = lookupApiKey(db, creds.key);
    if (!found || found.user.email.toLowerCase() !== creds.email) {
      failedLimiter(req, res, () => authChallenge(res));
      return null;
    }
    return found;
  };

  router.all(/.*/, async (req: Request, res: Response) => {
    const method = req.method.toUpperCase();

    if (method === "OPTIONS") {
      res.setHeader("DAV", "1, 2");
      res.setHeader("Allow", "OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, DELETE, MOVE, LOCK, UNLOCK");
      res.status(204).end();
      return;
    }

    const auth = authenticate(req, res);
    if (!auth) return;

    const rawPath = req.path || "/";
    const segments = normalizeDavPath(rawPath);
    if (segments === null) {
      res.status(400).send("Invalid WebDAV path.");
      return;
    }

    const user = auth.user;
    const target = resolvePath(user.id, segments);

    // Phase 1: PROPFIND
    if (method === "PROPFIND") {
      if (target.kind === "missing") {
        res.status(404).send("Not found");
        return;
      }
      const depth = String(req.headers.depth ?? "1");
      const responses: string[] = [];

      const pushFolderProp = (segs: string[], name: string, createdAt: number) => {
        responses.push(`<d:response>
  <d:href>${xmlEscape(encodeHref(segs, true))}</d:href>
  <d:propstat>
    <d:prop>
      <d:displayname>${xmlEscape(name)}</d:displayname>
      <d:resourcetype><d:collection/></d:resourcetype>
      <d:getlastmodified>${new Date(createdAt).toUTCString()}</d:getlastmodified>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`);
      };

      const pushFileProp = (segs: string[], f: DavFile) => {
        responses.push(`<d:response>
  <d:href>${xmlEscape(encodeHref(segs, false))}</d:href>
  <d:propstat>
    <d:prop>
      <d:displayname>${xmlEscape(f.displayName)}</d:displayname>
      <d:resourcetype/>
      <d:getcontentlength>${f.size}</d:getcontentlength>
      <d:getcontenttype>${xmlEscape(f.mimeType || "application/octet-stream")}</d:getcontenttype>
      <d:getlastmodified>${new Date(f.createdAt).toUTCString()}</d:getlastmodified>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`);
      };

      if (target.kind === "file") {
        pushFileProp(target.segments, target.file);
      } else {
        const folderId = target.kind === "folder" ? target.folder.id : null;
        const folderName = target.kind === "folder" ? target.folder.name : "SkyLocker";
        const createdAt = target.kind === "folder" ? target.folder.createdAt : Date.now();
        pushFolderProp(segments, folderName, createdAt);

        if (depth !== "0") {
          const children = getFolders(user.id).filter((f) => f.parentId === folderId);
          for (const child of children) {
            pushFolderProp([...segments, child.name], child.name, child.createdAt);
          }
          const files = getFilesInFolder(user.id, folderId);
          for (const file of files) {
            pushFileProp([...segments, file.displayName], file);
          }
        }
      }

      const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
${responses.join("\n")}
</d:multistatus>`;
      res.status(207).setHeader("Content-Type", "application/xml; charset=utf-8").send(xml);
      return;
    }

    // Phase 1: GET / HEAD with HTTP Range support
    if (method === "GET" || method === "HEAD") {
      if (target.kind !== "file") {
        res.status(target.kind === "missing" ? 404 : 405).end();
        return;
      }
      if (method === "HEAD") {
        res
          .status(200)
          .setHeader("Accept-Ranges", "bytes")
          .setHeader("Content-Length", String(target.file.size))
          .setHeader("Content-Type", target.file.mimeType || "application/octet-stream")
          .setHeader("Last-Modified", new Date(target.file.createdAt).toUTCString())
          .end();
        return;
      }
      const parts = db
        .prepare(
          `SELECT "index", main_message_id, backup_message_id, size
           FROM parts WHERE file_id = ? ORDER BY "index" ASC`,
        )
        .all(target.file.id) as Array<{
        index: number;
        main_message_id: number;
        backup_message_id: number;
        size: number;
      }>;
      if (parts.length === 0) {
        res.status(404).end();
        return;
      }
      const parsedRange = parseSingleRange(req.headers.range, target.file.size);
      if (parsedRange === "invalid") {
        res.status(416).setHeader("Content-Range", `bytes */${target.file.size}`).end();
        return;
      }
      await streamTelegramFile({
        req,
        res,
        config,
        fileName: target.file.displayName,
        totalSize: target.file.size,
        parts,
        parsedRange,
        encrypted: Boolean(target.file.encrypted),
        contentType: target.file.mimeType || "application/octet-stream",
      });
      return;
    }

    // Phase 2 write methods require read_write scope.
    if (auth.scope !== "read_write") {
      res.status(403).send("Read-only access key cannot modify files.");
      return;
    }

    // Windows File Explorer compatibility stubs for LOCK / UNLOCK.
    if (method === "LOCK") {
      const token = `opaquelocktoken:${crypto.randomUUID()}`;
      res.setHeader("Lock-Token", `<${token}>`);
      res
        .status(200)
        .setHeader("Content-Type", "application/xml; charset=utf-8")
        .send(
          `<?xml version="1.0" encoding="utf-8"?><d:prop xmlns:d="DAV:"><d:lockdiscovery><d:activelock><d:locktoken><d:href>${token}</d:href></d:locktoken></d:activelock></d:lockdiscovery></d:prop>`,
        );
      return;
    }
    if (method === "UNLOCK") {
      res.status(204).end();
      return;
    }

    if (method === "MKCOL") {
      if (segments.length === 0) {
        res.status(405).end();
        return;
      }
      if (target.kind !== "missing") {
        res.status(405).send("Collection already exists.");
        return;
      }
      const parentTarget = resolvePath(user.id, segments.slice(0, -1));
      if (parentTarget.kind !== "root" && parentTarget.kind !== "folder") {
        res.status(409).send("Parent folder does not exist.");
        return;
      }
      const parentId = parentTarget.kind === "folder" ? parentTarget.folder.id : null;
      const folderName = sanitizeFolderName(segments[segments.length - 1]!);
      if (!folderName) {
        res.status(400).send("Invalid folder name.");
        return;
      }
      db.prepare(
        "INSERT INTO folders (user_id, name, parent_id, encrypted, created_at) VALUES (?, ?, ?, 0, ?)",
      ).run(user.id, folderName, parentId, Date.now());
      res.status(201).end();
      return;
    }

    if (method === "DELETE") {
      if (target.kind === "missing" || target.kind === "root") {
        res.status(target.kind === "missing" ? 404 : 405).end();
        return;
      }
      const now = Date.now();
      if (target.kind === "file") {
        db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(target.file.id);
        db.prepare("UPDATE files SET status = 'trash', deleted_at = ? WHERE id = ? AND user_id = ?").run(
          now,
          target.file.id,
          user.id,
        );
        res.status(204).end();
        return;
      }
      const rows = getFolders(user.id) as unknown as FolderTreeRow[];
      const treeIds = [target.folder.id, ...getDescendantFolderIds(rows, target.folder.id)];
      db.exec("BEGIN IMMEDIATE");
      for (const fid of treeIds) {
        db.prepare(
          "UPDATE folders SET deleted_at = ?, trash_root_id = ?, pinned = 0 WHERE id = ? AND user_id = ?",
        ).run(now, target.folder.id, fid, user.id);
        db.prepare("UPDATE folder_shares SET revoked = 1 WHERE folder_id = ?").run(fid);
        const inside = db
          .prepare("SELECT id FROM files WHERE user_id = ? AND folder_id = ? AND status = 'saved'")
          .all(user.id, fid) as Array<{ id: number }>;
        for (const f of inside) {
          db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(f.id);
          db.prepare("UPDATE files SET status = 'trash', deleted_at = ? WHERE id = ? AND user_id = ?").run(
            now,
            f.id,
            user.id,
          );
        }
      }
      db.exec("COMMIT");
      res.status(204).end();
      return;
    }

    if (method === "MOVE") {
      if (target.kind === "missing" || target.kind === "root") {
        res.status(target.kind === "missing" ? 404 : 405).end();
        return;
      }
      const destHeader = String(req.headers.destination ?? "");
      if (!destHeader) {
        res.status(400).send("Missing Destination header.");
        return;
      }
      let destPath = destHeader;
      try {
        if (/^https?:\/\//i.test(destHeader)) {
          destPath = new URL(destHeader).pathname;
        }
      } catch {
        res.status(400).send("Invalid Destination header.");
        return;
      }
      if (destPath.startsWith("/dav")) destPath = destPath.slice(4);
      const destSegs = normalizeDavPath(destPath);
      if (!destSegs || destSegs.length === 0) {
        res.status(400).send("Invalid destination path.");
        return;
      }
      const destParent = resolvePath(user.id, destSegs.slice(0, -1));
      if (destParent.kind !== "root" && destParent.kind !== "folder") {
        res.status(409).send("Destination parent folder not found.");
        return;
      }
      const destParentId = destParent.kind === "folder" ? destParent.folder.id : null;
      const destName = destSegs[destSegs.length - 1]!;
      if (target.kind === "folder") {
        const clean = sanitizeFolderName(destName);
        if (!clean) {
          res.status(400).send("Invalid folder name.");
          return;
        }
        db.prepare("UPDATE folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?").run(
          clean,
          destParentId,
          target.folder.id,
          user.id,
        );
      } else {
        db.prepare("UPDATE files SET name = ?, folder_id = ? WHERE id = ? AND user_id = ?").run(
          destName,
          destParentId,
          target.file.id,
          user.id,
        );
      }
      res.status(201).end();
      return;
    }

    if (method === "PUT") {
      if (segments.length === 0) {
        res.status(405).end();
        return;
      }
      const parentTarget = resolvePath(user.id, segments.slice(0, -1));
      if (parentTarget.kind !== "root" && parentTarget.kind !== "folder") {
        res.status(409).send("Parent folder does not exist.");
        return;
      }
      const parentId = parentTarget.kind === "folder" ? parentTarget.folder.id : null;
      const fileName = sanitizeFileName(segments[segments.length - 1]!);
      const MAX_DAV_PUT_BYTES = 1900 * 1024 * 1024;
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > MAX_DAV_PUT_BYTES) {
        res.status(413).send("WebDAV PUT supports up to 1.9 GB per file.");
        return;
      }

      const davDir = path.join(config.tmpDir, "dav");
      await fsp.mkdir(davDir, { recursive: true });
      const id = crypto.randomBytes(12).toString("hex");
      const plainPath = path.join(davDir, `${id}.plain`);
      const encPath = path.join(davDir, `${id}.enc`);

      try {
        // Stream directly to disk (never buffered in RAM) while computing SHA-256.
        const hash = crypto.createHash("sha256");
        let receivedBytes = 0;
        await new Promise<void>((resolve, reject) => {
          const out = fs.createWriteStream(plainPath);
          let failed = false;
          const fail = (err: Error) => {
            if (failed) return;
            failed = true;
            out.destroy();
            reject(err);
          };
          out.on("error", fail);
          req.on("error", fail);
          req.on("aborted", () => fail(new Error("Upload aborted.")));
          req.on("data", (chunk: Buffer) => {
            receivedBytes += chunk.length;
            if (receivedBytes > MAX_DAV_PUT_BYTES) {
              fail(new Error("WebDAV PUT exceeds 1.9 GB limit."));
              return;
            }
            hash.update(chunk);
            if (!out.write(chunk)) {
              req.pause();
              out.once("drain", () => req.resume());
            }
          });
          req.on("end", () => {
            if (!failed) out.end(() => resolve());
          });
        });

        const sha256 = hash.digest("hex");
        const quotaBytes = user.role === "owner" ? 0 : user.quota_bytes;
        if (quotaBytes > 0) {
          const usedRow = db
            .prepare(
              `SELECT COALESCE(SUM(p.size), 0) AS used
               FROM files f JOIN parts p ON p.file_id = f.id
               WHERE f.user_id = ? AND f.status IN ('saved', 'trash')`,
            )
            .get(user.id) as { used: number };
          if (Number(usedRow.used ?? 0) + receivedBytes > quotaBytes) {
            res.status(507).send("Not enough storage quota.");
            return;
          }
        }

        const masterKey = getFileEncryptionMasterKey(config.dbBackupKey);
        const { encryptedSize } = await encryptFileRangeChunked(
          plainPath,
          0,
          receivedBytes,
          encPath,
          masterKey,
        );
        const opaqueName = `sl_dav_${id}.bin`;

        // Upload to main + backup channels through the multi-bot pool (with flood-wait failover).
        const { mainMsgId, backupMsgId } = await runWithBotPool(
          config,
          "webdav-put",
          async (client) => {
            const customFile = new tgUploads.CustomFile(
              opaqueName,
              encryptedSize,
              encPath,
            );
            const mainMsg = await client.sendFile(config.mainChannelId, {
              file: customFile,
              caption: `Managed by SkyLocker — please don't delete or edit this message.`,
              forceDocument: true,
            });
            const backupMsg = await client.sendFile(config.backupChannelId, {
              file: (mainMsg as any).media,
              caption: `Managed by SkyLocker — backup copy.`,
              forceDocument: true,
            });
            return { mainMsgId: Number(mainMsg.id), backupMsgId: Number(backupMsg.id) };
          },
        );

        const now = Date.now();
        const isOverwrite = target.kind === "file";
        db.exec("BEGIN IMMEDIATE");
        if (isOverwrite) {
          db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(target.file.id);
          db.prepare("UPDATE files SET status = 'trash', deleted_at = ?, folder_id = NULL WHERE id = ? AND user_id = ?").run(
            now,
            target.file.id,
            user.id,
          );
        }
        const fIns = db
          .prepare(
            `INSERT INTO files (user_id, folder_id, name, size, sha256, mime_type, status, encrypted, client_encrypted, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'saved', 1, 0, ?)`,
          )
          .run(
            user.id,
            parentId,
            fileName,
            receivedBytes,
            sha256,
            String(req.headers["content-type"] || "application/octet-stream"),
            now,
          );
        const fileId = Number(fIns.lastInsertRowid);
        db.prepare(
          `INSERT INTO parts (file_id, "index", main_message_id, backup_message_id, size)
           VALUES (?, 0, ?, ?, ?)`,
        ).run(fileId, mainMsgId, backupMsgId, receivedBytes);
        db.exec("COMMIT");

        res.status(isOverwrite ? 204 : 201).end();
        return;
      } catch (err) {
        console.error("[webdav-put] error:", err instanceof Error ? err.message : err);
        if (!res.headersSent) {
          res.status(502).send(err instanceof Error ? err.message : "WebDAV upload failed.");
        }
        return;
      } finally {
        await fsp.rm(plainPath, { force: true }).catch(() => {});
        await fsp.rm(encPath, { force: true }).catch(() => {});
      }
    }

    res.status(405).end();
  });

  return router;
}
