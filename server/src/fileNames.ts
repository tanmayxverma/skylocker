import path from "node:path";

export const MAX_FILE_NAME_LENGTH = 200;

// Reserved Windows device names (case-insensitive, with or without extension).
const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

export function splitFileExtension(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  // Treat a leading dot (e.g. ".env") as part of the stem, not an extension.
  if (dot <= 0 || dot === name.length - 1) return { stem: name, ext: "" };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/** Keeps the file extension when truncating a long name to the max length. */
export function truncateFileName(name: string, maxLength = MAX_FILE_NAME_LENGTH): string {
  const limit = Math.max(1, Math.floor(maxLength));
  if (name.length <= limit) return name;
  const { stem, ext } = splitFileExtension(name);
  if (!ext || ext.length >= limit) return name.slice(0, limit);
  const stemLimit = Math.max(1, limit - ext.length);
  return `${stem.slice(0, stemLimit)}${ext}`;
}

/**
 * Cleans a raw upload/rename value into a safe single file name that works on
 * Windows, macOS, and Linux.
 */
export function sanitizeFileName(raw: string): string {
  const base = path
    .basename(String(raw ?? "").trim())
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_")
    // Windows cannot end a file or folder name with a dot or space.
    .replace(/[. ]+$/g, "")
    .trim();

  let cleaned = base || "file";
  const { stem, ext } = splitFileExtension(cleaned);
  if (WINDOWS_RESERVED_NAMES.has(stem.trim().toUpperCase())) {
    cleaned = `_${stem}${ext}`;
  }
  return truncateFileName(cleaned);
}

/**
 * Cleans a folder name with the same Windows-safe rules as file names.
 */
export function sanitizeFolderName(raw: string): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!cleaned) return "";
  if (WINDOWS_RESERVED_NAMES.has(cleaned.toUpperCase())) {
    return `_${cleaned}`.slice(0, 80);
  }
  return cleaned.slice(0, 80);
}

/**
 * Picks a case-insensitive unique name inside a folder, preserving the extension.
 * Example: report.txt -> report (2).txt -> report (3).txt.
 */
export function uniqueFileName(desired: string, existingNames: Iterable<string>): string {
  const base = sanitizeFileName(desired);
  const taken = new Set<string>();
  for (const existing of existingNames) {
    const clean = sanitizeFileName(existing).toLowerCase();
    if (clean) taken.add(clean);
  }
  if (!taken.has(base.toLowerCase())) return base;

  const { stem, ext } = splitFileExtension(base);
  for (let counter = 2; counter < 100000; counter++) {
    const suffix = ` (${counter})`;
    const availableStem = Math.max(1, MAX_FILE_NAME_LENGTH - ext.length - suffix.length);
    const candidate = `${stem.slice(0, availableStem)}${suffix}${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return truncateFileName(`${stem} (${Date.now()})${ext}`);
}
