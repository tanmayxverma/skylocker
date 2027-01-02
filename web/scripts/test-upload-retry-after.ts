import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { parseRetryAfter, formatRetryAdvice } from "../src/retryAfter.ts";
import { uploadBatchUntilLimited } from "../src/ui/uploadBatch.ts";

const now = Date.UTC(2027, 0, 2, 7);
assert.deepEqual(parseRetryAfter("125", 999, now), { retryAfterSeconds: 125, notBefore: now + 125000 });
assert.deepEqual(parseRetryAfter(new Date(now + 61000).toUTCString(), undefined, now),
  { retryAfterSeconds: 61, notBefore: now + 61000 });
assert.deepEqual(parseRetryAfter("0", undefined, now), { retryAfterSeconds: 0, notBefore: now });
assert.deepEqual(parseRetryAfter(null, 60, now), { retryAfterSeconds: 60, notBefore: now + 60000 });
for (const bad of [null, "bad", "-1", "2.5", "999999999999999999999"]) {
  assert.equal(parseRetryAfter(bad, undefined, now), undefined);
}
const message = formatRetryAdvice(parseRetryAfter("125", undefined, now)!);
assert.match(message, /at least 2m 5s/);
assert.match(message, /not before/);
assert.match(message, /Other limits may still apply/);

const calls: string[] = [];
const batch = await uploadBatchUntilLimited(["saved", "limited", "upcoming"], async item => {
  calls.push(item);
  return item === "saved" ? "saved" : "rate-limited";
});
assert.deepEqual(calls, ["saved", "limited"]);
assert.deepEqual(batch, { saved: 1, attempted: 2, rateLimited: true });
assert.deepEqual(await uploadBatchUntilLimited([1, 2], async i => i === 1 ? undefined : "saved"),
  { saved: 1, attempted: 2, rateLimited: false });

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});
process.env.VITE_CLOUD_ENABLED = "true";
const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});
const originalFetch = globalThis.fetch;
try {
  const { uploadFileResumable, ApiHttpError } = await vite.ssrLoadModule("/src/api.ts");
  const f = new File(["test"], "synthetic", { lastModified: 123 });
  const key = `skylocker_upload_${f.name}:${f.size}:${f.lastModified}`;
  const options = { signal: new AbortController().signal, onProgress() {} };
  const limited = () => new Response(
    JSON.stringify({ error: "Upload request limit reached", retryAfterSeconds: 99 }),
    { status: 429, headers: { "Retry-After": "75" } },
  );
  let attempts = 0;
  globalThis.fetch = async input => {
    assert.equal(input, "/api/uploads/init");
    attempts++;
    return limited();
  };
  const earliest = Date.now() + 75000;
  const checkHint = (err: unknown) => {
    assert.ok(err instanceof ApiHttpError);
    assert.equal(err.status, 429);
    assert.equal(err.retryHint?.retryAfterSeconds, 75);
    assert.ok(err.retryHint.notBefore >= earliest && err.retryHint.notBefore <= Date.now() + 75000);
    assert.match(err.message, /at least 1m 15s/);
    return true;
  };
  await assert.rejects(uploadFileResumable(f, options), checkHint);
  assert.equal(attempts, 1, "request must not retry automatically");
  // A rejected status/resume request must not start a new upload or discard
  // its resume reference.
  storage.set(key, "synthetic-pending");
  globalThis.fetch = async input => {
    assert.equal(input, "/api/uploads/synthetic-pending");
    attempts++;
    return limited();
  };
  await assert.rejects(uploadFileResumable(f, options), checkHint);
  assert.equal(attempts, 2);
  assert.equal(storage.get(key), "synthetic-pending");

  globalThis.fetch = async input => {
    assert.equal(input, "/api/uploads/synthetic-pending" + (attempts === 3 ? "/chunk?offset=0" : ""));
    attempts++;
    return attempts === 3
      ? new Response(JSON.stringify({
          uploadId: "synthetic-pending", fileId: 1, chunkSize: 16,
          receivedBytes: 0, stage: "uploading", tgUploadedBytes: 0,
        }))
      : limited();
  };
  await assert.rejects(uploadFileResumable(f, options), checkHint);
  assert.equal(attempts, 4);
  assert.equal(storage.get(key), "synthetic-pending");

  storage.clear();
  globalThis.fetch = async input => {
    assert.equal(input, "/api/uploads/init");
    attempts++;
    return new Response(JSON.stringify({ error: "Temporary space limit" }), { status: 429 });
  };
  await assert.rejects(uploadFileResumable(f, options), (err: unknown) => {
    assert.ok(err instanceof ApiHttpError);
    assert.equal(err.status, 429);
    assert.equal(err.retryHint, undefined, "do not invent a wait time");
    return true;
  });
  assert.equal(attempts, 5);
  console.log("PASS: Retry-After parsing, actual upload API, persistent resume reference, queue stops without automatic retry.");
} finally {
  globalThis.fetch = originalFetch;
  await vite.close();
}
