import { useEffect, useState } from "react";
import type { FileItem } from "./api.ts";
import { RichTextViewer, ZipEntriesViewer, parseZipEntries, type ZipEntryInfo } from "./ui/RichViewer.tsx";
import { SmartVideoPlayer } from "./ui/SmartVideoPlayer.tsx";
import { PdfReader } from "./ui/PdfReader.tsx";
import { captureCanvasThumb, getCachedThumb, setCachedThumb } from "./ui/thumbCache.ts";
import { getExtBadge } from "./ui/FolderCardArt.tsx";

function formatPreviewSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

interface PreviewModalProps {
  file: FileItem;
  onClose: () => void;
  onDownload: (file: FileItem) => void;
  onPrev?: () => void;
  onNext?: () => void;
}

export function getPreviewKind(
  file: FileItem,
): "image" | "video" | "audio" | "pdf" | "text" | "zip" | null {
  const mime = (file.mimeType || "").toLowerCase();
  const ext = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";

  if (
    ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mime) ||
    ["jpg", "jpeg", "png", "gif", "webp"].includes(ext)
  ) {
    return "image";
  }
  if (
    ["video/mp4", "video/webm", "video/x-matroska", "video/ogg"].includes(mime) ||
    ["mp4", "m4v", "webm", "mov", "mkv", "ogv"].includes(ext)
  ) {
    return "video";
  }
  if (
    mime === "audio/mpeg" ||
    ["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)
  ) {
    return "audio";
  }
  if (mime === "application/pdf" || ext === "pdf") {
    return "pdf";
  }
  if (["txt", "md", "csv", "json", "log"].includes(ext)) {
    return "text";
  }
  if (ext === "zip" || mime === "application/zip") {
    return "zip";
  }
  return null;
}

