import fs from "node:fs";
import path from "node:path";
import { TelegramClient, Logger } from "teleproto";
import { StoreSession } from "teleproto/sessions";
import { LogLevel } from "teleproto/extensions/Logger";
import { FloodWaitError } from "teleproto/errors";
import type { AppConfig } from "../config.js";

/**
 * Creates and signs in the single MTProto bot client.
 * - floodSleepThreshold: 0 disables silent sleeps so callers explicitly handle FloodWaitError.
 * - LogLevel.NONE prevents tokens, hashes, or session data from appearing in logs.
 */
export async function createBotClient(config: AppConfig): Promise<TelegramClient> {
  const sessionDir = path.join(config.dataDir, "bot-session");
  fs.mkdirSync(sessionDir, { recursive: true });

  const session = new StoreSession(sessionDir);
  const logger = new Logger(LogLevel.NONE);

  const client = new TelegramClient(session, config.apiId, config.apiHash, {
    connectionRetries: 5,
    floodSleepThreshold: 0,
    baseLogger: logger,
  });

  await client.start({
    botAuthToken: config.botToken,
  });

  return client;
}

let sharedClientPromise: Promise<TelegramClient> | null = null;

/**
 * Returns a single shared bot client, connecting lazily on first use.
 * If connection fails, clears the cached promise so a later request can try again.
 */
export function getSharedBotClient(config: AppConfig): Promise<TelegramClient> {
  if (!sharedClientPromise) {
    sharedClientPromise = createBotClient(config).catch((err) => {
      sharedClientPromise = null;
      throw err;
    });
  }
  return sharedClientPromise;
}

/**
 * Runs a single Telegram call. If Telegram returns a FloodWaitError, waits the
 * exact stated duration once and runs the call one more time (no retry loop).
 */
export async function withFloodWaitOnce<T>(
  label: string,
  fn: () => Promise<T>,
  options?: {
    onFloodWait?: (waitSeconds: number, cooldownUntilMs: number) => void;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof FloodWaitError) {
      const waitSeconds = err.seconds;
      const waitMs = Math.max(1000, Math.ceil(waitSeconds) * 1000);
      const cooldownUntilMs = Date.now() + waitMs;
      options?.onFloodWait?.(waitSeconds, cooldownUntilMs);
      console.warn(
        `[telegram] Rate limited during ${label}. Waiting ${waitSeconds}s as requested by Telegram...`,
      );
      const sleepFn =
        options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      await sleepFn(waitMs);
      return await fn();
    }
    throw err;
  }
}
