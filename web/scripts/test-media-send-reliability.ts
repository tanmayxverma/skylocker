import assert from "node:assert/strict";
import { Api } from "teleproto";
import { FloodWaitError } from "teleproto/errors";
import { setActiveClient } from "../src/telegram/client.ts";
import { uploadSavedFile, TG_SINGLE_PART_MAX } from "../src/telegram/files.ts";

// Simulate only normal upload RPC responses with a local fake client.
const local = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => local.get(key) ?? null,
  setItem: (key: string, value: string) => local.set(key, value),
  removeItem: (key: string) => local.delete(key),
} });
const channel = new Api.Channel({ id: 100n as never, accessHash: 200n as never,
  title: "SkyLocker Drive", creator: true } as never);
type Send = Api.messages.SendMedia;
const requests: Send[] = [];
let respond: (request: Send, attempt: number) => Api.TypeUpdates;
let deletes = 0;
const mock = {
  async getDialogs() { return [{ entity: channel }]; },
  async invoke(request: Send | Api.upload.SaveFilePart | Api.upload.SaveBigFilePart) {
    if (request instanceof Api.upload.SaveFilePart || request instanceof Api.upload.SaveBigFilePart) return true;
    assert.ok(request instanceof Api.messages.SendMedia);
    requests.push(request);
    return respond(request, requests.length - 1);
  },
  async deleteMessages() { deletes++; },
};
setActiveClient(mock as never);
const uploadOptions = () => ({ signal: new AbortController().signal, onProgress() {} });
const file = new File(["hello"], "sample.txt", { type: "text/plain" });
const mapping = (request: Send, id: number) => new Api.UpdateMessageID({ id, randomId: request.randomId });
const updates = (...list: Api.TypeUpdate[]) => new Api.Updates({ updates: list, users: [], chats: [], date: 1, seq: 1 });
function scenario(fn: typeof respond) { requests.length = 0; respond = fn; }

// A normal flood wait retries one identical logical SendMedia, not a new send.
const countdown: number[] = [];
scenario((request, attempt) => {
  if (attempt === 0) throw new FloodWaitError({ request, capture: 1 });
  return updates(mapping(request, 20));
});
assert.deepEqual(await uploadSavedFile(file, { ...uploadOptions(), onFloodWait: n => countdown.push(n) }),
  { encrypted: false, messageId: 20 });
assert.equal(requests.length, 2);
assert.equal(requests[0], requests[1]);
assert.equal(String(requests[0]?.randomId), String(requests[1]?.randomId));
assert.deepEqual(countdown, [1, 0]);

// Telegram may send a short direct confirmation rather than the full update batch.
scenario(() => new Api.UpdateShortSentMessage({ id: 21, out: true, date: 1, pts: 1, ptsCount: 1 }));
assert.equal((await uploadSavedFile(file, uploadOptions())).messageId, 21);
scenario((request) => new Api.UpdateShort({ update: mapping(request, 22), date: 1 }));
assert.equal((await uploadSavedFile(file, uploadOptions())).messageId, 22);
scenario((request) => new Api.UpdatesCombined({
  updates: [mapping(request, 23)], users: [], chats: [], date: 1, seqStart: 1, seq: 1,
}));
assert.equal((await uploadSavedFile(file, uploadOptions())).messageId, 23);

// Cancellation during the wait must not start the retry.
const cancel = new AbortController();
scenario((request) => { throw new FloodWaitError({ request, capture: 1 }); });
await assert.rejects(uploadSavedFile(file, {
  signal: cancel.signal, onProgress() {}, onFloodWait() { cancel.abort(); },
}), /did not confirm the complete upload/i);
assert.equal(requests.length, 1);

// A connection can return a response without confirmation. Never report that as saved.
scenario(() => updates());
await assert.rejects(uploadSavedFile(file, uploadOptions()), /did not confirm the complete upload/i);
scenario(() => { throw new Error("Synthetic interrupted connection"); });
await assert.rejects(uploadSavedFile(file, uploadOptions()), /potentially saved media was retained/i);

// Exercise the real split-upload loop without allocating large real files.
class VirtualBlob extends Blob {
  private readonly virtualSize: number;
  constructor(size: number) { super([]); this.virtualSize = size; }
  get size() { return this.virtualSize; }
  slice(start = 0, end = this.size) { return new VirtualBlob(end - start); }
  async arrayBuffer() { return Uint8Array.of(1).buffer; }
}
class VirtualFile extends File {
  private readonly virtualSize: number;
  constructor(size: number) { super([], "sample-large.bin"); this.virtualSize = size; }
  get size() { return this.virtualSize; }
  slice(start = 0, end = this.size) { return new VirtualBlob(end - start); }
}
const split = new VirtualFile(TG_SINGLE_PART_MAX + 1);
scenario((request, attempt) => updates(mapping(request, 30 + attempt)));
assert.equal((await uploadSavedFile(split, uploadOptions())).messageId, 30);
assert.equal(requests.length, 2);
assert.notEqual(String(requests[0]?.randomId), String(requests[1]?.randomId));

scenario((request, attempt) => attempt === 0 ? updates(mapping(request, 40)) : updates());
await assert.rejects(uploadSavedFile(split, uploadOptions()), /potentially saved media was retained/i);
assert.equal(requests.length, 2);
assert.equal(deletes, 0, "an interrupted send must not discard the existing split pieces");

setActiveClient(null);
console.log("PASS: stable flood-wait retry, direct and mapped media confirmations, unconfirmed sends reported accurately, split parts retained on interrupted send.");
