import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const MiB = 1024 * 1024;
const partSize = 1900 * MiB; // Backend rolling slice size.
const chunkSize = 16 * MiB;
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

try {
  // Run the actual browser upload entry point with mocked HTTP responses.
  // No large file is allocated: only the byte ranges in its slice calls are used.
  const { uploadFileResumable } = await server.ssrLoadModule("/src/api.ts");

  async function simulate(total: number, resumeAt: number) {
    storage.clear();
    const file = {
      name: "synthetic.mov",
      size: total,
      lastModified: 123,
      slice(start: number, end: number) { return { size: end - start }; },
    } as File;
    const uploadId = "test-upload";
    const receivedSizes: number[] = [];
    let received = resumeAt;
    let flushed = Math.floor(resumeAt / partSize) * partSize;
    let stage = "uploading";
    if (resumeAt) storage.set(`skylocker_upload_${file.name}:${file.size}:${file.lastModified}`, uploadId);

    const json = (payload: object, status = 200) => new Response(JSON.stringify(payload), { status });
    const uploadStatus = () => ({
      uploadId,
      fileId: 1,
      chunkSize,
      receivedBytes: received,
      stage,
      tgUploadedBytes: flushed,
      errorMessage: null,
    });

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "https://example.test");
      if (url.pathname === "/api/uploads/init") {
        assert.equal(resumeAt, 0, "resumption must reuse the existing upload");
        return json(uploadStatus(), 201);
      }
      if (url.pathname.endsWith("/chunk")) {
        assert.equal(stage, "uploading");
        assert.equal(Number(url.searchParams.get("offset")), received, "chunk must start at confirmed byte offset");
        const size = (init?.body as { size: number }).size;
        const max = Math.min(chunkSize, total - received, partSize - (received - flushed));
        if (size > max) return json({ error: "Chunk exceeds allowed size.", receivedBytes: received }, 413);
        assert.ok(size > 0);
        receivedSizes.push(size);
        received += size;
        if (received < total && received - flushed === partSize) stage = "flushing_part";
        return json({ receivedBytes: received, stage });
      }
      if (url.pathname.endsWith("/complete")) {
        assert.equal(received, total);
        stage = "saved";
        return json({ stage });
      }
      if (url.pathname === `/api/uploads/${uploadId}`) {
        if (stage === "flushing_part") {
          flushed = received;
          stage = "uploading";
        }
        return json(uploadStatus());
      }
      throw new Error(`Unexpected endpoint: ${url.pathname}`);
    };

    await uploadFileResumable(file, {
      signal: new AbortController().signal,
      onProgress: () => {},
    });
    assert.equal(received, total, "every original byte is accounted for");
    assert.equal(stage, "saved");
    assert.equal(storage.size, 0, "completion removes resume key");
    return receivedSizes;
  }

  // 16 MiB pieces leave 12 MiB at the end of the 1,900 MiB rolling slice.
  const nearBoundary = 1888 * MiB;
  const resumed = await simulate(2300 * MiB, nearBoundary);
  assert.equal(resumed[0], 12 * MiB, "an existing upload must resume across the boundary");
  const fresh = await simulate(3900 * MiB, 0);
  assert.equal(fresh.filter((size) => size === 12 * MiB).length, 2, "both intermediate slices must be aligned");
  const small = await simulate(1601 * MiB, 0);
  assert.equal(small.at(-1), 1 * MiB, "small uploads still send the short final chunk");
  console.log("PASS: resuming at 1888 MiB, fresh multi-part upload, and small final chunk");
} finally {
  await server.close();
}
