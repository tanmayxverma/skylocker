import crypto from "node:crypto";
import { sha256Hex } from "./auth.js";

export const GOOGLE_NONCE_COOKIE_NAME = "skylocker_g_nonce";
export const GOOGLE_NONCE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function signPayload(secret: string, payload: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`skylocker-google-nonce-v1\0${payload}`, "utf8")
    .digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  if (!/^[a-f0-9]+$/i.test(a) || !/^[a-f0-9]+$/i.test(b) || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/**
 * Create a single-use cryptographic nonce for Google Identity Services.
 * Only its SHA-256 hash and an HMAC signature are stored in the HttpOnly cookie.
 */
export function createGoogleNonce(
  secret: string,
  now = Date.now(),
): { nonce: string; cookieValue: string } {
  const nonce = crypto.randomBytes(32).toString("base64url");
  const nonceHash = sha256Hex(nonce);
  const payload = `${now}.${nonceHash}`;
  const sig = signPayload(secret, payload);
  return { nonce, cookieValue: `${payload}.${sig}` };
}

/**
 * Verify that the Google ID token `nonce` claim matches the server-issued
 * signed HttpOnly cookie and has not expired.
 */
export function verifyGoogleNonceCookie(
  secret: string,
  cookieValue: string | undefined,
  claimNonce: unknown,
  now = Date.now(),
): boolean {
  if (!cookieValue || typeof claimNonce !== "string" || !claimNonce.trim()) {
    return false;
  }
  const parts = cookieValue.split(".");
  if (parts.length !== 3) return false;
  const [issuedAtRaw, storedHash, storedSig] = parts;
  if (!issuedAtRaw || !/^\d+$/.test(issuedAtRaw) || !storedHash || !storedSig) {
    return false;
  }
  const issuedAt = Number(issuedAtRaw);
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 60_000 || now - issuedAt > GOOGLE_NONCE_TTL_MS) {
    return false;
  }
  const expectedSig = signPayload(secret, `${issuedAtRaw}.${storedHash}`);
  if (!safeEqualHex(storedSig, expectedSig)) {
    return false;
  }
  const claimHash = sha256Hex(claimNonce.trim());
  return safeEqualHex(storedHash, claimHash);
}

/** Accept only official Google Sign-In token issuers. */
export function isValidGoogleIssuer(iss: unknown): boolean {
  return iss === "https://accounts.google.com" || iss === "accounts.google.com";
}
