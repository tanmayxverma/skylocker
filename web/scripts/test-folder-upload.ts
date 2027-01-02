import assert from "node:assert/strict";
import {
  collectEntriesFromFileList,
  ensureFolderPath,
  hasNestedFolders,
  normalizeRelativeFolderPath,
  type FolderLike,
} from "../src/ui/folderUpload.ts";

// 1. Safe path normalization (handles POSIX, Windows, traversal, control chars).
assert.deepEqual(normalizeRelativeFolderPath("Photos/2027/trip/a.jpg"), ["Photos", "2027", "trip"]);
assert.deepEqual(normalizeRelativeFolderPath("Docs\\Tax\\2026\\form.pdf"), ["Docs", "Tax", "2026"]);
assert.deepEqual(normalizeRelativeFolderPath("../secret/./ok/file.txt"), ["secret", "ok"]);
assert.deepEqual(normalizeRelativeFolderPath("single.txt"), []);
assert.deepEqual(normalizeRelativeFolderPath("Folder\u0000Name/sub/x.png"), ["FolderName", "sub"]);

// 2. FileList collection with webkitRelativePath.
const f1 = Object.assign(new File(["a"], "a.jpg"), { webkitRelativePath: "Album/Day1/a.jpg" });
const f2 = Object.assign(new File(["b"], "b.jpg"), { webkitRelativePath: "Album/Day1/b.jpg" });
const f3 = new File(["c"], "c.jpg");
const collected = collectEntriesFromFileList([f1, f2, f3]);
assert.equal(collected.length, 3);
assert.deepEqual(collected[0]!.folderSegments, ["Album", "Day1"]);
assert.deepEqual(collected[2]!.folderSegments, []);
assert.equal(hasNestedFolders(collected), true);
assert.equal(hasNestedFolders([collected[2]!]), false);

// 3. ensureFolderPath reuses existing folders (case-insensitive) and deduplicates creation across siblings.
const existing: FolderLike[] = [{ id: 1, name: "Album", parentId: null }];
const createdCalls: Array<{ name: string; parentId: number | null }> = [];
let nextId = 2;
const cache = new Map<string, number>();
const createFn = async (name: string, opts?: { parentId?: number | null }): Promise<FolderLike> => {
  const parentId = opts?.parentId ?? null;
  createdCalls.push({ name, parentId });
  return { id: nextId++, name, parentId };
};

const day1A = await ensureFolderPath(null, ["album", "Day1"], existing, createFn, cache);
const day1B = await ensureFolderPath(null, ["Album", "day1"], existing, createFn, cache);
const day2 = await ensureFolderPath(null, ["Album", "Day2"], existing, createFn, cache);
assert.equal(day1A, 2);
assert.equal(day1B, 2);
assert.equal(day2, 3);
assert.deepEqual(createdCalls, [
  { name: "Day1", parentId: 1 },
  { name: "Day2", parentId: 1 },
]);

// 4. Refuses auto-importing into an encrypted folder.
const encFolders: FolderLike[] = [{ id: 9, name: "Vault", parentId: null, encrypted: true }];
await assert.rejects(
  ensureFolderPath(null, ["Vault", "Sub"], encFolders, createFn, new Map()),
  /encrypted folder/i,
);

console.log("PASS: #6 folder upload path sanitization, FileList collection, folder reuse/dedup, and encrypted-folder guard.");
