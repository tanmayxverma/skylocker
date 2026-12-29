import crypto from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import type { DatabaseSync } from "node:sqlite";
import { createRateLimiter, requireAuth, sha256Hex, type AuthUser } from "./auth.js";

export type ApiKeyScope = "read" | "read_write";

export interface AuthenticatedApiKey {
  keyId: number;
  scope: ApiKeyScope;
  user: AuthUser;
}

export function generateAccessKey(): { rawKey: string; keyPrefix: string; keyHash: string } {
  const token = crypto.randomBytes(24).toString("base64url");
  const rawKey = `sl_${token}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, 10),
    keyHash: sha256Hex(rawKey),
  };
}

export function revokeAllApiKeysForUser(db: DatabaseSync, userId: number): number {
  const r = db
    .prepare("UPDATE api_keys SET revoked = 1 WHERE user_id = ? AND revoked = 0")
    .run(userId);
  return Number(r.changes ?? 0);
}

export function lookupApiKey(
  db: DatabaseSync,
  rawKey: string,
): AuthenticatedApiKey | null {
  if (!rawKey || !rawKey.startsWith("sl_") || rawKey.length < 20) return null;
  const keyHash = sha256Hex(rawKey);
  const row = db
    .prepare(
      `SELECT k.id AS keyId, k.scope AS scope, k.revoked AS revoked,
              u.id, u.email, u.role, u.quota_bytes, u.blocked
       FROM api_keys k
       JOIN users u ON u.id = k.user_id
       WHERE k.key_hash = ?`,
    )
    .get(keyHash) as
    | (AuthUser & { keyId: number; scope: ApiKeyScope; revoked: number })
    | undefined;

  if (!row || row.revoked || row.blocked) return null;

  try {
    db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(Date.now(), row.keyId);
  } catch {
    // Non-fatal telemetry update
  }

  return {
    keyId: row.keyId,
    scope: row.scope === "read_write" ? "read_write" : "read",
    user: {
      id: row.id,
      email: row.email,
      role: row.role,
      quota_bytes: row.quota_bytes,
      blocked: row.blocked,
    },
  };
}

export function parseBearerKey(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || typeof auth !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match ? match[1]! : null;
}

export function requireApiKeyScope(
  auth: AuthenticatedApiKey,
  required: ApiKeyScope,
  res: Response,
): boolean {
  if (required === "read_write" && auth.scope !== "read_write") {
    res.status(403).json({
      error: "This access key is read-only. Create a read-write key in Settings > Connected apps.",
    });
    return false;
  }
  return true;
}

/**
 * Session-auth ONLY router for managing access keys under /api/keys.
 * API keys are strictly refused here.
 */
export function createApiKeysRouter(db: DatabaseSync): Router {
  const router = express.Router();
  const auth = requireAuth(db);
  const keyLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 30,
    message: "Too many key requests. Please wait a few minutes.",
  });

  router.get("/keys", auth, (req, res) => {
    const user = req.user!;
    const rows = db
      .prepare(
        `SELECT id, name, key_prefix AS keyPrefix, scope, revoked,
                last_used_at AS lastUsedAt, created_at AS createdAt
         FROM api_keys
         WHERE user_id = ?
         ORDER BY created_at DESC`,
      )
      .all(user.id) as Array<{
      id: number;
      name: string;
      keyPrefix: string;
      scope: ApiKeyScope;
      revoked: number;
      lastUsedAt: number | null;
      createdAt: number;
    }>;

    res.json({
      keys: rows.map((r) => ({ ...r, revoked: Boolean(r.revoked) })),
    });
  });

  router.post("/keys", auth, keyLimiter, (req, res) => {
    const user = req.user!;
    const name =
      typeof req.body?.name === "string"
        ? req.body.name.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 60)
        : "";
    if (!name) {
      res.status(400).json({ error: "Please enter a name for this access key." });
      return;
    }
    const rawScope = req.body?.scope;
    const scope: ApiKeyScope = rawScope === "read_write" ? "read_write" : "read";

    const activeCount = db
      .prepare("SELECT COUNT(*) AS count FROM api_keys WHERE user_id = ? AND revoked = 0")
      .get(user.id) as { count: number };
    if (activeCount.count >= 25) {
      res.status(400).json({ error: "You can have at most 25 active access keys." });
      return;
    }

    const { rawKey, keyPrefix, keyHash } = generateAccessKey();
    const now = Date.now();
    const inserted = db
      .prepare(
        `INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scope, revoked, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(user.id, name, keyPrefix, keyHash, scope, now);

    res.status(201).json({
      key: rawKey, // Returned ONCE only.
      info: {
        id: Number(inserted.lastInsertRowid),
        name,
        keyPrefix,
        scope,
        revoked: false,
        lastUsedAt: null,
        createdAt: now,
      },
    });
  });

  router.delete("/keys/:id", auth, (req, res) => {
    const user = req.user!;
    const keyId = Number(req.params.id);
    if (!Number.isInteger(keyId) || keyId <= 0) {
      res.status(400).json({ error: "Invalid key ID." });
      return;
    }
    const result = db
      .prepare("UPDATE api_keys SET revoked = 1 WHERE id = ? AND user_id = ?")
      .run(keyId, user.id);
    if (Number(result.changes) === 0) {
      res.status(404).json({ error: "Access key not found." });
      return;
    }
    res.json({ ok: true });
  });

  return router;
}
