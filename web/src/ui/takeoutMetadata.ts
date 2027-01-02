/**
 * Conservative Google Takeout matching. Exact relative path + exact media name
 * + sidecar title; no fuzzy matches, filename-date guesses, timezone parsing,
 * payload modification, or arbitrary metadata uploads.
 */
import type { FileSourceMetadata } from "../api.ts";
interface ImportFile {
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly lastModified: number;
  readonly webkitRelativePath?: string;
  text(): Promise<string>;
}
export interface TakeoutPlan<T extends ImportFile> {
  media: Array<{ file: T; source: FileSourceMetadata; captureStatus: "matched" | "missing" | "ambiguous" | "invalid" }>;
  ignored: number;
}
const mediaExtensions = new Set([
  "jpg", "jpeg", "jpe", "jfif", "png", "gif", "webp", "heic", "heif", "avif", "bmp", "tif", "tiff",
  "dng", "raw", "cr2", "cr3", "nef", "nrw", "arw", "sr2", "raf", "rw2", "orf", "pef", "srw",
  "mp4", "mov", "m4v", "avi", "mpeg", "mpg", "mkv", "webm", "3gp", "3g2", "wmv", "mts", "m2ts", "ts",
]);
const MIN_DATE_MS = -62_135_596_800_000;
const MAX_DATE_MS = 253_402_300_799_999;
const MAX_SIDECAR_BYTES = 2 * 1024 * 1024;

export function validSourceTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_DATE_MS && value <= MAX_DATE_MS;
}
/** File API returns current time when lastModified is unknown; label it as reported, not original. */
export function reportedModifiedDate(file: Pick<ImportFile, "lastModified">): FileSourceMetadata {
  return { sourceModifiedAt: validSourceTimestamp(file.lastModified) ? file.lastModified : null };
}

function isMedia(file: ImportFile): boolean {
  // JSON/HTML cannot be selected as media simply by containing a spoofed MIME.
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (!ext || ["json", "html", "htm", "zip", "txt", "js", "svg"].includes(ext)) return false;
  return mediaExtensions.has(ext) || /^(image|video)\//i.test(file.type);
}

function relativeKey(file: ImportFile): string {
  return file.webkitRelativePath || file.name;
}

function parseCapture(json: unknown, filename: string): number | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const j = json as { title?: unknown; photoTakenTime?: { timestamp?: unknown } };
  // The filename and title both have to match exactly. Google can truncate
  // filenames or add suffixes; we intentionally leave those unresolved.
  if (j.title !== filename || !j.photoTakenTime || typeof j.photoTakenTime !== "object") return null;
  const raw = j.photoTakenTime.timestamp;
  if (typeof raw !== "string" || !/^-?\d{1,15}$/.test(raw)) return null;
  const ms = Number(raw) * 1000;
  return validSourceTimestamp(ms) ? ms : null;
}

export async function planTakeoutImport<T extends ImportFile>(files: readonly T[], signal?: AbortSignal): Promise<TakeoutPlan<T>> {
  const byPath = new Map<string, T[]>();
  for (const file of files) {
    signal?.throwIfAborted();
    const key = relativeKey(file);
    const list = byPath.get(key) ?? [];
    list.push(file);
    byPath.set(key, list);
  }
  const media: TakeoutPlan<T>["media"] = [];
  for (const file of files) {
    signal?.throwIfAborted();
    if (!isMedia(file)) continue;
    const key = relativeKey(file);
    const source = reportedModifiedDate(file);
    let captureStatus: TakeoutPlan<T>["media"][number]["captureStatus"] = "missing";
    const candidates = [
      ...(byPath.get(`${key}.json`) ?? []),
      ...(byPath.get(`${key}.supplemental-metadata.json`) ?? []),
    ];
    if ((byPath.get(key)?.length ?? 0) !== 1 || candidates.length > 1) {
      captureStatus = "ambiguous";
    } else if (candidates.length === 1) {
      captureStatus = "invalid";
      const sidecar = candidates[0]!;
      if (sidecar.size > 0 && sidecar.size <= MAX_SIDECAR_BYTES) {
        try {
          const capturedAt = parseCapture(JSON.parse(await sidecar.text()), file.name);
          if (capturedAt !== null) {
            source.capturedAt = capturedAt;
            source.captureSource = "google_takeout";
            captureStatus = "matched";
          }
        } catch {
          // An unreadable/malformed sidecar is never a reason to guess a timestamp.
        }
      }
    }
    signal?.throwIfAborted();
    media.push({ file, source, captureStatus });
  }
  return { media, ignored: files.length - media.length };
}

export function compareOptionalDate(a: number | null | undefined, b: number | null | undefined, descending: boolean): number {
  if (!validSourceTimestamp(a)) return validSourceTimestamp(b) ? 1 : 0;
  if (!validSourceTimestamp(b)) return -1;
  return descending ? b - a : a - b;
}
