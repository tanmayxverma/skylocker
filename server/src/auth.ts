import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import type { DatabaseSync } from "node:sqlite";

export const SESSION_COOKIE_NAME = "skylocker_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface AuthUser {
  id: number;
  email: string;
  role: "owner" | "user";
  quota_bytes: number;
  blocked: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      sessionTokenHash?: string;
    }
  }
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) return reject(err);
      resolve(`scrypt$${salt.toString("hex")}$${key.toString("hex")}`);
    });
  });
}

export function verifyPassword(password: string, stored: string): Promise<boolean> {
  return new Promise((resolve) => {
    const parts = stored.split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt") {
      return resolve(false);
    }
    const salt = Buffer.from(parts[1], "hex");
    const expected = Buffer.from(parts[2], "hex");
    crypto.scrypt(password, salt, expected.length, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err || key.length !== expected.length) return resolve(false);
      resolve(crypto.timingSafeEqual(key, expected));
    });
  });
}

export function generateInviteCode(): string {
  return crypto.randomBytes(16).toString("base64url");
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const pair of header.split(";")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const isProduction = process.env.NODE_ENV === "production";
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction || req.secure,
    maxAge: SESSION_TTL_MS,
    path: "/",
  });
}

export function clearSessionCookie(req: Request, res: Response): void {
  const isProduction = process.env.NODE_ENV === "production";
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction || req.secure,
    path: "/",
  });
}

export function createSession(db: DatabaseSync, userId: number): { token: string; tokenHash: string } {
  const token = generateSessionToken();
  const tokenHash = sha256Hex(token);
  const now = Date.now();
  db.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
  ).run(tokenHash, userId, now + SESSION_TTL_MS, now);
  return { token, tokenHash };
}

export function deleteSession(db: DatabaseSync, tokenHash: string): void {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
}

export function getSessionUser(
  db: DatabaseSync,
  req: Request,
): { user: AuthUser; tokenHash: string } | null {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;

  const tokenHash = sha256Hex(token);
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.role, u.quota_bytes, u.blocked, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash) as (AuthUser & { expires_at: number }) | undefined;

  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    deleteSession(db, tokenHash);
    return null;
  }
  if (row.blocked) {
    deleteSession(db, tokenHash);
    return null;
  }

  return {
    tokenHash,
    user: {
      id: row.id,
      email: row.email,
      role: row.role,
      quota_bytes: row.quota_bytes,
      blocked: row.blocked,
    },
  };
}

export function requireAuth(db: DatabaseSync) {
  return (req: Request, res: Response, next: NextFunction) => {
    const found = getSessionUser(db, req);
    if (!found) {
      res.status(401).json({ error: "Please log in first." });
      return;
    }
    req.user = found.user;
    req.sessionTokenHash = found.tokenHash;
    next();
  };
}

/**
 * Simple in-memory rate limiter (sliding window per IP + bucket).
 */
export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  message: string;
}) {
  const hits = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const cutoff = now - options.windowMs;

    const recent = (hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= options.maxRequests) {
      // Retry only after enough accepted requests have left the rolling window.
      // Rejected requests are not added to the window.
      const limiting = [...recent].sort((a, b) => b - a)[Math.ceil(options.maxRequests) - 1];
      const retryAfterSeconds = Math.max(1, Math.ceil((limiting + options.windowMs - now) / 1000));
      res.setHeader("Cache-Control", "no-store");
      if (Number.isSafeInteger(retryAfterSeconds)) {
        res.setHeader("Retry-After", String(retryAfterSeconds));
        res.status(429).json({ error: options.message, retryAfterSeconds });
      } else {
        res.status(429).json({ error: options.message });
      }
      return;
    }

    recent.push(now);
    hits.set(key, recent);

    // Keep memory bounded if many IPs connect over time.
    if (hits.size > 5000) {
      for (const [k, times] of hits) {
        const alive = times.filter((t) => t > cutoff);
        if (alive.length === 0) hits.delete(k);
        else hits.set(k, alive);
      }
    }

    next();
  };
}
