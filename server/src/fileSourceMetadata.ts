import type { DatabaseSync } from "node:sqlite";

/**
 * Optional, user-reported source timestamps. Upload time remains created_at.
 * Store only explicit millisecond timestamps, never infer capture time from
 * file modification time or persist arbitrary sidecar contents.
 */
export interface FileSourceMetadata {
  sourceModifiedAt: number | null;
  capturedAt: number | null;
  captureSource: "google_takeout" | null;
}

const MIN_DATE_MS = -62_135_596_800_000; // 0001-01-01 UTC
const MAX_DATE_MS = 253_402_300_799_999; // 9999-12-31 UTC
function optionalDate(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < MIN_DATE_MS || value > MAX_DATE_MS) {
    throw new Error(`Invalid ${label} timestamp.`);
  }
  return value;
}

export function normalizeFileSourceMetadata(raw: unknown, clientEncrypted: boolean): FileSourceMetadata {
  const empty: FileSourceMetadata = { sourceModifiedAt: null, capturedAt: null, captureSource: null };
  if (raw === undefined || raw === null) return empty;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid source metadata.");
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["sourceModifiedAt", "capturedAt", "captureSource"].includes(key))) {
    throw new Error("Unsupported source metadata field.");
  }
  const sourceModifiedAt = optionalDate(input.sourceModifiedAt, "source modified");
  const capturedAt = optionalDate(input.capturedAt, "capture");
  const captureSource = input.captureSource ?? null;
  if (captureSource !== null && captureSource !== "google_takeout") {
    throw new Error("Unsupported capture timestamp source.");
  }
  if ((capturedAt === null) !== (captureSource === null)) {
    throw new Error("Capture timestamp and its source must be provided together.");
  }
  if (clientEncrypted && (sourceModifiedAt !== null || capturedAt !== null || captureSource !== null)) {
    throw new Error("Do not send plaintext source timestamps for end-to-end encrypted files.");
  }
  return { sourceModifiedAt, capturedAt, captureSource };
}

/** An explicit source-date import may only target an active, unencrypted folder chain. */
export function isSourceImportFolderAllowed(db: DatabaseSync, userId: number, folderId: number | null): boolean {
  const seen = new Set<number>();
  const select = db.prepare("SELECT parent_id, encrypted, deleted_at FROM folders WHERE id = ? AND user_id = ?");
  let id = folderId;
  while (id !== null) {
    if (seen.has(id) || seen.size >= 20) return false;
    seen.add(id);
    const folder = select.get(id, userId) as { parent_id: number | null; encrypted: number; deleted_at: number | null } | undefined;
    if (!folder || folder.encrypted || folder.deleted_at !== null) return false;
    id = folder.parent_id;
  }
  return true;
}
