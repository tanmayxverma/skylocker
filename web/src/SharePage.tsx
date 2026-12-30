import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  fetchPublicShare,
  reportShareLink,
  unlockPublicShare,
  type PublicFolderInfo,
  type PublicFolderItem,
  type PublicShareInfo,
} from "./api.ts";
import { FileIcon } from "./ui/FileIcon.tsx";
import { PdfReader } from "./ui/PdfReader.tsx";
import { RollText } from "./ui/RollText.tsx";
import { LoadingDots } from "./ui/LoadingDots.tsx";
import { verifyFolderPassphrase } from "./ui/EncryptedFolderModals.tsx";
import { CLOUD_ENABLED } from "./config.ts";

const NEVER_EXPIRES_AT = 253402300799000;

function formatShareExpiry(expiresAt: number, neverExpires?: boolean): string {
  if (neverExpires || expiresAt >= NEVER_EXPIRES_AT) return "Never expires";
  return `Expires ${new Date(expiresAt).toLocaleString()}`;
}

interface SharePageProps {
  token: string;
}

type PreviewKind = "image" | "video" | "audio" | "pdf" | "text";

function getPreviewKindByNameMime(
  name: string,
  mimeType?: string | null,
): PreviewKind | null {
  const mime = (mimeType || "").toLowerCase();
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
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
  if (["txt", "md", "csv", "json", "log"].includes(ext) || mime.startsWith("text/plain")) {
    return "text";
  }
  return null;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

interface ActivePreview {
  name: string;
  kind: PreviewKind;
  src: string;
  isObjectUrl: boolean;
  downloadHref?: string;
}

export default function SharePage({ token }: SharePageProps) {
  const [info, setInfo] = useState<PublicShareInfo | null>(null);
  const [folderInfo, setFolderInfo] = useState<PublicFolderInfo | null>(null);
  const [needsPassword, setNeedsPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Per-file E2EE unlock state
  const [e2eePass, setE2eePass] = useState("");
  const [e2eeShow, setE2eeShow] = useState(false);
  const [e2eeBusy, setE2eeBusy] = useState(false);
  const [e2eeProgress, setE2eeProgress] = useState<number>(0);

  // Encrypted folder passphrase gate (held in memory only — never sent to server)
  const [folderPassInput, setFolderPassInput] = useState("");
  const [folderPassShow, setFolderPassShow] = useState(false);
  const [folderPassBusy, setFolderPassBusy] = useState(false);
  const [folderUnlockedPass, setFolderUnlockedPass] = useState<string | null>(null);

  // Shared folder search & per-item decryption state
  const [folderSearch, setFolderSearch] = useState("");
  const [itemBusyId, setItemBusyId] = useState<string | null>(null);
  const [itemProgress, setItemProgress] = useState<number>(0);
  const [itemError, setItemError] = useState<string | null>(null);
  const [revealedNames, setRevealedNames] = useState<Record<string, string>>({});

  // Inline preview modal for shared folder items
  const [preview, setPreview] = useState<ActivePreview | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const mediaElRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);

  const [showReport, setShowReport] = useState(false);
  const [reason, setReason] = useState("");
  const [reporting, setReporting] = useState(false);
  const [reportDone, setReportDone] = useState<string | null>(null);

  const closePreview = useCallback(() => {
    const el = mediaElRef.current;
    if (el) {
      el.pause();
      el.removeAttribute("src");
      el.load();
      mediaElRef.current = null;
    }
    setPreview((prev) => {
      if (prev?.isObjectUrl) URL.revokeObjectURL(prev.src);
      return null;
    });
    setPreviewText(null);
  }, []);

  useEffect(() => {
    return () => {
      const el = mediaElRef.current;
      if (el) {
        el.pause();
        el.removeAttribute("src");
        el.load();
        mediaElRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePreview();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview, closePreview]);

  useEffect(() => {
    if (!preview || preview.kind !== "text") {
      setPreviewText(null);
      return;
    }
    const controller = new AbortController();
    fetch(preview.src, {
      credentials: "same-origin",
      signal: controller.signal,
      headers: { Range: "bytes=0-199999" },
    })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error("Could not load preview."))))
      .then((t) => {
        if (!controller.signal.aborted) setPreviewText(t.slice(0, 200_000));
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreviewText("Could not load text preview.");
      });
    return () => {
      controller.abort();
    };
  }, [preview]);

  const loadShare = useCallback(async () => {
    if (!CLOUD_ENABLED) {
      setLoading(false);
      return;
    }
    try {
      const status = await fetchPublicShare(token);
      if (status.requiresPassword && !status.unlocked) {
        setNeedsPassword(true);
        setInfo(null);
        setFolderInfo(null);
      } else if (status.kind === "folder" && status.folder) {
        setNeedsPassword(false);
        setInfo(null);
        setFolderInfo(status.folder);
      } else {
        setNeedsPassword(false);
        setFolderInfo(null);
        setInfo(status.file ?? null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Share link not available.");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadShare();
  }, [loadShare]);

  async function handleUnlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setUnlocking(true);
    setError(null);
    try {
      await unlockPublicShare(token, password);
      setPassword("");
      setLoading(true);
      await loadShare();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Wrong password.");
    } finally {
      setUnlocking(false);
    }
  }

  async function handleFolderUnlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!folderInfo?.encVerify) return;
    if (folderPassInput.length < 4) {
      setError("Enter the passphrase (at least 4 characters).");
      return;
    }
    setFolderPassBusy(true);
    setError(null);
    const ok = await verifyFolderPassphrase(folderInfo.encVerify, folderPassInput);
    setFolderPassBusy(false);
    if (!ok) {
      setError("Wrong passphrase for this folder.");
      return;
    }
    setFolderUnlockedPass(folderPassInput);
    setFolderPassInput("");
  }

  async function handleReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reason.trim()) return;
    setReporting(true);
    setError(null);
    try {
      const message = await reportShareLink(token, reason.trim());
      setReportDone(message);
      setInfo(null);
      setNeedsPassword(false);
      setShowReport(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send report.");
    } finally {
      setReporting(false);
    }
  }

  async function fetchAndDecrypt(
    url: string,
    expectedSize: number,
    passphrase: string,
    onProgress: (pct: number) => void,
  ): Promise<{ blob: Blob; name: string; type: string }> {
    const response = await fetch(url, {
      method: "GET",
      credentials: "same-origin",
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error || "Could not download encrypted file.");
    }
    const total = Number(response.headers.get("content-length") || 0) || expectedSize;
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.byteLength;
          onProgress(Math.min(100, Math.round((loaded / Math.max(1, total)) * 100)));
        }
      }
    } else {
      chunks.push(new Uint8Array(await response.arrayBuffer()));
      onProgress(100);
    }

    const fullLen = chunks.reduce((s, c) => s + c.byteLength, 0);
    const joined = new Uint8Array(fullLen);
    let pos = 0;
    for (const c of chunks) {
      joined.set(c, pos);
      pos += c.byteLength;
    }

    const { decryptBytesInBrowser } = await import("./telegram/e2ee.ts");
    const decrypted = await decryptBytesInBrowser(joined, passphrase);
    const type = decrypted.meta.type || "application/octet-stream";
    return {
      blob: new Blob([decrypted.bytes as BlobPart], { type }),
      name: decrypted.meta.name || "unlocked-file",
      type,
    };
  }

  async function handleE2eeDownload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!info || e2eeBusy) return;
    if (e2eePass.length < 4) {
      setError("Enter the passphrase (at least 4 characters).");
      return;
    }
    setE2eeBusy(true);
    setE2eeProgress(0);
    setError(null);
    try {
      const dec = await fetchAndDecrypt(
        `/api/shares/${encodeURIComponent(token)}/download`,
        info.size,
        e2eePass,
        setE2eeProgress,
      );
      const url = URL.createObjectURL(dec.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = dec.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setE2eePass("");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Wrong passphrase — please try again.",
      );
    } finally {
      setE2eeBusy(false);
    }
  }

  async function handleEncryptedFolderItemAction(
    item: PublicFolderItem,
    mode: "download" | "preview",
  ) {
    if (!folderUnlockedPass || itemBusyId) return;
    setItemBusyId(item.id);
    setItemProgress(0);
    setItemError(null);
    try {
      const dec = await fetchAndDecrypt(
        `/api/shares/${encodeURIComponent(token)}/items/${encodeURIComponent(item.id)}/download`,
        item.size,
        folderUnlockedPass,
        setItemProgress,
      );
      setRevealedNames((prev) => ({ ...prev, [item.id]: dec.name }));

      if (mode === "preview") {
        const kind = getPreviewKindByNameMime(dec.name, dec.type);
        if (kind) {
          const objUrl = URL.createObjectURL(dec.blob);
          setPreview({
            name: dec.name,
            kind,
            src: objUrl,
            isObjectUrl: true,
          });
          return;
        }
      }

      const url = URL.createObjectURL(dec.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = dec.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setItemError(err instanceof Error ? err.message : "Could not decrypt file.");
    } finally {
      setItemBusyId(null);
    }
  }

  function handleDownloadAll() {
    if (!folderInfo || folderInfo.allowDownload === false) return;
    const plainItems = folderInfo.items.filter((it) => !it.clientEncrypted);
    plainItems.forEach((it, idx) => {
      window.setTimeout(() => {
        const a = document.createElement("a");
        a.href = `/api/shares/${encodeURIComponent(token)}/items/${encodeURIComponent(it.id)}/download`;
        a.download = it.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }, idx * 350);
    });
  }

  const isFolderLocked =
    Boolean(folderInfo?.encrypted) &&
    Boolean(folderInfo?.encVerify) &&
    !folderUnlockedPass;

  const showWideCard = Boolean(folderInfo) && !isFolderLocked && !needsPassword;

  const filteredItems = useMemo(() => {
    if (!folderInfo) return [];
    const q = folderSearch.trim().toLowerCase();
    if (!q) return folderInfo.items;
    return folderInfo.items.filter((item) => {
      const displayName = item.clientEncrypted
        ? revealedNames[item.id] || ""
        : item.name;
      return displayName.toLowerCase().includes(q);
    });
  }, [folderInfo, folderSearch, revealedNames]);

  const folderDisplayTitle = folderInfo?.label?.trim() || folderInfo?.name || "Shared folder";
  const showFolderSubtitle =
    Boolean(folderInfo?.label?.trim()) &&
    folderInfo?.label?.trim().toLowerCase() !== folderInfo?.name.toLowerCase();

  return (
    <div className="min-h-screen bg-[var(--color-page)] text-[var(--color-ink)] flex flex-col justify-center items-center px-5 py-12">
      <div
        className={`w-full transition-all ${showWideCard ? "max-w-[680px]" : "max-w-[440px]"} space-y-6`}
      >
        {/* Brand */}
        <a
          href="/"
          className="flex items-center justify-center gap-2 font-display font-semibold text-lg tracking-tight text-[var(--color-ink)] hover:opacity-85 transition-opacity"
        >
          <span
            className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#0A66F5] text-[#F2F2F2]"
            aria-hidden="true"
          >
            <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5">
              <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
            </svg>
          </span>
          <span>SkyLocker</span>
        </a>

        {/* Clean matte card with crisp blue top accent */}
        <div className="relative rounded-[20px] border border-[#262626] bg-[#141414] overflow-hidden shadow-2xl">
          <div className="h-[2px] w-full bg-[#0A66F5]" aria-hidden="true" />

          <div className="relative z-10 p-7 sm:p-9 space-y-6">
            {!CLOUD_ENABLED ? (
              <div className="text-center space-y-4 py-2">
                <div className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-[16px] bg-[#0B0B0B]/70 border border-[#2A2A2A] text-[#6BA5FF]">
                  <svg viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5" aria-hidden="true">
                    <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                  </svg>
                </div>
                <span className="inline-flex rounded-full border border-[#FFB020]/35 bg-[#FFB020]/10 px-3 py-1 text-[11px] font-medium text-[#FFD59A]">
                  Under development
                </span>
                <h1 className="font-display font-semibold text-2xl text-[#F2F2F2]">
                  Share links are coming soon
                </h1>
                <p className="text-sm text-[#9A9A9A] leading-relaxed">
                  Right now, you can store, preview, and download files directly in your own Telegram.
                </p>
                <a
                  href="/"
                  className="inline-flex w-full items-center justify-center rounded-[14px] bg-[#0A66F5] text-[#F2F2F2] px-5 py-3 text-sm font-medium hover:bg-[#1E75FF] transition-colors"
                >
                  <RollText>Go home</RollText>
                </a>
              </div>
            ) : loading ? (
              <p className="text-sm text-[#9A9A9A] text-center py-6">Loading share...</p>
            ) : reportDone ? (
              <div className="rounded-[14px] border border-[#FFB020]/35 bg-[#FFB020]/10 p-4 text-sm text-[#FFD59A] text-center leading-relaxed">
                {reportDone}
              </div>
            ) : needsPassword ? (
              <form onSubmit={(e) => void handleUnlock(e)} className="space-y-4">
                <div className="text-center space-y-2">
                  <div className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-[14px] border border-[#0A66F5]/25 bg-[#0A66F5]/12 text-[#3B82F6]">
                    <svg viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5" aria-hidden="true">
                      <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                    </svg>
                  </div>
                  <h1 className="font-display font-semibold text-xl text-[#F2F2F2]">
                    Password required
                  </h1>
                  <p className="text-xs text-[#9A9A9A]">
                    Enter the link password to continue.
                  </p>
                </div>

                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter share password"
                  className="w-full rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 py-2.5 text-sm text-[#F2F2F2] placeholder:text-[#666] focus:border-[#0A66F5] focus:outline-none"
                />

                {error ? (
                  <div
                    role="alert"
                    className="rounded-[12px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/12 px-3.5 py-2.5 text-xs text-[#FF9B9B]"
                  >
                    {error}
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={unlocking}
                  className="w-full rounded-[12px] bg-[#0A66F5] text-[#F2F2F2] px-5 py-3 text-sm font-medium hover:bg-[#1E75FF] disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <RollText>{unlocking ? "Unlocking..." : "Unlock"}</RollText>
                </button>
              </form>
            ) : error && !info && !folderInfo ? (
              <div
                role="alert"
                className="rounded-[14px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/12 p-4 text-sm text-[#FF9B9B] text-center"
              >
                {error}
              </div>
            ) : folderInfo && isFolderLocked ? (
              <form onSubmit={(e) => void handleFolderUnlock(e)} className="space-y-4">
                <div className="text-center space-y-2">
                  <span className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-[14px] border border-[#0A66F5]/25 bg-[#0A66F5]/12 text-[#3B82F6]">
                    <svg viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5" aria-hidden="true">
                      <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                    </svg>
                  </span>
                  <h1 className="font-display font-semibold text-xl text-[#F2F2F2] break-words">
                    {folderDisplayTitle}
                  </h1>
                  <p className="text-xs text-[#9A9A9A]">
                    Enter this folder&apos;s passphrase to access its contents.
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type={folderPassShow ? "text" : "password"}
                    value={folderPassInput}
                    onChange={(e) => {
                      setFolderPassInput(e.target.value);
                      setError(null);
                    }}
                    placeholder="Folder passphrase"
                    autoFocus
                    minLength={4}
                    required
                    className="flex-1 min-w-0 rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 py-2.5 text-sm text-[#F2F2F2] placeholder:text-[#666] focus:border-[#0A66F5] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setFolderPassShow((v) => !v)}
                    className="shrink-0 rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 py-2.5 text-xs font-medium text-[#D4D4D4] hover:bg-[#1F1F1F] cursor-pointer"
                  >
                    {folderPassShow ? "Hide" : "Show"}
                  </button>
                </div>

                {error ? (
                  <div
                    role="alert"
                    className="rounded-[12px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/12 px-3.5 py-2.5 text-xs text-[#FF9B9B] text-center"
                  >
                    {error}
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={folderPassBusy || folderPassInput.length < 4}
                  className="w-full rounded-[12px] bg-[#0A66F5] text-[#F2F2F2] px-5 py-3 text-sm font-medium hover:bg-[#1E75FF] disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <RollText>{folderPassBusy ? "Checking..." : "Unlock folder"}</RollText>
                </button>
              </form>
            ) : folderInfo ? (
              <div className="space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex rounded-full border border-[#0A66F5]/35 bg-[#0A66F5]/12 px-2.5 py-0.5 text-[11px] font-medium text-[#9CC2FF]">
                        Shared folder · {folderInfo.items.length}{" "}
                        {folderInfo.items.length === 1 ? "file" : "files"}
                      </span>
                      {folderInfo.encrypted ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
                          Unlocked
                        </span>
                      ) : null}
                      {folderInfo.allowDownload === false ? (
                        <span className="inline-flex rounded-full border border-[#2F2F2F] bg-[#1E1E1E] px-2.5 py-0.5 text-[11px] font-medium text-[#D4D4D4]">
                          View only
                        </span>
                      ) : null}
                      {folderInfo.includeSubfolders ? (
                        <span className="inline-flex rounded-full border border-[#0A66F5]/35 bg-[#0A66F5]/12 px-2.5 py-0.5 text-[11px] font-medium text-[#9CC2FF]">
                          Includes subfolders
                        </span>
                      ) : null}
                    </div>
                    <h1 className="font-display font-semibold text-2xl text-[#F2F2F2] break-words">
                      {folderDisplayTitle}
                    </h1>
                    {showFolderSubtitle ? (
                      <p className="text-xs text-[#7A7A7A]">{folderInfo.name}</p>
                    ) : null}
                    <p className="text-xs text-[#9A9A9A]/85 tabular-nums">
                      {formatShareExpiry(folderInfo.expiresAt, folderInfo.neverExpires)}
                      {folderInfo.maxDownloads !== null
                        ? ` · ${folderInfo.downloadCount} / ${folderInfo.maxDownloads} downloads`
                        : ""}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {folderInfo.encrypted && folderUnlockedPass ? (
                      <button
                        type="button"
                        onClick={() => {
                          setFolderUnlockedPass(null);
                          setRevealedNames({});
                          closePreview();
                        }}
                        className="rounded-[10px] border border-[#2A2A2A] bg-[#0B0B0B] px-3 py-1.5 text-xs font-medium text-[#D4D4D4] hover:bg-[#1F1F1F] cursor-pointer"
                      >
                        Lock
                      </button>
                    ) : null}
                    {folderInfo.allowDownload !== false &&
                    folderInfo.items.filter((i) => !i.clientEncrypted).length > 1 ? (
                      <button
                        type="button"
                        onClick={handleDownloadAll}
                        className="rounded-[10px] bg-[#0A66F5] px-3 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#1E75FF] cursor-pointer transition-colors"
                      >
                        Download all
                      </button>
                    ) : null}
                  </div>
                </div>

                {itemError ? (
                  <div
                    role="alert"
                    className="rounded-[12px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/12 px-3.5 py-2.5 text-xs text-[#FF9B9B] flex items-center justify-between gap-2"
                  >
                    <span>{itemError}</span>
                    <button
                      type="button"
                      onClick={() => setItemError(null)}
                      className="text-[#FF9B9B]/80 hover:text-[#FFD2D2] cursor-pointer leading-none text-sm"
                    >
                      ×
                    </button>
                  </div>
                ) : null}

                {folderInfo.items.length >= 5 ? (
                  <input
                    type="search"
                    value={folderSearch}
                    onChange={(e) => setFolderSearch(e.target.value)}
                    placeholder="Filter files..."
                    className="w-full rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 py-2 text-xs text-[#F2F2F2] placeholder:text-[#666] focus:border-[#0A66F5] focus:outline-none"
                  />
                ) : null}

                {filteredItems.length === 0 ? (
                  <p className="text-xs text-[#9A9A9A] text-center py-6">
                    {folderInfo.items.length === 0
                      ? "This folder has no shared files yet."
                      : "No files match your filter."}
                  </p>
                ) : (
                  <ul className="divide-y divide-[#242424] rounded-[14px] border border-[#242424] bg-[#0B0B0B] overflow-hidden max-h-[420px] overflow-y-auto">
                    {filteredItems.map((item, idx) => {
                      const isE2ee = Boolean(item.clientEncrypted);
                      const isBusy = itemBusyId === item.id;
                      const displayName = isE2ee
                        ? revealedNames[item.id] || `Encrypted file ${idx + 1}`
                        : item.name;
                      const previewKind = isE2ee
                        ? null
                        : getPreviewKindByNameMime(item.name, item.mimeType);
                      const canPreview =
                        folderInfo.allowPreview !== false && (isE2ee || Boolean(previewKind));
                      const canDownload = folderInfo.allowDownload !== false || isE2ee;
                      const downloadUrl = `/api/shares/${encodeURIComponent(token)}/items/${encodeURIComponent(item.id)}/download`;
                      const previewUrl = `/api/shares/${encodeURIComponent(token)}/items/${encodeURIComponent(item.id)}/preview`;

                      return (
                        <li
                          key={item.id}
                          className="px-3.5 py-3 flex items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            {isE2ee ? (
                              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] border border-[#0A66F5]/25 bg-[#0A66F5]/12 text-[#3B82F6]">
                                <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5" aria-hidden="true">
                                  <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                                </svg>
                              </span>
                            ) : (
                              <FileIcon name={item.name} mimeType={item.mimeType} size="sm" showExt />
                            )}
                            <div className="min-w-0">
                              <p
                                className="text-xs font-medium text-[#F2F2F2] truncate"
                                title={displayName}
                              >
                                {displayName}
                              </p>
                              {item.folderPath ? (
                                <p
                                  className="text-[10px] text-[#6BA5FF]/85 truncate"
                                  title={`Folder: ${item.folderPath}`}
                                >
                                  in {item.folderPath}
                                </p>
                              ) : null}
                              <p className="text-[11px] text-[#888] tabular-nums">
                                {isBusy ? (
                                  <span className="inline-flex items-center gap-1 text-[#6BA5FF]">
                                    <span>Decrypting</span>
                                    <LoadingDots label="Decrypting" className="text-[#6BA5FF]" />
                                    <span>{itemProgress}%</span>
                                  </span>
                                ) : (
                                  formatSize(item.size)
                                )}
                              </p>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {isE2ee ? (
                              <>
                                {canPreview && item.size <= 35 * 1024 * 1024 ? (
                                  <button
                                    type="button"
                                    disabled={Boolean(itemBusyId)}
                                    onClick={() =>
                                      void handleEncryptedFolderItemAction(item, "preview")
                                    }
                                    className="rounded-[9px] border border-[#2A2A2A] bg-[#141414] px-2.5 py-1.5 text-xs font-medium text-[#D4D4D4] hover:bg-[#1F1F1F] disabled:opacity-40 cursor-pointer"
                                  >
                                    View
                                  </button>
                                ) : null}
                                {canDownload ? (
                                  <button
                                    type="button"
                                    disabled={Boolean(itemBusyId)}
                                    onClick={() =>
                                      void handleEncryptedFolderItemAction(item, "download")
                                    }
                                    className="rounded-[9px] bg-[#0A66F5] px-3 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#1E75FF] disabled:opacity-40 cursor-pointer"
                                  >
                                    Download
                                  </button>
                                ) : null}
                              </>
                            ) : (
                              <>
                                {canPreview && previewKind ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPreview({
                                        name: item.name,
                                        kind: previewKind,
                                        src: previewUrl,
                                        isObjectUrl: false,
                                        downloadHref: canDownload ? downloadUrl : undefined,
                                      })
                                    }
                                    className="rounded-[9px] border border-[#2A2A2A] bg-[#141414] px-2.5 py-1.5 text-xs font-medium text-[#D4D4D4] hover:bg-[#1F1F1F] cursor-pointer"
                                  >
                                    Preview
                                  </button>
                                ) : null}
                                {canDownload ? (
                                  <a
                                    href={downloadUrl}
                                    className="rounded-[9px] bg-[#0A66F5] px-3 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#1E75FF] transition-colors"
                                  >
                                    Download
                                  </a>
                                ) : null}
                              </>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : info ? (
              <>
                <div className="text-center space-y-4">
                  <div className="flex justify-center">
                    {info.clientEncrypted ? (
                      <span className="inline-flex h-12 w-12 items-center justify-center rounded-[14px] border border-[#0A66F5]/25 bg-[#0A66F5]/12 text-[#3B82F6]">
                        <svg viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5" aria-hidden="true">
                          <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                        </svg>
                      </span>
                    ) : (
                      <FileIcon name={info.name} size="lg" />
                    )}
                  </div>
                  <div className="space-y-1">
                    <h1 className="font-display font-semibold text-xl text-[#F2F2F2] break-words">
                      {info.clientEncrypted ? "Locked file" : info.name}
                    </h1>
                    <p className="text-xs text-[#9A9A9A] tabular-nums">
                      {formatSize(info.size)} · {formatShareExpiry(info.expiresAt, info.neverExpires)}
                      {info.maxDownloads !== null
                        ? ` · ${info.downloadCount} / ${info.maxDownloads} downloads`
                        : ""}
                    </p>
                  </div>
                </div>

                {info.clientEncrypted ? (
                  <form onSubmit={(e) => void handleE2eeDownload(e)} className="space-y-3">
                    <p className="text-xs text-[#9A9A9A] text-center">
                      Enter the passphrase from the sender to unlock this file.
                    </p>
                    <div className="flex items-center gap-2">
                      <input
                        type={e2eeShow ? "text" : "password"}
                        value={e2eePass}
                        onChange={(e) => {
                          setE2eePass(e.target.value);
                          setError(null);
                        }}
                        placeholder="Passphrase"
                        minLength={4}
                        required
                        className="flex-1 min-w-0 rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 py-2.5 text-sm text-[#F2F2F2] placeholder:text-[#666] focus:border-[#0A66F5] focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setE2eeShow((v) => !v)}
                        className="shrink-0 rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 py-2.5 text-xs font-medium text-[#D4D4D4] hover:bg-[#1F1F1F] cursor-pointer transition-colors"
                      >
                        {e2eeShow ? "Hide" : "Show"}
                      </button>
                    </div>
                    <button
                      type="submit"
                      disabled={e2eeBusy || e2eePass.length < 4}
                      className="flex w-full items-center justify-center gap-1.5 rounded-[12px] bg-[#0A66F5] text-[#F2F2F2] px-5 py-3 text-sm font-medium hover:bg-[#1E75FF] disabled:opacity-50 transition-colors cursor-pointer"
                    >
                      {e2eeBusy ? (
                        <>
                          <span>Decrypting</span>
                          <LoadingDots label="Decrypting" className="text-[#F2F2F2]" />
                          <span className="tabular-nums">{e2eeProgress}%</span>
                        </>
                      ) : (
                        <RollText>Unlock &amp; download</RollText>
                      )}
                    </button>
                    {e2eeBusy ? (
                      <div className="h-1 w-full rounded-full bg-[#242424] overflow-hidden">
                        <div
                          className="h-full bg-[#0A66F5] transition-all"
                          style={{ width: `${e2eeProgress}%` }}
                        />
                      </div>
                    ) : null}
                  </form>
                ) : (() => {
                  const singlePreviewKind = getPreviewKindByNameMime(info.name);
                  const downloadHref = `/api/shares/${encodeURIComponent(token)}/download`;
                  const streamHref = `${downloadHref}?inline=1`;
                  if (!singlePreviewKind) {
                    return (
                      <a
                        href={downloadHref}
                        className="flex w-full items-center justify-center rounded-[12px] bg-[#0A66F5] text-[#F2F2F2] px-5 py-3 text-sm font-medium hover:bg-[#1E75FF] transition-colors"
                      >
                        <RollText>Download</RollText>
                      </a>
                    );
                  }
                  const streamLabel =
                    singlePreviewKind === "video" || singlePreviewKind === "audio"
                      ? "Stream"
                      : "Preview";
                  return (
                    <div className="flex flex-col sm:flex-row gap-2.5">
                      <button
                        type="button"
                        onClick={() =>
                          setPreview({
                            name: info.name,
                            kind: singlePreviewKind,
                            src: streamHref,
                            isObjectUrl: false,
                            downloadHref,
                          })
                        }
                        className="flex-1 flex items-center justify-center rounded-[12px] bg-[#0A66F5] text-[#F2F2F2] px-5 py-3 text-sm font-medium hover:bg-[#1E75FF] transition-colors cursor-pointer"
                      >
                        <RollText>{streamLabel}</RollText>
                      </button>
                      <a
                        href={downloadHref}
                        className="flex-1 flex items-center justify-center rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] text-[#F2F2F2] px-5 py-3 text-sm font-medium hover:bg-[#1F1F1F] transition-colors"
                      >
                        <RollText>Download</RollText>
                      </a>
                    </div>
                  );
                })()}

                {error ? (
                  <div
                    role="alert"
                    className="rounded-[12px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/12 px-3.5 py-2.5 text-xs text-[#FF9B9B]"
                  >
                    {error}
                  </div>
                ) : null}

                {!showReport ? (
                  <div className="text-center">
                    <button
                      type="button"
                      onClick={() => setShowReport(true)}
                      className="text-xs text-[#9A9A9A] hover:text-[#FF8A8A] underline transition-colors cursor-pointer"
                    >
                      Report this file
                    </button>
                  </div>
                ) : (
                  <form
                    onSubmit={(e) => void handleReport(e)}
                    className="space-y-3 pt-4 border-t border-[#2A2A2A]"
                  >
                    <label
                      htmlFor="report-reason"
                      className="block text-xs font-medium text-[#F2F2F2]"
                    >
                      Why are you reporting this file?
                    </label>
                    <textarea
                      id="report-reason"
                      rows={3}
                      required
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder="Short reason (e.g. spam, illegal content, malware)"
                      className="w-full rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B]/85 px-3 py-2 text-sm text-[#F2F2F2] placeholder:text-[#9A9A9A]/60 focus:border-[#FF5C5C] focus:outline-none"
                    />
                    <div className="flex gap-2">
                      <button
                        type="submit"
                        disabled={reporting}
                        className="flex-1 rounded-[12px] bg-[#FF5C5C] px-3 py-2 text-xs font-semibold text-[#0B0B0B] hover:bg-[#FF7373] disabled:opacity-50 cursor-pointer"
                      >
                        {reporting ? "Sending..." : "Report this file"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowReport(false)}
                        className="rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B]/60 px-3 py-2 text-xs font-medium text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </>
            ) : null}
          </div>
        </div>

        <p className="text-center text-xs text-[var(--color-muted)]">
          Uses the Telegram API. Not affiliated with Telegram.
        </p>
      </div>

      {/* Inline preview modal for shared folder items */}
      {preview ? (
        <div
          className="fixed inset-0 z-50 bg-[#0B0B0B]/85 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${preview.name}`}
          onClick={closePreview}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl max-h-[90vh] rounded-[20px] border border-[#262626] bg-[#141414] overflow-hidden flex flex-col shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[#242424]">
              <p className="text-sm font-medium text-[#F2F2F2] truncate">{preview.name}</p>
              <div className="flex shrink-0 items-center gap-2">
                {preview.downloadHref ? (
                  <a
                    href={preview.downloadHref}
                    className="rounded-[9px] bg-[#0A66F5] px-3 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#1E75FF]"
                  >
                    Download
                  </a>
                ) : null}
                <button
                  type="button"
                  onClick={closePreview}
                  className="rounded-[9px] border border-[#2A2A2A] px-2.5 py-1.5 text-xs font-medium text-[#D4D4D4] hover:bg-[#1F1F1F] cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
            <div className="flex-1 min-h-[260px] overflow-auto bg-[#0B0B0B] flex items-center justify-center p-3">
              {preview.kind === "image" ? (
                <img
                  src={preview.src}
                  alt={preview.name}
                  className="max-h-[75vh] w-auto object-contain rounded-lg"
                />
              ) : preview.kind === "video" ? (
                <video
                  ref={(el) => {
                    mediaElRef.current = el;
                  }}
                  src={preview.src}
                  controls
                  autoPlay
                  preload="metadata"
                  className="max-h-[75vh] w-full rounded-lg bg-black"
                />
              ) : preview.kind === "audio" ? (
                <audio
                  ref={(el) => {
                    mediaElRef.current = el;
                  }}
                  src={preview.src}
                  controls
                  autoPlay
                  preload="metadata"
                  className="w-full max-w-md"
                />
              ) : preview.kind === "pdf" ? (
                <div className="w-full h-[75vh]">
                  <PdfReader
                    url={preview.src}
                    fileKey={`share_${token}_${preview.name}`}
                    fileName={preview.name}
                    downloadUrl={preview.src}
                  />
                </div>
              ) : (
                <pre className="w-full max-h-[75vh] overflow-auto p-4 text-xs font-mono text-[#E5E5E5] whitespace-pre-wrap break-words">
                  {previewText ?? "Loading preview..."}
                </pre>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
