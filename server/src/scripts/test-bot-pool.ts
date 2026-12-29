import assert from "node:assert/strict";
import { BotPool, parseBotTokens } from "../botPool.js";

const parsed1 = parseBotTokens("tokA", undefined);
assert.deepEqual(parsed1, ["tokA"]);

const parsed2 = parseBotTokens("tokA", "tokB, tokA, tokC ");
assert.deepEqual(parsed2, ["tokB", "tokA", "tokC"]);

const pool = new BotPool(["tokA", "tokB", "tokC"]);
assert.equal(pool.size(), 3);

// Picks least-busy healthy bots in parallel
const a1 = pool.acquire(1000);
const a2 = pool.acquire(1000);
const a3 = pool.acquire(1000);
assert.equal(a1.waitMs, 0);
assert.equal(a2.waitMs, 0);
assert.equal(a3.waitMs, 0);
assert.equal(new Set([a1.bot.id, a2.bot.id, a3.bot.id]).size, 3);

// Flood-wait pauses only bot-1; new acquire shifts to bot-2 or bot-3
pool.release(a1.bot.id);
pool.release(a2.bot.id);
pool.release(a3.bot.id);
pool.markFloodWait("bot-1", 30, 1000);
const b1 = pool.acquire(2000);
assert.notEqual(b1.bot.id, "bot-1");
assert.equal(b1.waitMs, 0);

// When all bots are cooling down, picks the one unlocking soonest
pool.markFloodWait("bot-2", 10, 2000);
pool.markFloodWait("bot-3", 50, 2000);
const c1 = pool.acquire(2000);
assert.equal(c1.bot.id, "bot-2");
assert.equal(c1.waitMs, 10_000);

console.log("PASS: BotPool (single fallback, dedupe, least-busy parallel pick, per-bot flood cooldown).");