export default function PreviewModal({
  file,
  onClose,
  onDownload,
  onPrev,
  onNext,
}: PreviewModalProps) {
  const kind = getPreviewKind(file);
  const previewUrl = `/api/files/${file.id}/preview`;
  const absolutePreviewUrl =
    typeof window !== "undefined" ? `${window.location.origin}${previewUrl}` : previewUrl;

  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [zipEntries, setZipEntries] = useState<ZipEntryInfo[] | null>(null);
  const [zipError, setZipError] = useState<string | null>(null);
  const imgCacheKey = `cloud:img:${file.id}:${file.size}`;
  const [cachedImg, setCachedImg] = useState<string | null>(() => getCachedThumb(imgCacheKey));
  const [fullImgLoaded, setFullImgLoaded] = useState(false);

  useEffect(() => {
    setCachedImg(getCachedThumb(imgCacheKey));
    setFullImgLoaded(false);
  }, [imgCacheKey]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft" && onPrev) onPrev();
      else if (e.key === "ArrowRight" && onNext) onNext();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onPrev, onNext]);

  useEffect(() => {
    setTextContent(null);
    setTextError(null);
    if (kind !== "text") return;
    let active = true;
    fetch(previewUrl, { credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) throw new Error("Could not load text preview.");
        return res.text();
      })
      .then((text) => {
        if (active) setTextContent(text.slice(0, 100_000));
      })
      .catch((err) => {
        if (active) {
          setTextError(err instanceof Error ? err.message : "Preview failed.");
        }
      });
    return () => {
      active = false;
    };
  }, [kind, previewUrl]);

  useEffect(() => {
    setZipEntries(null);
    setZipError(null);
    if (kind !== "zip") return;
    if (file.size > 25 * 1024 * 1024) {
      setZipError("Archive is larger than 25 MB. Use Download to inspect it.");
      return;
    }
    let active = true;
    fetch(previewUrl, { credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) throw new Error("Could not read ZIP archive.");
        return new Uint8Array(await res.arrayBuffer());
      })
      .then((bytes) => {
        if (active) setZipEntries(parseZipEntries(bytes));
      })
      .catch((err) => {
        if (active) setZipError(err instanceof Error ? err.message : "Could not read ZIP.");
      });
    return () => {
      active = false;
    };
  }, [kind, previewUrl, file.size]);

  return (
    <div
      className="fixed inset-0 z-50 bg-[#050507]/90 backdrop-blur-md flex items-center justify-center p-3 sm:p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${file.name}`}
    >
      <div
        className="w-full max-w-5xl max-h-[92vh] rounded-[22px] border border-white/[0.08] bg-[#0E0E11] shadow-[0_32px_90px_rgba(0,0,0,0.75)] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 sm:px-5 py-3 border-b border-white/[0.07] bg-[#121215] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="inline-flex shrink-0 items-center justify-center rounded-[7px] bg-white/[0.08] border border-white/[0.08] px-2 py-1 text-[10px] font-bold tracking-wide text-[#D4D4D8]">
              {getExtBadge(file.name)}
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-medium text-[#F4F4F5] truncate leading-tight">
                {file.name}
              </h2>
              <p className="text-[11px] text-[#8A8A93] tabular-nums leading-tight mt-0.5">
                {formatPreviewSize(file.size)}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {onPrev || onNext ? (
              <div className="flex items-center gap-1 mr-1 rounded-full border border-white/[0.08] bg-[#0A0A0D] p-0.5">
                <button
                  type="button"
                  onClick={onPrev}
                  disabled={!onPrev}
                  aria-label="Previous file"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-full text-xs text-[#D4D4D8] hover:bg-white/[0.1] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors"
                >
                  &larr;
                </button>
                <button
                  type="button"
                  onClick={onNext}
                  disabled={!onNext}
                  aria-label="Next file"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-full text-xs text-[#D4D4D8] hover:bg-white/[0.1] disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors"
                >
                  &rarr;
                </button>
              </div>
            ) : null}
            <button
              type="button"
              onClick={() => onDownload(file)}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0A66F5] px-3.5 text-xs font-medium text-white hover:bg-[#1E75FF] cursor-pointer transition-colors"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-3.5 w-3.5" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" />
              </svg>
              <span>Download</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.04] text-[#D4D4D8] hover:bg-white/[0.12] hover:text-white cursor-pointer transition-colors"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden="true">
                <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto bg-[#060608] flex flex-col items-center justify-center p-3 sm:p-5 min-h-[280px]">
          {kind === "image" ? (
            <div className="relative flex items-center justify-center w-full max-h-[72vh] overflow-hidden rounded-[12px]">
              {cachedImg && !fullImgLoaded ? (
                <img
                  src={cachedImg}
                  alt={file.name}
                  className="max-w-full max-h-[72vh] object-contain rounded-[12px] blur-[3px] scale-[1.01]"
                />
              ) : null}
              <img
                src={previewUrl}
                alt={file.name}
                decoding="async"
                onLoad={(e) => {
                  setFullImgLoaded(true);
                  if (!cachedImg) {
                    const img = e.currentTarget;
                    const thumb = captureCanvasThumb(img, img.naturalWidth, img.naturalHeight, 320);
                    if (thumb) {
                      setCachedThumb(imgCacheKey, thumb);
                      setCachedImg(thumb);
                    }
                  }
                }}
                className={`max-w-full max-h-[72vh] object-contain rounded-[12px] transition-opacity duration-300 ${
                  fullImgLoaded
                    ? "opacity-100"
                    : cachedImg
                      ? "opacity-0 absolute inset-0 m-auto"
                      : "opacity-100"
                }`}
              />
            </div>
          ) : kind === "video" ? (
            <SmartVideoPlayer
              src={previewUrl}
              name={file.name}
              posterCacheKey={`cloud:vid:${file.id}:${file.size}`}
              externalUrl={absolutePreviewUrl}
              onDownload={() => onDownload(file)}
            />
          ) : kind === "audio" ? (
            <div className="w-full max-w-md py-8">
              <audio src={previewUrl} controls className="w-full" />
            </div>
          ) : kind === "pdf" ? (
            <div className="w-full h-[74vh]">
              <PdfReader
                url={previewUrl}
                fileKey={`cloud_${file.id}_${file.size}`}
                fileName={file.name}
                downloadUrl={`/api/files/${file.id}/download`}
              />
            </div>
          ) : kind === "text" ? (
            textError ? (
              <p className="text-sm text-[#FF9B9B]">{textError}</p>
            ) : textContent === null ? (
              <p className="text-sm text-[#9A9A9A]">Loading preview...</p>
            ) : (
              <RichTextViewer name={file.name} text={textContent} />
            )
          ) : kind === "zip" ? (
            zipError ? (
              <p className="text-sm text-[#FF9B9B]">{zipError}</p>
            ) : zipEntries === null ? (
              <p className="text-sm text-[#9A9A9A]">Reading archive contents...</p>
            ) : (
              <ZipEntriesViewer entries={zipEntries} />
            )
          ) : (
            <p className="text-sm text-[#9A9A9A]">
              Preview is not available for this file type. Use Download to open it.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
