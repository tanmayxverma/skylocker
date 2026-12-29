export const FOLDER_MANIFEST_VERSION = 2 as const;
export const MAX_FOLDER_DEPTH = 20;
export const MAX_FOLDER_NAME_LENGTH = 80;

export interface FolderEntry {
  id: string;
  /** Plaintext name (only when Vault was OFF when created/renamed). */
  name?: string;
  /** Encrypted folder name ("SLF1:...") when Vault was ON. Never overwritten with plaintext. */
  encName?: string;
  createdAt: number;
  /** True when pinned to the main interface folder strip. */
  pinned?: boolean;
  /** Base64 SLB1 verifier when folder uses its own independent passphrase. */
  encVerify?: string;
  /** Parent folder id, or null for a top-level folder. */
  parentId: string | null;
}

export interface FolderManifest {
  v: typeof FOLDER_MANIFEST_VERSION;
  updatedAt: number;
  /** Increases on every successful write; used to detect concurrent edits. */
  revision: number;
  folders: FolderEntry[];
  /** Maps Telegram message ID (string) -> FolderEntry.id. */
  fileFolders: Record<string, string>;
}

export interface ParsedManifest {
  manifest: FolderManifest;
  sourceVersion: 1 | 2;
}

export function createEmptyManifest(): FolderManifest {
  return {
    v: FOLDER_MANIFEST_VERSION,
    updatedAt: 0,
    revision: 0,
    folders: [],
    fileFolders: {},
  };
}

function sanitizeParentLinks(folders: FolderEntry[]): void {
  const byId = new Map(folders.map((f) => [f.id, f]));
  for (const folder of folders) {
    if (folder.parentId === null) continue;
    if (folder.parentId === folder.id || !byId.has(folder.parentId)) {
      folder.parentId = null;
      continue;
    }
    const seen = new Set<string>([folder.id]);
    let current: string | null = folder.parentId;
    while (current !== null) {
      if (seen.has(current)) {
        folder.parentId = null;
        break;
      }
      seen.add(current);
      current = byId.get(current)?.parentId ?? null;
    }
  }
}

/**
 * Accepts old v1 manifests (flat folders) and new v2 manifests (nested folders).
 * Existing v1 folders become top-level folders. Never throws and never drops a
 * readable folder entry.
 */
export function parseManifest(raw: string): ParsedManifest | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1 && obj.v !== 2) return null;
    if (!Array.isArray(obj.folders)) return null;
    const sourceVersion = obj.v;

    const folders: FolderEntry[] = [];
    const seenIds = new Set<string>();
    for (const item of obj.folders) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id || seenIds.has(id)) continue;
      const hasName = typeof entry.name === "string" && entry.name.trim().length > 0;
      const hasEncName =
        typeof entry.encName === "string" && entry.encName.startsWith("SLF1:");
      if (!hasName && !hasEncName) continue;
      seenIds.add(id);
      const createdAt =
        typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)
          ? entry.createdAt
          : Date.now();
      const parentId =
        typeof entry.parentId === "string" && entry.parentId.trim().length > 0
          ? entry.parentId.trim()
          : null;
      folders.push({
        id,
        ...(hasEncName
          ? { encName: entry.encName as string }
          : { name: (entry.name as string).trim() }),
        createdAt,
        parentId,
        ...(entry.pinned === true ? { pinned: true } : {}),
        ...(typeof entry.encVerify === "string" && entry.encVerify.length > 0
          ? { encVerify: entry.encVerify }
          : {}),
      });
    }
    sanitizeParentLinks(folders);

    const fileFolders: Record<string, string> = {};
    if (obj.fileFolders && typeof obj.fileFolders === "object" && !Array.isArray(obj.fileFolders)) {
      for (const [k, v] of Object.entries(obj.fileFolders as Record<string, unknown>)) {
        if (/^\d+$/.test(k) && typeof v === "string" && seenIds.has(v)) {
          fileFolders[k] = v;
        }
      }
    }

    const updatedAt =
      typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
    const revision =
      typeof obj.revision === "number" && Number.isFinite(obj.revision) && obj.revision >= 0
        ? Math.floor(obj.revision)
        : 0;

    return {
      manifest: {
        v: FOLDER_MANIFEST_VERSION,
        updatedAt,
        revision,
        folders,
        fileFolders,
      },
      sourceVersion,
    };
  } catch {
    return null;
  }
}

export function getFolderDepth(manifest: FolderManifest, folderId: string | null): number {
  if (folderId === null) return 0;
  const byId = new Map(manifest.folders.map((f) => [f.id, f]));
  const seen = new Set<string>();
  let current: string | null = folderId;
  let depth = 0;
  while (current !== null) {
    if (seen.has(current)) break;
    seen.add(current);
    const entry = byId.get(current);
    if (!entry) break;
    depth++;
    current = entry.parentId;
  }
  return depth;
}

