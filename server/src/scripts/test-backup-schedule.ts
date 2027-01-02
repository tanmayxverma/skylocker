import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BACKUP_DAY_MS, BackupScheduler, backupDestinationTag, readBackupState, runRecordedBackup } from "../backupSchedule.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "sl-backup-schedule-"));
let now = Date.UTC(2027, 0, 2);
const clock = () => now;
const tag = backupDestinationTag("-100123", "test-only-key");
const rotatedTag = backupDestinationTag("-100123", "another-test-only-key");
const peerTag = backupDestinationTag("-100456", "test-only-key");
const statePath = path.join(root, "last-db-backup.json");
let calls = 0;
let unavailable = false;
let wait: Promise<void> | undefined;
const mockBackup = async () => {
  calls++;
  if (unavailable) throw new Error("Synthetic backup unavailable.");
  if (wait) await wait;
  return { messageId: calls, sizeBytes: 1234, fileName: "synthetic-backup.enc" };
};
const makeScheduler = (dataDir = root, destination = tag) => new BackupScheduler(
  () => readBackupState(dataDir, destination),
  () => runRecordedBackup(dataDir, destination, mockBackup, clock), clock,
);
try {
  assert.notEqual(tag, rotatedTag);
  assert.notEqual(tag, peerTag);
  assert.equal(tag, backupDestinationTag("-0100123", "test-only-key"));
  assert.equal(await readBackupState(root, tag), null);
  let scheduler = makeScheduler();
  assert.equal(await scheduler.check(), "backed-up");
  assert.equal(calls, 1);
  const first = await readBackupState(root, tag);
  assert.deepEqual(first, { messageId: 1, sizeBytes: 1234, fileName: "synthetic-backup.enc", destinationTag: tag, completedAt: now });
  assert.equal(await readBackupState(root, rotatedTag), null);
  assert.equal(await readBackupState(root, peerTag), null);
  assert.ok(!(await fs.readFile(statePath, "utf8")).includes("test-only-key"));
  if (process.platform !== "win32") assert.equal((await fs.stat(statePath)).mode & 0o777, 0o600);

  // A new process (scheduler instance) uses the persisted timestamp.
  now += BACKUP_DAY_MS - 1;
  scheduler = makeScheduler();
  assert.equal(await scheduler.check(), "not-due");
  assert.equal(calls, 1);
  now++;
  unavailable = true;
  await assert.rejects(scheduler.check(), /Synthetic backup unavailable/);
  assert.deepEqual(await readBackupState(root, tag), first);
  unavailable = false;
  assert.equal(await scheduler.check(), "backed-up");
  assert.equal(calls, 3);
  assert.equal((await readBackupState(root, tag))?.completedAt, now);

  // A due check cannot overlap another scheduled attempt in one process.
  now += BACKUP_DAY_MS;
  let release!: () => void;
  wait = new Promise<void>(resolve => { release = resolve; });
  const inFlight = scheduler.check();
  assert.equal(await scheduler.check(), "busy");
  release();
  assert.equal(await inFlight, "backed-up");
  wait = undefined;
  assert.equal(calls, 4);
  assert.equal(await scheduler.check(), "not-due");

  // An explicitly requested backup also sets the marker; its success is
  // respected across startup of a new scheduler, without a second upload.
  now += 1000;
  await runRecordedBackup(root, tag, mockBackup, clock);
  scheduler = makeScheduler();
  assert.equal(await scheduler.check(), "not-due");
  assert.equal(calls, 5);

  // Destination change or corrupt status triggers a fresh scheduled backup.
  scheduler = makeScheduler(root, rotatedTag);
  assert.equal(await scheduler.check(), "backed-up");
  assert.equal(await readBackupState(root, tag), null);
  await fs.writeFile(statePath, "not a status record");
  scheduler = makeScheduler(root, rotatedTag);
  assert.equal(await scheduler.check(), "backed-up");
  const beforeRollback = now;
  now -= 60000;
  scheduler = makeScheduler(root, rotatedTag);
  assert.equal(await scheduler.check(), "backed-up");
  assert.equal((await readBackupState(root, rotatedTag))?.completedAt, now);
  assert.ok(now < beforeRollback);

  // A successfully acknowledged backup is not reported as a remote failure
  // merely because the scheduling state cannot be written.
  const missingDir = path.join(root, "missing");
  scheduler = makeScheduler(missingDir);
  assert.equal(await scheduler.check(), "backed-up");
  assert.equal(await scheduler.check(), "not-due");
  assert.equal(await readBackupState(missingDir, tag), null);
  console.log("PASS: restart-aware backup due checks, exact daily boundary, acknowledged-only marker, failure retry, one-process overlap, manual success, destination scope and clock rollback.");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
