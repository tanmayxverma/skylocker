import assert from "node:assert/strict";
import { runUploadQueue, summarizeUploadQueue, createUploadBatchReport, isRetryLaterUploadStatus, type UploadOutcome } from "../src/ui/cloudUploadQueue.ts";

const files = ["good.jpg", "bad.jpg", "duplicate.jpg", "next.jpg"].map(name => ({ name }));
const calls: string[] = [];
const active = new AbortController();
const results: Record<string, UploadOutcome> = {
  "good.jpg": { kind: "saved" },
  "bad.jpg": { kind: "failed", reason: "network error" },
  "duplicate.jpg": { kind: "skipped", reason: "duplicate" },
  "next.jpg": { kind: "saved" },
};
const result = await runUploadQueue(files, active.signal, async item => {
  calls.push(item.name);
  return results[item.name];
});
assert.deepEqual(calls, files.map(f => f.name));
assert.deepEqual({ ...result, items: undefined }, { saved: 2, skipped: 1, canceled: 0, notStarted: 0, failures: [{ name: "bad.jpg", reason: "network error" }], items: undefined });
assert.deepEqual(result.items.map(item => item.kind), ["saved", "failed", "skipped", "saved"]);
assert.equal(summarizeUploadQueue(result), "Upload batch: 2 saved, 1 failed, 1 skipped.");

const stopping = new AbortController();
const started: string[] = [];
const canceled = await runUploadQueue(files, stopping.signal, async item => {
  started.push(item.name);
  if (item.name === "bad.jpg") {
    stopping.abort();
    return { kind: "canceled" };
  }
  return { kind: "saved" };
});
assert.deepEqual(started, ["good.jpg", "bad.jpg"]);
assert.deepEqual({ ...canceled, items: undefined }, { saved: 1, skipped: 0, canceled: 1, notStarted: 2, failures: [], items: undefined });
assert.deepEqual(canceled.items.map(item => item.kind), ["saved", "canceled", "not_started", "not_started"]);
assert.equal(summarizeUploadQueue(canceled), "Upload batch: 1 saved, 1 canceled, 2 not started.");

const thrown = await runUploadQueue(files.slice(0, 2), new AbortController().signal, async item => {
  if (item.name === "good.jpg") throw new Error("injected failure");
  return { kind: "saved" };
});
assert.equal(thrown.failures.length, 1);
assert.equal(thrown.saved, 1);
assert.equal(thrown.notStarted, 0);
let used = false;
const preAborted = new AbortController();
preAborted.abort();
const untouched = await runUploadQueue(files, preAborted.signal, async () => {
  used = true; return { kind: "saved" };
});
assert.equal(used, false);
assert.equal(untouched.notStarted, files.length);
// A stop request issued during an active transfer lets that transfer settle.
const stoppingAfterCurrent = new AbortController();
const stopped = await runUploadQueue(files, stoppingAfterCurrent.signal, async () => {
  stoppingAfterCurrent.abort();
  return { kind: "saved" };
});
assert.equal(stopped.saved, 1);
assert.equal(stopped.notStarted, 3);
const failingAfterStop = new AbortController();
const stoppedWithFailure = await runUploadQueue(files, failingAfterStop.signal, async () => {
  failingAfterStop.abort();
  throw new Error("transfer failed");
});
assert.equal(stoppedWithFailure.failures.length, 1);
assert.equal(stoppedWithFailure.canceled, 0);

const starts: string[] = [];
const limited = await runUploadQueue(files, new AbortController().signal, async (item) => {
  starts.push(item.name);
  return item.name === "bad.jpg"
    ? { kind: "failed", reason: "Hourly upload limit reached", halt: true }
    : { kind: "saved" };
});
assert.deepEqual(starts, ["good.jpg", "bad.jpg"]);
assert.equal(limited.haltedReason, "Hourly upload limit reached");
assert.equal(limited.notStarted, 2);
assert.deepEqual(JSON.parse(createUploadBatchReport(limited)).items.map((item: {kind: string}) => item.kind),
  ["saved", "failed", "not_started", "not_started"]);
for (const status of [401,403,429,503,507]) assert.equal(isRetryLaterUploadStatus(status), true);
for (const status of [400,404,409,413,500]) assert.equal(isRetryLaterUploadStatus(status), false);
console.log("PASS: Cloud batch honest outcomes, stop-after-current, per-file failure report and rate-limit stop.");

// Repeated names are separate selected items, and the JSON report includes every outcome.
const repeated = await runUploadQueue([{ name: "same.jpg", size: 1 }, { name: "same.jpg", size: 2 }],
  new AbortController().signal, async item => item.size === 1 ? { kind: "saved" } : { kind: "failed", reason: "File rejected" });
const report = JSON.parse(createUploadBatchReport(repeated));
assert.deepEqual(report.items.map(({ index, name, size, kind }: { index: number; name: string; size: number; kind: string }) =>
  [index, name, size, kind]), [[0, "same.jpg", 1, "saved"], [1, "same.jpg", 2, "failed"]]);
assert.match(report.note, /does not verify a restored copy or mirror/);
