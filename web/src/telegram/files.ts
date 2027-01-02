import { Buffer as TgBuffer } from "buffer";
import { Api, helpers } from "teleproto";
import { getActiveClient, withFloodWaitCountdown } from "./client.ts";
import {
  E2EE_TAG,
  decryptBytesInBrowser,
  decryptFolderName,
  encryptFileInBrowser,
  encryptFolderName,
} from "./e2ee.ts";
import {
  FOLDER_MANIFEST_VERSION,
  createEmptyManifest,
  isFolderNameTaken,
  mergeManifestChanges,
  parseManifest,
  validateFolderName,
  validateFolderPlacement,
  type FolderEntry,
  type FolderManifest,
} from "./folderManifest.ts";

export type { FolderEntry, FolderManifest } from "./folderManifest.ts";

export const SKYLOCKER_TAG = "#skylocker";
export const FOLDER_MANIFEST_TAG = "#slfolders";
export const DRIVE_CHANNEL_TITLE = "SkyLocker Drive";
const DRIVE_CHANNEL_ABOUT = "Private storage managed by SkyLocker. Do not delete.";
const DRIVE_CHANNEL_ID_KEY = "skylocker_tg_drive_channel_id";
const FOLDER_PREFIX = "#slfolder:";
const NAME_PREFIX = "#slname:";
const GROUP_PREFIX = "#slgroup:";
const PART_PREFIX = "#slpart:";

/** Safe max single Telegram document size (1,900 MiB — comfortably below the 2,000 MiB limit). */
export const TG_SINGLE_PART_MAX = 1900 * 1024 * 1024;
/** Max total size supported via automatic browser-side multi-part splitting (8 GB). */
export const TG_MAX_MULTIPART_SIZE = 8 * 1024 * 1024 * 1024;

const LOCAL_META_KEY = "skylocker_tg_meta";
const LEGACY_FOLDERS_KEY = "skylocker_tg_folders";
const MIGRATED_MARKER_KEY = "skylocker_tg_folders_migrated";
const MANIFEST_CACHE_KEY = "skylocker_tg_manifest_cache";

const BIG_FILE_THRESHOLD = 10 * 1024 * 1024; // 10 MiB
const UPLOAD_PART_SIZE = 512 * 1024; // 512 KiB (valid MTProto part size)
const TEXT_MANIFEST_MAX_CHARS = 3400; // Safely below Telegram's 4096-char text limit

interface LocalFileMeta {
  folder?: string | null;
  name?: string | null;
}

export interface ManifestRef {
  msgId: number | null;
  isDoc: boolean;
  source?: "saved" | "channel";
  channelId?: string | null;
}

export interface FolderView {
  id: string;
  name: string;
  parentId: string | null;
  fileCount: number;
  subfolderCount: number;
  createdAt: number;
  encrypted: boolean;
  locked: boolean;
  pinned: boolean;
  encVerify?: string | null;
}

export interface DriveSnapshot {
  files: SavedFileItem[];
  manifest: FolderManifest;
  manifestRef: ManifestRef;
  manifestCorrupt: boolean;
  migratedFromLegacy: boolean;
}

export interface SavedFilePart {
  id: number;
  index: number;
  total: number;
  size: number;
  message: Api.Message;
}

export interface SavedFileItem {
  id: number;
  name: string;
  size: number;
  date: number;
  caption: string;
  /** Legacy caption folder name (used only for one-time migration / broken-manifest fallback). */
  legacyFolder: string | null;
  encrypted: boolean;
  message: Api.Message;
  /** Where this file lives: new private SkyLocker Drive channel, legacy Saved Messages, or read-only external channel (e.g. Teldrive). */
  source?: "saved" | "channel" | "external";
  channelId?: string | null;
  /** True for read-only external channels (preview & download only; never upload/rename/delete). */
  readOnly?: boolean;
  externalChannelTitle?: string | null;
  externalAccessHash?: string | null;
  /** Present when a file was split into multiple Telegram messages (> 1,900 MiB). */
  parts?: SavedFilePart[];
  groupId?: string | null;
  expectedParts?: number;
}

function parseManifestJson(raw: string): FolderManifest | null {
  return parseManifest(raw)?.manifest ?? null;
}

function generateFolderId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `f_${hex}`;
}

function loadLocalMetaMap(): Record<string, LocalFileMeta> {
  try {
    const raw = localStorage.getItem(LOCAL_META_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, LocalFileMeta>) : {};
  } catch {
    return {};
  }
}