/** Returns ancestors from top-level parent down to the direct parent (excludes the folder itself). */
export function getFolderAncestors(manifest: FolderManifest, folderId: string): FolderEntry[] {
  const byId = new Map(manifest.folders.map((f) => [f.id, f]));
  const chain: FolderEntry[] = [];
  const seen = new Set<string>([folderId]);
  let current = byId.get(folderId)?.parentId ?? null;
  while (current !== null) {
    if (seen.has(current)) break;
    seen.add(current);
    const entry = byId.get(current);
    if (!entry) break;
    chain.unshift(entry);
    current = entry.parentId;
  }
  return chain;
}

export function getChildFolders(manifest: FolderManifest, parentId: string | null): FolderEntry[] {
  return manifest.folders
    .filter((f) => (f.parentId ?? null) === parentId)
    .sort((a, b) => (a.name ?? a.encName ?? "").localeCompare(b.name ?? b.encName ?? ""));
}

export function getDescendantFolderIds(manifest: FolderManifest, folderId: string): Set<string> {
  const children = new Map<string | null, string[]>();
  for (const folder of manifest.folders) {
    const list = children.get(folder.parentId) ?? [];
    list.push(folder.id);
    children.set(folder.parentId, list);
  }
  const out = new Set<string>();
  const queue = [...(children.get(folderId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (out.has(id) || id === folderId) continue;
    out.add(id);
    queue.push(...(children.get(id) ?? []));
  }
  return out;
}

export function validateFolderPlacement(
  manifest: FolderManifest,
  folderId: string | null,
  parentId: string | null,
): { ok: true; depth: number } | { ok: false; error: string } {
  if (parentId !== null) {
    if (!manifest.folders.some((f) => f.id === parentId)) {
      return { ok: false, error: "Parent folder not found." };
    }
    if (folderId !== null) {
      if (parentId === folderId) {
        return { ok: false, error: "A folder cannot be moved inside itself." };
      }
      if (getDescendantFolderIds(manifest, folderId).has(parentId)) {
        return { ok: false, error: "A folder cannot be moved inside one of its subfolders." };
      }
    }
  }
  const depth = getFolderDepth(manifest, parentId) + 1;
  let height = 1;
  if (folderId !== null) {
    const children = new Map<string | null, string[]>();
    for (const folder of manifest.folders) {
      const list = children.get(folder.parentId) ?? [];
      list.push(folder.id);
      children.set(folder.parentId, list);
    }
    const visit = (id: string, seen: Set<string>): number => {
      if (seen.has(id)) return 1;
      seen.add(id);
      let tallest = 0;
      for (const child of children.get(id) ?? []) {
        tallest = Math.max(tallest, visit(child, seen));
      }
      seen.delete(id);
      return tallest + 1;
    };
    height = visit(folderId, new Set());
  }
  if (depth + height - 1 > MAX_FOLDER_DEPTH) {
    return {
      ok: false,
      error: `Folders can be nested up to ${MAX_FOLDER_DEPTH} levels deep.`,
    };
  }
  return { ok: true, depth };
}

export function validateFolderName(name: string): string | null {
  const clean = name.trim();
  if (!clean) return "Please enter a folder name.";
  if (clean.length > MAX_FOLDER_NAME_LENGTH) {
    return `Folder names can be up to ${MAX_FOLDER_NAME_LENGTH} characters.`;
  }
  return null;
}

export function isFolderNameTaken(
  manifest: FolderManifest,
  parentId: string | null,
  name: string,
  excludeId?: string,
): boolean {
  const key = name.trim().toLowerCase();
  return manifest.folders.some(
    (f) =>
      f.id !== excludeId &&
      (f.parentId ?? null) === parentId &&
      !f.encName &&
      (f.name ?? "").trim().toLowerCase() === key,
  );
}

function normalizedFolderField(folder: FolderEntry | undefined, field: keyof FolderEntry): unknown {
  if (!folder) return null;
  if (field === "pinned") return folder.pinned === true;
  if (field === "name") return folder.name ?? null;
  if (field === "encName") return folder.encName ?? null;
  if (field === "encVerify") return folder.encVerify ?? null;
  if (field === "parentId") return folder.parentId ?? null;
  return folder[field] ?? null;
}

function folderEntriesEqual(a: FolderEntry | undefined, b: FolderEntry | undefined): boolean {
  if (!a || !b) return a === b;
  const fields: Array<keyof FolderEntry> = [
    "id",
    "name",
    "encName",
    "createdAt",
    "pinned",
    "encVerify",
    "parentId",
  ];
  return fields.every(
    (field) => normalizedFolderField(a, field) === normalizedFolderField(b, field),
  );
}

function mergeFolderEntry(
  base: FolderEntry | undefined,
  local: FolderEntry | undefined,
  remote: FolderEntry | undefined,
): { ok: true; entry: FolderEntry | undefined } | { ok: false; error: string } {
  if (!local && !remote) return { ok: true, entry: undefined };
  if (!local) {
    if (!base) return { ok: true, entry: remote };
    if (!remote) return { ok: true, entry: undefined };
    if (folderEntriesEqual(remote, base)) return { ok: true, entry: undefined };
    return { ok: false, error: "A folder was deleted on one device and changed on another. Refresh and try again." };
  }
  if (!remote) {
    if (!base) return { ok: true, entry: local };
    if (folderEntriesEqual(local, base)) return { ok: true, entry: undefined };
    return { ok: false, error: "A folder was deleted on one device and changed on another. Refresh and try again." };
  }
  if (!base) {
    if (folderEntriesEqual(local, remote)) return { ok: true, entry: local };
    return { ok: false, error: "The same folder was changed on two devices. Refresh and try again." };
  }

  const pick = (field: keyof FolderEntry): { ok: true; value: unknown } | { ok: false } => {
    const b = normalizedFolderField(base, field);
    const l = normalizedFolderField(local, field);
    const r = normalizedFolderField(remote, field);
    if (l === b) return { ok: true, value: r };
    if (r === b) return { ok: true, value: l };
    if (l === r) return { ok: true, value: l };
    return { ok: false };
  };

  const fields: Array<keyof FolderEntry> = [
    "name",
    "encName",
    "createdAt",
    "pinned",
    "encVerify",
    "parentId",
  ];
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    const picked = pick(field);
    if (!picked.ok) {
      return { ok: false, error: "A folder was changed on two devices. Refresh and try again." };
    }
    values[field] = picked.value;
  }

  const merged: FolderEntry = {
    id: local.id,
    createdAt: values.createdAt as number,
    parentId: (values.parentId as string | null) ?? null,
  };
  if (typeof values.name === "string" && values.name.length > 0) merged.name = values.name;
  if (typeof values.encName === "string" && values.encName.length > 0) merged.encName = values.encName;
  if (values.pinned === true) merged.pinned = true;
  if (typeof values.encVerify === "string" && values.encVerify.length > 0) {
    merged.encVerify = values.encVerify;
  }
  return { ok: true, entry: merged };
}

/**
 * Three-way merge for two devices editing the folder manifest.
 * Non-overlapping changes (different folders/files or different fields) merge cleanly.
 * Conflicting edits return an error instead of overwriting either device's work.
 */
export function mergeManifestChanges(
  base: FolderManifest,
  local: FolderManifest,
  remote: FolderManifest,
): { ok: true; manifest: FolderManifest } | { ok: false; error: string } {
  const baseMap = new Map(base.folders.map((f) => [f.id, f]));
  const localMap = new Map(local.folders.map((f) => [f.id, f]));
  const remoteMap = new Map(remote.folders.map((f) => [f.id, f]));

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const folder of local.folders) {
    if (!seen.has(folder.id)) {
      seen.add(folder.id);
      orderedIds.push(folder.id);
    }
  }
  for (const folder of remote.folders) {
    if (!seen.has(folder.id)) {
      seen.add(folder.id);
      orderedIds.push(folder.id);
    }
  }

  const mergedFolders: FolderEntry[] = [];
  for (const id of orderedIds) {
    const result = mergeFolderEntry(baseMap.get(id), localMap.get(id), remoteMap.get(id));
    if (!result.ok) return result;
    if (result.entry) mergedFolders.push(result.entry);
  }
  sanitizeParentLinks(mergedFolders);

  const mergedFileFolders: Record<string, string> = {};
  const allFileKeys = new Set([
    ...Object.keys(base.fileFolders),
    ...Object.keys(local.fileFolders),
    ...Object.keys(remote.fileFolders),
  ]);
  for (const key of allFileKeys) {
    const b = base.fileFolders[key] ?? null;
    const l = local.fileFolders[key] ?? null;
    const r = remote.fileFolders[key] ?? null;
    let picked: string | null;
    if (l === b) picked = r;
    else if (r === b) picked = l;
    else if (l === r) picked = l;
    else {
      return {
        ok: false,
        error: "A file was moved on two devices at the same time. Refresh and try again.",
      };
    }
    if (picked !== null) mergedFileFolders[key] = picked;
  }

  const validIds = new Set(mergedFolders.map((f) => f.id));
  for (const key of Object.keys(mergedFileFolders)) {
    if (!validIds.has(mergedFileFolders[key]!)) delete mergedFileFolders[key];
  }

  return {
    ok: true,
    manifest: {
      v: FOLDER_MANIFEST_VERSION,
      updatedAt: Math.max(base.updatedAt, local.updatedAt, remote.updatedAt),
      revision: Math.max(base.revision, local.revision, remote.revision),
      folders: mergedFolders,
      fileFolders: mergedFileFolders,
    },
  };
}
