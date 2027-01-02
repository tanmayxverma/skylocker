import fs from "node:fs";
import path from "node:path";
import { TelegramClient, Logger } from "teleproto";
import { StoreSession } from "teleproto/sessions";
import { LogLevel } from "teleproto/extensions/Logger";
import { FloodWaitError } from "teleproto/errors";
import { BotPool, parseBotTokens, waitForBotCooldown } from "../botPool.js";
import type { AppConfig } from "../config.js";

/**
 * Warm multi-bot MTProto client pool (inspired by Teldrive's download-client-pool).
 * - Keeps ONE authenticated, warm TelegramClient per configured bot token.
 * - Routes each operation to the least-busy healthy bot.
 * - On FloodWaitError, pauses ONLY that bot for the exact wait duration and fails over
 *   automatically to another healthy bot in the pool.
 * - Falls back seamlessly to the single BOT_TOKEN when BOT_TOKENS is unset.
 */
let poolInstance: BotPool | null = null;
let poolSignature = "";
const warmClients = new Map<string, Promise<TelegramClient>>();

function getTokens(config: AppConfig): string[] {
  if (config.botTokens && config.botTokens.length > 0) return config.botTokens;
  return parseBotTokens(config.botToken, process.env.BOT_TOKENS);
}

function getOrCreatePool(config: AppConfig): BotPool {
  const tokens = getTokens(config);
  const sig = tokens.join("\0");
  if (!poolInstance || poolSignature !== sig) {
    poolInstance = new BotPool(tokens);
    poolSignature = sig;
  }
  return poolInstance;
}

async function createPooledClient(
  config: AppConfig,
  botId: string,
  botToken: string,
): Promise<TelegramClient> {
  // Keep bot-1 session in the legacy bot-session folder so existing EC2 deploys reuse it.
  const folderName = botId === "bot-1" ? "bot-session" : `bot-session-${botId}`;
  const sessionDir = path.join(config.dataDir, folderName);
  fs.mkdirSync(sessionDir, { recursive: true });

  const session = new StoreSession(sessionDir);
  const logger = new Logger(LogLevel.NONE);

  const client = new TelegramClient(session, config.apiId, config.apiHash, {
    connectionRetries: 5,
    floodSleepThreshold: 0,
    baseLogger: logger,
  });

  await client.start({ botAuthToken: botToken });
  return client;
}

export function getWarmClientForBot(
  config: AppConfig,
  botId: string,
  botToken: string,
): Promise<TelegramClient> {
  const existing = warmClients.get(botId);
  if (existing) return existing;

  const created = createPooledClient(config, botId, botToken).catch((err) => {
    warmClients.delete(botId);
    throw err;
  });
  warmClients.set(botId, created);
  return created;
}

/**
 * Runs an operation using the least-busy healthy bot from the pool.
 * If Telegram replies FloodWaitError on that bot, pauses ONLY that bot and
 * retries immediately on another healthy peer (up to pool size attempts).
 */
export async function runWithBotPool<T>(
  config: AppConfig,
  label: string,
  fn: (client: TelegramClient, botId: string) => Promise<T>,
  options?: {
    pool?: BotPool;
    getClient?: (botId: string, botToken: string) => Promise<TelegramClient>;
    signal?: AbortSignal;
    onWait?: (waitMs: number, cooldownUntilMs: number) => void;
  },
): Promise<T> {
  options?.signal?.throwIfAborted();
  const pool = options?.pool ?? getOrCreatePool(config);
  const getClient =
    options?.getClient ??
    ((botId: string, botToken: string) => getWarmClientForBot(config, botId, botToken));

  const maxAttempts = Math.max(1, pool.size());
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    options?.signal?.throwIfAborted();
    const { bot } = pool.acquire();
    const waitForReady = () => waitForBotCooldown(bot, {
      signal: options?.signal,
      onWait: (waitMs) => {
        options?.onWait?.(waitMs, bot.cooldownUntil);
        console.warn(
          `[bot-pool] Bot cooling down during ${label}. Waiting ${Math.ceil(waitMs / 1000)}s…`,
        );
      },
    });
    try {
      while (bot.cooldownUntil > Date.now()) await waitForReady();
      options?.signal?.throwIfAborted();
      const client = await getClient(bot.id, bot.token);
      // A cooldown may have extended during the wait or while obtaining the
      // client. Recheck live state immediately before starting the operation.
      while (bot.cooldownUntil > Date.now()) await waitForReady();
      options?.signal?.throwIfAborted();
      return await fn(client, bot.id);
    } catch (err) {
      lastError = err;
      const floodSeconds =
        err instanceof FloodWaitError
          ? err.seconds
          : typeof (err as { seconds?: unknown })?.seconds === "number" &&
              /FLOOD_WAIT/i.test(String((err as { errorMessage?: unknown })?.errorMessage ?? ""))
            ? Number((err as { seconds: number }).seconds)
            : null;

      if (floodSeconds !== null) {
        // An aborted request can still receive a real provider wait. Record
        // it before honoring cancellation, without retrying the canceled work.
        pool.markFloodWait(bot.id, floodSeconds);
        options?.signal?.throwIfAborted();
        console.warn(
          `[bot-pool] ${bot.id} hit flood-wait (${floodSeconds}s) during ${label}; failing over to next healthy bot.`,
        );
        continue;
      }
      options?.signal?.throwIfAborted();
      throw err;
    } finally {
      pool.release(bot.id);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`All pooled bots failed during ${label}.`);
}

export interface SafeBotStatus {
  id: string;
  inFlight: number;
  cooldownSec: number;
  warm: boolean;
}

export interface BotTestResult {
  id: string;
  ok: boolean;
  username?: string;
  latencyMs: number;
  error?: string;
}

/**
 * Returns non-secret bot health status for the Admin panel (NEVER includes tokens).
 */
export function getBotPoolStatus(config: AppConfig): SafeBotStatus[] {
  const pool = getOrCreatePool(config);
  return pool.status().map((s) => ({
    ...s,
    warm: warmClients.has(s.id),
  }));
}

/**
 * Tests every configured bot token with Telegram's getMe() call and returns
 * health + latency per bot. Never returns or logs bot tokens.
 */
export async function testAllBots(config: AppConfig): Promise<BotTestResult[]> {
  const pool = getOrCreatePool(config);
  const tokens = getTokens(config);
  const results: BotTestResult[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const botId = `bot-${i + 1}`;
    const token = tokens[i]!;
    const started = Date.now();
    try {
      const client = await getWarmClientForBot(config, botId, token);
      const me = (await client.getMe()) as { username?: string } | undefined;
      results.push({
        id: botId,
        ok: true,
        username: typeof me?.username === "string" ? me.username : undefined,
        latencyMs: Date.now() - started,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      // Strip any accidental token substring before sending to UI.
      const safeMsg = rawMsg.split(token).join("[redacted]").slice(0, 140);
      results.push({
        id: botId,
        ok: false,
        latencyMs: Date.now() - started,
        error: safeMsg || "Failed to connect",
      });
    }
  }

  // Keep pool instance initialized cleanly.
  void pool;
  return results;
}
