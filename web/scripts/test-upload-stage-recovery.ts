import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
  createPollTracker,
  evaluateUploadPollProgress,
  formatUploadStageLabel,
} from "../src/ui/uploadStage.ts";
import { runUploadQueue } from "../src/ui/cloudUploadQueue.ts";

// 1. Stage label formatting for distinct stages & real cooldown deadline.
const now = Date.UTC(2027, 0, 2, 12, 0, 0);
assert.equal(
  formatUploadStageLabel({ stage: "hashing", serverUploadPct: 100, tgUploadPct: 0, uploadedBytes: 100, nowMs: now }),
  "Checking integrity...",
);
assert.equal(
  formatUploadStageLabel({ stage: "encrypting", serverUploadPct: 100, tgUploadPct: 0, uploadedBytes: 100, nowMs: now }),
  "Encrypting file...",
);
assert.equal(
  formatUploadStageLabel({
    stage: "waiting_bot",
    serverUploadPct: 100,
    tgUploadPct: 0,
    uploadedBytes: 100,
    cooldownUntilMs: now + 125_000,
    nowMs: now,
  }),
  "Waiting for bot cooldown (2m 5s left)...",
);
assert.equal(
  formatUploadStageLabel({ stage: "waiting_bot", serverUploadPct: 100, tgUploadPct: 0, uploadedBytes: 100, nowMs: now }),
  "Waiting for available bot...",
);

// 2. Bounded poll tracker: active cooldown prevents false timeout; stall triggers after deadline.
let tracker = createPollTracker({ stage: "hashing", tgUploadedBytes: 0, cooldownUntilMs: null }, now);
const waitSnap = { stage: "waiting_bot", tgUploadedBytes: 0, cooldownUntilMs: now + 600_000 };
let res = evaluateUploadPollProgress(tracker, waitSnap, now + 1_000, 300_000);
assert.equal(res.waitingOnCooldown, true);
assert.equal(res.stalled, false);
tracker = res.nextState;

// Even past stallTimeoutMs, still waiting on cooldown deadline.
res = evaluateUploadPollProgress(tracker, waitSnap, now + 500_000, 300_000);
assert.equal(res.waitingOnCooldown, true);
assert.equal(res.stalled, false);

// Once cooldown expires with no new stage/bytes, stall triggers after stallTimeoutMs.
res = evaluateUploadPollProgress(tracker, waitSnap, now + 600_001, 300_000);
assert.equal(res.waitingOnCooldown, false);
assert.equal(res.stalled, true);

// 2b. Queued job waiting behind another upload must never be marked stalled.
const queuedTracker = createPollTracker({ stage: "queued", tgUploadedBytes: 0, queued: true }, now);
const queuedAfter10m = evaluateUploadPollProgress(
  queuedTracker,
  { stage: "queued", tgUploadedBytes: 0, queued: true },
  now + 600_000,
  300_000,
);
assert.equal(queuedAfter10m.stalled, false);
assert.equal(
  formatUploadStageLabel({ stage: "queued", serverUploadPct: 100, tgUploadPct: 0, uploadedBytes: 100, nowMs: now }),
  "Waiting in upload queue...",
);

// 2c. FLOOD_WAIT during uploading_main with cooldownUntilMs > now must show countdown & never stall.
const mainWaitTracker = createPollTracker(
  { stage: "uploading_main", tgUploadedBytes: 50, cooldownUntilMs: now + 600_000 },
  now,
);
const mainWaitCheck = evaluateUploadPollProgress(
  mainWaitTracker,
  { stage: "uploading_main", tgUploadedBytes: 50, cooldownUntilMs: now + 600_000 },
  now + 420_000,
  300_000,
);
assert.equal(mainWaitCheck.waitingOnCooldown, true);
assert.equal(mainWaitCheck.stalled, false);
assert.equal(
  formatUploadStageLabel({
    stage: "uploading_main",
    serverUploadPct: 100,
    tgUploadPct: 50,
    uploadedBytes: 100,
    cooldownUntilMs: now + 125_000,
    nowMs: now,
  }),
  "Waiting for rate limit (2m 5s left)...",
);

