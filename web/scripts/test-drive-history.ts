import assert from "node:assert/strict";
import { Api, TelegramClient } from "teleproto";
import { setActiveClient } from "../src/telegram/client.ts";
import { loadDriveSnapshot, saveManifestToTelegram } from "../src/telegram/files.ts";
import { createEmptyManifest, type FolderManifest } from "../src/telegram/folderManifest.ts";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});

const channel = new Api.Channel({
  id: 123n as never,
  accessHash: 456n as never,
  title: "SkyLocker Drive",
  creator: true,
} as never);
const peer = new Api.InputPeerChannel({ channelId: 123n as never, accessHash: 456n as never });
const savedPeer = new Api.InputPeerSelf();
const manifest: FolderManifest = {
  ...createEmptyManifest(),
  updatedAt: 10,
  revision: 1,
  folders: [{ id: "old", name: "Old folder", parentId: null, createdAt: 1 }],
  fileFolders: { "2": "old" },
};
function media(id: number, name: string, caption = "#skylocker") {
  return {
    id,
    date: id,
    message: caption,
    media: new Api.MessageMediaDocument({
      document: new Api.Document({
        size: 1024n as never,
        attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
      } as never),
    }),
  };
}
const channelHistory: ReturnType<typeof media>[] = Array.from({ length: 703 }, (_, index) =>
  media(703 - index, `photo-${703 - index}.jpg`),
);
// The old 500-message cap cuts through this multipart group (IDs 204 and 203).
channelHistory[703 - 204] = media(204, "video.mov.part002", "#skylocker\n#slgroup:g_test\n#slpart:2/2");
channelHistory[703 - 203] = media(203, "video.mov.part001", "#skylocker\n#slgroup:g_test\n#slpart:1/2");
// The manifest itself is older than both the 500-message listing cap and the 60-message save preflight.
channelHistory[channelHistory.length - 1] = {
  id: 1,
  date: 1,
  message: "#skylocker #slfolders\n" + JSON.stringify(manifest),
  media: undefined!,
};
const savedHistory = Array.from({ length: 605 }, (_, index) =>
  media(1605 - index, `legacy-${1605 - index}.jpg`),
);
savedHistory[0] = media(1605, "not-skylocker.jpg", "ordinary message");
const requestOffsets: number[] = [];
const edited: string[] = [];
let abortDuringHistory: AbortController | undefined;
const fake = {
  async getDialogs() { return [{ entity: channel }]; },
  async getInputEntity(entity: unknown) { return entity === "me" ? savedPeer : peer; },
  iterMessages(entity: unknown, opts: Record<string, unknown> = {}) {
    // Use the actual installed teleproto iterator and mock only Telegram network responses.
    // Short wait time keeps the offline regression fast without changing pagination.
    return TelegramClient.prototype.iterMessages.call(this as never, entity as never, { ...opts, waitTime: 0.001 });
  },
  async invoke(req: Api.messages.GetHistory) {
    assert.ok(req instanceof Api.messages.GetHistory, "only read-only history requests expected");
    assert.ok(req.limit <= 100, "teleproto paginates in <=100-message requests");
    requestOffsets.push(req.offsetId);
    if (req.offsetId !== 0 && abortDuringHistory) abortDuringHistory.abort();
    const history = req.peer instanceof Api.InputPeerChannel ? channelHistory : savedHistory;
    return {
      count: history.length,
      messages: history.filter((msg) => req.offsetId === 0 || msg.id < req.offsetId).slice(0, req.limit),
      users: [],
      chats: [],
    };
  },
  async editMessage(_peer: unknown, input: { text: string }) { edited.push(input.text); },
};
setActiveClient(fake as never);
const snap = await loadDriveSnapshot();
assert.equal(snap.files.length, 702 - 1 + 604, "all managed files in both storage locations are listed; multipart collapses");
assert.ok(snap.files.some((f) => f.name === "photo-2.jpg"), "older than 500 must be listed");
assert.ok(snap.files.some((f) => f.name === "legacy-1001.jpg"), "old legacy Saved Messages must be listed");
assert.equal(snap.manifest.revision, 1, "old manifest retained");
assert.equal(snap.manifest.fileFolders["2"], "old");
assert.ok(requestOffsets.some((id) => id > 0), "used multi-page history requests");
const video = snap.files.find((f) => f.name === "video.mov");
assert.ok(video, "split video grouped");
assert.deepEqual(video.parts?.map((part) => part.id), [203, 204], "both parts present in correct order");
assert.equal(video.size, 2048);
assert.equal(video.expectedParts, 2);

console.log("PASS: complete channel + legacy history, old manifest, multipart across the previous 500-message boundary");

// A stale folder edit must merge remote state even if the manifest is more than 60 messages old.
const stale = createEmptyManifest();
const result = await saveManifestToTelegram(stale, snap.manifestRef);
assert.ok(result.manifest.folders.some((f) => f.id === "old"), "remote folder is not overwritten");
assert.equal(result.manifest.fileFolders["2"], "old");
assert.equal(edited.length, 1);
console.log("PASS: old manifest not overwritten by stale folder edit");

// Cancellation must not return a misleading partial snapshot or rewrite metadata.
abortDuringHistory = new AbortController();
await assert.rejects(loadDriveSnapshot({ signal: abortDuringHistory.signal }), { name: "AbortError" });
assert.equal(edited.length, 1, "aborted scan must not save a manifest");
console.log("PASS: canceled history scan rejects rather than returning partial results");

setActiveClient(null);
