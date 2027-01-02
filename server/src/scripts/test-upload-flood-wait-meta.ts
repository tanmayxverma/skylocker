import assert from "node:assert/strict";
import { FloodWaitError } from "teleproto/errors";
import { Api } from "teleproto";
import { withFloodWaitOnce } from "../telegram/client.js";

// withFloodWaitOnce must notify caller of cooldownUntilMs on FloodWaitError.
let reportedSeconds = 0;
let reportedUntil = 0;
let calls = 0;
const req = new Api.messages.GetHistory({
  peer: new Api.InputPeerSelf(),
  offsetId: 0,
  offsetDate: 0,
  addOffset: 0,
  limit: 1,
  maxId: 0,
  minId: 0,
  hash: 0n as never,
});
const before = Date.now();
const result = await withFloodWaitOnce(
  "synthetic-send",
  async () => {
    calls++;
    if (calls === 1) throw new FloodWaitError({ request: req, capture: 1 });
    return "ok";
  },
  {
    sleep: async () => {},
    onFloodWait: (waitSeconds: number, cooldownUntilMs: number) => {
      reportedSeconds = waitSeconds;
      reportedUntil = cooldownUntilMs;
    },
  },
);
assert.equal(result, "ok");
assert.equal(calls, 2);
assert.equal(reportedSeconds, 1);
assert.ok(reportedUntil >= before + 1000, "cooldownUntilMs must reflect FloodWait duration");

console.log("PASS: withFloodWaitOnce reports cooldownUntilMs on Telegram FLOOD_WAIT.");
