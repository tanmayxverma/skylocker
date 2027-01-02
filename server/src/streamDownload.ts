import type { Request, Response } from "express";
import type { AppConfig } from "./config.js";
import { getSharedBotClient, withFloodWaitOnce } from "./telegram/client.js";
import { runWithBotPool } from "./telegram/clientPool.js";
import { prefetchOrderedChunks } from "./streamPrefetch.js";
import {
  ENC_HEADER_SIZE,
  ENC_TAG_SIZE,
  decryptChunk,
  deriveFileKey,
  encryptedChunkRange,
  getFileEncryptionMasterKey,
  parseEncHeader,
  type EncHeader,
} from "./cryptoFile.js";

type DownloadClient = Pick<Awaited<ReturnType<typeof getSharedBotClient>>, "getMessages" | "iterDownload">;
type DownloadClientProvider = (label: "stream-download" | "stream-prefetch") => Promise<{
  client: DownloadClient;
  botId: string;
}>;

export function formatContentDisposition(fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const utf8Encoded = encodeURIComponent(fileName);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

const MAX_RANGE_BYTES = 32 * 1024 * 1024; // 32 MiB cap per single Range request for smooth 1080p/4K streaming

// Bounded in-memory LRU caches so video seeking/scrubbing serves instantly from RAM
// without re-fetching headers or 1 MiB chunks from Telegram (~96 MiB max for chunks).
const MSG_TTL_MS = 3 * 60 * 1000; // Short TTL so Telegram file_reference stays fresh across bots
const MAX_CACHED_MSGS = 256;
const MAX_CACHED_HEADERS = 256;
const MAX_CACHED_CHUNKS = 96; // 96 × 1 MiB max

const msgCache = new Map<string, { msg: any; expiresAt: number }>();
const headerCache = new Map<string, { header: EncHeader; key: Buffer }>();
const chunkCache = new Map<string, Buffer>();

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, max: number) {
  map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key);
  if (val === undefined) return undefined;
  map.delete(key);
  map.set(key, val);
  return val;
}

export function clearStreamCacheForMessage(channelId: string, messageId: number): void {
  const base = `${channelId}:${messageId}`;
  msgCache.delete(base);
  headerCache.delete(base);
  for (const k of Array.from(chunkCache.keys())) {
    if (k.startsWith(`${base}:`)) chunkCache.delete(k);
  }
}

export function parseSingleRange(
  header: string | undefined,
  totalSize: number,
): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return "invalid";

  let start: number;
  let end: number;

  if (!startStr && endStr) {
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return "invalid";
    if (start < 0 || start >= totalSize || end < start) return "invalid";
    end = Math.min(end, totalSize - 1);
  }

  // Cap single Range responses to keep streaming responsive and limit abusive requests.
  if (end - start + 1 > MAX_RANGE_BYTES) {
    end = Math.min(totalSize - 1, start + MAX_RANGE_BYTES - 1);
  }

  return { start, end };
}

export interface PartRef {
  main_message_id: number;
  backup_message_id: number;
  size?: number;
  index?: number;
}

export interface PlannedPartRead<T extends PartRef> {
  part: T;
  localStart: number;
  localEnd: number;
  partPlainSize: number;
}

/**
 * Maps a logical byte range [start, end] across ordered multi-part Telegram slices.
 * Handles single-part files and arbitrary cross-part HTTP Range requests cleanly.
 */
export function planPartReads<T extends PartRef>(
  parts: T[],
  start: number,
  end: number,
  fallbackTotalSize: number,
): PlannedPartRead<T>[] {
  const plan: PlannedPartRead<T>[] = [];
  let cursor = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const partPlainSize =
      typeof part.size === "number" && part.size > 0
        ? part.size
        : parts.length === 1
          ? fallbackTotalSize
          : 0;
    const partStart = cursor;
    const partEnd = partStart + partPlainSize - 1;
    cursor += partPlainSize;

    if (partPlainSize <= 0) continue;
    if (partEnd < start) continue;
    if (partStart > end) break;

    plan.push({
      part,
      localStart: Math.max(0, start - partStart),
      localEnd: Math.min(partPlainSize - 1, end - partStart),
      partPlainSize,
    });
  }

  return plan;
}

