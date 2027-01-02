import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parseBotTokens } from "./botPool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Always load .env from the repository root (one level above server/).
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const REQUIRED_KEYS = [
  "API_ID",
  "API_HASH",
  "BOT_TOKEN",
  "MAIN_CHANNEL_ID",
  "BACKUP_CHANNEL_ID",
  "SESSION_SECRET",
  "DB_BACKUP_KEY",
] as const;

export interface AppConfig {
  apiId: number;
  apiHash: string;
  botToken: string;
  /** Optional multi-bot pool from BOT_TOKENS (comma-separated). Always falls back to [botToken]. */
  botTokens?: string[];
  mainChannelId: string;
  backupChannelId: string;
  sessionSecret: string;
  dbBackupKey: string;
  ownerEmail: string | null;
  resendApiKey: string | null;
  emailFrom: string;
  googleClientId?: string | null;
  port: number;
  dataDir: string;
  tmpDir: string;
}

export function loadConfig(): AppConfig {
  const missing = REQUIRED_KEYS.filter((key) => {
    const val = process.env[key];
    return !val || val.trim() === "";
  });

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}. Copy .env.example to .env and fill them in.`,
    );
  }

  const apiId = Number(process.env.API_ID);
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error("API_ID must be a positive integer.");
  }

  const mainChannelId = process.env.MAIN_CHANNEL_ID!.trim();
  const backupChannelId = process.env.BACKUP_CHANNEL_ID!.trim();
  for (const [name, value] of [
    ["MAIN_CHANNEL_ID", mainChannelId],
    ["BACKUP_CHANNEL_ID", backupChannelId],
  ] as const) {
    if (!/^-?\d+$/.test(value)) {
      throw new Error(
        `${name} must be a numeric Telegram channel ID (for example -1001234567890).`,
      );
    }
  }

  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("PORT must be a valid port number.");
  }

  const rootDir = path.resolve(__dirname, "../..");
  return {
    apiId,
    apiHash: process.env.API_HASH!.trim(),
    botToken: process.env.BOT_TOKEN!.trim(),
    botTokens: parseBotTokens(process.env.BOT_TOKEN, process.env.BOT_TOKENS),
    mainChannelId,
    backupChannelId,
    sessionSecret: process.env.SESSION_SECRET!.trim(),
    dbBackupKey: process.env.DB_BACKUP_KEY!.trim(),
    ownerEmail: process.env.OWNER_EMAIL?.trim().toLowerCase() || null,
    resendApiKey: process.env.RESEND_API_KEY?.trim() || null,
    emailFrom: process.env.EMAIL_FROM?.trim() || "SkyLocker <onboarding@resend.dev>",
    googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() || null,
    port,
    dataDir: path.resolve(process.env.DATA_DIR?.trim() || path.resolve(rootDir, "data")),
    tmpDir: path.resolve(process.env.TMP_DIR?.trim() || path.resolve(rootDir, "tmp")),
  };
}
