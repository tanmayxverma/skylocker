import fsp from "node:fs/promises";
import { statSync } from "node:fs";
import { encryptedSizeForPlain } from "./cryptoFile.js";
import { GiB, MiB, MAX_SAFE_FILE_GIB, readStorageLimit, readStorageBytes } from "./storageLimits.js";

export type DiskDenyReason = "user" | "server";

export interface DiskClaimOptions {
  /** Path to the growing temp file (if created already). */
  filePath?: string;
  /** Override caps (used in tests). */
  perUserBytes?: number;
  totalBytes?: number;
  reserveBytes?: number;
  filesPerUser?: number;
  filesTotal?: number;
}

interface Claim {
  userId: number;
  bytes: number;
  filePath?: string;
}

const DEFAULT_MAX_FILE_GB = Math.max(8, readStorageLimit("MAX_FILE_SIZE_GB", 8, {
  min: 1, max: MAX_SAFE_FILE_GIB,
}));
const DEFAULT_PER_USER_BYTES = readStorageBytes("TEMP_DISK_PER_USER_GB", DEFAULT_MAX_FILE_GB, GiB);
const DEFAULT_TOTAL_BYTES = readStorageBytes("TEMP_DISK_MAX_GB", Math.max(16, DEFAULT_MAX_FILE_GB * 2), GiB);
const DEFAULT_RESERVE_BYTES = readStorageBytes("TEMP_DISK_RESERVE_MB", 512, MiB, true);
const DEFAULT_FILES_PER_USER = 10;
const DEFAULT_FILES_TOTAL = 50;

const claims = new Map<string, Claim>();

/**
 * Temporary disk needed for one rolling upload slice: the plaintext slice on disk
 * plus the encrypted copy created while sending that slice to Telegram.
 */
export function reserveBytesForRollingSlice(plainSliceBytes: number): number {
  if (plainSliceBytes <= 0) return 0;
  return plainSliceBytes + encryptedSizeForPlain(plainSliceBytes);
}

function fileSizeNow(filePath: string | undefined): number {
  if (!filePath) return 0;
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

/**
 * Reserves temp disk space synchronously after checking free OS space so two
 * concurrent uploads can never promise the same bytes to each other.
 * Returns null if reserved, or "user" / "server" if refused.
 */
export async function claimTempSpace(
  claimId: string,
  userId: number,
  bytes: number,
  tmpDir: string,
  opts: DiskClaimOptions = {},
): Promise<DiskDenyReason | null> {
  await fsp.mkdir(tmpDir, { recursive: true });
  const statfs = await fsp.statfs(tmpDir).catch(() => null);

  // No await between inspecting claims and inserting the new claim.
  const perUserLimit = opts.perUserBytes ?? DEFAULT_PER_USER_BYTES;
  const totalLimit = opts.totalBytes ?? DEFAULT_TOTAL_BYTES;
  const reserveBytes = opts.reserveBytes ?? DEFAULT_RESERVE_BYTES;
  const filesPerUser = opts.filesPerUser ?? DEFAULT_FILES_PER_USER;
  const filesTotal = opts.filesTotal ?? DEFAULT_FILES_TOTAL;

  let userBytes = 0;
  let userFiles = 0;
  let totalBytes = 0;
  let promisedRemaining = 0;

  for (const [id, c] of claims) {
    if (id === claimId) continue;
    totalBytes += c.bytes;
    promisedRemaining += Math.max(0, c.bytes - fileSizeNow(c.filePath));
    if (c.userId === userId) {
      userBytes += c.bytes;
      userFiles++;
    }
  }

  if (userBytes + bytes > perUserLimit || userFiles >= filesPerUser) {
    return "user";
  }
  if (totalBytes + bytes > totalLimit || (!claims.has(claimId) && claims.size >= filesTotal)) {
    return "server";
  }

  if (statfs) {
    const freeBytes = Number(statfs.bavail) * Number(statfs.bsize);
    const toCome = Math.max(0, bytes - fileSizeNow(opts.filePath));
    if (freeBytes - promisedRemaining - toCome < reserveBytes) {
      return "server";
    }
  }

  claims.set(claimId, { userId, bytes, filePath: opts.filePath });
  return null;
}

export function releaseTempSpace(claimId: string): void {
  claims.delete(claimId);
}

export function clearAllTempClaims(): void {
  claims.clear();
}

export function getTempSpaceStats(): { totalBytes: number; activeClaims: number } {
  let totalBytes = 0;
  for (const c of claims.values()) totalBytes += c.bytes;
  return { totalBytes, activeClaims: claims.size };
}
