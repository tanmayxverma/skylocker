import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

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
const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});
const original = globalThis.fetch;
try {
  const { uploadFileResumable, ApiHttpError } = await server.ssrLoadModule("/src/api.ts");
  const file = new File(["test"], "synthetic", { lastModified: 123 });
  const options = () => ({ signal: new AbortController().signal, onProgress() {} });
  const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
  for (const status of [400, 429, 503, 507]) {
    globalThis.fetch = async (input) => {
      assert.equal(input, "/api/uploads/init");
      return reply({ error: "Synthetic upload request failure" }, status);
    };
    await assert.rejects(uploadFileResumable(file, options()), (err: unknown) =>
      err instanceof ApiHttpError && (err as { status: number }).status === status);
  }

  // The streaming chunk endpoint does not use requestJson but retains the
  // same status for queue control.
  globalThis.fetch = async (input) => {
    if (input === "/api/uploads/init") return reply({
      uploadId: "synthetic", chunkSize: 4, receivedBytes: 0, stage: "uploading",
    });
    assert.equal(input, "/api/uploads/synthetic/chunk?offset=0");
    return reply({ error: "Synthetic service busy" }, 503);
  };
  await assert.rejects(uploadFileResumable(file, options()), (err: unknown) =>
    err instanceof ApiHttpError && (err as { status: number }).status === 503);
  console.log("PASS: real browser upload API preserves HTTP statuses from init and chunk requests.");
} finally {
  globalThis.fetch = original;
  await server.close();
}
