import assert from "node:assert/strict";
import {
  GOOGLE_NONCE_TTL_MS,
  createGoogleNonce,
  isValidGoogleIssuer,
  verifyGoogleNonceCookie,
} from "../googleAuth.js";

const secret = "test-session-secret-only";
const now = Date.UTC(2027, 0, 2, 18, 0, 0);

// 1. Valid nonce verifies cleanly.
const issued = createGoogleNonce(secret, now);
assert.ok(issued.nonce.length >= 32);
assert.ok(!issued.cookieValue.includes(issued.nonce), "cookie must store hash, not raw nonce");
assert.equal(verifyGoogleNonceCookie(secret, issued.cookieValue, issued.nonce, now + 1000), true);

// 2. Wrong nonce rejected.
assert.equal(verifyGoogleNonceCookie(secret, issued.cookieValue, "wrong-nonce", now + 1000), false);

// 3. Missing cookie or missing claim rejected.
assert.equal(verifyGoogleNonceCookie(secret, undefined, issued.nonce, now + 1000), false);
assert.equal(verifyGoogleNonceCookie(secret, issued.cookieValue, undefined, now + 1000), false);
assert.equal(verifyGoogleNonceCookie(secret, issued.cookieValue, "", now + 1000), false);

// 4. Tampered signature or different secret rejected.
assert.equal(verifyGoogleNonceCookie("other-secret", issued.cookieValue, issued.nonce, now + 1000), false);
const tampered = issued.cookieValue.slice(0, -1) + (issued.cookieValue.endsWith("0") ? "1" : "0");
assert.equal(verifyGoogleNonceCookie(secret, tampered, issued.nonce, now + 1000), false);

// 5. Expired nonce rejected.
assert.equal(
  verifyGoogleNonceCookie(secret, issued.cookieValue, issued.nonce, now + GOOGLE_NONCE_TTL_MS + 1),
  false,
);

// 6. Future-dated nonce (> 60s skew) rejected.
assert.equal(verifyGoogleNonceCookie(secret, issued.cookieValue, issued.nonce, now - 120_000), false);

// 7. Issuer allowlist.
assert.equal(isValidGoogleIssuer("https://accounts.google.com"), true);
assert.equal(isValidGoogleIssuer("accounts.google.com"), true);
assert.equal(isValidGoogleIssuer("https://evil.example"), false);
assert.equal(isValidGoogleIssuer(undefined), false);

console.log("PASS: Google Sign-In single-use nonce creation, HMAC verification, expiry, tampering, and issuer validation.");
