import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";
import { runDatabaseBackup } from "../backup.js";
import { backupDestinationTag, runRecordedBackup } from "../backupSchedule.js";
import { getSharedBotClient } from "../telegram/client.js";

async function main() {
  const config = loadConfig();
  const db = openDatabase(config.dataDir);
  let client: Awaited<ReturnType<typeof getSharedBotClient>> | undefined;

  try {
    console.log("Creating encrypted SQLite backup and uploading to BACKUP_CHANNEL_ID...");
    const result = await runRecordedBackup(
      config.dataDir,
      backupDestinationTag(config.backupChannelId, config.dbBackupKey),
      () => runDatabaseBackup(db, config),
    );
    client = await getSharedBotClient(config);
    console.log("");
    console.log("Backup complete!");
    console.log(`  File:       ${result.fileName}`);
    console.log(`  Size:       ${result.sizeBytes} bytes`);
    console.log(`  Message ID: ${result.messageId}`);
    console.log("");
    console.log("Keep that Message ID to test restore with:");
    console.log(`  npm.cmd run backup:restore -- --message-id ${result.messageId}`);
    console.log("");
  } finally {
    db.close();
    if (client) {
      await client.disconnect();
    }
  }
}

main().catch((err) => {
  console.error("Backup failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
