import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "./config.js";
import { runWithBotPool } from "./telegram/clientPool.js";

export type MirrorCopyFn = (row: {
  file_id: number;
  index: number;
  main_message_id: number;
  user_id: number;
}) => Promise<number>;

const inflightMirrors = new Set<string>();

function defaultCopyToBackup(config: AppConfig): MirrorCopyFn {
  return async (row) => {
    return runWithBotPool(config, `mirror part ${row.file_id}:${row.index}`, async (client) => {
      const msgs = await client.getMessages(config.mainChannelId, {
        ids: [row.main_message_id],
      });
      const mainMsg = msgs[0];
      if (!mainMsg?.media) {
        throw new Error(`Main channel message #${row.main_message_id} missing media.`);
      }
      const opaqueTag = `SkyLocker · User #${row.user_id} · File #${row.file_id} · Part ${row.index + 1}\n#u${row.user_id} #f${row.file_id}`;
      const backupMsg = await client.sendFile(config.backupChannelId, {
        file: mainMsg.media,
        caption: opaqueTag,
      });
      if (!backupMsg?.id) {
        throw new Error(`Telegram did not confirm backup copy for file #${row.file_id} part ${row.index}.`);
      }
      return backupMsg.id;
    });
  };
}

/**
 * Background backup mirror worker.
 * Copies any part with mirror_status = 'pending' from MAIN_CHANNEL_ID to BACKUP_CHANNEL_ID.
 * Safe to call after uploads, on server startup, and on a periodic timer.
 */
export async function resumePendingMirrors(
  db: DatabaseSync,
  config: AppConfig,
  copyFn?: MirrorCopyFn,
): Promise<{ attempted: number; completed: number; failed: number }> {
  const rows = db
    .prepare(
      `SELECT p.file_id, p."index", p.main_message_id, f.user_id
       FROM parts p
       JOIN files f ON f.id = p.file_id
       WHERE p.mirror_status = 'pending'
         AND f.status IN ('saved', 'trash')
       ORDER BY f.id ASC, p."index" ASC
       LIMIT 50`,
    )
    .all() as Array<{
    file_id: number;
    index: number;
    main_message_id: number;
    user_id: number;
  }>;

  const copier = copyFn ?? defaultCopyToBackup(config);
  let completed = 0;
  let failed = 0;

  for (const row of rows) {
    const key = `${row.file_id}:${row.index}`;
    if (inflightMirrors.has(key)) continue;
    inflightMirrors.add(key);
    try {
      const backupId = await copier(row);
      db.prepare(
        `UPDATE parts
         SET backup_message_id = ?, mirror_status = 'done'
         WHERE file_id = ? AND "index" = ? AND mirror_status = 'pending'`,
      ).run(backupId, row.file_id, row.index);
      completed++;
    } catch (err) {
      failed++;
      console.error(
        `[mirror] file #${row.file_id} part ${row.index} pending:`,
        err instanceof Error ? err.message : err,
      );
    } finally {
      inflightMirrors.delete(key);
    }
  }

  return { attempted: rows.length, completed, failed };
}
