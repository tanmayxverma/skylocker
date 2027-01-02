import assert from "node:assert/strict";
import { planTakeoutImport, reportedModifiedDate, compareOptionalDate } from "../src/ui/takeoutMetadata.ts";

const timestamp = "1668959449";
const expected = 1668959449000;
let mediaRead = 0;
function media(name: string, directory = "", lastModified = 1700000000000) {
  return {
    name, type: "image/jpeg", lastModified, size: 4,
    webkitRelativePath: directory ? directory + "/" + name : "",
    async text() { mediaRead++; throw new Error("Original media must not be read by sidecar matcher"); },
  };
}
function sidecar(name: string, title: string, stamp: unknown, directory = "", size = 100) {
  return {
    name, type: "application/json", lastModified: 1700000000000, size,
    webkitRelativePath: directory ? directory + "/" + name : "",
    async text() { return JSON.stringify({ title, photoTakenTime: { timestamp: stamp }, geoData: { latitude: 1, longitude: 2 }, description: "private" }); },
  };
}
const a = media("same.jpg", "A");
const b = media("same.jpg", "B");
const matched = await planTakeoutImport([
  a, b, sidecar("same.jpg.json", "same.jpg", timestamp, "A"),
  sidecar("same.jpg.supplemental-metadata.json", "same.jpg", "-123", "B"),
]);
assert.equal(matched.ignored, 2);
assert.equal(matched.media.length, 2);
assert.equal(matched.media[0].file, a, "preserve original File reference");
assert.equal(matched.media[1].file, b);
assert.deepEqual(matched.media[0].source, {sourceModifiedAt: 1700000000000, capturedAt: expected, captureSource: "google_takeout"});
assert.deepEqual(matched.media[1].source, {sourceModifiedAt: 1700000000000, capturedAt: -123000, captureSource: "google_takeout"});
assert.ok(matched.media.every(item => item.captureStatus === "matched"));
assert.equal(mediaRead, 0);

const missing = await planTakeoutImport([media("lost.jpg"), sidecar("different.jpg.json", "lost.jpg", timestamp)]);
assert.equal(missing.media[0].captureStatus, "missing");
assert.equal(missing.media[0].source.capturedAt, undefined);
const ambiguous = await planTakeoutImport([
  media("dup.jpg"), sidecar("dup.jpg.json", "dup.jpg", timestamp),
  sidecar("dup.jpg.supplemental-metadata.json", "dup.jpg", timestamp),
]);
assert.equal(ambiguous.media[0].captureStatus, "ambiguous");
assert.equal(ambiguous.media[0].source.capturedAt, undefined);
const duplicatePaths = await planTakeoutImport([
  media("dup.jpg"), media("dup.jpg"), sidecar("dup.jpg.json", "dup.jpg", timestamp),
]);
assert.ok(duplicatePaths.media.every(item => item.captureStatus === "ambiguous" && item.source.capturedAt === undefined));
for (const invalid of [
  sidecar("bad.jpg.json", "different.jpg", timestamp),
  sidecar("bad.jpg.json", "bad.jpg", "2022-11-20T15:50:49Z"),
  sidecar("bad.jpg.json", "bad.jpg", "1.234"),
  sidecar("bad.jpg.json", "bad.jpg", "999999999999999"),
  sidecar("bad.jpg.json", "bad.jpg", timestamp, "", 2 * 1024 * 1024 + 1),
  { ...sidecar("bad.jpg.json", "bad.jpg", timestamp), async text() { return "{bad json"; } },
]) {
  const plan = await planTakeoutImport([media("bad.jpg"), invalid]);
  assert.equal(plan.media[0].captureStatus, "invalid");
  assert.equal(plan.media[0].source.capturedAt, undefined);
}
assert.deepEqual(reportedModifiedDate({ lastModified: NaN }), {sourceModifiedAt: null});
assert.deepEqual(reportedModifiedDate({ lastModified: 0 }), {sourceModifiedAt: 0});
const dates = [undefined, 1, null, 4, 0];
assert.deepEqual([...dates].sort((a,b) => compareOptionalDate(a,b,false)), [0,1,4,null,undefined]);
assert.deepEqual([...dates].sort((a,b) => compareOptionalDate(a,b,true)), [4,1,0,null,undefined]);
const abort = new AbortController(); abort.abort();
await assert.rejects(planTakeoutImport([a], abort.signal), { name: "AbortError" });
console.log("PASS: exact Takeout sidecar/date matching, ambiguity/malformed/timezone rejection, unchanged original File, no private sidecar contents, unknown dates sort last.");
