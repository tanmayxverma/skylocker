import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claimTempSpace,
  clearAllTempClaims,
  getTempSpaceStats,
  releaseTempSpace,
  reserveBytesForRollingSlice,
} from "../diskSpace.js";
import { encryptedSizeForPlain } from "../cryptoFile.js";

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-disk-"));
  clearAllTempClaims();
  try {
    // 1. User cap blocks over-commit
    const r1 = await claimTempSpace("u1-a", 1, 600, tmp, {
      perUserBytes: 1000,
      totalBytes: 1500,
      reserveBytes: 0,
    });
    assert.equal(r1, null);

    const r2 = await claimTempSpace("u1-b", 1, 500, tmp, {
      perUserBytes: 1000,
      totalBytes: 1500,
      reserveBytes: 0,
    });
    assert.equal(r2, "user");

    // 2. Server total cap blocks a second user
    const r3 = await claimTempSpace("u2-a", 2, 1000, tmp, {
      perUserBytes: 1000,
      totalBytes: 1500,
      reserveBytes: 0,
    });
    assert.equal(r3, "server");

    // 3. Release restores capacity immediately
    releaseTempSpace("u1-a");
    assert.equal(getTempSpaceStats().activeClaims, 0);
    const r4 = await claimTempSpace("u2-a", 2, 1000, tmp, {
      perUserBytes: 1000,
      totalBytes: 1500,
      reserveBytes: 0,
    });
    assert.equal(r4, null);
    assert.equal(getTempSpaceStats().totalBytes, 1000);

    // 4. OS reserve limit blocks when reserve > free disk
    const r5 = await claimTempSpace("u3-a", 3, 10, tmp, {
      perUserBytes: 1000,
      totalBytes: 2000,
      reserveBytes: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(r5, "server");

    // 5. A rolling slice reserves both the plaintext file and its temporary encrypted copy.
    const slice = 1900 * 1024 * 1024;
    const reserve = reserveBytesForRollingSlice(slice);
    assert.equal(reserve, slice + encryptedSizeForPlain(slice));
    assert.ok(reserve > slice * 2, "Reserve must cover the plaintext slice plus its encrypted copy");
    assert.equal(reserveBytesForRollingSlice(1234), 1234 + encryptedSizeForPlain(1234));
    assert.equal(reserveBytesForRollingSlice(0), 0);

    // 6. One user with unlimited storage still cannot fill the server temp disk.
    clearAllTempClaims();
    const r6 = await claimTempSpace("big-a", 10, reserve, tmp, {
      perUserBytes: reserve * 10,
      totalBytes: reserve * 2,
      reserveBytes: 0,
    });
    assert.equal(r6, null);
    const r7 = await claimTempSpace("big-b", 10, reserve, tmp, {
      perUserBytes: reserve * 10,
      totalBytes: reserve * 2,
      reserveBytes: 0,
    });
    assert.equal(r7, null);
    const r8 = await claimTempSpace("big-c", 10, reserve, tmp, {
      perUserBytes: reserve * 10,
      totalBytes: reserve * 2,
      reserveBytes: 0,
    });
    assert.equal(r8, "server", "Server total cap must block extra uploads from the same user");
    releaseTempSpace("big-a");
    releaseTempSpace("big-b");

    console.log("PASS: diskSpace enforces per-user cap, global cap, upload+encrypted reserve, OS reserve margin, and clean release.");
  } finally {
    clearAllTempClaims();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
