import assert from "node:assert/strict";
import {
  applyTeldriveMetadataToItems,
  clearTeldriveEncryptionKeys,
  getTeldriveEncryptionKey,
  listTeldriveKeyVersions,
  parseTeldriveMetadataJson,
  setTeldriveEncryptionKey,
} from "../web/src/telegram/externalChannels.ts";

// 1. Parse raw array export with -100 channel prefix, traversal segments, and multi-part + salt.
const rawArray = JSON.stringify([
  {
    name: "vacation.mp4",
    path: "/Photos/../2025/Summer/",
    channel_id: "-100123456789",
    size: 3000,
    encrypted: true,
    key_version: 2,
    parts: [
      { id: 101, salt: "s1" },
      { id: 102, salt: "s2" },
    ],
  },
]);
const entries1 = parseTeldriveMetadataJson(rawArray);
assert.equal(entries1.length, 1);
assert.equal(entries1[0]!.channelId, "123456789");
assert.equal(entries1[0]!.path, "Photos/2025/Summer");
assert.equal(entries1[0]!.encrypted, true);
assert.equal(entries1[0]!.keyVersion, 2);
assert.equal(entries1[0]!.parts.length, 2);

// 2. Parse wrapped { items: [...] } shape with numeric part IDs.
const wrapped = JSON.stringify({
  items: [
    { name: "notes.pdf", path: "Docs", channelId: "123456789", size: 500, parts: [201] },
  ],
});
const entries2 = parseTeldriveMetadataJson(wrapped);
assert.equal(entries2[0]!.name, "notes.pdf");

// 3. Apply metadata to scanned external messages (multi-part stitching + unmapped preserved).
const scanned: any[] = [
  { id: 101, name: "rnd_a.bin", size: 1500, channelId: "123456789", source: "external", readOnly: true, message: {} },
  { id: 102, name: "rnd_b.bin", size: 1500, channelId: "123456789", source: "external", readOnly: true, message: {} },
  { id: 999, name: "extra.jpg", size: 200, channelId: "123456789", source: "external", readOnly: true, message: {} },
];
const merged = applyTeldriveMetadataToItems(scanned, entries1);
assert.equal(merged.length, 2, "two parts collapse into 1 + 1 unmapped preserved");
assert.equal(merged[0]!.name, "vacation.mp4");
assert.equal(merged[0]!.legacyFolder, "Photos/2025/Summer");
assert.equal(merged[0]!.parts?.length, 2);
assert.equal(merged[0]!.encrypted, true);
assert.equal(merged[1]!.name, "extra.jpg");

// 4. Phase 3 in-memory key store (never persisted, supports multiple versions + clear).
setTeldriveEncryptionKey(2, "secret-v2");
setTeldriveEncryptionKey(1, "secret-v1");
assert.deepEqual(listTeldriveKeyVersions(), [1, 2]);
assert.equal(getTeldriveEncryptionKey(1), "secret-v1");
assert.equal(getTeldriveEncryptionKey(2), "secret-v2");
clearTeldriveEncryptionKeys();
assert.deepEqual(listTeldriveKeyVersions(), []);

console.log("PASS: Phases 1-3 Teldrive JSON metadata parser, path sanitizer, multi-part merger, and in-memory key store.");