// 3. Real browser uploadFileResumable tests: slow bot recovery, stalled finalization, no re-send.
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
  const { uploadFileResumable, UploadOutcomeUnknownError } = await server.ssrLoadModule("/src/api.ts");
  const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });

  // 3a. Delayed bot transitions: hashing -> waiting_bot (with cooldown) -> encrypting -> uploading_main -> saved.
  storage.clear();
  const slowFile = new File(["hello"], "slow.jpg", { lastModified: 100 });
  const stagesSeen: string[] = [];
  let cooldownSeen: number | null = null;
  let initCalls = 0;
  let pollStep = 0;
  const pollPlan = [
    { stage: "hashing", tgUploadedBytes: 0, cooldownUntilMs: null },
    { stage: "waiting_bot", tgUploadedBytes: 0, cooldownUntilMs: Date.now() + 2_000 },
    { stage: "encrypting", tgUploadedBytes: 0, cooldownUntilMs: null },
    { stage: "uploading_main", tgUploadedBytes: 3, cooldownUntilMs: null },
    { stage: "saved", tgUploadedBytes: 5, cooldownUntilMs: null },
  ];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "https://example.test");
    if (url.pathname === "/api/uploads/init") {
      initCalls++;
      return json({ uploadId: "u-slow", fileId: 1, chunkSize: 1024, receivedBytes: 0, stage: "uploading", tgUploadedBytes: 0, errorMessage: null }, 201);
    }
    if (url.pathname.endsWith("/chunk")) return json({ receivedBytes: 5, stage: "uploading" });
    if (url.pathname.endsWith("/complete")) return json({ uploadId: "u-slow", stage: "hashing" }, 202);
    if (url.pathname === "/api/uploads/u-slow") {
      const next = pollPlan[Math.min(pollStep++, pollPlan.length - 1)]!;
      return json({ uploadId: "u-slow", fileId: 1, chunkSize: 1024, receivedBytes: 5, errorMessage: null, ...next });
    }
    throw new Error(`Unexpected endpoint: ${url.pathname}`);
  };
  await uploadFileResumable(slowFile, {
    signal: new AbortController().signal,
    stallTimeoutMs: 60_000,
    onProgress: (info: { stage: string; cooldownUntilMs?: number | null }) => {
      stagesSeen.push(info.stage);
      if (info.cooldownUntilMs) cooldownSeen = info.cooldownUntilMs;
    },
  });
  assert.equal(initCalls, 1);
  assert.ok(stagesSeen.includes("waiting_bot"));
  assert.ok(stagesSeen.includes("encrypting"));
  assert.ok(cooldownSeen !== null);
  assert.equal(storage.size, 0, "confirmed save removes resume key");

  // 3b. Stalled finalization throws UploadOutcomeUnknownError and PRESERVES resume key (no re-send).
  storage.clear();
  const stalledFile = new File(["world"], "stalled.jpg", { lastModified: 200 });
  const stalledKey = `skylocker_upload_${stalledFile.name}:${stalledFile.size}:${stalledFile.lastModified}`;
  initCalls = 0;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "https://example.test");
    if (url.pathname === "/api/uploads/init") {
      initCalls++;
      return json({ uploadId: "u-stall", fileId: 2, chunkSize: 1024, receivedBytes: 0, stage: "uploading", tgUploadedBytes: 0, errorMessage: null }, 201);
    }
    if (url.pathname.endsWith("/chunk")) return json({ receivedBytes: 5, stage: "uploading" });
    if (url.pathname.endsWith("/complete")) return json({ uploadId: "u-stall", stage: "hashing" }, 202);
    if (url.pathname === "/api/uploads/u-stall") {
      return json({ uploadId: "u-stall", fileId: 2, chunkSize: 1024, receivedBytes: 5, stage: "hashing", tgUploadedBytes: 0, errorMessage: null, cooldownUntilMs: null });
    }
    throw new Error(`Unexpected endpoint: ${url.pathname}`);
  };
  await assert.rejects(
    uploadFileResumable(stalledFile, {
      signal: new AbortController().signal,
      stallTimeoutMs: 50,
      onProgress: () => {},
    }),
    (err: unknown) => err instanceof UploadOutcomeUnknownError,
  );
  assert.equal(initCalls, 1, "stalled finalization must not re-send");
  assert.equal(storage.get(stalledKey), "u-stall", "resume key preserved for uncertain upload");

  // 3c. Re-running with preserved resumeKey checks status and completes WITHOUT calling init again.
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "https://example.test");
    if (url.pathname === "/api/uploads/init") {
      initCalls++;
      throw new Error("Must not re-initiate an uncertain upload");
    }
    if (url.pathname === "/api/uploads/u-stall") {
      return json({ uploadId: "u-stall", fileId: 2, chunkSize: 1024, receivedBytes: 5, stage: "saved", tgUploadedBytes: 5, errorMessage: null });
    }
    throw new Error(`Unexpected endpoint: ${url.pathname}`);
  };
  await uploadFileResumable(stalledFile, {
    signal: new AbortController().signal,
    stallTimeoutMs: 50,
    onProgress: () => {},
  });
  assert.equal(initCalls, 1);
  assert.equal(storage.size, 0);

  // 4. Queue halts on uncertain outcome and resuming runs only unstarted files.
  const files = [{ name: "a.jpg" }, { name: "b.jpg" }, { name: "c.jpg" }];
  const ran: string[] = [];
  const firstRun = await runUploadQueue(files, new AbortController().signal, async (item) => {
    ran.push(item.name);
    if (item.name === "b.jpg") return { kind: "failed", reason: "Outcome unknown", halt: true };
    return { kind: "saved" };
  });
  assert.equal(firstRun.saved, 1);
  assert.equal(firstRun.notStarted, 1);
  assert.equal(firstRun.haltedReason, "Outcome unknown");
  assert.deepEqual(ran, ["a.jpg", "b.jpg"]);

  const unstarted = firstRun.items.filter((i) => i.kind === "not_started").map((i) => files[i.index]!);
  assert.deepEqual(unstarted, [{ name: "c.jpg" }]);

  console.log("PASS: #22 distinct stages, real cooldown deadline, bounded stall recovery, no re-send on uncertain outcome, and unstarted queue resume.");
} finally {
  await server.close();
}
