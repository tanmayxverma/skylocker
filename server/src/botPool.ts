import { setTimeout as delay } from "node:timers/promises";

export interface BotEntry {
  id: string;
  token: string;
  inFlight: number;
  cooldownUntil: number;
}

/**
 * Parses a comma-separated BOT_TOKENS pool with fallback to single BOT_TOKEN.
 * Never logs or exposes token values in errors.
 */
export function parseBotTokens(
  singleToken: string | undefined,
  poolTokens: string | undefined,
): string[] {
  const tokens: string[] = [];
  if (poolTokens && poolTokens.trim()) {
    for (const part of poolTokens.split(",")) {
      const clean = part.trim();
      if (clean && !tokens.includes(clean)) tokens.push(clean);
    }
  }
  if (singleToken && singleToken.trim() && !tokens.includes(singleToken.trim())) {
    tokens.unshift(singleToken.trim());
  }
  return tokens;
}

/**
 * Tracks a pool of Telegram bots for parallel chunk transfers and per-bot flood-wait cooldowns.
 * Always falls back cleanly to a single bot when only BOT_TOKEN is configured.
 */
export class BotPool {
  private readonly bots: BotEntry[];

  constructor(tokens: string[]) {
    if (tokens.length === 0) {
      throw new Error("BotPool requires at least one Telegram bot token.");
    }
    this.bots = tokens.map((token, idx) => ({
      id: `bot-${idx + 1}`,
      token,
      inFlight: 0,
      cooldownUntil: 0,
    }));
  }

  size(): number {
    return this.bots.length;
  }

  /**
   * Returns the least-busy healthy bot (not in flood-wait cooldown).
   * If all bots are cooling down, returns the one that unlocks soonest.
   */
  acquire(now = Date.now()): { bot: BotEntry; waitMs: number } {
    const healthy = this.bots.filter((b) => b.cooldownUntil <= now);
    if (healthy.length > 0) {
      healthy.sort((a, b) => a.inFlight - b.inFlight);
      const chosen = healthy[0]!;
      chosen.inFlight += 1;
      return { bot: chosen, waitMs: 0 };
    }
    const sorted = [...this.bots].sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    const soonest = sorted[0]!;
    soonest.inFlight += 1;
    return { bot: soonest, waitMs: Math.max(0, soonest.cooldownUntil - now) };
  }

  release(botId: string): void {
    const bot = this.bots.find((b) => b.id === botId);
    if (bot && bot.inFlight > 0) bot.inFlight -= 1;
  }

  markFloodWait(botId: string, waitSeconds: number, now = Date.now()): void {
    const bot = this.bots.find((b) => b.id === botId);
    if (!bot) return;
    // Preserve the minimum delay for nonpositive waits, use it for a
    // malformed value too, and avoid overflow for very long finite waits.
    const seconds = Number.isFinite(waitSeconds) ? Math.ceil(waitSeconds) : 1;
    const ms = Math.min(Number.MAX_SAFE_INTEGER - now, Math.max(1000, seconds * 1000));
    bot.cooldownUntil = Math.max(bot.cooldownUntil, now + ms);
  }

  status(now = Date.now()): Array<{ id: string; inFlight: number; cooldownSec: number }> {
    return this.bots.map((b) => ({
      id: b.id,
      inFlight: b.inFlight,
      cooldownSec: b.cooldownUntil > now ? Math.ceil((b.cooldownUntil - now) / 1000) : 0,
    }));
  }
}

/** Wait until this leased bot is ready, including cooldown extensions made
 * by other operations. Chunk long waits to respect Node's timer range. */
export async function waitForBotCooldown(
  bot: Pick<BotEntry, "cooldownUntil">,
  options: {
    signal?: AbortSignal;
    onWait?: (waitMs: number) => void;
    now?: () => number;
    sleep?: (waitMs: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  for (;;) {
    options.signal?.throwIfAborted();
    const waitMs = bot.cooldownUntil - now();
    if (waitMs <= 0) return;
    options.onWait?.(waitMs);
    await sleep(Math.min(waitMs, 2_147_483_647), options.signal);
  }
}
