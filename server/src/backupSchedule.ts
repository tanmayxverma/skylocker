import fs from "node:fs/promises";
import { createHmac } from "node:crypto";
import path from "node:path";

export const BACKUP_DAY_MS = 24 * 60 * 60 * 1000;
export const BACKUP_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const STATE_NAME = "last-db-backup.json";

export interface BackupResult {
  messageId: number;
  sizeBytes: number;
  fileName: string;
}

export interface BackupState extends BackupResult {
  destinationTag: string;
  completedAt: number;
}

/** Bind scheduling status to the actual backup peer and encryption key. */
export function backupDestinationTag(channelId: string, key: string): string {
  return createHmac("sha256", key)
    .update("skylocker-db-backup-destination-v1\0")
    .update(BigInt(channelId).toString())
    .digest("hex");
}

function isBackupState(value: unknown): value is BackupState {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<BackupState>;
  return typeof row.destinationTag === "string" && /^[a-f0-9]{64}$/.test(row.destinationTag) &&
    Number.isSafeInteger(row.completedAt) && row.completedAt! > 0 &&
    Number.isSafeInteger(row.messageId) && row.messageId! > 0 &&
    Number.isSafeInteger(row.sizeBytes) && row.sizeBytes! > 0 &&
    typeof row.fileName === "string" && row.fileName.length > 0 && row.fileName.length <= 255;
}

export async function readBackupState(dataDir: string, expectedTag: string): Promise<BackupState | null> {
  try {
    const statePath = path.join(dataDir, STATE_NAME);
    const info = await fs.stat(statePath);
    if (!info.isFile() || info.size > 4096) return null;
    const value: unknown = JSON.parse(await fs.readFile(statePath, "utf8"));
    return isBackupState(value) && value.destinationTag === expectedTag ? value : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[backup] Last successful backup status could not be read; a new backup will be attempted.");
    }
    return null;
  }
}

/** Atomically update only the scheduler's small generated status record. */
export async function writeBackupState(dataDir: string, state: BackupState): Promise<void> {
  if (!isBackupState(state)) throw new Error("Invalid backup status.");
  const staging = await fs.mkdtemp(path.join(dataDir, ".backup-state-"));
  try {
    const output = path.join(staging, STATE_NAME);
    const handle = await fs.open(output, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(state) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(output, path.join(dataDir, STATE_NAME));
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

/** Run the existing backup operation, and only record a success after it
 * returns an acknowledged result. A local status-write error is not a failed
 * remote upload; report it and keep the acknowledged time in memory. */
export async function runRecordedBackup(
  dataDir: string,
  destinationTag: string,
  run: () => Promise<BackupResult>,
  now: () => number = Date.now,
): Promise<BackupState> {
  const result = await run();
  const state = { ...result, destinationTag, completedAt: now() };
  if (!isBackupState(state)) throw new Error("Invalid acknowledged backup status.");
  try {
    await writeBackupState(dataDir, state);
  } catch {
    console.warn("[backup] Backup uploaded, but its scheduling status could not be saved; a restart may repeat the backup.");
  }
  return state;
}

/**
 * Restart-aware due check. Do not defer a day's backup forever on a host that
 * restarts often. A failed attempt is retried at the next hourly check.
 * One process never starts overlapping scheduled backup jobs.
 */
export class BackupScheduler {
  private inProgress = false;
  private lastSuccessAt: number | null = null;
  constructor(
    private readonly readState: () => Promise<BackupState | null>,
    private readonly run: () => Promise<BackupState>,
    private readonly now: () => number = Date.now,
  ) {}

  async check(): Promise<"busy" | "not-due" | "backed-up"> {
    if (this.inProgress) return "busy";
    this.inProgress = true;
    try {
      const state = await this.readState();
      const now = this.now();
      // Ignore timestamps in the future after a clock rollback. A subsequent
      // acknowledged in-memory success still counts if marker writing failed.
      const last = Math.max(0, ...[this.lastSuccessAt, state?.completedAt]
        .filter((time): time is number => typeof time === "number" && time <= now));
      if (last > 0 && now - last < BACKUP_DAY_MS) return "not-due";
      const result = await this.run();
      this.lastSuccessAt = result.completedAt;
      return "backed-up";
    } finally {
      this.inProgress = false;
    }
  }
}
