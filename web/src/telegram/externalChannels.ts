import { Api } from "teleproto";
import bigInt from "big-integer";
import { getActiveClient, withFloodWaitCountdown } from "./client.ts";
import { DRIVE_CHANNEL_TITLE, type SavedFileItem } from "./files.ts";

const EXTERNAL_CHANNELS_KEY = "skylocker_external_channels_v1";
const TELDRIVE_META_KEY = "skylocker_teldrive_meta_v1";

/**
 * Phase 3: Strictly in-memory Teldrive versioned encryption key map.
 * Never written to localStorage, sessionStorage, cookies, or sent to any server.
 * Cleared automatically when the browser tab closes or refreshes.
 */
const inMemoryTeldriveKeys = new Map<number, string>();

export function setTeldriveEncryptionKey(version: number, secret: string): void {
  const cleanVer = Math.floor(Number(version));
  const cleanSecret = String(secret || "").trim();
  if (!Number.isInteger(cleanVer) || cleanVer <= 0) {
    throw new Error("Key version must be a positive integer (e.g. 1).");
  }
  if (!cleanSecret) {
    inMemoryTeldriveKeys.delete(cleanVer);
    return;
  }
  inMemoryTeldriveKeys.set(cleanVer, cleanSecret);
}

export function getTeldriveEncryptionKey(version: number): string | undefined {
  return inMemoryTeldriveKeys.get(Math.floor(Number(version)));
}

export function listTeldriveKeyVersions(): number[] {
  return Array.from(inMemoryTeldriveKeys.keys()).sort((a, b) => a - b);
}

export function clearTeldriveEncryptionKeys(): void {
  inMemoryTeldriveKeys.clear();
}

/**
 * Connected external read-only Telegram channel (e.g. an existing Teldrive channel).
 * Designed cleanly so Phase 2 (Teldrive JSON metadata import) and Phase 3 (optional
 * in-memory Teldrive decryption key) plug directly onto the same config model.
 */
export interface ExternalChannelConfig {
  channelId: string;
  accessHash: string;
  title: string;
  kind: "teldrive" | "telegram";
  addedAt: number;
  /** Phase 2/3 placeholder: whether a Teldrive JSON metadata export has been imported. */
  hasMetadataImport?: boolean;
}

/** Phase 2/3 shared schema for imported Teldrive file metadata entries. */
export interface TeldriveMetadataEntry {
  name: string;
  path: string;
  size: number;
  channelId: string;
  parts: Array<{ id: number; salt?: string }>;
  mimeType?: string;
  encrypted?: boolean;
  keyVersion?: number;
}

export function loadExternalChannelConfigs(): ExternalChannelConfig[] {
  try {
    const raw = localStorage.getItem(EXTERNAL_CHANNELS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (c): c is ExternalChannelConfig =>
        Boolean(c) &&
        typeof c.channelId === "string" &&
        typeof c.title === "string" &&
        typeof c.accessHash === "string",
    );
  } catch {
    return [];
  }
}

export function saveExternalChannelConfigs(configs: ExternalChannelConfig[]): void {
  try {
    localStorage.setItem(EXTERNAL_CHANNELS_KEY, JSON.stringify(configs));
  } catch {
    // ignore storage quota errors
  }
}