async function fetchPartMessage(
  client: DownloadClient,
  config: AppConfig,
  part: PartRef,
  botId = "default",
  forceRefresh = false,
): Promise<{ msg: any; cacheKey: string }> {
  const now = Date.now();
  const mainKey = `${config.mainChannelId}:${part.main_message_id}`;
  const mainMsgCacheKey = `${botId}:${mainKey}`;
  if (!forceRefresh) {
    const cachedMain = msgCache.get(mainMsgCacheKey);
    if (cachedMain && cachedMain.expiresAt > now) {
      return { msg: cachedMain.msg, cacheKey: mainKey };
    }
  }

  const mainFetched = await withFloodWaitOnce("getMessages main", () =>
    client.getMessages(config.mainChannelId, { ids: [part.main_message_id] }),
  );
  if (mainFetched[0]?.media) {
    lruSet(
      msgCache,
      mainMsgCacheKey,
      { msg: mainFetched[0], expiresAt: now + MSG_TTL_MS },
      MAX_CACHED_MSGS,
    );
    return { msg: mainFetched[0], cacheKey: mainKey };
  }

  if (part.backup_message_id <= 0) {
    throw new Error("Could not find file part message in Telegram.");
  }

  const backupKey = `${config.backupChannelId}:${part.backup_message_id}`;
  const backupMsgCacheKey = `${botId}:${backupKey}`;
  if (!forceRefresh) {
    const cachedBackup = msgCache.get(backupMsgCacheKey);
    if (cachedBackup && cachedBackup.expiresAt > now) {
      return { msg: cachedBackup.msg, cacheKey: backupKey };
    }
  }

  const backupFetched = await withFloodWaitOnce("getMessages backup", () =>
    client.getMessages(config.backupChannelId, { ids: [part.backup_message_id] }),
  );
  if (backupFetched[0]?.media) {
    lruSet(
      msgCache,
      backupMsgCacheKey,
      { msg: backupFetched[0], expiresAt: now + MSG_TTL_MS },
      MAX_CACHED_MSGS,
    );
    return { msg: backupFetched[0], cacheKey: backupKey };
  }

  throw new Error("Could not find file part message in Telegram.");
}

