import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { streamTelegramFile, type PartRef } from "../streamDownload.js";
import type { AppConfig } from "../config.js";

type Provider = NonNullable<Parameters<typeof streamTelegramFile>[0]["getClient"]>;
type TestClient = Awaited<ReturnType<Provider>>["client"];

const config: AppConfig = {
  apiId: 1, apiHash: "synthetic", botToken: "synthetic",
  mainChannelId: "-1001", backupChannelId: "-1002",
  sessionSecret: "synthetic", dbBackupKey: "synthetic",
  ownerEmail: null, resendApiKey: null, emailFrom: "SkyLocker <test@example.test>",
  port: 0, dataDir: "", tmpDir: "",
};

type Fixture = {
  size: number;
  parts: PartRef[];
  range: { start: number; end: number } | null;
  transport: (messageId: number, signal: AbortSignal) => AsyncGenerator<Buffer>;
  clientCalls: number;
  messageCalls: number;
  streamCalls: number[];
};
const fixtures = new Map<string, Fixture>();
let serial = 10;
function part(size: number): PartRef {
  return { main_message_id: serial++, backup_message_id: serial++, size };
}
function fixture(name: string, input: Omit<Fixture, "clientCalls" | "messageCalls" | "streamCalls">) {
  const value = { ...input, clientCalls: 0, messageCalls: 0, streamCalls: [] };
  fixtures.set(name, value);
  return value;
}

async function main() {
  const app = express();
  app.get("/:name", async (req, res) => {
    const f = fixtures.get(req.params.name as string);
    if (!f) { res.sendStatus(404); return; }
    const client = {
      async getMessages(_channel: string, { ids }: { ids: number[] }) {
        f.messageCalls++;
        return ids.map(id => ({ id, media: {} }));
      },
      iterDownload(msg: { id: number }, { signal }: { signal: AbortSignal }) {
        f.streamCalls.push(msg.id);
        return f.transport(msg.id, signal);
      },
    } as unknown as TestClient;
    await streamTelegramFile({
      req, res, config, fileName: "synthetic.bin", totalSize: f.size,
      parts: f.parts, parsedRange: f.range, inline: true,
      contentType: "application/octet-stream", cacheControl: "private, max-age=3600",
      getClient: async () => {
        f.clientCalls++;
        return { client, botId: "synthetic-" + req.params.name };
      },
    });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const completeParts = [part(3), part(4)];
    const complete = fixture("complete", {
      size: 7, parts: completeParts, range: null,
      async *transport(id) {
        if (id === completeParts[0]!.main_message_id) yield Buffer.from("abc");
        else { yield Buffer.from("de"); yield Buffer.from("fg"); }
      },
    });
    const whole = await fetch(url + "/complete");
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("Content-Length"), "7");
    assert.equal(await whole.text(), "abcdefg");
    assert.deepEqual(complete.streamCalls, completeParts.map(p => p.main_message_id));

    let extraPulls = 0;
    let iteratorClosed = false;
    const ranged = fixture("range", {
      size: 8, parts: [part(8)], range: { start: 2, end: 5 },
      async *transport() {
        try {
          // An aligned remote read may include bytes beyond the requested range.
          yield Buffer.from("abcdefgh");
          extraPulls++;
          yield Buffer.from("unneeded");
        } finally { iteratorClosed = true; }
      },
    });
    const range = await fetch(url + "/range");
    assert.equal(range.status, 206);
    assert.equal(range.headers.get("Content-Range"), "bytes 2-5/8");
    assert.equal(range.headers.get("Content-Length"), "4");
    assert.equal(await range.text(), "cdef");
    assert.equal(extraPulls, 0);
    assert.equal(iteratorClosed, true);
    assert.equal(ranged.streamCalls.length, 1);

    const empty = fixture("empty", {
      size: 8, parts: [part(8)], range: { start: 2, end: 5 },
      async *transport() { yield Buffer.from("ab"); },
    });
    const beforeBytes = await fetch(url + "/empty");
    assert.equal(beforeBytes.status, 502);
    assert.equal(beforeBytes.headers.get("Content-Range"), null);
    assert.equal(beforeBytes.headers.get("Content-Disposition"), null);
    assert.match(beforeBytes.headers.get("Content-Type") ?? "", /application\/json/);
    assert.equal(beforeBytes.headers.get("Cache-Control"), "no-store");
    const payload = await beforeBytes.text();
    assert.equal(Number(beforeBytes.headers.get("Content-Length")), Buffer.byteLength(payload));
    assert.match(JSON.parse(payload).error, /complete file/);
    assert.equal(empty.streamCalls.length, 1);

    // Wait until an ordinary HTTP client has seen the first bytes, then let
    // the synthetic upstream end early. The client observes an incomplete
    // response; there is no retry or additional file data on that response.
    let release!: () => void;
    const receivedFirstBytes = new Promise<void>(resolve => { release = resolve; });
    const short = fixture("short", {
      size: 7, parts: [part(7)], range: null,
      async *transport() {
        yield Buffer.from("abc");
        await receivedFirstBytes;
      },
    });
    const partial = await new Promise<{ complete: boolean; bytes: string; status?: number }>((resolve, reject) => {
      const request = http.get(url + "/short", response => {
        const data: Buffer[] = [];
        response.on("data", chunk => {
          data.push(Buffer.from(chunk));
          release();
        });
        response.on("error", () => {}); // expected for an interrupted response
        response.on("close", () => {
          resolve({
            complete: response.complete,
            bytes: Buffer.concat(data).toString(),
            status: response.statusCode,
          });
        });
      });
      request.on("error", reject);
      request.setTimeout(5000, () => {
        release();
        request.destroy(new Error("Partial response did not close promptly"));
      });
    });
    assert.deepEqual(partial, { complete: false, bytes: "abc", status: 200 });
    assert.equal(short.clientCalls, 1);
    assert.equal(short.messageCalls, 1);
    assert.equal(short.streamCalls.length, 1);
    console.log("PASS: complete multipart/range bytes, aligned trailing data trimmed, empty stream JSON error, partial stream interrupted without replay.");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