export function loadTeldriveMetadata(): TeldriveMetadataEntry[] {
  try {
    const raw = localStorage.getItem(TELDRIVE_META_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveTeldriveMetadata(entries: TeldriveMetadataEntry[]): void {
  try {
    localStorage.setItem(TELDRIVE_META_KEY, JSON.stringify(entries));
  } catch {
    // ignore storage quota errors
  }
}

function sanitizeTeldrivePath(raw: string): string {
  return String(raw || "")
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "." && s !== "..")
    .join("/");
}

/**
 * Parses a Teldrive metadata JSON export (supports raw array, { items: [...] }, or { files: [...] }).
 * Safely normalizes paths and preserves optional Phase 3 encryption fields (keyVersion, salt).
 */
export function parseTeldriveMetadataJson(rawJson: string): TeldriveMetadataEntry[] {
  const parsed = JSON.parse(rawJson);
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.items)
      ? parsed.items
      : Array.isArray(parsed?.files)
        ? parsed.files
        : [];

  if (list.length === 0) {
    throw new Error("No file entries found in this JSON. Expected an array or { items / files }.");
  }

  const out: TeldriveMetadataEntry[] = [];
  for (const row of list) {
    if (!row || typeof row !== "object") continue;
    const obj = row as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const channelId =
      obj.channel_id !== undefined
        ? String(obj.channel_id)
        : obj.channelId !== undefined
          ? String(obj.channelId)
          : "";
    if (!name || !channelId) continue;

    const rawParts = Array.isArray(obj.parts) ? obj.parts : [];
    const parts: Array<{ id: number; salt?: string }> = [];
    for (const p of rawParts) {
      if (typeof p === "number" && Number.isInteger(p) && p > 0) {
        parts.push({ id: p });
      } else if (p && typeof p === "object") {
        const po = p as Record<string, unknown>;
        const id = Number(po.id ?? po.message_id ?? po.messageId);
        if (Number.isInteger(id) && id > 0) {
          parts.push({
            id,
            ...(typeof po.salt === "string" && po.salt ? { salt: po.salt } : {}),
          });
        }
      }
    }
    if (parts.length === 0) continue;

    const rawPath = typeof obj.path === "string" ? obj.path : "";
    const cleanPath = sanitizeTeldrivePath(rawPath);
    const size = Math.max(0, Number(obj.size ?? 0) || 0);
    const mimeType =
      typeof obj.mime_type === "string"
        ? obj.mime_type
        : typeof obj.mimeType === "string"
          ? obj.mimeType
          : undefined;
    const encrypted = obj.encrypted === true || obj.encrypted === 1;
    const keyVersion =
      Number.isInteger(Number(obj.key_version ?? obj.keyVersion))
        ? Number(obj.key_version ?? obj.keyVersion)
        : undefined;

    out.push({
      name,
      path: cleanPath,
      size,
      channelId: channelId.replace(/^-100/, ""),
      parts,
      ...(mimeType ? { mimeType } : {}),
      ...(encrypted ? { encrypted: true } : {}),
      ...(keyVersion !== undefined ? { keyVersion } : {}),
    });
  }

  if (out.length === 0) {
    throw new Error("Could not find any valid Teldrive entries with name, channel_id, and parts.");
  }
  return out;
}

/**
 * Pure helper applying imported Teldrive metadata onto scanned external Telegram messages:
 * restores real filenames, folder paths, multi-part order, and optional Phase 3 encryption flags.
 */
export function applyTeldriveMetadataToItems(
  scanned: SavedFileItem[],
  entries: TeldriveMetadataEntry[],
): SavedFileItem[] {
  if (entries.length === 0) return scanned;

  const byKey = new Map<string, SavedFileItem>();
  for (const item of scanned) {
    const ch = String(item.channelId ?? "").replace(/^-100/, "");
    byKey.set(`${ch}:${item.id}`, item);
  }

  const consumedKeys = new Set<string>();
  const result: SavedFileItem[] = [];

  for (const entry of entries) {
    const ch = entry.channelId.replace(/^-100/, "");
    const matchedParts: Array<{ id: number; index: number; total: number; size: number; message: any; salt?: string }> = [];
    for (let i = 0; i < entry.parts.length; i++) {
      const p = entry.parts[i]!;
      const k = `${ch}:${p.id}`;
      const found = byKey.get(k);
      if (found) {
        consumedKeys.add(k);
        matchedParts.push({
          id: found.id,
          index: i,
          total: entry.parts.length,
          size: found.size,
          message: found.message,
          ...(p.salt ? { salt: p.salt } : {}),
        });
      }
    }
    if (matchedParts.length === 0) continue;
    const first = matchedParts[0]!;
    const firstItem = byKey.get(`${ch}:${first.id}`)!;
    const totalSize = entry.size > 0 ? entry.size : matchedParts.reduce((s, p) => s + p.size, 0);

    result.push({
      ...firstItem,
      name: entry.name,
      size: totalSize,
      legacyFolder: entry.path || null,
      encrypted: Boolean(entry.encrypted),
      readOnly: true,
      source: "external",
      parts: matchedParts.length > 1 ? matchedParts : undefined,
      expectedParts: matchedParts.length > 1 ? entry.parts.length : undefined,
    });
  }

  // Keep any remaining unmapped channel messages visible too.
  for (const item of scanned) {
    const ch = String(item.channelId ?? "").replace(/^-100/, "");
    if (!consumedKeys.has(`${ch}:${item.id}`)) {
      result.push(item);
    }
  }

  return result;
}

export interface AvailableChannelInfo {
  channelId: string;
  accessHash: string;
  title: string;
  username?: string;
}

/**
 * Lists the user's own Telegram channels (excluding SkyLocker Drive itself)
 * so they can connect an existing Teldrive/storage channel as read-only.
 */
export async function listAvailableExternalChannels(
  onFloodWait?: (secondsLeft: number) => void,
  signal?: AbortSignal,
): Promise<AvailableChannelInfo[]> {
  const client = getActiveClient();
  if (!client) throw new Error("Not signed in to Telegram.");

  const dialogs = await withFloodWaitCountdown(onFloodWait, signal, async () => {
    return client.getDialogs({ limit: 150 });
  });

  const out: AvailableChannelInfo[] = [];
  for (const d of dialogs) {
    const entity = d.entity as any;
    if (!(entity instanceof Api.Channel)) continue;
    const title = String(entity.title || "").trim();
    if (!title || title === DRIVE_CHANNEL_TITLE) continue;
    if (entity.accessHash === undefined || entity.accessHash === null) continue;
    out.push({
      channelId: String(entity.id),
      accessHash: String(entity.accessHash),
      title,
      username: typeof entity.username === "string" ? entity.username : undefined,
    });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

export function buildExternalInputPeer(
  channelId: string,
  accessHash: string,
): Api.InputPeerChannel {
  return new Api.InputPeerChannel({
    channelId: bigInt(channelId),
    accessHash: bigInt(accessHash),
  });
}

function extractDocumentName(doc: Api.Document, fallbackId: number): string {
  for (const attr of doc.attributes ?? []) {
    if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
      return attr.fileName;
    }
  }
  const mime = String(doc.mimeType || "").toLowerCase();
  if (mime.includes("mp4")) return `video_${fallbackId}.mp4`;
  if (mime.includes("jpeg") || mime.includes("jpg")) return `image_${fallbackId}.jpg`;
  if (mime.includes("png")) return `image_${fallbackId}.png`;
  if (mime.includes("pdf")) return `document_${fallbackId}.pdf`;
  return `file_${fallbackId}`;
}

/**
 * Reads unencrypted documents from connected external Telegram channels (strictly read-only).
 * Never modifies, posts, or deletes anything inside the external channel.
 */
export async function scanExternalChannelFiles(
  configs: ExternalChannelConfig[],
  options?: {
    maxPerChannel?: number;
    onFloodWait?: (secondsLeft: number) => void;
    signal?: AbortSignal;
  },
): Promise<SavedFileItem[]> {
  if (configs.length === 0) return [];
  const client = getActiveClient();
  if (!client) return [];

  const maxPerChannel = options?.maxPerChannel ?? 120;
  const collected: SavedFileItem[] = [];

  for (const cfg of configs) {
    if (options?.signal?.aborted) break;
    try {
      const peer = buildExternalInputPeer(cfg.channelId, cfg.accessHash);
      const messages = await withFloodWaitCountdown(
        options?.onFloodWait,
        options?.signal,
        async () => {
          return client.getMessages(peer, { limit: maxPerChannel });
        },
      );

      for (const msg of messages) {
        if (!msg || !msg.media) continue;
        if (!(msg.media instanceof Api.MessageMediaDocument)) continue;
        const doc = msg.media.document;
        if (!(doc instanceof Api.Document)) continue;

        const name = extractDocumentName(doc, msg.id);
        const size = Number(doc.size ?? 0);
        if (!Number.isFinite(size) || size <= 0) continue;

        collected.push({
          id: msg.id,
          name,
          size,
          date: Number(msg.date ?? 0) * 1000,
          caption: typeof msg.message === "string" ? msg.message : "",
          legacyFolder: null,
          encrypted: false,
          message: msg,
          source: "external",
          readOnly: true,
          channelId: cfg.channelId,
          externalChannelTitle: cfg.title,
          externalAccessHash: cfg.accessHash,
        });
      }
    } catch (err) {
      console.warn(
        `[external-channel] could not scan "${cfg.title}":`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return collected;
}