function saveLocalMeta(msgId: number, patch: LocalFileMeta): void {
  try {
    const map = loadLocalMetaMap();
    map[String(msgId)] = { ...(map[String(msgId)] ?? {}), ...patch };
    localStorage.setItem(LOCAL_META_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function loadLegacyLocalFolders(): string[] {
  try {
    const raw = localStorage.getItem(LEGACY_FOLDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  } catch {
    return [];
  }
}

function isAlreadyMigrated(): boolean {
  try {
    return localStorage.getItem(MIGRATED_MARKER_KEY) === "1";
  } catch {
    return false;
  }
}

function markLegacyMigratedAndClearFolders(): void {
  try {
    localStorage.setItem(MIGRATED_MARKER_KEY, "1");
    localStorage.removeItem(LEGACY_FOLDERS_KEY);
    // Keep any legacy file rename overrides, strip obsolete folder keys so stale
    // local folders never resurrect across devices.
    const metaMap = loadLocalMetaMap();
    let changed = false;
    for (const key of Object.keys(metaMap)) {
      if ("folder" in metaMap[key]) {
        delete metaMap[key].folder;
        if (Object.keys(metaMap[key]).length === 0) {
          delete metaMap[key];
        }
        changed = true;
      }
    }
    if (changed) {
      if (Object.keys(metaMap).length === 0) localStorage.removeItem(LOCAL_META_KEY);
      else localStorage.setItem(LOCAL_META_KEY, JSON.stringify(metaMap));
    }
  } catch {
    // ignore storage errors
  }
}

export function loadCachedManifest(): FolderManifest | null {
  try {
    const raw = localStorage.getItem(MANIFEST_CACHE_KEY);
    if (!raw) return null;
    return parseManifestJson(raw);
  } catch {
    return null;
  }
}

function saveCachedManifest(manifest: FolderManifest): void {
  try {
    // Stores the raw manifest verbatim so encName stays encrypted in localStorage too.
    localStorage.setItem(MANIFEST_CACHE_KEY, JSON.stringify(manifest));
  } catch {
    // ignore storage errors
  }
}

export function clearCachedManifest(): void {
  try {
    localStorage.removeItem(MANIFEST_CACHE_KEY);
  } catch {
    // ignore storage errors
  }
}

interface ResolvedDriveChannel {
  channelId: string;
  inputPeer: Api.InputPeerChannel;
}

const channelCacheByClient = new WeakMap<object, ResolvedDriveChannel>();

export function clearDriveChannelCache(): void {
  try {
    localStorage.removeItem(DRIVE_CHANNEL_ID_KEY);
  } catch {
    // ignore storage errors
  }
}

function getSavedChannelId(): string | null {
  try {
    const raw = localStorage.getItem(DRIVE_CHANNEL_ID_KEY);
    return raw && /^\d+$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function saveChannelId(id: string): void {
  try {
    localStorage.setItem(DRIVE_CHANNEL_ID_KEY, id);
  } catch {
    // ignore storage errors
  }
}

/** Verifies the user is in this channel and allowed to store files there (never another person's channel). */
export function canStoreInChannel(chat: unknown): chat is Api.Channel {
  return (
    chat instanceof Api.Channel &&
    !chat.left &&
    Boolean(chat.creator || chat.adminRights?.postMessages)
  );
}

async function resolveDriveChannel(
  client: NonNullable<ReturnType<typeof getActiveClient>>,
  opts: {
    createIfMissing: boolean;
    onFloodWait?: (secondsLeft: number) => void;
    signal?: AbortSignal;
  },
): Promise<ResolvedDriveChannel | null> {
  const cachedMem = channelCacheByClient.get(client);
  if (cachedMem) return cachedMem;

  const savedId = getSavedChannelId();

  const found = await withFloodWaitCountdown(opts.onFloodWait, opts.signal, async () => {
    const dialogs = await client.getDialogs({});
    const usable = dialogs.map((d) => d.entity).filter(canStoreInChannel);
    return (
      (savedId ? usable.find((c) => c.id.toString() === savedId) : undefined) ??
      usable.find((c) => c.creator && c.title === DRIVE_CHANNEL_TITLE) ??
      null
    );
  });

  if (found && found.accessHash) {
    const resolved: ResolvedDriveChannel = {
      channelId: found.id.toString(),
      inputPeer: new Api.InputPeerChannel({
        channelId: found.id,
        accessHash: found.accessHash,
      }),
    };
    saveChannelId(resolved.channelId);
    channelCacheByClient.set(client, resolved);
    return resolved;
  }

  if (!opts.createIfMissing) return null;

  const created = await withFloodWaitCountdown(opts.onFloodWait, opts.signal, async () => {
    const result = (await client.invoke(
      new Api.channels.CreateChannel({
        title: DRIVE_CHANNEL_TITLE,
        about: DRIVE_CHANNEL_ABOUT,
        megagroup: false,
      }),
    )) as { chats?: Api.TypeChat[] };
    const ch = result.chats?.[0];
    if (!(ch instanceof Api.Channel) || !ch.accessHash) {
      throw new Error("Telegram did not return the new SkyLocker Drive channel.");
    }
    return ch;
  });

  const resolved: ResolvedDriveChannel = {
    channelId: created.id.toString(),
    inputPeer: new Api.InputPeerChannel({
      channelId: created.id,
      accessHash: created.accessHash!,
    }),
  };
  saveChannelId(resolved.channelId);
  channelCacheByClient.set(client, resolved);
  return resolved;
}

async function getPeerForSource(
  client: NonNullable<ReturnType<typeof getActiveClient>>,
  source: "saved" | "channel" | "external" | undefined,
  onFloodWait?: (secondsLeft: number) => void,
  signal?: AbortSignal,
  externalRef?: { channelId?: string | null; accessHash?: string | null },
): Promise<"me" | Api.InputPeerChannel> {
  if (source === "external") {
    if (!externalRef?.channelId || !externalRef?.accessHash) {
      throw new Error("External channel reference is missing.");
    }
    const { buildExternalInputPeer } = await import("./externalChannels.ts");
    return buildExternalInputPeer(externalRef.channelId, externalRef.accessHash);
  }
  if (source !== "channel") return "me";
  const ch = await resolveDriveChannel(client, {
    createIfMissing: false,
    onFloodWait,
    signal,
  });
  if (!ch) throw new Error("SkyLocker Drive channel could not be found in your Telegram account.");
  return ch.inputPeer;
}

function encodeMeta(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeMeta(encoded: string): string | null {
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function parseCaptionMeta(caption: string): {
  folder: string | null;
  customName: string | null;
  groupId: string | null;
  partIndex: number | null;
  partTotal: number | null;
} {
  let folder: string | null = null;
  let customName: string | null = null;
  let groupId: string | null = null;
  let partIndex: number | null = null;
  let partTotal: number | null = null;
  for (const line of caption.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith(FOLDER_PREFIX)) {
      const decoded = decodeMeta(t.slice(FOLDER_PREFIX.length));
      if (decoded && decoded.trim()) folder = decoded.trim();
    } else if (t.startsWith(NAME_PREFIX)) {
      const decoded = decodeMeta(t.slice(NAME_PREFIX.length));
      if (decoded && decoded.trim()) customName = decoded.trim();
    } else if (t.startsWith(GROUP_PREFIX)) {
      const val = t.slice(GROUP_PREFIX.length).trim();
      if (/^[a-zA-Z0-9_-]{4,32}$/.test(val)) groupId = val;
    } else if (t.startsWith(PART_PREFIX)) {
      const match = /^(\d+)\/(\d+)$/.exec(t.slice(PART_PREFIX.length).trim());
      if (match) {
        const idx = Number(match[1]);
        const tot = Number(match[2]);
        if (tot >= 2 && idx >= 1 && idx <= tot) {
          partIndex = idx - 1; // 0-based internally
          partTotal = tot;
        }
      }
    }
  }
  return { folder, customName, groupId, partIndex, partTotal };
}

function generateGroupId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `g_${hex}`;
}

/**
 * Collapses Telegram messages sharing a #slgroup:<id> caption tag into a single
 * logical SavedFileItem with ordered parts, leaving single-file messages untouched.
 */
export function groupMultipartItems(rawItems: SavedFileItem[]): SavedFileItem[] {
  const result: SavedFileItem[] = [];
  const groups = new Map<string, SavedFileItem[]>();

  for (const item of rawItems) {
    const meta = parseCaptionMeta(item.caption);
    if (!meta.groupId || meta.partIndex === null || meta.partTotal === null) {
      result.push(item);
      continue;
    }
    const list = groups.get(meta.groupId) ?? [];
    list.push(item);
    groups.set(meta.groupId, list);
  }

  for (const [groupId, members] of groups) {
    const enriched = members
      .map((m) => {
        const meta = parseCaptionMeta(m.caption);
        return {
          item: m,
          index: meta.partIndex ?? 0,
          total: meta.partTotal ?? members.length,
          customName: meta.customName,
        };
      })
      .sort((a, b) => a.index - b.index || a.item.id - b.item.id);

    const first = enriched[0]!;
    const strippedName = first.item.name.replace(/\.part\d{3,}$/i, "");
    const totalSize = enriched.reduce((s, e) => s + e.item.size, 0);
    const latestDate = enriched.reduce((d, e) => Math.max(d, e.item.date), 0);

    result.push({
      ...first.item,
      name: first.customName ?? (strippedName || first.item.name),
      size: totalSize,
      date: latestDate,
      groupId,
      expectedParts: first.total,
      parts: enriched.map((e) => ({
        id: e.item.id,
        index: e.index,
        total: e.total,
        size: e.item.size,
        message: e.item.message,
      })),
    });
  }

  return result.sort((a, b) => b.date - a.date);
}

const MANAGED_NOTE = "Managed by SkyLocker — please don't delete or edit this message.";

/**
 * Bold + Blockquote highlight on the opening MANAGED_NOTE warning line.
 * Telegram stores formatting separately in entities so plain-text tag parsing is unaffected.
 */
function managedNoteEntities(): Api.TypeMessageEntity[] {
  return [
    new Api.MessageEntityBlockquote({
      offset: 0,
      length: MANAGED_NOTE.length,
    }),
    new Api.MessageEntityBold({
      offset: 0,
      length: MANAGED_NOTE.length,
    }),
  ];
}

function buildCaption(opts: {
  encrypted: boolean;
  customName?: string | null;
  groupId?: string | null;
  partIndex?: number | null; // 0-based
  partTotal?: number | null;
}): string {
  const lines = [
    MANAGED_NOTE,
    opts.encrypted ? `${SKYLOCKER_TAG} ${E2EE_TAG}` : SKYLOCKER_TAG,
  ];
  if (opts.groupId && opts.partTotal && opts.partTotal >= 2 && typeof opts.partIndex === "number") {
    lines.push(`${GROUP_PREFIX}${opts.groupId}`);
    lines.push(`${PART_PREFIX}${opts.partIndex + 1}/${opts.partTotal}`);
  }
  if (opts.customName && opts.customName.trim()) {
    lines.push(`${NAME_PREFIX}${encodeMeta(opts.customName.trim())}`);
  }
  return lines.join("\n");
}

function buildManifestText(manifest: FolderManifest): string {
  return `${MANAGED_NOTE}\n${SKYLOCKER_TAG} ${FOLDER_MANIFEST_TAG}\n${JSON.stringify(manifest)}`;
}

function extractJsonFromManifestText(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  return text.slice(start).trim();
}

function getDocumentFileName(doc: Api.Document, fallbackId: number): string {
  for (const attr of doc.attributes) {
    if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
      return attr.fileName;
    }
  }
  return `file-${fallbackId}`;
}

/**
 * teleproto's fieldCodec.ts checks Buffer.isBuffer(value) and Writer.bytes()
 * calls value.copy(target, offset). Use teleproto's own bundled `buffer`
 * package so uploads work for EVERY file type and size in every browser.
 */
function toTlBytes(arrayBuf: ArrayBuffer): TgBuffer {
  return TgBuffer.from(arrayBuf);
}

/**
 * Writes the folder manifest to Telegram Saved Messages (source of truth).
 * Uses a text message when small (instant editMessage), and transparently upgrades
 * to a JSON document if the manifest grows past Telegram's text length limit.
 * Never deletes an existing manifest until the replacement write succeeds.
 */
async function fetchLatestManifestFromPeer(
  client: NonNullable<ReturnType<typeof getActiveClient>>,
  peer: "me" | Api.InputPeerChannel,
): Promise<{ manifest: FolderManifest; msgId: number } | null> {
  let best: { manifest: FolderManifest; msgId: number } | null = null;
  try {
    // A manifest can have been edited in place and be older than the latest 60
    // messages. Scan the whole history before deciding whether a save is stale.
    // teleproto paginates and rate-paces an undefined limit.
    for await (const msg of client.iterMessages(peer, { limit: undefined })) {
      const text = msg.message || "";
      if (!text.includes(SKYLOCKER_TAG) || !text.includes(FOLDER_MANIFEST_TAG)) continue;
      let rawJson: string | null = null;
      const isDoc =
        msg.media instanceof Api.MessageMediaDocument && msg.media.document instanceof Api.Document;
      if (isDoc) {
        try {
          const chunks: Uint8Array[] = [];
          for await (const chunk of client.iterDownload(msg, {})) {
            chunks.push(new Uint8Array(chunk).slice());
          }
          const total = chunks.reduce((s, c) => s + c.byteLength, 0);
          const joined = new Uint8Array(total);
          let pos = 0;
          for (const c of chunks) {
            joined.set(c, pos);
            pos += c.byteLength;
          }
          rawJson = new TextDecoder().decode(joined);
        } catch {
          rawJson = null;
        }
      } else {
        rawJson = extractJsonFromManifestText(text);
      }
      const parsed = rawJson ? parseManifest(rawJson)?.manifest ?? null : null;
      if (!parsed) continue;
      if (
        !best ||
        parsed.updatedAt > best.manifest.updatedAt ||
        (parsed.updatedAt === best.manifest.updatedAt && parsed.revision > best.manifest.revision) ||
        (parsed.updatedAt === best.manifest.updatedAt &&
          parsed.revision === best.manifest.revision &&
          msg.id > best.msgId)
      ) {
        best = { manifest: parsed, msgId: msg.id };
      }
    }
  } catch {
    throw new Error(
      "Could not check the latest folder list before saving. Please check your connection and try again.",
    );
  }
  return best;
}

export async function saveManifestToTelegram(
  manifest: FolderManifest,
  currentRef: ManifestRef,
  onFloodWait?: (secondsLeft: number) => void,
): Promise<{ manifest: FolderManifest; ref: ManifestRef }> {
  const client = getActiveClient();
  if (!client) throw new Error("Not signed in to Telegram.");

  // Always persist new folder manifests in the user's private SkyLocker Drive channel.
  const driveChannel = (await resolveDriveChannel(client, {
    createIfMissing: true,
    onFloodWait,
  }))!;
  const targetPeer = driveChannel.inputPeer;

  let nextManifest: FolderManifest = {
    v: FOLDER_MANIFEST_VERSION,
    updatedAt: Date.now(),
    revision: (manifest.revision ?? 0) + 1,
    folders: manifest.folders,
    fileFolders: manifest.fileFolders,
  };

  // Two devices editing at once: always check the newest manifest in Telegram.
  // The passed-in manifest is the base for this edit; if another device saved a
  // newer version, merge non-conflicting edits and stop with a clear error on
  // real conflicts (never silently overwrite the other device's work).
  const remote = await fetchLatestManifestFromPeer(client, targetPeer);
  if (
    remote &&
    (remote.manifest.revision > manifest.revision ||
      remote.manifest.updatedAt > manifest.updatedAt)
  ) {
    const merged = mergeManifestChanges(manifest, nextManifest, remote.manifest);
    if (!merged.ok) throw new Error(merged.error);
    nextManifest = {
      ...merged.manifest,
      updatedAt: Date.now(),
      revision:
        Math.max(manifest.revision, remote.manifest.revision, nextManifest.revision) + 1,
    };
  }

  const fullText = buildManifestText(nextManifest);
  const useDoc = fullText.length > TEXT_MANIFEST_MAX_CHARS;

  let nextRef: ManifestRef;

  if (!useDoc) {
    // Prefer editing an existing text manifest in place if it already lives in SkyLocker Drive.
    if (currentRef.msgId !== null && !currentRef.isDoc && currentRef.source === "channel") {
      try {
        await withFloodWaitCountdown(onFloodWait, undefined, async () => {
          await client.editMessage(targetPeer, {
            message: currentRef.msgId!,
            text: fullText,
            formattingEntities: managedNoteEntities(),
          });
        });
        saveCachedManifest(nextManifest);
        return { manifest: nextManifest, ref: { ...currentRef, source: "channel", channelId: driveChannel.channelId } };
      } catch {
        // Fall through to sending a fresh manifest message (old one removed after).
      }
    }

    const sent = await withFloodWaitCountdown(onFloodWait, undefined, async () => {
      return client.sendMessage(targetPeer, {
        message: fullText,
        formattingEntities: managedNoteEntities(),
      });
    });
    nextRef = {
      msgId: sent.id,
      isDoc: false,
      source: "channel",
      channelId: driveChannel.channelId,
    };
  } else {
    // Scale past 4096 chars via a compact JSON document tagged #skylocker #slfolders.
    const jsonBytes = new TextEncoder().encode(JSON.stringify(nextManifest));
    const fileId = helpers.generateRandomLong(true);
    const totalParts = Math.max(1, Math.ceil(jsonBytes.length / UPLOAD_PART_SIZE));

    for (let partIndex = 0; partIndex < totalParts; partIndex++) {
      const offset = partIndex * UPLOAD_PART_SIZE;
      const end = Math.min(offset + UPLOAD_PART_SIZE, jsonBytes.length);
      const slice = jsonBytes.slice(offset, end);
      const bytes = toTlBytes(slice.buffer);

      await withFloodWaitCountdown(onFloodWait, undefined, async () => {
        const ok = await client.invoke(
          new Api.upload.SaveFilePart({
            fileId,
            filePart: partIndex,
            bytes: bytes as never,
          }),
        );
        if (!ok) {
          throw new Error("Telegram refused folder manifest upload.");
        }
      });
    }

    const inputFile = new Api.InputFile({
      id: fileId,
      parts: totalParts,
      name: "sl_folders.json",
      md5Checksum: "",
    });

    const updates = await withFloodWaitCountdown(onFloodWait, undefined, async () => {
      return client.invoke(
        new Api.messages.SendMedia({
          peer: targetPeer,
          media: new Api.InputMediaUploadedDocument({
            file: inputFile,
            mimeType: "application/json",
            forceFile: true,
            attributes: [
              new Api.DocumentAttributeFilename({ fileName: "sl_folders.json" }),
            ],
          }),
          message: `${MANAGED_NOTE}\n${SKYLOCKER_TAG} ${FOLDER_MANIFEST_TAG}`,
          entities: managedNoteEntities(),
          randomId: helpers.generateRandomLong(true),
        }),
      );
    });

    const newId = extractMessageIdFromUpdates(updates);
    nextRef = {
      msgId: newId,
      isDoc: true,
      source: "channel",
      channelId: driveChannel.channelId,
    };
  }

  // Delete superseded manifest ONLY after the new manifest write succeeded.
  if (
    currentRef.msgId !== null &&
    nextRef.msgId !== null &&
    !(currentRef.msgId === nextRef.msgId && currentRef.source === nextRef.source)
  ) {
    try {
      const oldPeer =
        currentRef.source === "channel" ? targetPeer : "me";
      await client.deleteMessages(oldPeer, [currentRef.msgId], { revoke: true });
    } catch {
      // Non-fatal: highest updatedAt/msgId wins on next read.
    }
  }

  saveCachedManifest(nextManifest);
  return { manifest: nextManifest, ref: nextRef };
}

function extractMessageIdFromUpdates(updates: Api.TypeUpdates): number | null {
  if (updates instanceof Api.Updates || updates instanceof Api.UpdatesCombined) {
    for (const u of updates.updates) {
      if (u instanceof Api.UpdateMessageID) return u.id;
      if (u instanceof Api.UpdateNewMessage && u.message instanceof Api.Message) {
        return u.message.id;
      }
      if (u instanceof Api.UpdateNewChannelMessage && u.message instanceof Api.Message) {
        return u.message.id;
      }
    }
  }
  return null;
}

/**
 * Resolves a raw Telegram manifest into UI-ready folder entries and file->folderId map.
 * Encrypted folder names stay locked (never lost or overwritten) until unlocked by passphrase.
 */
export async function resolveFolderViews(
  manifest: FolderManifest,
  fileIds: number[],
  passphrase?: string,
): Promise<{
  folders: FolderView[];
  fileFolderMap: Record<number, string | null>;
  lockedCount: number;
  unlockFailed: boolean;
}> {
  const validIds = new Set(manifest.folders.map((f) => f.id));
  const counts = new Map<string, number>();
  const fileFolderMap: Record<number, string | null> = {};

  for (const fid of fileIds) {
    const mapped = manifest.fileFolders[String(fid)];
    if (mapped && validIds.has(mapped)) {
      fileFolderMap[fid] = mapped;
      counts.set(mapped, (counts.get(mapped) ?? 0) + 1);
    } else {
      fileFolderMap[fid] = null;
    }
  }

  let lockedCount = 0;
  let unlockFailed = false;
  const folders: FolderView[] = [];
  const validParent = (parentId: string | null | undefined): string | null =>
    parentId && validIds.has(parentId) ? parentId : null;
  const subfolderCounts = new Map<string, number>();
  for (const entry of manifest.folders) {
    const p = validParent(entry.parentId);
    if (p) subfolderCounts.set(p, (subfolderCounts.get(p) ?? 0) + 1);
  }

  for (const entry of manifest.folders) {
    const parentId = validParent(entry.parentId);
    if (entry.encName) {
      if (passphrase) {
        try {
          const decrypted = await decryptFolderName(entry.encName, passphrase);
          folders.push({
            id: entry.id,
            name: decrypted,
            parentId,
            fileCount: counts.get(entry.id) ?? 0,
            subfolderCount: subfolderCounts.get(entry.id) ?? 0,
            createdAt: entry.createdAt,
            encrypted: true,
            locked: false,
            pinned: Boolean(entry.pinned),
            encVerify: entry.encVerify ?? null,
          });
          continue;
        } catch {
          unlockFailed = true;
        }
      }
      lockedCount++;
      folders.push({
        id: entry.id,
        name: "Locked folder",
        parentId,
        fileCount: counts.get(entry.id) ?? 0,
        subfolderCount: subfolderCounts.get(entry.id) ?? 0,
        createdAt: entry.createdAt,
        encrypted: true,
        locked: true,
        pinned: Boolean(entry.pinned),
        encVerify: entry.encVerify ?? null,
      });
    } else {
      folders.push({
        id: entry.id,
        name: entry.name ?? "Untitled folder",
        parentId,
        fileCount: counts.get(entry.id) ?? 0,
        subfolderCount: subfolderCounts.get(entry.id) ?? 0,
        createdAt: entry.createdAt,
        encrypted: false,
        locked: false,
        pinned: Boolean(entry.pinned),
        encVerify: entry.encVerify ?? null,
      });
    }
  }

  folders.sort((a, b) => {
    if (a.locked !== b.locked) return a.locked ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  return { folders, fileFolderMap, lockedCount, unlockFailed };
}

/**
 * Loads both Saved Messages files AND the Telegram folder manifest (source of truth).
 * Migrates legacy localStorage folders and legacy #slfolder: captions once without losing
 * any folder or file. Never deletes files if folder data is missing or corrupt.
 */
export async function loadDriveSnapshot(options?: {
  passphrase?: string;
  onFloodWait?: (secondsLeft: number) => void;
  signal?: AbortSignal;
}): Promise<DriveSnapshot> {
  const client = getActiveClient();
  if (!client) throw new Error("Not signed in to Telegram.");

  return withFloodWaitCountdown(options?.onFloodWait, options?.signal, async () => {
    const items: SavedFileItem[] = [];
    const manifestCandidates: Array<{
      msg: Api.Message;
      isDoc: boolean;
      text: string;
      source: "saved" | "channel";
      channelId: string | null;
    }> = [];
    const localMap = loadLocalMetaMap();

    const scanPeer = async (
      peer: "me" | Api.InputPeerChannel,
      source: "saved" | "channel",
      channelId: string | null,
    ) => {
      // The iterator fetches history in 100-message pages and applies its
      // default pacing when the limit is undefined. A fixed overall limit
      // hides old files and may cut through multipart files or old manifests.
      options?.signal?.throwIfAborted();
      for await (const msg of client.iterMessages(peer, { limit: undefined })) {
        options?.signal?.throwIfAborted();
        const text = msg.message || "";
        if (!text.includes(SKYLOCKER_TAG)) continue;

        if (text.includes(FOLDER_MANIFEST_TAG)) {
          const isDoc =
            msg.media instanceof Api.MessageMediaDocument &&
            msg.media.document instanceof Api.Document;
          manifestCandidates.push({ msg, isDoc, text, source, channelId });
          continue;
        }

        if (!(msg.media instanceof Api.MessageMediaDocument)) continue;
        if (!(msg.media.document instanceof Api.Document)) continue;

        const doc = msg.media.document;
        const encrypted = text.includes(E2EE_TAG);
        const { folder: capFolder, customName: capName } = parseCaptionMeta(text);
        const localMeta = localMap[String(msg.id)];
        const rawName = getDocumentFileName(doc, msg.id);
        const name = localMeta && localMeta.name ? localMeta.name : (capName ?? rawName);

        items.push({
          id: msg.id,
          name,
          size: Number(doc.size.toString()),
          date: msg.date * 1000,
          caption: text,
          legacyFolder: capFolder,
          encrypted,
          message: msg,
          source,
          channelId,
        });
      }
    };

    // Option A: Read BOTH the private SkyLocker Drive channel (new uploads) AND
    // any legacy #skylocker files already stored in Saved Messages (zero data loss).
    const existingChannel = await resolveDriveChannel(client, {
      createIfMissing: false,
      onFloodWait: options?.onFloodWait,
      signal: options?.signal,
    });
    if (existingChannel) {
      await scanPeer(existingChannel.inputPeer, "channel", existingChannel.channelId);
    }
    await scanPeer("me", "saved", null);
    options?.signal?.throwIfAborted();

    // Parse manifest candidates; pick the newest valid one by updatedAt then msg.id.
    let bestManifest: FolderManifest | null = null;
    let bestRef: ManifestRef = { msgId: null, isDoc: false };
    let sawManifestMessage = false;

    for (const cand of manifestCandidates) {
      sawManifestMessage = true;
      let rawJson: string | null = null;
      if (cand.isDoc) {
        try {
          const chunks: Uint8Array[] = [];
          for await (const chunk of client.iterDownload(cand.msg, { signal: options?.signal })) {
            const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            chunks.push(bytes.slice());
          }
          const totalLen = chunks.reduce((s, c) => s + c.byteLength, 0);
          const joined = new Uint8Array(totalLen);
          let pos = 0;
          for (const c of chunks) {
            joined.set(c, pos);
            pos += c.byteLength;
          }
          rawJson = new TextDecoder().decode(joined);
        } catch {
          rawJson = null;
        }
      } else {
        rawJson = extractJsonFromManifestText(cand.text);
      }

      const parsed = rawJson ? parseManifestJson(rawJson) : null;
      if (!parsed) continue;
      if (
        !bestManifest ||
        parsed.updatedAt > bestManifest.updatedAt ||
        (parsed.updatedAt === bestManifest.updatedAt && parsed.revision > bestManifest.revision) ||
        (parsed.updatedAt === bestManifest.updatedAt &&
          parsed.revision === bestManifest.revision &&
          cand.msg.id > (bestRef.msgId ?? 0))
      ) {
        bestManifest = parsed;
        bestRef = {
          msgId: cand.msg.id,
          isDoc: cand.isDoc,
          source: cand.source,
          channelId: cand.channelId,
        };
      }
    }

    options?.signal?.throwIfAborted();

    // Collapse any multi-part #slgroup:<id> messages into a single logical SavedFileItem.
    const groupedItems = groupMultipartItems(items);

    // If manifest message(s) exist in Telegram but NONE could be parsed, DO NOT overwrite
    // the broken message automatically and DO NOT delete any files.
    if (sawManifestMessage && !bestManifest) {
      const cached = loadCachedManifest();
      return {
        files: groupedItems,
        manifest: cached ?? createEmptyManifest(),
        manifestRef: bestRef,
        manifestCorrupt: true,
        migratedFromLegacy: false,
      };
    }

    let manifest = bestManifest ?? createEmptyManifest();
    let manifestRef = bestRef;
    let migratedFromLegacy = false;

    // One-time migration from legacy localStorage folders/meta and legacy #slfolder: captions.
    // Never overwrites folders or assignments already present in Telegram.
    const alreadyMigrated = isAlreadyMigrated();
    const legacyLocalFolders = alreadyMigrated ? [] : loadLegacyLocalFolders();
    const hasLegacyLocalMetaFolders =
      !alreadyMigrated && Object.values(localMap).some((m) => Boolean(m.folder));
    const hasLegacyCaptionFolders = items.some(
      (f) => f.legacyFolder && !manifest.fileFolders[String(f.id)],
    );

    const needsMigration =
      !bestManifest && (legacyLocalFolders.length > 0 || hasLegacyLocalMetaFolders || hasLegacyCaptionFolders);

    // Also migrate legacy #slfolder: caption assignments if manifest exists but file isn't mapped yet
    // and we haven't already migrated localStorage.
    if (needsMigration) {
      const nameToId = new Map<string, string>();
      for (const f of manifest.folders) {
        if (f.name) nameToId.set(f.name.toLowerCase(), f.id);
      }

      const ensureFolder = async (folderName: string): Promise<string> => {
        const clean = folderName.trim();
        const key = clean.toLowerCase();
        const existing = nameToId.get(key);
        if (existing) return existing;

        const id = generateFolderId();
        const entry: FolderEntry = options?.passphrase
          ? {
              id,
              encName: await encryptFolderName(clean, options.passphrase),
              createdAt: Date.now(),
              parentId: null,
            }
          : { id, name: clean, createdAt: Date.now(), parentId: null };
        manifest.folders.push(entry);
        nameToId.set(key, id);
        return id;
      };

      for (const name of legacyLocalFolders) {
        await ensureFolder(name);
      }

      for (const item of items) {
        if (manifest.fileFolders[String(item.id)]) continue;
        const localFolder = alreadyMigrated ? null : (localMap[String(item.id)]?.folder ?? null);
        const sourceFolder = localFolder ?? item.legacyFolder;
        if (sourceFolder && sourceFolder.trim()) {
          const folderId = await ensureFolder(sourceFolder);
          manifest.fileFolders[String(item.id)] = folderId;
        }
      }

      if (manifest.folders.length > 0) {
        try {
          const saved = await saveManifestToTelegram(manifest, manifestRef, options?.onFloodWait);
          manifest = saved.manifest;
          manifestRef = saved.ref;
          migratedFromLegacy = true;
          markLegacyMigratedAndClearFolders();
        } catch {
          // Keep legacy data untouched so migration retries safely next time.
          saveCachedManifest(manifest);
        }
      }
    } else if (bestManifest) {
      // Telegram is authoritative — refresh local cache and clear any stale legacy keys.
      saveCachedManifest(bestManifest);
      if (!alreadyMigrated) {
        markLegacyMigratedAndClearFolders();
      }
    }

    return {
      files: groupedItems,
      manifest,
      manifestRef,
      manifestCorrupt: false,
      migratedFromLegacy,
    };
  });
}

export async function createFolderInManifest(
  manifest: FolderManifest,
  ref: ManifestRef,
  name: string,
  options?: {
    passphrase?: string;
    encVerify?: string;
    parentId?: string | null;
    onFloodWait?: (sec: number) => void;
  },
): Promise<{ manifest: FolderManifest; ref: ManifestRef; folderId: string }> {
  const clean = name.trim();
  const nameError = validateFolderName(clean);
  if (nameError) throw new Error(nameError);
  const parentId = options?.parentId ?? null;
  const placement = validateFolderPlacement(manifest, null, parentId);
  if (!placement.ok) throw new Error(placement.error);
  if (!options?.passphrase && isFolderNameTaken(manifest, parentId, clean)) {
    throw new Error("You already have a folder with that name here.");
  }
  const id = generateFolderId();
  const entry: FolderEntry = options?.passphrase
    ? {
        id,
        encName: await encryptFolderName(clean, options.passphrase),
        createdAt: Date.now(),
        parentId,
        ...(options.encVerify ? { encVerify: options.encVerify } : {}),
      }
    : {
        id,
        name: clean,
        createdAt: Date.now(),
        parentId,
        ...(options?.encVerify ? { encVerify: options.encVerify } : {}),
      };

  const next: FolderManifest = {
    ...manifest,
    folders: [...manifest.folders, entry],
  };
  const saved = await saveManifestToTelegram(next, ref, options?.onFloodWait);
  return { ...saved, folderId: id };
}

export async function renameFolderInManifest(
  manifest: FolderManifest,
  ref: ManifestRef,
  folderId: string,
  nextName: string,
  options?: { passphrase?: string; onFloodWait?: (sec: number) => void },
): Promise<{ manifest: FolderManifest; ref: ManifestRef }> {
  const clean = nextName.trim();
  const nameError = validateFolderName(clean);
  if (nameError) throw new Error(nameError);
  const current = manifest.folders.find((f) => f.id === folderId);
  if (!current) throw new Error("Folder not found.");
  if (!options?.passphrase && isFolderNameTaken(manifest, current.parentId, clean, folderId)) {
    throw new Error("You already have a folder with that name here.");
  }
  const encNext = options?.passphrase ? await encryptFolderName(clean, options.passphrase) : null;

  const nextFolders = manifest.folders.map((f): FolderEntry => {
    if (f.id !== folderId) return f;
    const base: FolderEntry = {
      id: f.id,
      createdAt: f.createdAt,
      parentId: f.parentId ?? null,
      ...(f.pinned ? { pinned: true } : {}),
      ...(f.encVerify ? { encVerify: f.encVerify } : {}),
    };
    return encNext ? { ...base, encName: encNext } : { ...base, name: clean };
  });

  const next: FolderManifest = {
    ...manifest,
    folders: nextFolders,
  };
  return saveManifestToTelegram(next, ref, options?.onFloodWait);
}

/** Moves a folder to a new parent (null = top level). Blocks loops, depth overflow and duplicate sibling names. */
export async function moveFolderInManifest(
  manifest: FolderManifest,
  ref: ManifestRef,
  folderId: string,
  parentId: string | null,
  options?: { onFloodWait?: (sec: number) => void },
): Promise<{ manifest: FolderManifest; ref: ManifestRef }> {
  const folder = manifest.folders.find((f) => f.id === folderId);
  if (!folder) throw new Error("Folder not found.");
  const placement = validateFolderPlacement(manifest, folderId, parentId);
  if (!placement.ok) throw new Error(placement.error);
  if (
    folder.name &&
    isFolderNameTaken(manifest, parentId, folder.name, folderId)
  ) {
    throw new Error("You already have a folder with that name here.");
  }
  const nextFolders = manifest.folders.map((f) =>
    f.id === folderId ? { ...f, parentId } : f,
  );
  const next: FolderManifest = {
    ...manifest,
    folders: nextFolders,
  };
  return saveManifestToTelegram(next, ref, options?.onFloodWait);
}

export async function setFolderPinnedInManifest(
  manifest: FolderManifest,
  ref: ManifestRef,
  folderId: string,
  pinned: boolean,
  options?: { onFloodWait?: (sec: number) => void },
): Promise<{ manifest: FolderManifest; ref: ManifestRef }> {
  const nextFolders = manifest.folders.map((f) =>
    f.id === folderId ? { ...f, pinned } : f,
  );
  const next: FolderManifest = {
    ...manifest,
    folders: nextFolders,
  };
  return saveManifestToTelegram(next, ref, options?.onFloodWait);
}

/**
 * Deletes a folder entry from the manifest ONLY.
 * Files and child folders inside it are NEVER deleted — they move up to the
 * deleted folder's parent (or top level when it had no parent).
 */
export async function deleteFolderInManifest(
  manifest: FolderManifest,
  ref: ManifestRef,
  folderId: string,
  options?: { onFloodWait?: (sec: number) => void },
): Promise<{ manifest: FolderManifest; ref: ManifestRef }> {
  const target = manifest.folders.find((f) => f.id === folderId);
  const fallbackParent = target?.parentId ?? null;
  const nextFolders = manifest.folders
    .filter((f) => f.id !== folderId)
    .map((f) => (f.parentId === folderId ? { ...f, parentId: fallbackParent } : f));
  const nextFileFolders: Record<string, string> = {};
  for (const [msgId, mappedId] of Object.entries(manifest.fileFolders)) {
    if (mappedId === folderId) {
      if (fallbackParent) nextFileFolders[msgId] = fallbackParent;
    } else {
      nextFileFolders[msgId] = mappedId;
    }
  }
  const next: FolderManifest = {
    ...manifest,
    folders: nextFolders,
    fileFolders: nextFileFolders,
  };
  return saveManifestToTelegram(next, ref, options?.onFloodWait);
}

export async function assignFilesToFolderInManifest(
  manifest: FolderManifest,
  ref: ManifestRef,
  fileIds: number[],
  folderId: string | null,
  options?: { onFloodWait?: (sec: number) => void },
): Promise<{ manifest: FolderManifest; ref: ManifestRef }> {
  if (folderId && !manifest.folders.some((f) => f.id === folderId)) {
    throw new Error("Folder not found.");
  }
  const nextFileFolders = { ...manifest.fileFolders };
  for (const fid of fileIds) {
    if (folderId) nextFileFolders[String(fid)] = folderId;
    else delete nextFileFolders[String(fid)];
  }
  const next: FolderManifest = {
    ...manifest,
    fileFolders: nextFileFolders,
  };
  return saveManifestToTelegram(next, ref, options?.onFloodWait);
}

/**
 * Updates a file's display name in its Telegram caption (with local fallback
 * for older/forwarded messages that reject EditMessage).
 */
export async function updateSavedFileName(
  item: SavedFileItem,
  nextName: string,
  onFloodWait?: (secondsLeft: number) => void,
): Promise<{ name: string; syncedToTelegram: boolean }> {
  const client = getActiveClient();
  if (!client) throw new Error("Not signed in to Telegram.");
  if (item.source === "external" || item.readOnly) {
    throw new Error("External channels are read-only. Rename files in your original app.");
  }

  const clean = nextName.trim() || item.name;
  const nextCaption = buildCaption({
    encrypted: item.encrypted,
    customName: clean,
  });

  saveLocalMeta(item.id, { name: clean });

  let syncedToTelegram = false;
  try {
    const peer = await getPeerForSource(client, item.source, onFloodWait);
    await withFloodWaitCountdown(onFloodWait, undefined, async () => {
      await client.editMessage(peer, {
        message: item.id,
        text: nextCaption,
        formattingEntities: managedNoteEntities(),
      });
    });
    syncedToTelegram = true;
  } catch {
    syncedToTelegram = false;
  }

  return { name: clean, syncedToTelegram };
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  zip: "application/zip",
  rar: "application/vnd.rar",
  "7z": "application/x-7z-compressed",
  tar: "application/x-tar",
  gz: "application/gzip",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function resolveMimeType(file: File): string {
  if (file.type && file.type.trim()) return file.type.trim();
  const dot = file.name.lastIndexOf(".");
  if (dot > 0 && dot < file.name.length - 1) {
    const ext = file.name.slice(dot + 1).toLowerCase();
    if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  }
  return "application/octet-stream";
}

/** Match Telegram's acknowledgement to the particular outgoing media request. */
function confirmedMediaMessageId(updates: Api.TypeUpdates, request: Api.messages.SendMedia): number | null {
  const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
  // A short sent-message response belongs directly to this RPC.
  if (updates instanceof Api.UpdateShortSentMessage) {
    return validId(updates.id) && updates.out !== false ? updates.id : null;
  }
  const entries = updates instanceof Api.Updates || updates instanceof Api.UpdatesCombined
    ? updates.updates : updates instanceof Api.UpdateShort ? [updates.update] : [];
  if (request.randomId == null) return null;
  const randomId = String(request.randomId);
  const ids = entries.filter((update): update is Api.UpdateMessageID =>
    update instanceof Api.UpdateMessageID && update.randomId != null && String(update.randomId) === randomId,
  ).map((update) => update.id);
  return ids.length > 0 && ids.every((id) => validId(id) && id === ids[0]) ? ids[0]! : null;
}

/**
 * Uploads a browser File straight to Saved Messages tagged #skylocker.
 * Uses sliced 512 KiB chunks for ALL file sizes (SaveFilePart <= 10 MiB,
 * SaveBigFilePart > 10 MiB) and calls Api.messages.SendMedia directly with an
 * explicit mimeType. Returns messageId so callers can attach the file to a
 * folder inside the Telegram manifest without leaking folder names in captions.
 */
export async function uploadSavedFile(
  file: File,
  options: {
    signal: AbortSignal;
    onProgress: (uploadedBytes: number, totalBytes: number) => void;
    onFloodWait?: (secondsLeft: number) => void;
    passphrase?: string;
  },
): Promise<{ encrypted: boolean; messageId: number }> {
  const client = getActiveClient();
  if (!client) throw new Error("Not signed in to Telegram.");

  let uploadTarget: File = file;
  let encrypted = false;

  if (options.passphrase) {
    if (file.size > TG_SINGLE_PART_MAX) {
      throw new Error(
        "Vault encryption currently supports files up to 1.9 GB in the browser. Turn Vault off to split larger files up to 8 GB.",
      );
    }
    const enc = await encryptFileInBrowser(file, options.passphrase);
    uploadTarget = new File([enc.blob], enc.opaqueName, {
      type: "application/octet-stream",
    });
    encrypted = true;
  }

  if (uploadTarget.size > TG_MAX_MULTIPART_SIZE) {
    throw new Error("Maximum file size is 8 GB.");
  }

  const driveChannel = (await resolveDriveChannel(client, {
    createIfMissing: true,
    onFloodWait: options.onFloodWait,
    signal: options.signal,
  }))!;
  const targetPeer = driveChannel.inputPeer;

  const totalSize = uploadTarget.size;
  const partCount = Math.max(1, Math.ceil(totalSize / TG_SINGLE_PART_MAX));
  const isMultipart = partCount > 1;
  const groupId = isMultipart ? generateGroupId() : null;
  const uploadedMsgIds: number[] = [];
  let completedBytes = 0;
  let awaitingConfirmation = false;

  options.onProgress(0, totalSize);

  try {
    for (let sliceIdx = 0; sliceIdx < partCount; sliceIdx++) {
      if (options.signal.aborted) {
        throw new DOMException("Upload canceled", "AbortError");
      }

      const sliceStart = sliceIdx * TG_SINGLE_PART_MAX;
      const sliceEnd = Math.min(sliceStart + TG_SINGLE_PART_MAX, totalSize);
      const sliceLen = sliceEnd - sliceStart;
      const sliceBlob = isMultipart ? uploadTarget.slice(sliceStart, sliceEnd) : uploadTarget;
      const sliceName = isMultipart
        ? `${uploadTarget.name}.part${String(sliceIdx + 1).padStart(3, "0")}`
        : uploadTarget.name;
      const mimeType = isMultipart ? "application/octet-stream" : resolveMimeType(uploadTarget);

      const isBig = sliceLen > BIG_FILE_THRESHOLD;
      const fileId = helpers.generateRandomLong(true);
      const chunkCount = Math.ceil(sliceLen / UPLOAD_PART_SIZE);

      for (let chunkIdx = 0; chunkIdx < chunkCount; chunkIdx++) {
        if (options.signal.aborted) {
          throw new DOMException("Upload canceled", "AbortError");
        }

        const cOff = chunkIdx * UPLOAD_PART_SIZE;
        const cEnd = Math.min(cOff + UPLOAD_PART_SIZE, sliceLen);
        const arrayBuf = await sliceBlob.slice(cOff, cEnd).arrayBuffer();
        const bytes = toTlBytes(arrayBuf);

        await withFloodWaitCountdown(options.onFloodWait, options.signal, async () => {
          const ok = await client.invoke(
            isBig
              ? new Api.upload.SaveBigFilePart({
                  fileId,
                  filePart: chunkIdx,
                  fileTotalParts: chunkCount,
                  bytes: bytes as never,
                })
              : new Api.upload.SaveFilePart({
                  fileId,
                  filePart: chunkIdx,
                  bytes: bytes as never,
                }),
          );
          if (!ok) {
            throw new Error(`Telegram refused upload part ${chunkIdx + 1}/${chunkCount}.`);
          }
        });

        options.onProgress(completedBytes + cEnd, totalSize);
      }

      const inputFile = isBig
        ? new Api.InputFileBig({
            id: fileId,
            parts: chunkCount,
            name: sliceName,
          })
        : new Api.InputFile({
            id: fileId,
            parts: chunkCount,
            name: sliceName,
            md5Checksum: "",
          });

      const caption = buildCaption({
        encrypted,
        groupId,
        partIndex: isMultipart ? sliceIdx : null,
        partTotal: isMultipart ? partCount : null,
        customName: isMultipart ? file.name : null,
      });

      // Telegram uses randomId to deduplicate retries of one logical send.
      // Construct this request once, outside the flood-wait callback.
      const request = new Api.messages.SendMedia({
        peer: targetPeer,
        media: new Api.InputMediaUploadedDocument({
          file: inputFile,
          mimeType,
          forceFile: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: sliceName })],
        }),
        message: caption,
        entities: managedNoteEntities(),
        randomId: helpers.generateRandomLong(true),
      });

      options.signal.throwIfAborted();
      awaitingConfirmation = true;
      const updates = await withFloodWaitCountdown(options.onFloodWait, options.signal, async () => {
        options.signal.throwIfAborted();
        return client.invoke(request);
      });

      const msgId = confirmedMediaMessageId(updates, request);
      if (msgId === null || uploadedMsgIds.includes(msgId)) {
        throw new Error("Telegram did not confirm a unique message ID for the upload.");
      }
      uploadedMsgIds.push(msgId);
      awaitingConfirmation = false;
      completedBytes += sliceLen;
    }
  } catch (err) {
    // A send whose reply was lost may have finished on Telegram. Retain any
    // uploaded pieces in that case; deleting them might discard a saved file.
    if (awaitingConfirmation) {
      throw new Error("Telegram did not confirm the complete upload. Any potentially saved media was retained; refresh Drive before retrying.", { cause: err });
    }
    // Retain the existing cleanup behavior when a failure occurs before sending
    // the next part and all preceding sends have a confirmed result.
    if (isMultipart && uploadedMsgIds.length > 0) {
      await client.deleteMessages(targetPeer, uploadedMsgIds, { revoke: true }).catch(() => {});
    }
    throw err;
  }

  return {
    encrypted,
    messageId: uploadedMsgIds[0]!,
  };
}

interface SavePickerWindow extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
  }) => Promise<{
    createWritable: () => Promise<{
      write: (chunk: Uint8Array) => Promise<void>;
      close: () => Promise<void>;
      abort: () => Promise<void>;
    }>;
  }>;
}

export function canBrowserStreamToDisk(): boolean {
  return typeof (window as SavePickerWindow).showSaveFilePicker === "function";
}

/**
 * Streams a file from Saved Messages directly to disk on desktop Chromium browsers
 * (Chrome/Edge/Brave/Opera), or falls back to in-memory Blob download on Firefox/Safari/mobile.
 */
export async function downloadSavedFile(
  item: SavedFileItem,
  options: {
    signal: AbortSignal;
    onProgress: (downloadedBytes: number, totalBytes: number, streamedToDisk: boolean) => void;
    onFloodWait?: (secondsLeft: number) => void;
    passphrase?: string;
  },
): Promise<{ streamedToDisk: boolean; fileName: string }> {
  const client = getActiveClient();
  if (!client) throw new Error("Not signed in to Telegram.");

  if (item.encrypted && !options.passphrase) {
    throw new Error("Enter your Vault passphrase above to decrypt and download this file.");
  }

  const win = window as SavePickerWindow;
  const canPickDisk = !item.encrypted && typeof win.showSaveFilePicker === "function";
  let writable: {
    write: (chunk: Uint8Array) => Promise<void>;
    close: () => Promise<void>;
    abort: () => Promise<void>;
  } | null = null;

  if (canPickDisk) {
    const handle = await win.showSaveFilePicker!({ suggestedName: item.name });
    writable = await handle.createWritable();
  }

  try {
    const orderedParts =
      item.parts && item.parts.length > 0
        ? [...item.parts].sort((a, b) => a.index - b.index)
        : [{ id: item.id, index: 0, total: 1, size: item.size, message: item.message }];

    if (item.expectedParts && orderedParts.length < item.expectedParts) {
      throw new Error(
        `This split file is incomplete (${orderedParts.length}/${item.expectedParts} parts found in Saved Messages).`,
      );
    }

    const memoryChunks: Uint8Array[] = [];
    let downloadedBytes = 0;
    options.onProgress(0, item.size, canPickDisk);

    const peer = await getPeerForSource(
      client,
      item.source,
      options.onFloodWait,
      options.signal,
    );

    for (const part of orderedParts) {
      const freshMsg = await withFloodWaitCountdown(
        options.onFloodWait,
        options.signal,
        async () => {
          const fetched = await client.getMessages(peer, { ids: [part.id] });
          return fetched[0];
        },
      );

      if (!freshMsg || !freshMsg.media) {
        throw new Error(`Could not find file part ${part.index + 1}/${orderedParts.length} in Saved Messages.`);
      }

      for await (const chunk of client.iterDownload(freshMsg, { signal: options.signal })) {
        if (options.signal.aborted) {
          throw new DOMException("Download canceled", "AbortError");
        }
        const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (writable) {
          await writable.write(bytes);
        } else {
          memoryChunks.push(bytes.slice());
        }
        downloadedBytes += bytes.byteLength;
        options.onProgress(downloadedBytes, item.size, canPickDisk);
      }
    }

    if (writable) {
      await writable.close();
      writable = null;
      return { streamedToDisk: true, fileName: item.name };
    }

    let finalBlob: Blob;
    let finalName = item.name;

    if (item.encrypted) {
      const totalLen = memoryChunks.reduce((s, c) => s + c.byteLength, 0);
      const joined = new Uint8Array(totalLen);
      let pos = 0;
      for (const c of memoryChunks) {
        joined.set(c, pos);
        pos += c.byteLength;
      }
      const decrypted = await decryptBytesInBrowser(joined, options.passphrase!);
      finalBlob = new Blob([decrypted.bytes as BlobPart], {
        type: decrypted.meta.type || "application/octet-stream",
      });
      finalName = decrypted.meta.name || item.name;
    } else {
      finalBlob = new Blob(memoryChunks as BlobPart[]);
    }

    const url = URL.createObjectURL(finalBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = finalName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    return { streamedToDisk: false, fileName: finalName };
  } catch (err) {
    if (writable) {
      await writable.abort().catch(() => {});
    }
    throw err;
  }
}

export function getSavedFileMime(name: string): string | null {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const map: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    mov: "video/mp4",
    mkv: "video/x-matroska",
    ogv: "video/ogg",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    m4a: "audio/mp4",
    flac: "audio/flac",
    pdf: "application/pdf",
    txt: "text/plain; charset=utf-8",
    md: "text/plain; charset=utf-8",
    json: "text/plain; charset=utf-8",
    csv: "text/plain; charset=utf-8",
    log: "text/plain; charset=utf-8",
    zip: "application/zip",
  };
  return map[ext] ?? null;
}

/**
 * Fetches a Saved Messages file into a browser Blob for safe local preview.
 * Caller must revoke the object URL when closing the preview.
 */
export async function fetchSavedFileBlob(
  item: SavedFileItem,
  options?: {
    signal?: AbortSignal;
    onFloodWait?: (secondsLeft: number) => void;
    onProgress?: (loadedBytes: number, totalBytes: number) => void;
    passphrase?: string;
    allowAnyMime?: boolean;
  },
): Promise<{ blob: Blob; mime: string; name: string }> {
  const client = getActiveClient();
  if (!client) throw new Error("Not signed in to Telegram.");

  if (item.encrypted && !options?.passphrase) {
    throw new Error("Enter your Vault passphrase in Settings to preview this encrypted file.");
  }

  if (!item.encrypted && !options?.allowAnyMime) {
    const mime = getSavedFileMime(item.name);
    if (!mime) {
      throw new Error("Preview is not available for this file type.");
    }
  }

  let freshMsg: Api.Message | undefined;
  try {
    const peer = await getPeerForSource(
      client,
      item.source,
      options?.onFloodWait,
      options?.signal,
      { channelId: item.channelId, accessHash: item.externalAccessHash },
    );
    freshMsg = await withFloodWaitCountdown(
      options?.onFloodWait,
      options?.signal,
      async () => {
        const fetched = await client.getMessages(peer, { ids: [item.id] });
        return fetched[0];
      },
    );
  } catch {
    freshMsg = undefined;
  }

  const targetMsg = freshMsg && freshMsg.media ? freshMsg : item.message;
  if (!targetMsg || !targetMsg.media) {
    throw new Error(
      item.source === "channel"
        ? "Could not find this file in SkyLocker Drive."
        : "Could not find this file in Saved Messages.",
    );
  }

  const chunks: Uint8Array[] = [];
  let loadedBytes = 0;
  options?.onProgress?.(0, item.size);
  for await (const chunk of client.iterDownload(targetMsg, { signal: options?.signal })) {
    if (options?.signal?.aborted) {
      throw new DOMException("Preview canceled", "AbortError");
    }
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    chunks.push(bytes.slice());
    loadedBytes += bytes.byteLength;
    options?.onProgress?.(loadedBytes, item.size);
  }

  if (item.encrypted) {
    const totalLen = chunks.reduce((s, c) => s + c.byteLength, 0);
    const joined = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of chunks) {
      joined.set(c, pos);
      pos += c.byteLength;
    }
    const decrypted = await decryptBytesInBrowser(joined, options!.passphrase!);
    const mime =
      getSavedFileMime(decrypted.meta.name) ??
      decrypted.meta.type ??
      (options?.allowAnyMime ? "application/octet-stream" : null);
    if (!mime) {
      throw new Error("Preview is not available for this decrypted file type.");
    }
    return {
      blob: new Blob([decrypted.bytes as BlobPart], { type: mime }),
      mime,
      name: decrypted.meta.name,
    };
  }

  const mime =
    getSavedFileMime(item.name) ??
    (targetMsg.media instanceof Api.MessageMediaDocument &&
    targetMsg.media.document instanceof Api.Document
      ? targetMsg.media.document.mimeType
      : undefined) ??
    "application/octet-stream";
  return {
    blob: new Blob(chunks as BlobPart[], { type: mime }),
    mime,
    name: item.name,
  };
}

/**
 * Deletes a file from Saved Messages ONLY after verifying it is tagged #skylocker.
 * Never deletes folder manifest messages.
 */
export async function deleteSavedFile(
  item: SavedFileItem,
  onFloodWait?: (secondsLeft: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const client = getActiveClient();
  if (!client) throw new Error("Not signed in to Telegram.");

  if (item.source === "external" || item.readOnly) {
    throw new Error("External channels are read-only. Delete files in your original app.");
  }
  if (!item.caption.includes(SKYLOCKER_TAG)) {
    throw new Error("Refusing to delete a message that is not tagged #skylocker.");
  }
  if (item.caption.includes(FOLDER_MANIFEST_TAG)) {
    throw new Error("Refusing to delete the folder manifest message.");
  }

  const peer = await getPeerForSource(client, item.source, onFloodWait, signal);
  const idsToDelete =
    item.parts && item.parts.length > 0 ? item.parts.map((p) => p.id) : [item.id];

  await withFloodWaitCountdown(onFloodWait, signal, async () => {
    await client.deleteMessages(peer, idsToDelete, { revoke: true });
  });
}
