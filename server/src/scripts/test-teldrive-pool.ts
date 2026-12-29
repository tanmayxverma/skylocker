import assert from "node:assert/strict";
import { BotPool } from "../botPool.js";
import { runWithBotPool } from "../telegram/clientPool.js";
import { prefetchOrderedChunks } from "../streamPrefetch.js";
import type { AppConfig } from "../config.js";

async function main() {
  const config: AppConfig = {
    apiId: 1,
    apiHash: "x",
    botToken: "tok1",
    botTokens: ["tok1", "tok2", "tok3"],
    mainChannelId: "-1001",
    backupChannelId: "-1002",
    sessionSecret: "s",
    dbBackupKey: "b",
    ownerEmail: null,
    resendApiKey: null,
    emailFrom: "SkyLocker <onboarding@resend.dev>",
    port: 0,
    dataDir: ".",
    tmpDir: ".",
  };

  // 1) Flood-wait failover: bot-1 throws FLOOD_WAIT, automatically retries on bot-2/bot-3
  const pool = new BotPool(["tok1", "tok2", "tok3"]);
  const usedBots: string[] = [];
  const fakeClients = new Map<string, any>([
    ["bot-1", { id: "bot-1" }],
    ["bot-2", { id: "bot-2" }],
    ["bot-3", { id: "bot-3" }],
  ]);

  const result = await runWithBotPool(
    config,
    "test-failover",
    async (_client, botId) => {
      usedBots.push(botId);
      if (botId === "bot-1") {
        const err = new Error("FLOOD_WAIT_20") as Error & {
          errorMessage: string;
          seconds: number;
        };
        err.errorMessage = "FLOOD_WAIT";
        err.seconds = 20;
        throw err;
      }
      return `ok-via-${botId}`;
    },
    {
      pool,
      getClient: async (botId) => fakeClients.get(botId),
    },
  );

  assert.equal(usedBots[0], "bot-1");
  assert.ok(usedBots[1] && usedBots[1] !== "bot-1");
  assert.equal(result, `ok-via-${usedBots[1]}`);

  const statuses = pool.status();
  const bot1Status = statuses.find((s) => s.id === "bot-1")!;
  assert.ok(bot1Status.cooldownSec > 0, "bot-1 should be on flood cooldown");
  assert.ok(!JSON.stringify(statuses).includes("tok1"), "status must NEVER leak tokens");

  // 2) Parallel chunk prefetch keeps strict order and respects concurrency cap
  let currentInFlight = 0;
  let maxInFlight = 0;
  const output: number[] = [];

  for await (const item of prefetchOrderedChunks(
    [0, 1, 2, 3, 4, 5],
    async (idx) => {
      currentInFlight++;
      maxInFlight = Math.max(maxInFlight, currentInFlight);
      // Shorter delay on later chunks to prove output order is STILL strictly sequential.
      await new Promise((r) => setTimeout(r, (6 - idx) * 8));
      currentInFlight--;
      return idx * 10;
    },
    3,
  )) {
    output.push(item.value);
  }

  assert.deepEqual(output, [0, 10, 20, 30, 40, 50]);
  assert.ok(maxInFlight > 1, "should actually prefetch in parallel");
  assert.ok(maxInFlight <= 3, `maxInFlight=${maxInFlight} should stay <= 3`);

  console.log(
    "PASS: Teldrive-inspired BotPool failover (bot-1 FLOOD_WAIT -> peer bot, tokens redacted) + bounded parallel chunk prefetch (strict order).",
  );
}

void main();