export async function streamTelegramFile(options: {
  req: Request;
  res: Response;
  config: AppConfig;
  fileName: string;
  totalSize: number;
  part?: PartRef;
  parts?: PartRef[];
  parsedRange: { start: number; end: number } | null;
  encrypted?: boolean;
  inline?: boolean;
  contentType?: string;
  cacheControl?: string;
  onBeforeStream?: () => void;
  /** Allows offline transport regression tests without a Telegram connection. */
  getClient?: DownloadClientProvider;
}): Promise<void> {
  const {
    req: _req,
    res,
    config,
    fileName,
    totalSize,
    part,
    parts,
    parsedRange,
    encrypted = false,
    inline = false,
    contentType = "application/octet-stream",
    cacheControl = "no-store",
    onBeforeStream,
    getClient,
  } = options;

  const orderedParts = parts && parts.length > 0 ? parts : part ? [part] : [];
  if (orderedParts.length === 0) {
    if (!res.headersSent) res.status(404).json({ error: "File data is missing." });
    return;
  }

  const abortController = new AbortController();
  // Use res.on("close") guarded by !writableEnded so GET request end never aborts prematurely.
  const onClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.on("close", onClose);

  try {
    // Route download/streaming across the least-busy healthy bot in the warm pool.
    // Always fetch message handles with the same botId so file_reference matches that bot.
    const provideClient = getClient ?? ((label) => runWithBotPool(config, label, async (client, botId) => ({
      client, botId,
    }), { signal: abortController.signal }));
    const { client, botId } = await provideClient("stream-download");
    const start = parsedRange ? parsedRange.start : 0;
    const end = parsedRange ? parsedRange.end : totalSize - 1;
    const contentLength = end - start + 1;

    const planned = planPartReads(orderedParts, start, end, totalSize);
    if (planned.length === 0) {
      throw new Error("Requested byte range does not match stored file parts.");
    }

    const resolved: Array<{ slice: PlannedPartRead<PartRef>; msg: any; cacheKey: string }> = [];
    for (const slice of planned) {
      const { msg, cacheKey } = await fetchPartMessage(client, config, slice.part, botId);
      resolved.push({ slice, msg, cacheKey });
    }

    onBeforeStream?.();

    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Length", String(contentLength));
    res.setHeader(
      "Content-Disposition",
      inline
        ? formatContentDisposition(fileName).replace(/^attachment;/, "inline;")
        : formatContentDisposition(fileName),
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", cacheControl);
    if (inline) {
      res.setHeader("Content-Security-Policy", "sandbox");
    }

    if (parsedRange) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
    } else {
      res.status(200);
    }

    let written = 0;
    let partWriteLimit = 0;
    const writeWithBackpressure = async (buf: Buffer) => {
      if (abortController.signal.aborted || buf.length === 0) return;
      if (written + buf.length > contentLength || written + buf.length > partWriteLimit) {
        throw new Error("Telegram stream exceeded the requested byte count.");
      }
      written += buf.length;
      if (!res.write(buf)) {
        await new Promise<void>((resolve) => {
          const onDrain = () => {
            res.removeListener("close", onClose);
            resolve();
          };
          const onClose = () => {
            res.removeListener("drain", onDrain);
            resolve();
          };
          res.once("drain", onDrain);
          res.once("close", onClose);
        });
      }
    };

    const masterKey = getFileEncryptionMasterKey(config.dbBackupKey);

    for (const { slice, msg, cacheKey } of resolved) {
      if (abortController.signal.aborted) return;
      const { localStart, localEnd, partPlainSize } = slice;
      partWriteLimit = written + localEnd - localStart + 1;
      const finishPart = () => {
        if (!abortController.signal.aborted && written !== partWriteLimit) {
          throw new Error("Telegram stream ended before the requested part bytes were received.");
        }
      };

      if (encrypted) {
        let headerEntry = lruGet(headerCache, cacheKey);

        // Single-pass optimization: if reading a contiguous multi-chunk range starting at chunk 0,
        // stream header + all needed encrypted chunks in ONE single Telegram iterDownload!
        const readRangeStartOffset = headerEntry
          ? encryptedChunkRange(
              Math.floor(localStart / headerEntry.header.chunkPlainSize),
              partPlainSize,
              headerEntry.header.chunkPlainSize,
            ).offset
          : 0;

        // Check if every requested chunk is already warm in LRU cache (instant ~1ms serve!).
        if (headerEntry) {
          const firstC = Math.floor(localStart / headerEntry.header.chunkPlainSize);
          const lastC = Math.floor(localEnd / headerEntry.header.chunkPlainSize);
          let allCached = true;
          for (let idx = firstC; idx <= lastC; idx++) {
            if (!chunkCache.has(`${cacheKey}:${idx}`)) {
              allCached = false;
              break;
            }
          }
          if (allCached) {
            for (let idx = firstC; idx <= lastC; idx++) {
              if (abortController.signal.aborted) break;
              let plainChunk = lruGet(chunkCache, `${cacheKey}:${idx}`)!;
              const chunkPlainStart = idx * headerEntry.header.chunkPlainSize;
              const s = Math.max(0, localStart - chunkPlainStart);
              const e = Math.min(plainChunk.length, localEnd - chunkPlainStart + 1);
              if (s > 0 || e < plainChunk.length) plainChunk = plainChunk.subarray(s, e);
              await writeWithBackpressure(plainChunk);
            }
            finishPart();
            continue;
          }

          // Parallel chunk prefetch across healthy pool bots (bounded window of 3 chunks)
          // when the encrypted header is already cached and multiple chunks are needed.
          const indices: number[] = [];
          for (let idx = firstC; idx <= lastC; idx++) indices.push(idx);
          const prefetchParallel = Math.max(
            1,
            Math.min(4, Number(process.env.DOWNLOAD_PREFETCH_PARALLEL || 3)),
          );
          if (indices.length >= 2 && prefetchParallel >= 2) {
            const { header, key } = headerEntry;
            for await (const { index: idx, value: plainChunk } of prefetchOrderedChunks(
              indices,
              async (chunkIdx) => {
                const cached = lruGet(chunkCache, `${cacheKey}:${chunkIdx}`);
                if (cached) return cached;

                const rangeInfo = encryptedChunkRange(
                  chunkIdx,
                  partPlainSize,
                  header.chunkPlainSize,
                );
                const cAligned = Math.floor(rangeInfo.offset / 4096) * 4096;
                let cSkip = rangeInfo.offset - cAligned;
                const chunks: Buffer[] = [];
                let collected = 0;

                const { client: workerClient, botId: workerBotId } = await provideClient("stream-prefetch");
                const { msg: workerMsg } = await fetchPartMessage(
                  workerClient,
                  config,
                  slice.part,
                  workerBotId,
                );
                for await (const raw of workerClient.iterDownload(workerMsg, {
                  offset: cAligned,
                  limit: rangeInfo.length + cSkip,
                  signal: abortController.signal,
                })) {
                  if (abortController.signal.aborted) break;
                  let piece = raw;
                  if (cSkip > 0) {
                    if (piece.length <= cSkip) {
                      cSkip -= piece.length;
                      continue;
                    }
                    piece = piece.subarray(cSkip);
                    cSkip = 0;
                  }
                  const need = rangeInfo.length - collected;
                  if (piece.length > need) piece = piece.subarray(0, need);
                  chunks.push(Buffer.from(piece));
                  collected += piece.length;
                  if (collected >= rangeInfo.length) break;
                }
                const encBuf = Buffer.concat(chunks, collected);
                const decrypted = decryptChunk(key, header, chunkIdx, encBuf);
                lruSet(chunkCache, `${cacheKey}:${chunkIdx}`, decrypted, MAX_CACHED_CHUNKS);
                return decrypted;
              },
              prefetchParallel,
            )) {
              if (abortController.signal.aborted) break;
              const chunkPlainStart = idx * header.chunkPlainSize;
              const s = Math.max(0, localStart - chunkPlainStart);
              const e = Math.min(plainChunk.length, localEnd - chunkPlainStart + 1);
              await writeWithBackpressure(
                s > 0 || e < plainChunk.length ? plainChunk.subarray(s, e) : plainChunk,
              );
            }
            finishPart();
            continue;
          }
        }

        const alignedOffset = Math.floor(readRangeStartOffset / 4096) * 4096;
        let skip = readRangeStartOffset - alignedOffset;
        let pending = Buffer.alloc(0);
        let needHeader = !headerEntry;
        let currentIdx = headerEntry
          ? Math.floor(localStart / headerEntry.header.chunkPlainSize)
          : 0;
        let lastIdx = headerEntry
          ? Math.floor(localEnd / headerEntry.header.chunkPlainSize)
          : Number.POSITIVE_INFINITY;

        const iterLimit = headerEntry
          ? (() => {
              const endInfo = encryptedChunkRange(
                lastIdx,
                partPlainSize,
                headerEntry.header.chunkPlainSize,
              );
              return endInfo.offset + endInfo.length - alignedOffset;
            })()
          : undefined;

        const iter = client.iterDownload(msg, {
          offset: alignedOffset,
          ...(iterLimit !== undefined ? { limit: iterLimit } : {}),
          signal: abortController.signal,
        });

        for await (const raw of iter) {
          if (abortController.signal.aborted || currentIdx > lastIdx) break;
          let chunk = raw;
          if (skip > 0) {
            if (chunk.length <= skip) {
              skip -= chunk.length;
              continue;
            }
            chunk = chunk.subarray(skip);
            skip = 0;
          }
          pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);

          if (needHeader) {
            if (pending.length < ENC_HEADER_SIZE) continue;
            const headerBuf = pending.subarray(0, ENC_HEADER_SIZE);
            pending = pending.subarray(ENC_HEADER_SIZE);
            const header = parseEncHeader(headerBuf);
            const key = deriveFileKey(masterKey, header.salt);
            headerEntry = { header, key };
            lruSet(headerCache, cacheKey, headerEntry, MAX_CACHED_HEADERS);
            needHeader = false;
            lastIdx = Math.floor(localEnd / header.chunkPlainSize);
          }

          const { header, key } = headerEntry!;
          while (currentIdx <= lastIdx) {
            const plainStart = currentIdx * header.chunkPlainSize;
            const plainLen = Math.min(header.chunkPlainSize, partPlainSize - plainStart);
            const encLen = ENC_TAG_SIZE + plainLen;
            if (pending.length < encLen) break;

            const encChunk = pending.subarray(0, encLen);
            pending = pending.subarray(encLen);

            const plainChunk = decryptChunk(key, header, currentIdx, encChunk);
            lruSet(chunkCache, `${cacheKey}:${currentIdx}`, plainChunk, MAX_CACHED_CHUNKS);

            // Emit only chunks intersecting [localStart, localEnd].
            const chunkEnd = plainStart + plainChunk.length - 1;
            if (chunkEnd >= localStart && plainStart <= localEnd) {
              const s = Math.max(0, localStart - plainStart);
              const e = Math.min(plainChunk.length, localEnd - plainStart + 1);
              await writeWithBackpressure(
                s > 0 || e < plainChunk.length ? plainChunk.subarray(s, e) : plainChunk,
              );
            }
            currentIdx++;
          }
          // Do not pull an extra transport chunk once the requested range is complete.
          if (currentIdx > lastIdx) break;
        }
      } else {
        const alignedOffset = Math.floor(localStart / 4096) * 4096;
        let toSkip = localStart - alignedOffset;
        let remaining = localEnd - localStart + 1;

        for await (const chunk of client.iterDownload(msg, {
          offset: alignedOffset,
          limit: remaining + toSkip,
          signal: abortController.signal,
        })) {
          if (abortController.signal.aborted || remaining <= 0) break;

          let data = chunk;
          if (toSkip > 0) {
            if (data.length <= toSkip) {
              toSkip -= data.length;
              continue;
            }
            data = data.subarray(toSkip);
            toSkip = 0;
          }
          if (data.length > remaining) {
            data = data.subarray(0, remaining);
          }

          remaining -= data.length;
          await writeWithBackpressure(data);
          if (remaining === 0) break;
        }
      }
      finishPart();
    }

    if (abortController.signal.aborted) return;
    if (written !== contentLength) {
      throw new Error("Telegram stream ended before the declared Content-Length was received.");
    }
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (abortController.signal.aborted) return;
    console.error("[download] error:", err instanceof Error ? err.message : err);
    if (!res.headersSent) {
      // Before any bytes were sent, return an ordinary JSON error rather than
      // retaining the attempted file's Content-Length or range headers.
      for (const header of ["Content-Length", "Content-Range", "Content-Disposition", "Content-Type", "Accept-Ranges"]) {
        res.removeHeader(header);
      }
      res.setHeader("Cache-Control", "no-store");
      res.status(502).json({ error: "Could not download the complete file from Telegram." });
    } else {
      // Once a response begins, never restart from the beginning or end a
      // short response as if it succeeded. The client can retry the download.
      res.destroy();
    }
  } finally {
    abortController.abort();
    res.removeListener("close", onClose);
  }
}
