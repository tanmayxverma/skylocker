import assert from "node:assert/strict";
import { BotPool, waitForBotCooldown } from "../botPool.js";
import { runWithBotPool } from "../telegram/clientPool.js";
import type { AppConfig } from "../config.js";
import type { TelegramClient } from "teleproto";

// No clients connect: the operation and all clients here are synthetic.
const config: AppConfig = {
  apiId: 1, apiHash: "synthetic", botToken: "synthetic", botTokens: ["synthetic"],
  mainChannelId: "-1001", backupChannelId: "-1002", sessionSecret: "synthetic", dbBackupKey: "synthetic",
  ownerEmail: null, resendApiKey: null, emailFrom: "test@example.invalid", port: 0, dataDir: ".", tmpDir: ".",
};
const fakeClient = {} as TelegramClient;
const one = () => new BotPool(["synthetic"]);

// An extension during a wait must extend the actual readiness deadline.
let time = 1000;
const clock = () => time;
let pool = one();
pool.markFloodWait("bot-1", 1, clock());
const { bot } = pool.acquire(clock());
const waits: number[] = [];
await waitForBotCooldown(bot, {
  now: clock,
  sleep: async (ms) => {
    waits.push(ms);
    if (waits.length === 1) pool.markFloodWait(bot.id, 2, clock() + 500);
    time += ms;
  },
});
assert.deepEqual(waits, [1000, 1500]);
assert.equal(time, 3500);
assert.equal(pool.status(time)[0]!.cooldownSec, 0);
pool.release(bot.id);

// Very long delays are split into safe Node timer intervals, never a short
// overflowed wait. Fake time avoids sleeping for days.
const longBot = { cooldownUntil: time + 2_147_483_647 + 5000 };
const longWaits: number[] = [];
await waitForBotCooldown(longBot, {
  now: clock,
  sleep: async ms => { longWaits.push(ms); time += ms; },
});
assert.deepEqual(longWaits, [2_147_483_647, 5000]);
assert.equal(time, longBot.cooldownUntil);

// The actual runner's pending timer is abortable; no client operation
// starts, and the wait remains recorded for subsequent requests.
pool = one();
pool.markFloodWait("bot-1", 60);
const waitingAbort = new AbortController();
let started = 0;
const waiting = runWithBotPool(config, "synthetic-abort", async () => { started++; }, {
  pool, signal: waitingAbort.signal, getClient: async () => { started++; return fakeClient; },
});
assert.equal(pool.status()[0]!.inFlight, 1);
waitingAbort.abort();
await assert.rejects(waiting, { name: "AbortError" });
assert.equal(started, 0);
assert.equal(pool.status()[0]!.inFlight, 0);
assert.ok(pool.status()[0]!.cooldownSec > 0);

// The callback cannot begin while a newly extended wait from client
// acquisition remains active. This actual runner test uses a one-second wait.
pool = one();
let calls = 0;
const result = await runWithBotPool(config, "synthetic-connect", async () => {
  calls++;
  assert.equal(pool.status()[0]!.cooldownSec, 0);
  return "ok";
}, {
  pool,
  getClient: async () => { pool.markFloodWait("bot-1", 1); return fakeClient; },
});
assert.equal(result, "ok");
assert.equal(calls, 1);
assert.equal(pool.status()[0]!.inFlight, 0);

// Cancellation and provider FLOOD_WAIT may arrive together. Retain the
// server-directed wait, release the lease, and never retry canceled work.
pool = one();
const callbackAbort = new AbortController();
calls = 0;
await assert.rejects(runWithBotPool(config, "synthetic-flood-abort", async () => {
  calls++;
  callbackAbort.abort();
  throw Object.assign(new Error("Synthetic FLOOD_WAIT"), { errorMessage: "FLOOD_WAIT", seconds: 30 });
}, { pool, signal: callbackAbort.signal, getClient: async () => fakeClient }), { name: "AbortError" });
assert.equal(calls, 1);
assert.equal(pool.status()[0]!.inFlight, 0);
assert.ok(pool.status()[0]!.cooldownSec > 0);

const preAborted = new AbortController();
preAborted.abort();
await assert.rejects(runWithBotPool(config, "synthetic-pre-abort", async () => { calls++; }, {
  pool, signal: preAborted.signal, getClient: async () => fakeClient,
}), { name: "AbortError" });
assert.equal(calls, 1);
assert.equal(pool.status()[0]!.inFlight, 0);
console.log("PASS: extended cooldown, bounded timer, abortable actual runner, recheck after client acquisition and retained provider-directed wait.");
