import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "./config.js";
import { getSharedBotClient, withFloodWaitOnce } from "./telegram/client.js";

export interface DeleteChannelsFn {
  deleteMessages: (channelId: string, messageIds: number[]) => Promise<void>;
}

const defaultDeleter = (config: AppConfig): DeleteChannelsFn => ({
  async deleteMessages(channelId: string, messageIds: number[]) {
    const client = await getSharedBotClient(config);
    await withFloodWaitOnce(`delete ${channelId}`, () =>
      client.deleteMessages(channelId, messageIds, { revoke: true }),
    );
  },
});

function isAlreadyGoneError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /MESSAGE_ID_INVALID|MSG_ID_INVALID|not found|service message|MESSAGE_DELETE_FORBIDDEN|can't delete one of the messages/i.test(
    msg,
  );
}

/**
 * Safely deletes a file (used by both user delete and admin delete):
 * 1. Atomically checks the expected state, revokes shares and marks the file as 'deleting'.
 *    Browser Trash requests use trashOnly; existing admin/expiry cleanup can also delete saved files.
 * 2. Deletes messages from MAIN_CHANNEL_ID and BACKUP_CHANNEL_ID independently,
 *    recording main_deleted / backup_deleted per part so retries only touch remaining messages.
 * 3. Removes the files row only after all parts are deleted from both channels.
 */
export async function deleteFileSafely(
  db: DatabaseSync,
  config: AppConfig,
  fileId: number,
  ownerUserId: number | null,
  deleter: DeleteChannelsFn = defaultDeleter(config),
  options: { trashOnly?: boolean } = {},
): Promise<"deleted" | "not_found"> {
  db.exec("BEGIN IMMEDIATE");
  const fileRow = (
    ownerUserId === null
      ? db
          .prepare(
            "SELECT id, status FROM files WHERE id = ? AND status IN ('saved', 'trash', 'deleting')",
          )
          .get(fileId)
      : db
          .prepare(
            "SELECT id, status FROM files WHERE id = ? AND user_id = ? AND status IN ('saved', 'trash', 'deleting')",
          )
          .get(fileId, ownerUserId)
  ) as { id: number; status: string } | undefined;

  // Trash selections can change between confirmation and the request, or
  // between entries in Empty Trash. Recheck inside the state transition.
  if (!fileRow || (options.trashOnly && fileRow.status !== "trash" && fileRow.status !== "deleting")) {
    db.exec("ROLLBACK");
    return "not_found";
  }

  // Step 1: revoke all shares and mark file as 'deleting' BEFORE touching Telegram.
  db.prepare("UPDATE shares SET revoked = 1 WHERE file_id = ?").run(fileId);
  db.prepare("UPDATE files SET status = 'deleting' WHERE id = ?").run(fileId);

  const parts = db
    .prepare(
      `SELECT main_message_id, backup_message_id, main_deleted, backup_deleted
       FROM parts
       WHERE file_id = ?`,
    )
    .all(fileId) as Array<{
    main_message_id: number;
    backup_message_id: number;
    main_deleted: number;
    backup_deleted: number;
  }>;
  db.exec("COMMIT");

  // Step 2: delete remaining messages from MAIN_CHANNEL_ID.
  const mainIds = parts.filter((p) => !p.main_deleted).map((p) => p.main_message_id);
  if (mainIds.length > 0) {
    try {
      await deleter.deleteMessages(config.mainChannelId, mainIds);
    } catch (err) {
      if (!isAlreadyGoneError(err)) throw err;
    }
    const markMain = db.prepare(
      "UPDATE parts SET main_deleted = 1 WHERE file_id = ? AND main_message_id = ?",
    );
    for (const id of mainIds) {
      markMain.run(fileId, id);
    }
  }

  // Step 3: delete remaining messages from BACKUP_CHANNEL_ID.
  const unmirrored = parts.filter((p) => !p.backup_deleted && p.backup_message_id <= 0);
  if (unmirrored.length > 0) {
    const markUnmirrored = db.prepare(
      "UPDATE parts SET backup_deleted = 1 WHERE file_id = ? AND main_message_id = ?",
    );
    for (const p of unmirrored) {
      markUnmirrored.run(fileId, p.main_message_id);
    }
  }
  const backupIds = parts
    .filter((p) => !p.backup_deleted && p.backup_message_id > 0)
    .map((p) => p.backup_message_id);
  if (backupIds.length > 0) {
    try {
      await deleter.deleteMessages(config.backupChannelId, backupIds);
    } catch (err) {
      if (!isAlreadyGoneError(err)) throw err;
    }
    const markBackup = db.prepare(
      "UPDATE parts SET backup_deleted = 1 WHERE file_id = ? AND backup_message_id = ?",
    );
    for (const id of backupIds) {
      markBackup.run(fileId, id);
    }
  }

  // Step 4: remove DB row only once all parts are confirmed deleted on both channels.
  db.exec("BEGIN IMMEDIATE");
  const remaining = db
    .prepare(
      "SELECT COUNT(*) AS count FROM parts WHERE file_id = ? AND (main_deleted = 0 OR backup_deleted = 0)",
    )
    .get(fileId) as { count: number };

  if (Number(remaining.count) > 0) {
    db.exec("ROLLBACK");
    throw new Error("Some Telegram messages could not be deleted yet. Safe to retry.");
  }

  db.prepare("DELETE FROM files WHERE id = ?").run(fileId);
  db.exec("COMMIT");

  return "deleted";
}

/**
 * Retries all files currently stuck in status = 'deleting'.
 * Called on server startup and hourly by the background timer.
 */
export async function retryPendingDeletes(
  db: DatabaseSync,
  config: AppConfig,
  deleter?: DeleteChannelsFn,
): Promise<{ attempted: number; completed: number; failed: number }> {
  const rows = db
    .prepare("SELECT id FROM files WHERE status = 'deleting' ORDER BY id ASC")
    .all() as Array<{ id: number }>;

  let completed = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const outcome = await deleteFileSafely(db, config, row.id, null, deleter);
      if (outcome === "deleted") completed++;
    } catch (err) {
      failed++;
      console.error(
        `[delete-retry] file #${row.id} still pending:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return { attempted: rows.length, completed, failed };
}
