import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(dataDir: string): DatabaseSync {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "skylocker.db");
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('owner', 'user')),
      quota_bytes INTEGER NOT NULL DEFAULT 0,
      blocked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invites (
      code_hash TEXT PRIMARY KEY,
      used_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT,
      status TEXT NOT NULL,
      share_blocked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS parts (
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      "index" INTEGER NOT NULL,
      main_message_id INTEGER NOT NULL,
      backup_message_id INTEGER NOT NULL,
      main_deleted INTEGER NOT NULL DEFAULT 0,
      backup_deleted INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL,
      PRIMARY KEY (file_id, "index")
    );

    CREATE TABLE IF NOT EXISTS shares (
      token_hash TEXT PRIMARY KEY,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      max_downloads INTEGER,
      download_count INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folder_shares (
      token_hash TEXT PRIMARY KEY,
      folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      max_downloads INTEGER,
      download_count INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT,
      label TEXT,
      allow_preview INTEGER NOT NULL DEFAULT 1,
      allow_download INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      share_token_hash TEXT NOT NULL REFERENCES shares(token_hash) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      reporter_ip_hash TEXT,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      total_size INTEGER NOT NULL,
      chunk_size INTEGER NOT NULL,
      received_bytes INTEGER NOT NULL DEFAULT 0,
      stage TEXT NOT NULL DEFAULT 'uploading',
      tg_uploaded_bytes INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      temp_path TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      target_name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_otps (
      email TEXT PRIMARY KEY COLLATE NOCASE,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `);

  // Safe migrations for existing Phase 3 databases.
  const uploadCols = new Set(
    (
      db.prepare("PRAGMA table_info(uploads)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!uploadCols.has("stage")) {
    db.exec("ALTER TABLE uploads ADD COLUMN stage TEXT NOT NULL DEFAULT 'uploading'");
  }
  if (!uploadCols.has("tg_uploaded_bytes")) {
    db.exec(
      "ALTER TABLE uploads ADD COLUMN tg_uploaded_bytes INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!uploadCols.has("error_message")) {
    db.exec("ALTER TABLE uploads ADD COLUMN error_message TEXT");
  }
  if (!uploadCols.has("flushed_bytes")) {
    db.exec("ALTER TABLE uploads ADD COLUMN flushed_bytes INTEGER NOT NULL DEFAULT 0");
  }
  if (!uploadCols.has("next_part_index")) {
    db.exec("ALTER TABLE uploads ADD COLUMN next_part_index INTEGER NOT NULL DEFAULT 0");
  }

  const partCols = new Set(
    (
      db.prepare("PRAGMA table_info(parts)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!partCols.has("main_deleted")) {
    db.exec("ALTER TABLE parts ADD COLUMN main_deleted INTEGER NOT NULL DEFAULT 0");
  }
  if (!partCols.has("backup_deleted")) {
    db.exec("ALTER TABLE parts ADD COLUMN backup_deleted INTEGER NOT NULL DEFAULT 0");
  }

  const fileCols = new Set(
    (
      db.prepare("PRAGMA table_info(files)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!fileCols.has("share_blocked")) {
    db.exec("ALTER TABLE files ADD COLUMN share_blocked INTEGER NOT NULL DEFAULT 0");
  }
  if (!fileCols.has("deleted_at")) {
    db.exec("ALTER TABLE files ADD COLUMN deleted_at INTEGER");
  }
  if (!fileCols.has("mime_type")) {
    db.exec("ALTER TABLE files ADD COLUMN mime_type TEXT");
  }
  if (!fileCols.has("encrypted")) {
    db.exec("ALTER TABLE files ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0");
  }
  if (!fileCols.has("expires_at")) {
    db.exec("ALTER TABLE files ADD COLUMN expires_at INTEGER");
  }
  if (!fileCols.has("client_encrypted")) {
    db.exec("ALTER TABLE files ADD COLUMN client_encrypted INTEGER NOT NULL DEFAULT 0");
  }

  // Source-reported dates are optional. Existing files keep unknown values.
  if (!fileCols.has("source_modified_at")) db.exec("ALTER TABLE files ADD COLUMN source_modified_at INTEGER");
  if (!fileCols.has("captured_at")) db.exec("ALTER TABLE files ADD COLUMN captured_at INTEGER");
  if (!fileCols.has("capture_source")) db.exec("ALTER TABLE files ADD COLUMN capture_source TEXT");

  const partMirrorCols = new Set(
    (
      db.prepare("PRAGMA table_info(parts)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!partMirrorCols.has("mirror_status")) {
    // Existing parts already have backup copies; only new uploads start 'pending'.
    db.exec("ALTER TABLE parts ADD COLUMN mirror_status TEXT NOT NULL DEFAULT 'done'");
  }

  const shareCols = new Set(
    (
      db.prepare("PRAGMA table_info(shares)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!shareCols.has("password_hash")) {
    db.exec("ALTER TABLE shares ADD COLUMN password_hash TEXT");
  }

  const reportCols = new Set(
    (
      db.prepare("PRAGMA table_info(reports)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!reportCols.has("reporter_ip_hash")) {
    db.exec("ALTER TABLE reports ADD COLUMN reporter_ip_hash TEXT");
  }
  if (!reportCols.has("resolved")) {
    db.exec("ALTER TABLE reports ADD COLUMN resolved INTEGER NOT NULL DEFAULT 0");
  }

  const userCols = new Set(
    (
      db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!userCols.has("default_folders_seeded")) {
    db.exec("ALTER TABLE users ADD COLUMN default_folders_seeded INTEGER NOT NULL DEFAULT 0");
  }
  if (!userCols.has("email_verified")) {
    // Existing users stay verified (DEFAULT 1) so nobody gets locked out when enabling Email OTP.
    db.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1");
  }
  if (!userCols.has("terms_accepted_at")) {
    db.exec("ALTER TABLE users ADD COLUMN terms_accepted_at INTEGER");
  }

  const folderCols = new Set(
    (
      db.prepare("PRAGMA table_info(folders)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!folderCols.has("pinned")) {
    db.exec("ALTER TABLE folders ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
  if (!folderCols.has("encrypted")) {
    db.exec("ALTER TABLE folders ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0");
  }
  if (!folderCols.has("enc_verify")) {
    db.exec("ALTER TABLE folders ADD COLUMN enc_verify TEXT");
  }
  if (!folderCols.has("parent_id")) {
    // Existing folders stay at the top level (parent_id IS NULL).
    db.exec("ALTER TABLE folders ADD COLUMN parent_id INTEGER REFERENCES folders(id) ON DELETE SET NULL");
  }
  if (!folderCols.has("deleted_at")) {
    // NULL = active folder; timestamp = folder is in Trash.
    db.exec("ALTER TABLE folders ADD COLUMN deleted_at INTEGER");
  }
  if (!folderCols.has("trash_root_id")) {
    // Tracks which root folder was trashed so Restore brings back the whole subtree cleanly.
    db.exec("ALTER TABLE folders ADD COLUMN trash_root_id INTEGER");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_folders_user_parent ON folders(user_id, parent_id)");

  const uploadStep3Cols = new Set(
    (
      db.prepare("PRAGMA table_info(uploads)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!uploadStep3Cols.has("replace_file_id")) {
    // Optional target file moved to Trash only AFTER the replacement upload finishes saving.
    db.exec("ALTER TABLE uploads ADD COLUMN replace_file_id INTEGER");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL DEFAULT 'read' CHECK (scope IN ('read', 'read_write')),
      revoked INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);

    CREATE TABLE IF NOT EXISTS warnings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message TEXT NOT NULL,
      dismissed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_warnings_user ON warnings(user_id, dismissed);
    CREATE INDEX IF NOT EXISTS idx_files_created_at ON files(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_files_user_status_size ON files(user_id, status, size);
  `);

  const folderShareCols = new Set(
    (
      db.prepare("PRAGMA table_info(folder_shares)").all() as Array<{ name: string }>
    ).map((col) => col.name),
  );
  if (!folderShareCols.has("label")) {
    db.exec("ALTER TABLE folder_shares ADD COLUMN label TEXT");
  }
  if (!folderShareCols.has("allow_preview")) {
    db.exec("ALTER TABLE folder_shares ADD COLUMN allow_preview INTEGER NOT NULL DEFAULT 1");
  }
  if (!folderShareCols.has("allow_download")) {
    db.exec("ALTER TABLE folder_shares ADD COLUMN allow_download INTEGER NOT NULL DEFAULT 1");
  }
  if (!folderShareCols.has("include_subfolders")) {
    // Old folder shares keep sharing only their direct files.
    db.exec("ALTER TABLE folder_shares ADD COLUMN include_subfolders INTEGER NOT NULL DEFAULT 0");
  }

  return db;
}
