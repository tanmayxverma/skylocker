/**
 * Recursive folder upload helpers for #6.
 * Supports both <input webkitdirectory> and drag-and-drop directory entries,
 * preserving nested folder structure and avoiding duplicate folder creation.
 */

export interface FolderUploadEntry {
  file: File;
  /** Safe relative subfolder path segments (empty when file is at root). */
  folderSegments: string[];
}

export interface FolderUploadError {
  path: string;
  reason: string;
}

export interface CollectDroppedEntriesResult {
  entries: FolderUploadEntry[];
  errors: FolderUploadError[];
}

export interface FolderLike {
  id: number;
  name: string;
  parentId: number | null;
  encrypted?: boolean;
}

/**
 * Split a relative path (e.g. "Photos/2027/trip/img.jpg") into safe folder
 * segments (["Photos", "2027", "trip"]). Drops empty, ".", and ".." segments
 * and strips control characters so traversal paths can never be created.
 */
export function normalizeRelativeFolderPath(rawPath: string): string[] {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/");
  if (parts.length <= 1) return [];
  const folderParts = parts.slice(0, -1);
  const safe: string[] = [];
  for (const part of folderParts) {
    const cleaned = part.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    if (!cleaned || cleaned === "." || cleaned === "..") continue;
    safe.push(cleaned);
  }
  return safe;
}

/** Build structured entries from a FileList returned by <input webkitdirectory>. */
export function collectEntriesFromFileList(files: ArrayLike<File>): FolderUploadEntry[] {
  const out: FolderUploadEntry[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file) continue;
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || "";
    out.push({
      file,
      folderSegments: normalizeRelativeFolderPath(rel),
    });
  }
  return out;
}

interface MinimalFileEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: MinimalFileEntry[]) => void, err?: (e: unknown) => void) => void;
  };
}

function formatEntryPath(segments: readonly string[], name: string): string {
  const cleanName = name.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  const parts = cleanName ? [...segments, cleanName] : [...segments];
  return parts.join("/") || "(unknown)";
}

function errorReason(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return fallback;
}

function readAllDirectoryEntries(
  dir: MinimalFileEntry,
  dirPath: string,
  errors: FolderUploadError[],
): Promise<MinimalFileEntry[]> {
  const reader = dir.createReader?.();
  if (!reader) {
    errors.push({ path: dirPath, reason: "Could not open dropped folder." });
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    const collected: MinimalFileEntry[] = [];
    const readBatch = () => {
      try {
        reader.readEntries(
          (batch) => {
            if (batch.length === 0) {
              resolve(collected);
            } else {
              collected.push(...batch);
              readBatch();
            }
          },
          (err) => {
            errors.push({ path: dirPath, reason: errorReason(err, "Could not read folder contents.") });
            resolve(collected);
          },
        );
      } catch (err) {
        errors.push({ path: dirPath, reason: errorReason(err, "Could not read folder contents.") });
        resolve(collected);
      }
    };
    readBatch();
  });
}

function readEntryFile(
  entry: MinimalFileEntry,
  filePath: string,
  errors: FolderUploadError[],
): Promise<File | null> {
  if (!entry.file) {
    errors.push({ path: filePath, reason: "Could not read dropped file." });
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      entry.file!(
        (f) => resolve(f),
        (err) => {
          errors.push({ path: filePath, reason: errorReason(err, "Could not read dropped file.") });
          resolve(null);
        },
      );
    } catch (err) {
      errors.push({ path: filePath, reason: errorReason(err, "Could not read dropped file.") });
      resolve(null);
    }
  });
}

async function walkEntry(
  entry: MinimalFileEntry,
  parentSegments: string[],
  out: FolderUploadEntry[],
  errors: FolderUploadError[],
): Promise<void> {
  if (entry.isFile) {
    const filePath = formatEntryPath(parentSegments, entry.name);
    const file = await readEntryFile(entry, filePath, errors);
    if (file) out.push({ file, folderSegments: parentSegments });
    return;
  }
  if (entry.isDirectory) {
    const cleanName = entry.name.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    const nextSegments =
      cleanName && cleanName !== "." && cleanName !== ".."
        ? [...parentSegments, cleanName]
        : parentSegments;
    const dirPath = nextSegments.join("/") || "(folder)";
    const children = await readAllDirectoryEntries(entry, dirPath, errors);
    for (const child of children) {
      await walkEntry(child, nextSegments, out, errors);
    }
  }
}

/**
 * Recursively collect dropped files and folders from a DragEvent DataTransfer.
 * Collects unreadable entry paths in `errors` instead of silently skipping them.
 * Falls back to dataTransfer.files when webkitGetAsEntry is unavailable.
 */
export async function collectDroppedEntries(
  dataTransfer: DataTransfer,
): Promise<CollectDroppedEntriesResult> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries: MinimalFileEntry[] = [];
  for (const item of items) {
    const maybeEntry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => MinimalFileEntry | null }
    ).webkitGetAsEntry?.();
    if (maybeEntry) entries.push(maybeEntry);
  }
  if (entries.length > 0) {
    const out: FolderUploadEntry[] = [];
    const errors: FolderUploadError[] = [];
    for (const entry of entries) {
      await walkEntry(entry, [], out, errors);
    }
    return { entries: out, errors };
  }
  return { entries: collectEntriesFromFileList(dataTransfer.files ?? []), errors: [] };
}

export function hasNestedFolders(entries: readonly FolderUploadEntry[]): boolean {
  return entries.some((e) => e.folderSegments.length > 0);
}

/**
 * Ensure all folders in `segments` exist under `baseParentId`, reusing matching
 * existing folders (case-insensitive within the same parent) and caching created
 * IDs so sibling files do not create duplicate folders.
 */
export async function ensureFolderPath(
  baseParentId: number | null,
  segments: readonly string[],
  knownFolders: FolderLike[],
  createFolderFn: (name: string, opts?: { parentId?: number | null }) => Promise<FolderLike>,
  cache: Map<string, number>,
): Promise<number | null> {
  let parentId = baseParentId;
  for (const rawName of segments) {
    const name = rawName.trim();
    if (!name) continue;
    const key = `${parentId ?? "root"}:${name.toLowerCase()}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
      parentId = cached;
      continue;
    }
    const existing = knownFolders.find(
      (f) => f.parentId === parentId && f.name.toLowerCase() === name.toLowerCase(),
    );
    if (existing) {
      if (existing.encrypted) {
        throw new Error(`Cannot auto-import into encrypted folder "${existing.name}". Unlock and upload files directly inside it.`);
      }
      cache.set(key, existing.id);
      parentId = existing.id;
      continue;
    }
    const created = await createFolderFn(name, parentId !== null ? { parentId } : undefined);
    knownFolders.push(created);
    cache.set(key, created.id);
    parentId = created.id;
  }
  return parentId;
}
