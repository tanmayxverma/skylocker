import assert from "node:assert/strict";
import {
  MAX_FOLDER_DEPTH,
  createEmptyManifest,
  getChildFolders,
  getFolderAncestors,
  getFolderDepth,
  isFolderNameTaken,
  mergeManifestChanges,
  parseManifest,
  validateFolderName,
  validateFolderPlacement,
  type FolderManifest,
} from "../web/src/telegram/folderManifest.ts";


function testManifest() {
  // Old v1 manifests are read and every existing folder becomes top-level.
  const v1Raw = JSON.stringify({
    v: 1,
    updatedAt: 111,
    folders: [
      { id: "f1", name: "Old", createdAt: 1, pinned: true },
      { id: "f2", encName: "SLF1:abc", createdAt: 2, encVerify: "v" },
    ],
    fileFolders: { "10": "f1", "11": "missing", bad: "f1" },
  });
  const parsedV1 = parseManifest(v1Raw);
  assert.ok(parsedV1, "v1 manifest parses");
  assert.equal(parsedV1.sourceVersion, 1);
  assert.equal(parsedV1.manifest.v, 2);
  assert.equal(parsedV1.manifest.revision, 0);
  assert.equal(parsedV1.manifest.folders.length, 2);
  assert.equal(parsedV1.manifest.folders[0]!.parentId, null);
  assert.equal(parsedV1.manifest.folders[1]!.parentId, null);
  assert.equal(parsedV1.manifest.folders[0]!.pinned, true);
  assert.equal(parsedV1.manifest.folders[1]!.encName, "SLF1:abc");
  assert.deepEqual(parsedV1.manifest.fileFolders, { "10": "f1" });

  // Unreadable manifests never throw and never overwrite anything.
  assert.equal(parseManifest("not json"), null);
  assert.equal(parseManifest(""), null);
  assert.equal(parseManifest("{}"), null);
  assert.equal(parseManifest(JSON.stringify({ v: 3, folders: [] })), null);
  assert.equal(parseManifest(JSON.stringify({ v: 2, folders: "bad" })), null);
  assert.equal(parseManifest("[]"), null);

  // Corrupt entries are skipped, valid entries survive, cycles are broken.
  const messy = parseManifest(
    JSON.stringify({
      v: 2,
      updatedAt: 5,
      revision: 3,
      folders: [
        { id: "a", name: "A", createdAt: 1, parentId: "b" },
        { id: "b", name: "B", createdAt: 2, parentId: "a" },
        { id: "c", name: "C", createdAt: 3, parentId: "missing" },
        { id: "no-name", createdAt: 4 },
        { id: "a", name: "Dup", createdAt: 5 },
      ],
      fileFolders: { "1": "a", "2": "c" },
    }),
  );
  assert.ok(messy);
  assert.equal(messy.sourceVersion, 2);
  assert.equal(messy.manifest.folders.length, 3);
  const messyById = new Map(messy.manifest.folders.map((f) => [f.id, f]));
  assert.equal(messyById.get("c")!.parentId, null, "Missing parent becomes top-level");
  assert.ok(
    messyById.get("a")!.parentId === null || messyById.get("b")!.parentId === null,
    "At least one side of a parent cycle is detached",
  );

  // Empty manifest v2 shape.
  const empty = createEmptyManifest();
  assert.equal(empty.v, 2);
  assert.equal(empty.revision, 0);
  assert.deepEqual(empty.folders, []);
  assert.deepEqual(empty.fileFolders, {});

  // Placement helpers: siblings, ancestors, depth, loops.
  const manifest: FolderManifest = {
    v: 2,
    updatedAt: 10,
    revision: 1,
    folders: [],
    fileFolders: {},
  };
  let parent: string | null = null;
  for (let i = 1; i <= MAX_FOLDER_DEPTH; i++) {
    const id = `f${i}`;
    manifest.folders.push({ id, name: `F${i}`, createdAt: i, parentId: parent });
    parent = id;
  }
  assert.equal(getFolderDepth(manifest, "f1"), 1);
  assert.equal(getFolderDepth(manifest, `f${MAX_FOLDER_DEPTH}`), MAX_FOLDER_DEPTH);
  assert.deepEqual(
    getFolderAncestors(manifest, "f3").map((f) => f.id),
    ["f1", "f2"],
  );
  assert.deepEqual(getChildFolders(manifest, "f1").map((f) => f.id), ["f2"]);
  assert.equal(validateFolderName("   "), "Please enter a folder name.");
  assert.equal(validateFolderName("x".repeat(81)) !== null, true);
  assert.equal(validateFolderName("fine"), null);
  assert.equal(isFolderNameTaken(manifest, null, "f1"), true, "Case-insensitive sibling match");
  assert.equal(isFolderNameTaken(manifest, "f1", "F2"), true, "Sibling check scoped to parent");
  assert.equal(isFolderNameTaken(manifest, null, "F1", "f1"), false, "Exclude self on rename");
  assert.equal(isFolderNameTaken(manifest, "f2", "f1"), false, "Same name allowed under another parent");

  const placeNewAt20 = validateFolderPlacement(manifest, null, `f${MAX_FOLDER_DEPTH - 1}`);
  assert.equal(placeNewAt20.ok, true);
  const placeNewAt21 = validateFolderPlacement(manifest, null, `f${MAX_FOLDER_DEPTH}`);
  assert.equal(placeNewAt21.ok, false);
  const moveIntoDescendant = validateFolderPlacement(manifest, "f1", "f3");
  assert.equal(moveIntoDescendant.ok, false);
  const moveIntoSelf = validateFolderPlacement(manifest, "f2", "f2");
  assert.equal(moveIntoSelf.ok, false);
  const missingParent = validateFolderPlacement(manifest, null, "nope");
  assert.equal(missingParent.ok, false);

  // Height-aware move: a 2-level subtree cannot attach to the 19th level.
  const withBranch: FolderManifest = {
    ...manifest,
    folders: [
      ...manifest.folders.filter((f) => f.id !== `f${MAX_FOLDER_DEPTH}`),
      { id: "t", name: "T", createdAt: 100, parentId: null },
      { id: "u", name: "U", createdAt: 101, parentId: "t" },
    ],
  };
  const overflow = validateFolderPlacement(withBranch, "t", `f${MAX_FOLDER_DEPTH - 1}`);
  assert.equal(overflow.ok, false, "Moving a 2-level subtree to depth 20 must fail");
  const fits = validateFolderPlacement(withBranch, "t", `f${MAX_FOLDER_DEPTH - 2}`);
  assert.equal(fits.ok, true, "Moving a 2-level subtree to depth 19 fits");

  // Three-way merge: non-overlapping concurrent edits merge cleanly.
  const base: FolderManifest = {
    v: 2,
    updatedAt: 100,
    revision: 1,
    folders: [
      { id: "a", name: "A", createdAt: 1, parentId: null },
      { id: "b", name: "B", createdAt: 2, parentId: null },
    ],
    fileFolders: { "1": "a" },
  };
  const local: FolderManifest = {
    ...base,
    updatedAt: 200,
    revision: 2,
    folders: [
      ...base.folders,
      { id: "c", name: "C", createdAt: 3, parentId: "a" },
    ],
    fileFolders: { "1": "a", "2": "c" },
  };
  const remote: FolderManifest = {
    ...base,
    updatedAt: 300,
    revision: 3,
    folders: [
      { ...base.folders[0]!, pinned: true },
      base.folders[1]!,
      { id: "d", name: "D", createdAt: 4, parentId: "b" },
    ],
    fileFolders: { "1": "a", "3": "d" },
  };
  const merged = mergeManifestChanges(base, local, remote);
  assert.equal(merged.ok, true);
  if (merged.ok) {
    assert.deepEqual(
      merged.manifest.folders.map((f) => f.id).sort(),
      ["a", "b", "c", "d"],
    );
    const byId = new Map(merged.manifest.folders.map((f) => [f.id, f]));
    assert.equal(byId.get("a")!.pinned, true, "Remote pin preserved");
    assert.equal(byId.get("c")!.parentId, "a", "Local new subfolder preserved");
    assert.equal(byId.get("d")!.parentId, "b", "Remote new subfolder preserved");
    assert.deepEqual(merged.manifest.fileFolders, { "1": "a", "2": "c", "3": "d" });
    assert.equal(merged.manifest.revision, 3);
  }

  // Different fields on the same folder merge cleanly.
  const localPin: FolderManifest = {
    ...base,
    updatedAt: 200,
    revision: 2,
    folders: [{ ...base.folders[0]!, pinned: true }, base.folders[1]!],
  };
  const remoteRename: FolderManifest = {
    ...base,
    updatedAt: 300,
    revision: 2,
    folders: [{ ...base.folders[0]!, name: "A renamed" }, base.folders[1]!],
  };
  const fieldMerge = mergeManifestChanges(base, localPin, remoteRename);
  assert.equal(fieldMerge.ok, true);
  if (fieldMerge.ok) {
    const a = fieldMerge.manifest.folders.find((f) => f.id === "a")!;
    assert.equal(a.name, "A renamed");
    assert.equal(a.pinned, true);
  }

  // Conflicts return a clear error instead of overwriting.
  const localRename: FolderManifest = {
    ...base,
    folders: [{ ...base.folders[0]!, name: "A local" }, base.folders[1]!],
  };
  const remoteRename2: FolderManifest = {
    ...base,
    folders: [{ ...base.folders[0]!, name: "A remote" }, base.folders[1]!],
  };
  const nameConflict = mergeManifestChanges(base, localRename, remoteRename2);
  assert.equal(nameConflict.ok, false);
  if (!nameConflict.ok) assert.match(nameConflict.error, /changed on two devices/i);

  const localDelete: FolderManifest = {
    ...base,
    folders: [base.folders[1]!],
    fileFolders: {},
  };
  const deleteConflict = mergeManifestChanges(base, localDelete, remoteRename2);
  assert.equal(deleteConflict.ok, false);
  if (!deleteConflict.ok) assert.match(deleteConflict.error, /deleted on one device/i);

  const localMoveFile: FolderManifest = { ...base, fileFolders: { "1": "b" } };
  const remoteMoveFile: FolderManifest = {
    ...base,
    folders: [...base.folders, { id: "c", name: "C", createdAt: 3, parentId: null }],
    fileFolders: { "1": "c" },
  };
  const fileConflict = mergeManifestChanges(base, localMoveFile, remoteMoveFile);
  assert.equal(fileConflict.ok, false);
  if (!fileConflict.ok) assert.match(fileConflict.error, /file was moved on two devices/i);

  // Removing a folder removes files mapped to it and reparents nothing to missing ids.
  const remoteDeleteFolder: FolderManifest = {
    ...base,
    folders: [base.folders[0]!],
    fileFolders: {},
  };
  const deleteMerge = mergeManifestChanges(base, base, remoteDeleteFolder);
  assert.equal(deleteMerge.ok, true);
  if (deleteMerge.ok) {
    assert.deepEqual(deleteMerge.manifest.folders.map((f) => f.id), ["a"]);
    assert.deepEqual(deleteMerge.manifest.fileFolders, {});
  }
}

testManifest();
console.log("PASS: Self Host folder manifest (v1 migration, unreadable manifest handling, depth/loops, three-way merge, conflicts).");

