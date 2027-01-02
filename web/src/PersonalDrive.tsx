import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import type {
  FolderManifest,
  FolderView,
  ManifestRef,
  SavedFileItem,
} from "./telegram/files.ts";
import {
  createEmptyManifest,
  getDescendantFolderIds,
  parseManifest,
} from "./telegram/folderManifest.ts";
import { PromptModal, type PromptModalState } from "./ui/PromptModal.tsx";
import { FileIcon } from "./ui/FileIcon.tsx";
import { EmptyState } from "./ui/EmptyState.tsx";
import { DriveMenu, type DriveMenuItem } from "./ui/DriveMenu.tsx";
import { RollText } from "./ui/RollText.tsx";
import { SettingsSheet } from "./ui/SettingsSheet.tsx";
import { ShareModal, type ShareTarget } from "./ui/ShareModal.tsx";
import type { CreatedShare, FileItem, ShareExpiryPayload, ShareSummary } from "./api.ts";
import { GitHubLink } from "./ui/GitHubLink.tsx";
import { blobToThumbnailDataUrl } from "./ui/thumbnail.ts";
import { WorkspaceMenu } from "./ui/WorkspaceMenu.tsx";
import { RichTextViewer, ZipEntriesViewer, parseZipEntries, type ZipEntryInfo } from "./ui/RichViewer.tsx";
import { PdfReader } from "./ui/PdfReader.tsx";
import { ShortcutsModal } from "./ui/ShortcutsModal.tsx";
import { SmartVideoPlayer } from "./ui/SmartVideoPlayer.tsx";
import { captureCanvasThumb, getCachedThumb, setCachedThumb } from "./ui/thumbCache.ts";
import { DEFAULT_FOLDER_NAMES, matchAutoFolderName } from "./ui/autoFolders.ts";
import { CLOUD_ENABLED } from "./config.ts";
import { ContextMenu, type ContextMenuState } from "./ui/ContextMenu.tsx";
import { CreateFolderModal, UnlockFolderView } from "./ui/EncryptedFolderModals.tsx";
import { FolderCardArt, formatRelativeTime, getExtBadge } from "./ui/FolderCardArt.tsx";
import { StorageOverview } from "./ui/StorageOverview.tsx";
import { NotesView } from "./ui/NotesView.tsx";
import {
  getSavedAutoLockMinutes,
  saveAutoLockMinutes,
  type AutoLockMinutes,
} from "./telegram/recovery.ts";

interface PersonalDriveProps {
  cloudSignedIn: boolean;
  onLoggedOut: () => void;
  onSwitchToCloud: () => void;
  onGoHome: () => void;
}

type FolderFilter = "all" | "root" | "notes" | string;
type SortMode = "newest" | "oldest" | "name" | "largest";
type ViewMode = "list" | "grid";

const VAULT_ENABLED_SESSION_KEY = "skylocker_vault_enabled";
const VAULT_PASS_SESSION_KEY = "skylocker_vault_passphrase";
const DRAG_FILE_MIME = "application/x-skylocker-tg-file-id";
const DRAG_FOLDER_MIME = "application/x-skylocker-tg-folder-id";
const MANIFEST_CACHE_KEY = "skylocker_tg_manifest_cache";

function loadCachedManifestSync(): FolderManifest {
  try {
    const raw = localStorage.getItem(MANIFEST_CACHE_KEY);
    if (raw) {
      const parsed = parseManifest(raw)?.manifest;
      if (parsed) return parsed;
    }
  } catch {
    // ignore corrupt cache
  }
  return createEmptyManifest();
}

function FolderLockIcon({ className = "h-3 w-3 shrink-0" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
    </svg>
  );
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

function formatSpeedEta(bytesDone: number, totalBytes: number, startedAt: number): string {
  const elapsedSec = (Date.now() - startedAt) / 1000;
  if (elapsedSec < 0.4 || bytesDone <= 0) return "";
  const bps = bytesDone / elapsedSec;
  if (!Number.isFinite(bps) || bps <= 0) return "";
  const etaSec = Math.round(Math.max(0, totalBytes - bytesDone) / bps);
  const eta = etaSec < 60 ? `${etaSec}s` : `${Math.floor(etaSec / 60)}m ${etaSec % 60}s`;
  return ` · ${formatSize(bps)}/s · ~${eta} left`;
}

function getPersonalPreviewKind(
  name: string,
): "image" | "video" | "audio" | "pdf" | "text" | "zip" | null {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (["jpg", "jpeg", "png", "gif", "webp"].includes(ext)) return "image";
  if (["mp4", "m4v", "webm", "mov", "mkv", "ogv"].includes(ext)) return "video";
  if (["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  if (["txt", "md", "json", "csv", "log"].includes(ext)) return "text";
  if (ext === "zip") return "zip";
  return null;
}

export default function PersonalDrive({
  cloudSignedIn,
  onLoggedOut,
  onSwitchToCloud,
  onGoHome,
}: PersonalDriveProps) {
  const [files, setFiles] = useState<SavedFileItem[]>([]);
  const [manifest, setManifest] = useState<FolderManifest>(() => loadCachedManifestSync());
  const [manifestRef, setManifestRef] = useState<ManifestRef>({ msgId: null, isDoc: false });
  const [manifestCorrupt, setManifestCorrupt] = useState(false);
  const [folders, setFolders] = useState<FolderView[]>([]);
  const [fileFolderMap, setFileFolderMap] = useState<Record<number, string | null>>({});
  const [lockedFolderCount, setLockedFolderCount] = useState(0);
  const [folderUnlockFailed, setFolderUnlockFailed] = useState(false);
  const [selectedFolder, setSelectedFolder] = useState<FolderFilter>("all");
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [sortMode, setSortMode] = useState<SortMode>("newest");
  const [savingNote, setSavingNote] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    if (!error) return;
    const t = window.setTimeout(() => setError(null), 7000);
    return () => window.clearTimeout(t);
  }, [error]);
  const [floodWaitSec, setFloodWaitSec] = useState<number>(0);
  const [loggingOut, setLoggingOut] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [draggedFileId, setDraggedFileId] = useState<number | null>(null);
  const [draggedFolderId, setDraggedFolderId] = useState<string | null>(null);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const thumbAttemptedRef = useRef<Set<string>>(new Set());
  const thumbPassKeyRef = useRef<string>("");
  const thumbAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const itemKey = (f: { id: number; source?: "saved" | "channel" | "external"; channelId?: string | null }) =>
    f.source === "external" ? `ext:${f.channelId ?? ""}:${f.id}` : `${f.source ?? "saved"}:${f.id}`;
  const [vaultPassphrase, setVaultPassphrase] = useState<string>(() => {
    try {
      return sessionStorage.getItem(VAULT_PASS_SESSION_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [showSettings, setShowSettings] = useState(false);
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null);
  const [shareMaxDownloads, setShareMaxDownloads] = useState("");
  const [sharePassword, setSharePassword] = useState("");
  const [shareLabel, setShareLabel] = useState("");
  const [shareAllowPreview, setShareAllowPreview] = useState(true);
  const [shareAllowDownload, setShareAllowDownload] = useState(true);
  const [shareIncludeSubfolders, setShareIncludeSubfolders] = useState(false);
  const [createdShare, setCreatedShare] = useState<CreatedShare | null>(null);
  const [fileShares, setFileShares] = useState<ShareSummary[]>([]);
  const [shareBusy, setShareBusy] = useState(false);
  const [encFoldersEnabled, setEncFoldersEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem("skylocker_tg_enc_folders_enabled") === "1";
    } catch {
      return false;
    }
  });
  const [hideEncryptedFolders, setHideEncryptedFolders] = useState<boolean>(() => {
    try {
      return localStorage.getItem("skylocker_tg_hide_enc_folders") === "1";
    } catch {
      return false;
    }
  });
  const hideEncNow = !encFoldersEnabled || hideEncryptedFolders;
  const [showCreateFolderModal, setShowCreateFolderModal] = useState(false);
  // Independent per-folder in-memory passphrases (never saved to disk/localStorage).
  const [unlockedFolderKeys, setUnlockedFolderKeys] = useState<Record<string, string>>({});
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [encryptionEnabled, setEncryptionEnabled] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem(VAULT_ENABLED_SESSION_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [autoLockMinutes, setAutoLockMinutes] = useState<AutoLockMinutes>(() =>
    getSavedAutoLockMinutes(),
  );

  function handleAutoLockChange(next: AutoLockMinutes) {
    setAutoLockMinutes(next);
    saveAutoLockMinutes(next);
  }

  // Idle auto-lock timer for Vault passphrase (Own Telegram)
  useEffect(() => {
    if (!encryptionEnabled || !vaultPassphrase || autoLockMinutes <= 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ms = autoLockMinutes * 60 * 1000;
    const reset = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        setVaultPassphrase("");
        try {
          sessionStorage.removeItem(VAULT_PASS_SESSION_KEY);
        } catch {
          // ignore
        }
        setNotice(`Vault auto-locked after ${autoLockMinutes} min of inactivity.`);
      }, ms);
    };
    reset();
    const events: Array<keyof WindowEventMap> = ["pointerdown", "keydown", "scroll"];
    for (const evt of events) window.addEventListener(evt, reset, { passive: true });
    return () => {
      if (timer) clearTimeout(timer);
      for (const evt of events) window.removeEventListener(evt, reset);
    };
  }, [encryptionEnabled, vaultPassphrase, autoLockMinutes]);

  function handleVaultToggle(next: boolean) {
    setEncryptionEnabled(next);
    try {
      if (next) sessionStorage.setItem(VAULT_ENABLED_SESSION_KEY, "1");
      else sessionStorage.removeItem(VAULT_ENABLED_SESSION_KEY);
    } catch {
      // ignore storage errors
    }
  }

  function handleVaultPassphraseChange(next: string) {
    setVaultPassphrase(next);
    try {
      if (next) sessionStorage.setItem(VAULT_PASS_SESSION_KEY, next);
      else sessionStorage.removeItem(VAULT_PASS_SESSION_KEY);
    } catch {
      // ignore storage errors
    }
  }
  const [modal, setModal] = useState<PromptModalState | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const [preview, setPreview] = useState<{
    item: SavedFileItem;
    kind: "image" | "video" | "audio" | "pdf" | "text" | "zip";
    url: string | null;
    text: string | null;
    zipEntries?: ZipEntryInfo[] | null;
    loading: boolean;
    loadedBytes?: number;
    totalBytes?: number;
    error: string | null;
  } | null>(null);

  const [uploadState, setUploadState] = useState<{
    name: string;
    done: number;
    total: number;
    startedAt: number;
  } | null>(null);

  const [downloadState, setDownloadState] = useState<{
    name: string;
    done: number;
    total: number;
    streamedToDisk: boolean;
    startedAt: number;
  } | null>(null);
  const [uploadQueue, setUploadQueue] = useState<{
    index: number;
    total: number;
    upcoming: string[];
  } | null>(null);
  const [crossTransfer, setCrossTransfer] = useState<{
    name: string;
    label: string;
    done: number;
    total: number;
  } | null>(null);
  const crossAbortRef = useRef<AbortController | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const transferAbortRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const startUploadRef = useRef<(file: File) => Promise<void>>(async () => {});
  const visibleIdsRef = useRef<number[]>([]);

  const canStreamToDisk =
    typeof (window as { showSaveFilePicker?: unknown }).showSaveFilePicker === "function";

  const activePassphrase = encryptionEnabled && vaultPassphrase ? vaultPassphrase : undefined;

  // Re-resolve folder names (and decrypt Vault-encrypted folder names in memory)
  // whenever the Telegram manifest, files, or Vault passphrase changes.
  useEffect(() => {
    let active = true;
    async function resolve() {
      const mod = await import("./telegram/files.ts");
      const fileIds = files.map((f) => f.id);
      const resolved = await mod.resolveFolderViews(manifest, fileIds, activePassphrase);
      if (!active) return;
      setFolders(resolved.folders);
      setFileFolderMap(resolved.fileFolderMap);
      setLockedFolderCount(resolved.lockedCount);
      setFolderUnlockFailed(resolved.unlockFailed);
    }
    void resolve();
    return () => {
      active = false;
    };
  }, [manifest, files, activePassphrase]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inField =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean((e.target as HTMLElement | null)?.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (inField) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setSelectedIds(visibleIdsRef.current);
        return;
      }
      if (e.key === "Escape") {
        setSelectedIds((prev) => (prev.length > 0 ? [] : prev));
      }
      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setShowShortcuts((prev) => !prev);
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean((e.target as HTMLElement | null)?.isContentEditable)
      ) {
        return;
      }
      const items = e.clipboardData?.files;
      if (!items || items.length === 0) return;
      const pasted = items[0];
      if (!pasted || pasted.size <= 0) return;
      e.preventDefault();
      const named =
        pasted.name && pasted.name !== "image.png"
          ? pasted
          : new File(
              [pasted],
              `pasted-${new Date().toISOString().replace(/[:.]/g, "-")}.${pasted.type.split("/")[1] || "png"}`,
              { type: pasted.type || "image/png" },
            );
      void startUploadRef.current(named);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("paste", onPaste);
    };
  }, []);

  const loadFiles = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const mod = await import("./telegram/files.ts");
      const pass =
        sessionStorage.getItem(VAULT_ENABLED_SESSION_KEY) === "1"
          ? sessionStorage.getItem(VAULT_PASS_SESSION_KEY) || undefined
          : undefined;
      const snap = await mod.loadDriveSnapshot({
        passphrase: pass,
        onFloodWait: (sec) => setFloodWaitSec(sec),
      });
      // Phase 1: merge read-only files from connected external channels (e.g. Teldrive).
      let externalFiles: SavedFileItem[] = [];
      try {
        const extMod = await import("./telegram/externalChannels.ts");
        const configs = extMod.loadExternalChannelConfigs();
        if (configs.length > 0) {
          const rawExternal = await extMod.scanExternalChannelFiles(configs, {
            onFloodWait: (sec) => setFloodWaitSec(sec),
          });
          const importedMeta = extMod.loadTeldriveMetadata();
          externalFiles = extMod.applyTeldriveMetadataToItems(rawExternal, importedMeta);
        }
      } catch {
        // Non-fatal: keep SkyLocker Drive working even if an external channel fails.
      }
      setFiles([...snap.files, ...externalFiles]);
      setManifest(snap.manifest);
      setManifestRef(snap.manifestRef);
      setManifestCorrupt(snap.manifestCorrupt);
      setSelectedIds([]);
      if (snap.migratedFromLegacy) {
        setNotice("Migrated your existing folders to Telegram so they sync across devices.");
      }
      // Seed pre-made default folders once per account (never resurrects deleted folders).
      const DEFAULT_SEED_KEY = "skylocker_tg_defaults_seeded_v1";
      if (!snap.manifestCorrupt && localStorage.getItem(DEFAULT_SEED_KEY) !== "1") {
        try {
          const existingNames = new Set(
            snap.manifest.folders.map((f) => (f.name ?? "").toLowerCase()),
          );
          let curManifest = snap.manifest;
          let curRef = snap.manifestRef;
          let added = false;
          for (const defName of DEFAULT_FOLDER_NAMES) {
            if (existingNames.has(defName.toLowerCase())) continue;
            const saved = await mod.createFolderInManifest(curManifest, curRef, defName, {
              onFloodWait: (sec) => setFloodWaitSec(sec),
            });
            curManifest = saved.manifest;
            curRef = saved.ref;
            added = true;
          }
          localStorage.setItem(DEFAULT_SEED_KEY, "1");
          if (added) {
            setManifest(curManifest);
            setManifestRef(curRef);
          }
        } catch {
          // Non-fatal: defaults will retry next refresh.
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not read SkyLocker Drive.";
      if (/Failed to fetch dynamically imported module|Importing a module script failed/i.test(msg)) {
        try {
          const last = Number(sessionStorage.getItem("skylocker_chunk_reload_at") ?? "0");
          if (Date.now() - last >= 10_000) {
            sessionStorage.setItem("skylocker_chunk_reload_at", String(Date.now()));
            window.location.reload();
            return;
          }
        } catch {
          window.location.reload();
          return;
        }
      }
      if (
        /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|Not signed in/i.test(
          msg,
        )
      ) {
        try {
          const clientMod = await import("./telegram/client.ts");
          clientMod.clearBrowserSessionStorage();
          clientMod.setActiveClient(null);
        } catch {
          // ignore
        }
        onLoggedOut();
        return;
      }
      setError(msg);
    } finally {
      setFloodWaitSec(0);
      setLoading(false);
    }
  }, [onLoggedOut]);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles]);

  const closePreview = useCallback(() => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreview((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return null;
    });
  }, []);

  const openPreview = useCallback(async (item: SavedFileItem) => {
    if (item.parts) {
      setError("Split files over 1.9 GB can't be previewed in browser memory. Use Download instead.");
      return;
    }
    const initialKind = item.encrypted ? "image" : getPersonalPreviewKind(item.name);
    if (!initialKind) return;
    if (item.encrypted && !vaultPassphrase) {
      setShowSettings(true);
      setError("Enter your Vault passphrase in Settings to open this encrypted file.");
      return;
    }

    // Prioritize preview: pause background thumbnail downloads and cancel any previous preview.
    thumbAbortRef.current?.abort();
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;

    setPreview((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return {
        item,
        kind: initialKind,
        url: null,
        text: null,
        loading: true,
        loadedBytes: 0,
        totalBytes: item.size,
        error: null,
      };
    });
    try {
      const mod = await import("./telegram/files.ts");
      const folderId = fileFolderMap[item.id];
      const folderKey = folderId ? unlockedFolderKeys[folderId] : undefined;
      const { blob, name } = await mod.fetchSavedFileBlob(item, {
        signal: controller.signal,
        passphrase: folderKey ?? (vaultPassphrase || undefined),
        onFloodWait: (sec) => setFloodWaitSec(sec),
        onProgress: (loadedBytes, totalBytes) => {
          if (controller.signal.aborted) return;
          setPreview((prev) =>
            prev && prev.item.id === item.id && prev.loading
              ? { ...prev, loadedBytes, totalBytes }
              : prev,
          );
        },
      });
      if (controller.signal.aborted) return;
      const resolvedKind = getPersonalPreviewKind(name) ?? initialKind;
      const displayItem = item.encrypted ? { ...item, name } : item;
      if (resolvedKind === "text") {
        const text = (await blob.text()).slice(0, 100_000);
        setPreview({ item: displayItem, kind: resolvedKind, url: null, text, loading: false, error: null });
      } else if (resolvedKind === "zip") {
        if (blob.size > 25 * 1024 * 1024) {
          throw new Error("Archive is larger than 25 MB. Use Download to inspect it.");
        }
        const zipEntries = parseZipEntries(new Uint8Array(await blob.arrayBuffer()));
        setPreview({ item: displayItem, kind: resolvedKind, url: null, text: null, zipEntries, loading: false, error: null });
      } else {
        const url = URL.createObjectURL(blob);
        setPreview({ item: displayItem, kind: resolvedKind, url, text: null, loading: false, error: null });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setPreview({
        item,
        kind: initialKind,
        url: null,
        text: null,
        loading: false,
        error: err instanceof Error ? err.message : "Could not load preview.",
      });
    } finally {
      if (previewAbortRef.current === controller) {
        previewAbortRef.current = null;
      }
      setFloodWaitSec(0);
    }
  }, [vaultPassphrase]);

  const encryptedFolderIds = useMemo(
    () => new Set(folders.filter((f) => Boolean(f.encVerify)).map((f) => f.id)),
    [folders],
  );

  function isItemMasked(item: SavedFileItem): boolean {
    const fid = fileFolderMap[item.id];
    if (!fid || !encryptedFolderIds.has(fid)) return false;
    return !(selectedFolder === fid && unlockedFolderKeys[fid]);
  }

  const personalCategoryStats = useMemo(() => {
    const totals = new Map<string, number>();
    for (const f of files) {
      const fid = fileFolderMap[f.id];
      let cat = "Other";
      if (fid && encryptedFolderIds.has(fid)) {
        cat = hideEncNow ? "Hidden" : "Encrypted";
      } else {
        const ext = f.name.includes(".") ? f.name.split(".").pop()!.toLowerCase() : "";
        if (["jpg", "jpeg", "png", "gif", "webp", "heic", "svg"].includes(ext)) cat = "Images";
        else if (["mp4", "webm", "mkv", "mov", "avi", "m4v"].includes(ext)) cat = "Videos";
        else if (["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)) cat = "Audio";
        else if (["pdf", "doc", "docx", "txt", "md", "csv", "json", "xls", "xlsx", "ppt", "pptx"].includes(ext)) cat = "Documents";
        else if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) cat = "Archives";
      }
      totals.set(cat, (totals.get(cat) ?? 0) + (f.size || 0));
    }
    return [...totals.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([label, bytes]) => ({ label, bytes }));
  }, [files, fileFolderMap, encryptedFolderIds, hideEncNow]);

  const hiddenEncryptedFolderIds = useMemo(() => {
    if (!hideEncNow) return new Set<string>();
    const hidden = new Set(folders.filter((f) => f.encVerify).map((f) => f.id));
    for (const id of [...hidden]) {
      for (const childId of getDescendantFolderIds(manifest, id)) hidden.add(childId);
    }
    return hidden;
  }, [folders, hideEncNow, manifest]);

  const visibleFolders = useMemo(
    () => folders.filter((f) => !hiddenEncryptedFolderIds.has(f.id)),
    [folders, hiddenEncryptedFolderIds],
  );

  const allFolderById = useMemo(
    () => new Map(folders.map((f) => [f.id, f])),
    [folders],
  );
  const visibleFolderById = useMemo(
    () => new Map(visibleFolders.map((f) => [f.id, f])),
    [visibleFolders],
  );

  function folderPathOf(folderId: string | null): string {
    const names: string[] = [];
    const seen = new Set<string>();
    let cur = folderId;
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const f = allFolderById.get(cur) ?? visibleFolderById.get(cur);
      if (!f) break;
      names.unshift(f.name);
      cur = f.parentId ?? null;
    }
    return names.join(" / ");
  }

  function folderParentOf(folderId: string): string | null {
    return allFolderById.get(folderId)?.parentId ?? null;
  }

  function folderIsDescendantOf(folderId: string, ancestorId: string): boolean {
    const seen = new Set<string>();
    let cur: string | null = folderParentOf(folderId);
    while (cur !== null && !seen.has(cur)) {
      if (cur === ancestorId) return true;
      seen.add(cur);
      cur = folderParentOf(cur);
    }
    return false;
  }

  const flattenedFolders = useMemo(() => {
    const children = new Map<string | null, FolderView[]>();
    for (const f of visibleFolders) {
      const key = f.parentId ?? null;
      const list = children.get(key) ?? [];
      list.push(f);
      children.set(key, list);
    }
    for (const list of children.values()) {
      list.sort((a, b) => a.name.localeCompare(b.name));
    }
    const out: Array<{ folder: FolderView; depth: number }> = [];
    const seen = new Set<string>();
    const visit = (parentId: string | null, depth: number) => {
      for (const folder of children.get(parentId) ?? []) {
        if (seen.has(folder.id)) continue;
        seen.add(folder.id);
        out.push({ folder, depth });
        visit(folder.id, depth + 1);
      }
    };
    visit(null, 0);
    for (const f of visibleFolders) {
      if (!seen.has(f.id)) out.push({ folder: f, depth: 0 });
    }
    return out;
  }, [visibleFolders]);

  const isNotesView = selectedFolder === "notes";
  const savedNotes = useMemo(
    () =>
      files
        .filter((f) => /\.(md|txt)$/i.test(f.name) && !f.encrypted && !isItemMasked(f))
        .sort((a, b) => b.date - a.date)
        .map((f) => ({ id: f.id, name: f.name, size: f.size, createdAt: f.date })),
    [files, fileFolderMap, encryptedFolderIds, unlockedFolderKeys, selectedFolder],
  );

  const visibleFiles = useMemo(() => {
    const inFolder =
      selectedFolder === "all" || selectedFolder === "root" || selectedFolder === "notes"
        ? hiddenEncryptedFolderIds.size > 0
          ? files.filter((f) => {
              const fid = fileFolderMap[f.id];
              return !fid || !hiddenEncryptedFolderIds.has(fid);
            })
          : files
        : files.filter((f) => fileFolderMap[f.id] === selectedFolder);
    const q = searchQuery.trim().toLowerCase();
    const filtered = q ? inFolder.filter((f) => f.name.toLowerCase().includes(q)) : inFolder;
    const sorted = [...filtered];
    if (sortMode === "oldest") sorted.sort((a, b) => a.date - b.date);
    else if (sortMode === "name") sorted.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortMode === "largest") sorted.sort((a, b) => b.size - a.size);
    else sorted.sort((a, b) => b.date - a.date);
    return sorted;
  }, [files, fileFolderMap, hiddenEncryptedFolderIds, selectedFolder, searchQuery, sortMode]);

  const previewableItems = useMemo(
    () =>
      visibleFiles.filter(
        (f) =>
          !f.parts &&
          (f.encrypted ? Boolean(vaultPassphrase) : Boolean(getPersonalPreviewKind(f.name))),
      ),
    [visibleFiles, vaultPassphrase],
  );
  const currentPreviewIdx = preview
    ? previewableItems.findIndex((f) => f.id === preview.item.id)
    : -1;
  const prevPreviewItem = currentPreviewIdx > 0 ? previewableItems[currentPreviewIdx - 1] : null;
  const nextPreviewItem =
    currentPreviewIdx >= 0 && currentPreviewIdx < previewableItems.length - 1
      ? previewableItems[currentPreviewIdx + 1]
      : null;

  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePreview();
      else if (e.key === "ArrowLeft" && prevPreviewItem) void openPreview(prevPreviewItem);
      else if (e.key === "ArrowRight" && nextPreviewItem) void openPreview(nextPreviewItem);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview, closePreview, openPreview, prevPreviewItem, nextPreviewItem]);

  // Clear cached encrypted thumbnails when Vault passphrase changes.
  useEffect(() => {
    const passKey = activePassphrase ?? "";
    if (thumbPassKeyRef.current !== passKey) {
      thumbPassKeyRef.current = passKey;
      for (const f of files) {
        if (f.encrypted) {
          thumbAttemptedRef.current.delete(itemKey(f));
        }
      }
      setThumbs((prev) => {
        const next: Record<string, string> = {};
        for (const f of files) {
          const k = itemKey(f);
          if (!f.encrypted && prev[k]) next[k] = prev[k];
        }
        return next;
      });
    }
  }, [activePassphrase, files]);

  // Lazy sequential thumbnail loader for BOTH Grid and List views (1 Telegram fetch at a time).
  // Pauses whenever the Preview modal is open so user clicks get full Telegram bandwidth immediately.
  const isPreviewOpen = preview !== null;
  useEffect(() => {
    if (isPreviewOpen) return;
    const MAX_IMG_THUMB_BYTES = 10 * 1024 * 1024;
    const MAX_VID_THUMB_BYTES = 15 * 1024 * 1024;

    // Hydrate any cached thumbnails immediately (no Telegram fetch needed).
    const hydrated: Record<string, string> = {};
    let foundAny = false;
    for (const f of visibleFiles) {
      const k = itemKey(f);
      if (thumbs[k] || f.encrypted) continue;
      const hit = getCachedThumb(`tg:${k}:${f.size}`);
      if (hit) {
        hydrated[k] = hit;
        foundAny = true;
      }
    }
    if (foundAny) {
      setThumbs((prev) => ({ ...prev, ...hydrated }));
    }

    const queue = visibleFiles.filter((f) => {
      if (f.parts) return false;
      const k = itemKey(f);
      if (thumbAttemptedRef.current.has(k) || thumbs[k] || hydrated[k]) return false;
      if (f.encrypted) {
        return f.size <= MAX_IMG_THUMB_BYTES && Boolean(activePassphrase);
      }
      const kind = getPersonalPreviewKind(f.name);
      if (kind === "image") return f.size <= MAX_IMG_THUMB_BYTES;
      if (kind === "video") return f.size <= MAX_VID_THUMB_BYTES;
      return false;
    });
    if (queue.length === 0) return;

    const controller = new AbortController();
    thumbAbortRef.current = controller;
    let cancelled = false;

    async function captureVideoPosterFromBlob(blob: Blob): Promise<string | null> {
      return new Promise((resolve) => {
        const url = URL.createObjectURL(blob);
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.preload = "auto";
        let done = false;
        const finish = (result: string | null) => {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          video.onloadeddata = null;
          video.onseeked = null;
          video.onerror = null;
          video.pause();
          video.removeAttribute("src");
          video.load();
          URL.revokeObjectURL(url);
          resolve(result);
        };
        const timer = window.setTimeout(() => finish(null), 12_000);
        const grab = () => finish(captureCanvasThumb(video, video.videoWidth, video.videoHeight, 320));
        video.onloadeddata = () => {
          if (video.duration && video.duration > 1) {
            video.onseeked = grab;
            video.currentTime = Math.min(0.5, video.duration * 0.1);
          } else {
            grab();
          }
        };
        video.onerror = () => finish(null);
        video.src = url;
      });
    }

    async function runQueue() {
      const mod = await import("./telegram/files.ts");
      for (const item of queue) {
        if (cancelled || controller.signal.aborted) break;
        const k = itemKey(item);
        try {
          const { blob, mime } = await mod.fetchSavedFileBlob(item, {
            signal: controller.signal,
            passphrase: item.encrypted ? activePassphrase : undefined,
          });
          if (cancelled || controller.signal.aborted) break;
          thumbAttemptedRef.current.add(k);
          let dataUrl: string | null = null;
          if (mime.startsWith("image/")) {
            dataUrl = await blobToThumbnailDataUrl(blob, 320);
          } else if (mime.startsWith("video/") && !item.encrypted) {
            dataUrl = await captureVideoPosterFromBlob(blob);
          }
          if (dataUrl && !cancelled) {
            if (!item.encrypted) {
              setCachedThumb(`tg:${k}:${item.size}`, dataUrl);
            }
            setThumbs((prev) => ({ ...prev, [k]: dataUrl! }));
          }
        } catch (err) {
          // Only mark permanently attempted if NOT aborted (so cancelled queues retry cleanly!).
          const isAbort =
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === "AbortError");
          if (!isAbort) thumbAttemptedRef.current.add(k);
        }
      }
    }

    void runQueue();
    return () => {
      cancelled = true;
      controller.abort();
      if (thumbAbortRef.current === controller) thumbAbortRef.current = null;
    };
  }, [viewMode, visibleFiles, activePassphrase, isPreviewOpen]);

  useEffect(() => {
    startUploadRef.current = startUpload;
    visibleIdsRef.current = visibleFiles.map((f) => f.id);
  });

  const totalBytes = useMemo(() => files.reduce((sum, f) => sum + f.size, 0), [files]);

  function toggleSelected(id: number) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function startUpload(
    file: File,
    skipDuplicateCheck = false,
    skipBusyCheck = false,
    batch?: { uploaded: number; assignments: Map<string, number[]> },
  ) {
    if (!skipBusyCheck && (uploadState || downloadState)) return;
    setError(null);
    setNotice(null);

    if (file.size <= 0) {
      setError("Empty files cannot be uploaded.");
      return;
    }

    const SINGLE_PART_MAX = 1900 * 1024 * 1024;
    const MAX_MULTIPART_BYTES = 8 * 1024 * 1024 * 1024;
    if (file.size > MAX_MULTIPART_BYTES) {
      setError("Upload up to 8 GB at once (files over 1.9 GB are split automatically).");
      return;
    }
    if (file.size > SINGLE_PART_MAX) {
      setNotice("Over 1.9 GB — splitting into Telegram parts automatically. Use Chrome/Edge/Brave to stream directly to disk on download.");
    }

    if (!skipDuplicateCheck) {
      const dup = files.find(
        (existing) =>
          existing.name.toLowerCase() === file.name.toLowerCase() && existing.size === file.size,
      );
      if (dup) {
        setModal({
          mode: "confirm",
          title: "Possible duplicate file",
          description: `"${dup.name}" (${formatSize(dup.size)}) is already in your SkyLocker Drive. Upload another copy anyway?`,
          confirmLabel: "Upload anyway",
          onSubmit: async () => {
            await startUpload(file, true);
          },
        });
        return;
      }
    }

    const controller = new AbortController();
    transferAbortRef.current = controller;
    const startedAt = Date.now();
    let targetFolderId =
      selectedFolder !== "all" && selectedFolder !== "root" ? selectedFolder : null;
    const selectedFolderObj = targetFolderId
      ? folders.find((f) => f.id === targetFolderId) ?? null
      : null;
    const inDefaultFolder =
      selectedFolderObj !== null &&
      selectedFolderObj.parentId === null &&
      DEFAULT_FOLDER_NAMES.some(
        (n) => n.toLowerCase() === selectedFolderObj.name.toLowerCase(),
      );
    if (!targetFolderId || inDefaultFolder) {
      const autoName = matchAutoFolderName(file.name);
      if (autoName) {
        const match = folders.find(
          (f) => f.parentId === null && f.name.toLowerCase() === autoName.toLowerCase(),
        );
        if (match) targetFolderId = match.id;
      }
    }
    const targetFolderView = targetFolderId
      ? folders.find((f) => f.id === targetFolderId) ?? null
      : null;
    let effectivePassphrase = activePassphrase;
    if (targetFolderView?.encVerify) {
      const folderKey = unlockedFolderKeys[targetFolderView.id];
      if (!folderKey) {
        setError(`Unlock "${targetFolderView.name}" before uploading files into it.`);
        return;
      }
      effectivePassphrase = folderKey;
    }
    setUploadState({ name: file.name, done: 0, total: file.size, startedAt });

    try {
      const mod = await import("./telegram/files.ts");
      const res = await mod.uploadSavedFile(file, {
        signal: controller.signal,
        passphrase: effectivePassphrase,
        onProgress: (done, total) => setUploadState({ name: file.name, done, total, startedAt }),
        onFloodWait: (sec) => setFloodWaitSec(sec),
      });
      if (batch) batch.uploaded++;
      if (targetFolderId && res.messageId !== null && !manifestCorrupt) {
        if (batch) {
          // Commit folder assignments together after the queue. Otherwise every
          // individual upload would perform a full-history manifest preflight.
          const ids = batch.assignments.get(targetFolderId) ?? [];
          ids.push(res.messageId);
          batch.assignments.set(targetFolderId, ids);
        } else {
          try {
            const saved = await mod.assignFilesToFolderInManifest(
              manifest,
              manifestRef,
              [res.messageId],
              targetFolderId,
              { onFloodWait: (sec) => setFloodWaitSec(sec) },
            );
            setManifest(saved.manifest);
            setManifestRef(saved.ref);
          } catch {
            // Upload itself succeeded; file stays safe in "All files" if manifest edit fails.
          }
        }
      }
      setNotice(
        res.encrypted
          ? `Encrypted with Vault & uploaded "${file.name}".`
          : `Uploaded "${file.name}"${targetFolderView ? ` to "${targetFolderView.name}"` : ""}.`,
      );
      if (!batch) await loadFiles();
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        setNotice("Upload canceled.");
      } else {
        setError(err instanceof Error ? err.message : "Upload failed.");
      }
    } finally {
      setFloodWaitSec(0);
      transferAbortRef.current = null;
      setUploadState(null);
    }
  }

  async function uploadMultipleFiles(fileList: File[]) {
    const valid = fileList.filter((f) => f && f.size > 0);
    if (valid.length === 0) return;
    if (valid.length === 1) {
      await startUpload(valid[0]!);
      return;
    }
    const batch = { uploaded: 0, assignments: new Map<string, number[]>() };
    let folderFailures = 0;
    try {
      for (let i = 0; i < valid.length; i++) {
        setUploadQueue({
          index: i + 1,
          total: valid.length,
          upcoming: valid.slice(i + 1).map((f) => f.name),
        });
        await startUpload(valid[i]!, true, true, batch);
      }
    } finally {
      // Refresh the complete history once per queue, not once per uploaded
      // item. Even if a file fails, all successful uploads remain visible.
      try {
        if (batch.assignments.size > 0) {
          const mod = await import("./telegram/files.ts");
          let curManifest = manifest;
          let curRef = manifestRef;
          for (const [folderId, ids] of batch.assignments) {
            try {
              const saved = await mod.assignFilesToFolderInManifest(
                curManifest,
                curRef,
                ids,
                folderId,
                { onFloodWait: (sec) => setFloodWaitSec(sec) },
              );
              curManifest = saved.manifest;
              curRef = saved.ref;
              setManifest(curManifest);
              setManifestRef(curRef);
            } catch {
              // The bytes are already in Telegram even if assignment fails.
              folderFailures += ids.length;
            }
          }
        }
      } finally {
        if (batch.uploaded > 0) await loadFiles();
        setUploadQueue(null);
        setNotice(
          `Uploaded ${batch.uploaded} of ${valid.length} files.` +
          (folderFailures ? ` ${folderFailures} stayed in All files because folder assignment failed.` : ""),
        );
      }
    }
  }

  function handleFilePick(event: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (picked.length > 0) void uploadMultipleFiles(picked);
  }

  async function handleBulkDownload() {
    if (uploadState || downloadState || selectedIds.length === 0) return;
    const targets = files.filter((f) => selectedIds.includes(f.id));
    for (const item of targets) {
      await handleDownload(item, true);
    }
  }

  async function handleDownload(item: SavedFileItem, skipBusyCheck = false) {
    if (!skipBusyCheck && (uploadState || downloadState)) return;
    setError(null);
    setNotice(null);

    const controller = new AbortController();
    transferAbortRef.current = controller;
    const startedAt = Date.now();
    setDownloadState({
      name: item.name,
      done: 0,
      total: item.size,
      streamedToDisk: canStreamToDisk,
      startedAt,
    });

    try {
      const mod = await import("./telegram/files.ts");
      const folderId = fileFolderMap[item.id];
      const folderKey = folderId ? unlockedFolderKeys[folderId] : undefined;
      const res = await mod.downloadSavedFile(item, {
        signal: controller.signal,
        passphrase: folderKey ?? (vaultPassphrase || undefined),
        onProgress: (done, total, streamedToDisk) =>
          setDownloadState({ name: item.name, done, total, streamedToDisk, startedAt }),
        onFloodWait: (sec) => setFloodWaitSec(sec),
      });
      setNotice(
        res.streamedToDisk
          ? `Downloaded "${res.fileName}" straight to disk.`
          : item.encrypted
            ? `Decrypted & downloaded "${res.fileName}".`
            : `Downloaded "${res.fileName}".`,
      );
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        setNotice("Download canceled.");
      } else {
        setError(err instanceof Error ? err.message : "Download failed.");
      }
    } finally {
      setFloodWaitSec(0);
      transferAbortRef.current = null;
      setDownloadState(null);
    }
  }

  async function moveItemsToFolder(ids: number[], targetFolderId: string | null) {
    if (ids.length === 0) return;
    if (manifestCorrupt) {
      setError("Folder data in SkyLocker Drive could not be read. Refresh or fix it before moving files.");
      return;
    }

    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const mod = await import("./telegram/files.ts");
      const saved = await mod.assignFilesToFolderInManifest(
        manifest,
        manifestRef,
        ids,
        targetFolderId,
        { onFloodWait: (sec) => setFloodWaitSec(sec) },
      );
      setManifest(saved.manifest);
      setManifestRef(saved.ref);
      const label = targetFolderId
        ? folderPathOf(targetFolderId) || "folder"
        : "All files";
      setNotice(
        ids.length === 1
          ? `Moved file to "${label}".`
          : `Moved ${ids.length} files to "${label}".`,
      );
      setSelectedIds([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not move file.");
    } finally {
      setFloodWaitSec(0);
      setBusy(false);
    }
  }

  function currentParentFolderId(): string | null {
    if (selectedFolder === "all" || selectedFolder === "root" || selectedFolder === "notes") {
      return null;
    }
    return allFolderById.has(selectedFolder) ? selectedFolder : null;
  }

  function handleCreateFolder() {
    if (manifestCorrupt) {
      setError("Folder data in SkyLocker Drive could not be read. Existing files are safe in All files.");
      return;
    }
    const parentId = currentParentFolderId();
    const parentName = parentId ? allFolderById.get(parentId)?.name ?? null : null;
    if (encFoldersEnabled) {
      setShowCreateFolderModal(true);
      return;
    }
    setModal({
      mode: "prompt",
      title: parentName ? `New folder in "${parentName}"` : "New folder",
      description: parentName
        ? `This folder will be created inside "${parentName}".`
        : activePassphrase
          ? "Synced to Telegram with Vault-encrypted folder name."
          : "Synced to your private SkyLocker Drive channel across devices.",
      placeholder: "e.g. Photos, Receipts, Projects",
      confirmLabel: "Create folder",
      onSubmit: async (name) => {
        if (
          folders.some(
            (f) =>
              !f.locked &&
              (f.parentId ?? null) === parentId &&
              f.name.toLowerCase() === name.toLowerCase(),
          )
        ) {
          setError(`Folder "${name}" already exists here.`);
          return;
        }
        setError(null);
        setNotice(null);
        setBusy(true);
        try {
          const mod = await import("./telegram/files.ts");
          const saved = await mod.createFolderInManifest(manifest, manifestRef, name, {
            passphrase: activePassphrase,
            parentId,
            onFloodWait: (sec) => setFloodWaitSec(sec),
          });
          setManifest(saved.manifest);
          setManifestRef(saved.ref);
          setSelectedFolder(saved.folderId);
          setNotice(
            parentName
              ? `Created folder "${name}" inside "${parentName}".`
              : activePassphrase
                ? `Created encrypted folder "${name}" in Telegram.`
                : `Folder "${name}" created and synced to Telegram.`,
          );
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not create folder.");
        } finally {
          setFloodWaitSec(0);
          setBusy(false);
        }
      },
    });
  }

  function handleRenameFolder(folder: FolderView) {
    if (folder.locked) {
      setError("Enter your Vault passphrase in Settings to rename this locked folder.");
      return;
    }
    if (manifestCorrupt) {
      setError("Folder data in SkyLocker Drive could not be read.");
      return;
    }
    setModal({
      mode: "prompt",
      title: "Rename folder",
      description:
        activePassphrase || folder.encrypted
          ? "Updates the encrypted folder name in Telegram."
          : "Updates the folder name in Telegram across all devices.",
      initialValue: folder.name,
      placeholder: "Folder name",
      confirmLabel: "Save name",
      onSubmit: async (nextName) => {
        if (nextName === folder.name) return;
        if (
          folders.some(
            (f) =>
              f.id !== folder.id &&
              !f.locked &&
              (f.parentId ?? null) === (folder.parentId ?? null) &&
              f.name.toLowerCase() === nextName.toLowerCase(),
          )
        ) {
          setError(`Folder "${nextName}" already exists here.`);
          return;
        }
        setError(null);
        setNotice(null);
        setBusy(true);
        try {
          const mod = await import("./telegram/files.ts");
          const saved = await mod.renameFolderInManifest(
            manifest,
            manifestRef,
            folder.id,
            nextName,
            {
              passphrase: activePassphrase,
              onFloodWait: (sec) => setFloodWaitSec(sec),
            },
          );
          setManifest(saved.manifest);
          setManifestRef(saved.ref);
          setNotice(`Renamed folder to "${nextName}".`);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not rename folder.");
        } finally {
          setFloodWaitSec(0);
          setBusy(false);
        }
      },
    });
  }

  function handleDeleteFolder(folder: FolderView) {
    if (manifestCorrupt) {
      setError("Folder data in SkyLocker Drive could not be read.");
      return;
    }
    const insideFiles = files.filter((f) => fileFolderMap[f.id] === folder.id);
    const childFolderCount = folders.filter((f) => (f.parentId ?? null) === folder.id).length;
    const parentId = folder.parentId ?? null;
    const parentName = parentId ? allFolderById.get(parentId)?.name ?? null : null;
    const destinationLabel = parentName ? `"${parentName}"` : '"All files"';
    setModal({
      mode: "confirm",
      title: `Delete "${folder.name}"?`,
      description:
        childFolderCount > 0
          ? `Only this folder is removed. Its ${childFolderCount} child ${childFolderCount === 1 ? "folder" : "folders"} can move safely up to ${destinationLabel}.`
          : `By default, only the folder is removed and its files move safely to ${destinationLabel}.`,
      confirmLabel: "Delete folder",
      danger: true,
      checkbox:
        insideFiles.length > 0
          ? {
              label: `Also delete ${insideFiles.length} ${insideFiles.length === 1 ? "file" : "files"} directly inside this folder from Telegram`,
              defaultChecked: false,
            }
          : undefined,
      onSubmit: async (_val, deleteFiles) => {
        setError(null);
        setNotice(null);
        setBusy(true);
        try {
          const mod = await import("./telegram/files.ts");
          if (deleteFiles && insideFiles.length > 0) {
            for (const f of insideFiles) {
              await mod.deleteSavedFile(f, (sec) => setFloodWaitSec(sec));
            }
          }
          const saved = await mod.deleteFolderInManifest(manifest, manifestRef, folder.id, {
            onFloodWait: (sec) => setFloodWaitSec(sec),
          });
          setManifest(saved.manifest);
          setManifestRef(saved.ref);
          setSelectedFolder(parentId ?? "all");
          if (deleteFiles && insideFiles.length > 0) {
            setNotice(
              `Deleted folder "${folder.name}" and ${insideFiles.length} ${insideFiles.length === 1 ? "file" : "files"}. Anything else moved to ${destinationLabel}.`,
            );
            await loadFiles();
          } else {
            setNotice(
              `Deleted folder "${folder.name}". Contents moved safely to ${destinationLabel}.`,
            );
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not delete folder.");
        } finally {
          setFloodWaitSec(0);
          setBusy(false);
        }
      },
    });
  }

  function handleRenameFile(item: SavedFileItem) {
    setModal({
      mode: "prompt",
      title: "Rename file",
      description: "Metadata only — updates caption in SkyLocker Drive, no re-upload.",
      initialValue: item.name,
      placeholder: "File name",
      confirmLabel: "Save name",
      onSubmit: async (nextName) => {
        if (nextName === item.name) return;
        setError(null);
        setNotice(null);
        setBusy(true);
        try {
          const mod = await import("./telegram/files.ts");
          await mod.updateSavedFileName(item, nextName, (sec) => setFloodWaitSec(sec));
          setNotice(`Renamed file to "${nextName}".`);
          await loadFiles();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not rename file.");
        } finally {
          setFloodWaitSec(0);
          setBusy(false);
        }
      },
    });
  }

  function handleDelete(item: SavedFileItem) {
    setModal({
      mode: "confirm",
      title: `Delete "${item.name}"?`,
      description: "This removes the message from your Telegram storage.",
      confirmLabel: "Delete file",
      danger: true,
      onSubmit: async () => {
        setError(null);
        setNotice(null);
        try {
          const mod = await import("./telegram/files.ts");
          await mod.deleteSavedFile(item, (sec) => setFloodWaitSec(sec));
          setNotice(`Deleted "${item.name}" from SkyLocker Drive.`);
          await loadFiles();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not delete file.");
        } finally {
          setFloodWaitSec(0);
        }
      },
    });
  }

  function handleBulkDelete() {
    if (selectedIds.length === 0) return;
    setModal({
      mode: "confirm",
      title: `Delete ${selectedIds.length} selected file(s)?`,
      description: "This removes those messages from your Telegram storage.",
      confirmLabel: "Delete selected",
      danger: true,
      onSubmit: async () => {
        setError(null);
        setNotice(null);
        setBusy(true);
        try {
          const mod = await import("./telegram/files.ts");
          const targets = files.filter((f) => selectedIds.includes(f.id));
          for (const item of targets) {
            await mod.deleteSavedFile(item, (sec) => setFloodWaitSec(sec));
          }
          setNotice(`Deleted ${targets.length} file(s).`);
          await loadFiles();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not delete selected files.");
        } finally {
          setFloodWaitSec(0);
          setBusy(false);
        }
      },
    });
  }

  async function handleLogout() {
    setLoggingOut(true);
    try {
      const auth = await import("./telegram/auth.ts");
      await auth.logOutBrowser();
      onLoggedOut();
    } finally {
      setLoggingOut(false);
    }
  }

  function handleDragEnter(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current++;
    setIsDragging(true);
  }
  function handleDragOver(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
  }
  function handleDragLeave(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  }
  function handleDrop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const dropped = Array.from(event.dataTransfer.files ?? []);
    if (dropped.length > 0) void uploadMultipleFiles(dropped);
  }

  function startFileDrag(event: DragEvent<HTMLElement>, item: SavedFileItem) {
    setDraggedFileId(item.id);
    const ids = selectedIds.includes(item.id) ? selectedIds : [item.id];
    event.dataTransfer.setData(DRAG_FILE_MIME, JSON.stringify(ids));
    event.dataTransfer.effectAllowed = "move";
    if (ids.length > 1) {
      const badge = document.createElement("div");
      badge.textContent = `${ids.length} files`;
      badge.style.cssText =
        "position:fixed;top:-999px;left:-999px;padding:6px 12px;border-radius:999px;background:#0A66F5;color:#fff;font:600 12px system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,0.45);";
      document.body.appendChild(badge);
      event.dataTransfer.setDragImage(badge, 24, 16);
      setTimeout(() => badge.remove(), 0);
    }
  }

  function handleDeleteDrop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes(DRAG_FILE_MIME)) return;
    event.preventDefault();
    event.stopPropagation();
    const fallbackId = draggedFileId;
    setDropTargetKey(null);
    setDraggedFileId(null);

    let ids: number[] = [];
    try {
      const parsed = JSON.parse(event.dataTransfer.getData(DRAG_FILE_MIME));
      if (Array.isArray(parsed)) ids = parsed.filter((x): x is number => typeof x === "number");
    } catch {
      if (fallbackId !== null) ids = [fallbackId];
    }
    const targets = files.filter((f) => ids.includes(f.id));
    if (targets.length === 0) return;

    setModal({
      mode: "confirm",
      title:
        targets.length === 1
          ? `Delete "${targets[0]!.name}"?`
          : `Delete ${targets.length} files?`,
      description: "This removes those messages from your Telegram storage.",
      confirmLabel: targets.length === 1 ? "Delete" : `Delete ${targets.length}`,
      danger: true,
      onSubmit: async () => {
        setBusy(true);
        setError(null);
        try {
          const mod = await import("./telegram/files.ts");
          for (const target of targets) {
            await mod.deleteSavedFile(target, (sec) => setFloodWaitSec(sec));
          }
          setSelectedIds([]);
          setNotice(
            targets.length === 1
              ? `Deleted "${targets[0]!.name}".`
              : `Deleted ${targets.length} files.`,
          );
          await loadFiles();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not delete dropped files.");
        } finally {
          setBusy(false);
          setFloodWaitSec(0);
        }
      },
    });
  }

  function endFileDrag() {
    setDraggedFileId(null);
    setDropTargetKey(null);
  }

  function startFolderDrag(event: DragEvent<HTMLElement>, folder: FolderView) {
    if (manifestCorrupt) return;
    setDraggedFolderId(folder.id);
    event.dataTransfer.setData(DRAG_FOLDER_MIME, folder.id);
    event.dataTransfer.effectAllowed = "move";
  }

  function endFolderDrag() {
    setDraggedFolderId(null);
    setDropTargetKey(null);
  }

  function handleFolderDragOver(event: DragEvent<HTMLElement>, key: string) {
    const types = event.dataTransfer.types;
    if (!types.includes(DRAG_FILE_MIME) && !types.includes(DRAG_FOLDER_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dropTargetKey !== key) setDropTargetKey(key);
  }

  async function performMoveFolder(folder: FolderView, targetParentId: string | null) {
    if (manifestCorrupt) {
      setError("Folder data in SkyLocker Drive could not be read.");
      return;
    }
    if ((folder.parentId ?? null) === targetParentId) return;
    if (
      targetParentId === folder.id ||
      (targetParentId !== null && folderIsDescendantOf(targetParentId, folder.id))
    ) {
      setError("A folder cannot be moved inside itself or one of its subfolders.");
      return;
    }
    setError(null);
    setNotice(null);
    setBusy(true);
    const targetLabel = targetParentId ? folderPathOf(targetParentId) || "folder" : "Top level";
    try {
      const mod = await import("./telegram/files.ts");
      const saved = await mod.moveFolderInManifest(
        manifest,
        manifestRef,
        folder.id,
        targetParentId,
        { onFloodWait: (sec) => setFloodWaitSec(sec) },
      );
      setManifest(saved.manifest);
      setManifestRef(saved.ref);
      setNotice(
        targetParentId === null
          ? `Moved folder "${folder.name}" to the top level.`
          : `Moved folder "${folder.name}" into "${targetLabel}".`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not move folder.");
    } finally {
      setFloodWaitSec(0);
      setBusy(false);
    }
  }

  async function handleFolderDrop(event: DragEvent<HTMLElement>, targetFolder: string | null) {
    const hasFolderDrag = event.dataTransfer.types.includes(DRAG_FOLDER_MIME);
    const hasFileDrag = event.dataTransfer.types.includes(DRAG_FILE_MIME);
    if (!hasFolderDrag && !hasFileDrag) return;
    event.preventDefault();
    event.stopPropagation();
    setDropTargetKey(null);

    if (hasFolderDrag) {
      let raw = "";
      try {
        raw = event.dataTransfer.getData(DRAG_FOLDER_MIME);
      } catch {
        raw = "";
      }
      const draggedId = raw || draggedFolderId;
      setDraggedFolderId(null);
      const dragged = folders.find((f) => f.id === draggedId);
      if (!dragged) return;
      await performMoveFolder(dragged, targetFolder);
      return;
    }

    setDraggedFileId(null);
    let ids: number[] = [];
    try {
      const parsed = JSON.parse(event.dataTransfer.getData(DRAG_FILE_MIME));
      if (Array.isArray(parsed)) ids = parsed.filter((x): x is number => typeof x === "number");
    } catch {
      if (draggedFileId !== null) ids = [draggedFileId];
    }
    await moveItemsToFolder(ids, targetFolder);
  }

  const SHARED_CLOUD_CACHE_KEY = "skylocker_shared_tg_to_cloud_v1";

  function sharedItemKey(item: SavedFileItem): string {
    return `${item.channelId ?? ""}:${item.id}:${item.size}`;
  }

  function getCachedSharedFile(item: SavedFileItem): FileItem | null {
    try {
      const raw = localStorage.getItem(SHARED_CLOUD_CACHE_KEY);
      if (!raw) return null;
      const map = JSON.parse(raw) as Record<string, FileItem>;
      return map[sharedItemKey(item)] ?? null;
    } catch {
      return null;
    }
  }

  function setCachedSharedFile(item: SavedFileItem, cloudFile: FileItem): void {
    try {
      const raw = localStorage.getItem(SHARED_CLOUD_CACHE_KEY);
      const map = raw ? (JSON.parse(raw) as Record<string, FileItem>) : {};
      map[sharedItemKey(item)] = cloudFile;
      localStorage.setItem(SHARED_CLOUD_CACHE_KEY, JSON.stringify(map));
    } catch {
      // ignore storage quota errors
    }
  }

  async function openShareModalForCloudFile(cloudFile: FileItem) {
    setShareTarget({ kind: "file", item: cloudFile });
    setShareMaxDownloads("");
    setSharePassword("");
    setShareLabel("");
    setShareAllowPreview(true);
    setShareAllowDownload(true);
    setShareIncludeSubfolders(false);
    setCreatedShare(null);
    setFileShares([]);
    try {
      const apiMod = await import("./api.ts");
      const existing = await apiMod.fetchFileShares(cloudFile.id);
      setFileShares(existing);
    } catch {
      // leave empty list if fetch fails
    }
  }

  async function handleShareViaCloud(item: SavedFileItem) {
    if (!CLOUD_ENABLED) return;
    if (!cloudSignedIn) {
      setModal({
        mode: "confirm",
        title: "Sign in to share links?",
        description:
          "Sign in with Email or Google to create shareable links with expiry, password, and download limits.",
        confirmLabel: "Sign in / Sign up",
        onSubmit: () => {
          onSwitchToCloud();
        },
      });
      return;
    }
    if (crossTransfer) return;

    if (item.parts && item.parts.length > 1) {
      setError(
        "Direct sharing supports single-part files up to 1.9 GB. Download it first, then upload it to SkyCloud.",
      );
      return;
    }
    const MAX_CROSS_BYTES = 1900 * 1024 * 1024;
    if (item.size > MAX_CROSS_BYTES) {
      setError(
        "Direct sharing supports files up to 1.9 GB. For larger files, download and upload directly to SkyCloud.",
      );
      return;
    }
    if (item.encrypted && !vaultPassphrase) {
      setError("Enter your Vault passphrase in Settings before sharing this file.");
      return;
    }

    const cached = getCachedSharedFile(item);
    if (cached) {
      try {
        const apiMod = await import("./api.ts");
        const existing = await apiMod.fetchFileShares(cached.id);
        setShareTarget({ kind: "file", item: cached });
        setShareMaxDownloads("");
        setSharePassword("");
        setShareLabel("");
        setShareAllowPreview(true);
        setShareAllowDownload(true);
        setShareIncludeSubfolders(false);
        setCreatedShare(null);
        setFileShares(existing);
        return;
      } catch {
        // cached file was deleted or unavailable — upload a fresh copy below
      }
    }

    setModal({
      mode: "confirm",
      title: `Share "${item.name}"?`,
      description:
        "A copy will be placed in your Cloud drive so anyone with the link can access it. You can revoke links anytime in Settings.",
      confirmLabel: "Create share link",
      onSubmit: () => {
        void uploadAndOpenShareModal(item);
      },
    });
  }

  async function uploadAndOpenShareModal(item: SavedFileItem) {
    const controller = new AbortController();
    crossAbortRef.current = controller;
    setError(null);
    setNotice(null);
    setCrossTransfer({
      name: item.name,
      label: "Preparing share link…",
      done: 0,
      total: Math.max(1, item.size),
    });

    try {
      const tgMod = await import("./telegram/files.ts");
      const fetched = await tgMod.fetchSavedFileBlob(item, {
        allowAnyMime: true,
        passphrase: item.encrypted ? vaultPassphrase : undefined,
        signal: controller.signal,
        onFloodWait: (sec) => setFloodWaitSec(sec),
        onProgress: (done, total) => {
          setCrossTransfer({
            name: item.name,
            label: "Reading from Telegram…",
            done,
            total: Math.max(1, total),
          });
        },
      });

      const fileObj = new File([fetched.blob], fetched.name, {
        type: fetched.mime || "application/octet-stream",
      });

      const apiMod = await import("./api.ts");
      const existingFolders = await apiMod.fetchFolders();
      const DEST_NAME = "From Telegram";
      let destFolder = existingFolders.find(
        (f) => f.name.toLowerCase() === DEST_NAME.toLowerCase(),
      );
      if (!destFolder) {
        destFolder = await apiMod.createFolder(DEST_NAME);
      }

      setCrossTransfer({
        name: fetched.name,
        label: "Uploading for share link…",
        done: 0,
        total: Math.max(1, fileObj.size),
      });

      await apiMod.uploadFileResumable(fileObj, {
        folderId: destFolder.id,
        signal: controller.signal,
        onProgress: (info) => {
          const done =
            info.stage === "uploading_main"
              ? info.tgUploadedBytes
              : info.uploadedBytes;
          setCrossTransfer({
            name: fetched.name,
            label:
              info.stage === "uploading_main"
                ? "Finalizing share…"
                : "Uploading for share link…",
            done,
            total: Math.max(1, info.totalBytes),
          });
        },
      });

      const res = await apiMod.fetchFiles(destFolder.id);
      const match = res.files
        .filter((f) => f.name === fetched.name && f.size === fileObj.size)
        .sort((a, b) => b.id - a.id)[0]
        ?? res.files.sort((a, b) => b.id - a.id)[0];

      if (!match) {
        throw new Error("File uploaded, but could not open share dialog. Open Cloud → From Telegram to share it.");
      }

      setCachedSharedFile(item, match);
      await openShareModalForCloudFile(match);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setNotice("Share canceled.");
      } else {
        setError(err instanceof Error ? err.message : "Could not prepare share link.");
      }
    } finally {
      crossAbortRef.current = null;
      setCrossTransfer(null);
    }
  }

  async function handleCreateShareLink(expiry: ShareExpiryPayload) {
    if (!shareTarget || shareTarget.kind !== "file") return;
    setShareBusy(true);
    setError(null);
    try {
      const apiMod = await import("./api.ts");
      const maxNum = shareMaxDownloads.trim() ? Number(shareMaxDownloads.trim()) : null;
      const created = await apiMod.createShareLink(shareTarget.item.id, {
        ...expiry,
        maxDownloads:
          maxNum !== null && Number.isInteger(maxNum) && maxNum > 0 ? maxNum : null,
        ...(sharePassword.trim() ? { password: sharePassword.trim() } : {}),
      });
      setCreatedShare(created);
      const updated = await apiMod.fetchFileShares(shareTarget.item.id);
      setFileShares(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create share link.");
    } finally {
      setShareBusy(false);
    }
  }

  async function handleRevokeShareLink(prefix: string) {
    if (!shareTarget || shareTarget.kind !== "file") return;
    setShareBusy(true);
    setError(null);
    try {
      const apiMod = await import("./api.ts");
      await apiMod.revokeShareLink(shareTarget.item.id, prefix);
      const updated = await apiMod.fetchFileShares(shareTarget.item.id);
      setFileShares(updated);
      if (createdShare?.token.startsWith(prefix)) {
        setCreatedShare(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke share link.");
    } finally {
      setShareBusy(false);
    }
  }

  async function handleSendToCloud(item: SavedFileItem) {
    if (!CLOUD_ENABLED) return;
    if (!cloudSignedIn) {
      setModal({
        mode: "confirm",
        title: "Sign up for SkyCloud?",
        description:
          "You aren't signed in to Email yet. Sign up or log in first, then you can send files straight into a \"From Telegram\" folder.",
        confirmLabel: "Sign in / Sign up",
        onSubmit: () => {
          onSwitchToCloud();
        },
      });
      return;
    }
    if (crossTransfer) return;

    if (item.parts && item.parts.length > 1) {
      setError(
        "This file is split into multiple parts (> 1.9 GB). Download it first, then upload it to SkyCloud.",
      );
      return;
    }
    const MAX_CROSS_BYTES = 1900 * 1024 * 1024;
    if (item.size > MAX_CROSS_BYTES) {
      setError(
        "Sending directly between Own Telegram and SkyCloud supports files up to 1.9 GB. For larger files, download and upload directly.",
      );
      return;
    }
    if (item.encrypted && !vaultPassphrase) {
      setError("Enter your Vault passphrase in Settings before sending this encrypted file to SkyCloud.");
      return;
    }

    const controller = new AbortController();
    crossAbortRef.current = controller;
    setError(null);
    setNotice(null);
    setCrossTransfer({
      name: item.name,
      label: "Reading from Telegram…",
      done: 0,
      total: Math.max(1, item.size),
    });

    try {
      const tgMod = await import("./telegram/files.ts");
      const fetched = await tgMod.fetchSavedFileBlob(item, {
        allowAnyMime: true,
        passphrase: item.encrypted ? vaultPassphrase : undefined,
        signal: controller.signal,
        onFloodWait: (sec) => setFloodWaitSec(sec),
        onProgress: (done, total) => {
          setCrossTransfer({
            name: item.name,
            label: "Reading from Telegram…",
            done,
            total: Math.max(1, total),
          });
        },
      });

      const fileObj = new File([fetched.blob], fetched.name, {
        type: fetched.mime || "application/octet-stream",
      });

      const apiMod = await import("./api.ts");
      const existingFolders = await apiMod.fetchFolders();
      const DEST_NAME = "From Telegram";
      let destFolder = existingFolders.find(
        (f) => f.name.toLowerCase() === DEST_NAME.toLowerCase(),
      );
      if (!destFolder) {
        destFolder = await apiMod.createFolder(DEST_NAME);
      }

      setCrossTransfer({
        name: fetched.name,
        label: "Sending to SkyCloud…",
        done: 0,
        total: Math.max(1, fileObj.size),
      });

      await apiMod.uploadFileResumable(fileObj, {
        folderId: destFolder.id,
        signal: controller.signal,
        onProgress: (info) => {
          const done =
            info.stage === "uploading_main"
              ? info.tgUploadedBytes
              : info.uploadedBytes;
          setCrossTransfer({
            name: fetched.name,
            label:
              info.stage === "uploading_main"
                ? "Saving in SkyCloud…"
                : "Sending to SkyCloud…",
            done,
            total: Math.max(1, info.totalBytes),
          });
        },
      });

      setNotice(`Sent "${fetched.name}" to SkyCloud → "From Telegram".`);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setNotice("Send canceled.");
      } else {
        setError(err instanceof Error ? err.message : "Could not send file to SkyCloud.");
      }
    } finally {
      crossAbortRef.current = null;
      setCrossTransfer(null);
    }
  }

  async function handleTogglePinFolder(folder: FolderView) {
    if (manifestCorrupt) {
      setError("Folder data in SkyLocker Drive could not be read.");
      return;
    }
    const nextPinned = !folder.pinned;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const mod = await import("./telegram/files.ts");
      const saved = await mod.setFolderPinnedInManifest(
        manifest,
        manifestRef,
        folder.id,
        nextPinned,
        { onFloodWait: (sec) => setFloodWaitSec(sec) },
      );
      setManifest(saved.manifest);
      setManifestRef(saved.ref);
      setNotice(
        nextPinned
          ? `Pinned "${folder.name}" to main view.`
          : `Unpinned "${folder.name}" from main view.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update folder pin.");
    } finally {
      setBusy(false);
    }
  }

  function buildFolderMenuItems(folder: FolderView): DriveMenuItem[] {
    const items: DriveMenuItem[] = [
      { label: "Open", onClick: () => setSelectedFolder(folder.id) },
      {
        label: folder.pinned ? "Unpin from main" : "Pin to main",
        onClick: () => void handleTogglePinFolder(folder),
        disabled: busy,
      },
      {
        label: "Rename",
        onClick: () => handleRenameFolder(folder),
        disabled: busy || folder.locked,
      },
      {
        label: "Delete",
        onClick: () => handleDeleteFolder(folder),
        danger: true,
        disabled: busy,
      },
    ];
    const moveTargets: DriveMenuItem[] = [];
    if ((folder.parentId ?? null) !== null) {
      moveTargets.push({
        label: "Top level",
        onClick: () => void performMoveFolder(folder, null),
        disabled: busy,
      });
    }
    for (const { folder: candidate } of flattenedFolders) {
      if (candidate.id === folder.id) continue;
      if ((folder.parentId ?? null) === candidate.id) continue;
      if (folderIsDescendantOf(candidate.id, folder.id)) continue;
      moveTargets.push({
        label: folderPathOf(candidate.id),
        onClick: () => void performMoveFolder(folder, candidate.id),
        disabled: busy,
      });
    }
    if (moveTargets.length > 0) {
      items.splice(3, 0, { label: "Move to", disabled: busy, children: moveTargets });
    }
    return items;
  }

  function buildMenuItems(item: SavedFileItem): DriveMenuItem[] {
    if (isItemMasked(item)) {
      return [
        {
          label: "Open",
          onClick: () => {
            const fid = fileFolderMap[item.id];
            if (fid) setSelectedFolder(fid);
          },
        },
      ];
    }
    const items: DriveMenuItem[] = [];
    const previewKind = item.encrypted ? "encrypted" : getPersonalPreviewKind(item.name);
    if (previewKind) {
      items.push({ label: "Preview", onClick: () => void openPreview(item) });
    }
    items.push({
      label: "Download",
      onClick: () => void handleDownload(item),
      disabled: uploadState !== null || downloadState !== null,
    });
    if (CLOUD_ENABLED) {
      items.push({
        label: "Share link",
        onClick: () => void handleShareViaCloud(item),
        disabled: uploadState !== null || downloadState !== null || crossTransfer !== null,
      });
      items.push({
        label: "Send to SkyCloud",
        onClick: () => void handleSendToCloud(item),
        disabled: uploadState !== null || downloadState !== null || crossTransfer !== null,
      });
    }
    items.push({ label: "Rename", onClick: () => handleRenameFile(item), disabled: busy });
    const currentFolderId = fileFolderMap[item.id] ?? null;
    const moveTargets: DriveMenuItem[] = [];
    if (currentFolderId) {
      moveTargets.push({
        label: "All files",
        onClick: () => void moveItemsToFolder([item.id], null),
        disabled: busy,
      });
    }
    for (const { folder, depth } of flattenedFolders) {
      if (folder.id !== currentFolderId) {
        moveTargets.push({
          label: `${depth > 0 ? "↳ " : ""}${folderPathOf(folder.id)}`,
          onClick: () => void moveItemsToFolder([item.id], folder.id),
          disabled: busy,
        });
      }
    }
    if (moveTargets.length > 0) {
      items.push({ label: "Move to", disabled: busy, children: moveTargets });
    }
    items.push({ label: "Delete", onClick: () => handleDelete(item), danger: true });
    return items;
  }

  const activeFolder =
    selectedFolder !== "all" && selectedFolder !== "root" && selectedFolder !== "notes"
      ? folders.find((f) => f.id === selectedFolder) ?? null
      : null;
  const activeAncestors: FolderView[] = (() => {
    if (!activeFolder) return [];
    const chain: FolderView[] = [];
    const seen = new Set<string>([activeFolder.id]);
    let cur = activeFolder.parentId ?? null;
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const f = allFolderById.get(cur);
      if (!f) break;
      chain.unshift(f);
      cur = f.parentId ?? null;
    }
    return chain;
  })();
  const activeSubfolders = activeFolder
    ? visibleFolders
        .filter((f) => (f.parentId ?? null) === activeFolder.id)
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  const viewTitle =
    selectedFolder === "all"
      ? "My Drive"
      : selectedFolder === "root"
        ? "All files"
        : activeFolder?.name ?? "My Drive";

  const uploadPct =
    uploadState && uploadState.total > 0
      ? Math.min(100, Math.round((uploadState.done / uploadState.total) * 100))
      : 0;
  const downloadPct =
    downloadState && downloadState.total > 0
      ? Math.min(100, Math.round((downloadState.done / downloadState.total) * 100))
      : 0;

  return (
    <div
      className="min-h-screen bg-[var(--color-page)] text-[var(--color-ink)] flex flex-col lg:flex-row"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag-and-drop overlay */}
      {isDragging ? (
        <div className="fixed inset-0 z-50 bg-[#0B0B0B]/75 backdrop-blur-xs flex items-center justify-center p-6 pointer-events-none">
          <div className="rounded-[28px] border-2 border-dashed border-[#0A66F5] bg-[#161616] px-12 py-10 text-center shadow-2xl space-y-2">
            <p className="font-display font-semibold text-2xl text-[#F2F2F2]">
              Drop file to upload
            </p>
            <p className="text-xs text-[#9A9A9A]">
              Saved to {activeFolder?.name ?? "SkyLocker Drive"}
            </p>
          </div>
        </div>
      ) : null}

      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-[248px] lg:shrink-0 lg:sticky lg:top-0 lg:h-screen flex-col justify-between border-r border-[#1F1F23] bg-[#0D0D0F] p-3.5">
        <div className="space-y-6 overflow-y-auto pr-0.5">
          <div className="flex items-center gap-2.5 px-2 pt-1">
            <span
              className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#0A66F5] text-[#F2F2F2] shrink-0"
              aria-hidden="true"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5">
                <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
              </svg>
            </span>
            <span className="font-display font-semibold text-base tracking-tight text-[#F4F4F5]">
              SkyLocker
            </span>
            <span className="ml-auto rounded-full bg-[#0A66F5]/14 border border-[#0A66F5]/25 px-2 py-0.5 text-[10px] font-medium text-[#7BAEFF]">
              Self Host
            </span>
          </div>

          <nav className="space-y-0.5 text-[13px]" aria-label="Personal Drive navigation">
            <button
              type="button"
              onClick={() => setSelectedFolder("all")}
              className={`w-full flex items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 font-medium transition-colors cursor-pointer ${
                selectedFolder === "all"
                  ? "bg-[#0A66F5]/14 text-[#F4F4F5] ring-1 ring-inset ring-[#0A66F5]/25"
                  : "text-[#9A9AA2] hover:bg-[#17171B] hover:text-[#F4F4F5]"
              }`}
            >
              <span className="inline-flex items-center gap-2.5 min-w-0">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={`h-[15px] w-[15px] shrink-0 ${selectedFolder === "all" ? "text-[#6BA5FF]" : "text-[#6E6E77]"}`} aria-hidden="true">
                  <rect x="3" y="3" width="7" height="7" rx="1.5" />
                  <rect x="14" y="3" width="7" height="7" rx="1.5" />
                  <rect x="3" y="14" width="7" height="7" rx="1.5" />
                  <rect x="14" y="14" width="7" height="7" rx="1.5" />
                </svg>
                <span>My Drive</span>
              </span>
              <span className="text-[11px] opacity-60 tabular-nums">{files.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setSelectedFolder("root")}
              onDragOver={(e) => handleFolderDragOver(e, "sidebar-root")}
              onDragLeave={() => setDropTargetKey((k) => (k === "sidebar-root" ? null : k))}
              onDrop={(e) => void handleFolderDrop(e, null)}
              className={`w-full flex items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 font-medium transition-colors cursor-pointer ${
                dropTargetKey === "sidebar-root"
                  ? "bg-[#0A66F5]/25 text-[#F4F4F5] ring-2 ring-[#0A66F5]"
                  : selectedFolder === "root"
                    ? "bg-[#0A66F5]/14 text-[#F4F4F5] ring-1 ring-inset ring-[#0A66F5]/25"
                    : "text-[#9A9AA2] hover:bg-[#17171B] hover:text-[#F4F4F5]"
              }`}
            >
              <span className="inline-flex items-center gap-2.5 min-w-0">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={`h-[15px] w-[15px] shrink-0 ${selectedFolder === "root" ? "text-[#6BA5FF]" : "text-[#6E6E77]"}`} aria-hidden="true">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
                  <path d="M14 2v6h6" />
                </svg>
                <span>All files</span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => setSelectedFolder("notes")}
              className={`w-full flex items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 font-medium transition-colors cursor-pointer ${
                isNotesView
                  ? "bg-[#0A66F5]/14 text-[#F4F4F5] ring-1 ring-inset ring-[#0A66F5]/25"
                  : "text-[#9A9AA2] hover:bg-[#17171B] hover:text-[#F4F4F5]"
              }`}
            >
              <span className="inline-flex items-center gap-2.5 min-w-0">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={`h-[15px] w-[15px] shrink-0 ${isNotesView ? "text-[#6BA5FF]" : "text-[#6E6E77]"}`} aria-hidden="true">
                  <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                  <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z" />
                  <path d="M8 7h8M8 11h6" />
                </svg>
                <span>Notes</span>
              </span>
              {savedNotes.length > 0 ? (
                <span className="text-[11px] opacity-60 tabular-nums">{savedNotes.length}</span>
              ) : null}
            </button>
          </nav>

          {/* Folders */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-2.5">
              <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[#686872]">
                Folders
              </span>
              <button
                type="button"
                onClick={handleCreateFolder}
                className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[#6BA5FF] hover:bg-[#1A1A20] transition-colors cursor-pointer"
              >
                + New
              </button>
            </div>
            <div className="space-y-0.5 text-[13px]">
              {visibleFolders.length === 0 ? (
                <p className="px-2.5 py-1 text-xs text-[#666670]">
                  No folders yet
                </p>
              ) : (
                flattenedFolders.map(({ folder, depth }) => {
                  const isDropTarget = dropTargetKey === `sidebar-${folder.id}`;
                  const isActive = selectedFolder === folder.id;
                  return (
                    <div
                      key={folder.id}
                      draggable={!manifestCorrupt}
                      onDragStart={(e) => startFolderDrag(e, folder)}
                      onDragEnd={endFolderDrag}
                      style={{ paddingLeft: `${10 + Math.min(depth, 8) * 14}px` }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setContextMenu({
                          x: e.clientX,
                          y: e.clientY,
                          items: buildFolderMenuItems(folder),
                        });
                      }}
                      onDragOver={(e) => handleFolderDragOver(e, `sidebar-${folder.id}`)}
                      onDragLeave={() =>
                        setDropTargetKey((k) => (k === `sidebar-${folder.id}` ? null : k))
                      }
                      onDrop={(e) => void handleFolderDrop(e, folder.id)}
                      className={`group w-full flex items-center gap-1 rounded-[10px] pr-1.5 py-1.5 transition-colors ${
                        isDropTarget
                          ? "bg-[#0A66F5]/25 text-[#F4F4F5] ring-2 ring-[#0A66F5]"
                          : isActive
                            ? "bg-[#0A66F5]/14 text-[#F4F4F5] font-medium ring-1 ring-inset ring-[#0A66F5]/25"
                            : "text-[#9A9AA2] hover:bg-[#17171B] hover:text-[#F4F4F5]"
                      } ${draggedFolderId === folder.id ? "opacity-50" : ""}`}
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedFolder(folder.id)}
                        className="flex-1 flex items-center gap-2 min-w-0 text-left cursor-pointer h-6"
                      >
                        {folder.encrypted || folder.encVerify ? (
                          <FolderLockIcon
                            className={`h-[14px] w-[14px] shrink-0 ${
                              folder.encVerify
                                ? unlockedFolderKeys[folder.id]
                                  ? "text-emerald-400"
                                  : "text-[#6BA5FF]"
                                : folder.locked
                                  ? "text-[#FFD59A]"
                                  : "text-emerald-400"
                            }`}
                          />
                        ) : (
                          <svg viewBox="0 0 24 24" fill="currentColor" className={`h-[14px] w-[14px] shrink-0 ${isActive ? "text-[#6BA5FF]" : "text-[#5C5C66] group-hover:text-[#8E8E99]"}`} aria-hidden="true">
                            <path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.4.6l1.4 1.4H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
                          </svg>
                        )}
                        <span className="truncate">{folder.name}</span>
                        {folder.pinned ? (
                          <svg viewBox="0 0 24 24" fill="currentColor" className="h-2.5 w-2.5 shrink-0 text-[#6BA5FF]/80 ml-auto" aria-hidden="true">
                            <path d="M16 3a1 1 0 0 1 .7.3l4 4a1 1 0 0 1-.4 1.65l-3.2.8-3.6 3.6.7 3.7a1 1 0 0 1-1.69.9L9.3 14.7 4.7 19.3a1 1 0 0 1-1.4-1.4l4.6-4.6-3.25-3.21a1 1 0 0 1 .9-1.69l3.7.7 3.6-3.6.8-3.2A1 1 0 0 1 16 3Z" />
                          </svg>
                        ) : null}
                      </button>
                      <div
                        className="relative h-6 w-6 shrink-0 flex items-center justify-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="text-[11px] opacity-55 tabular-nums transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 pointer-events-none">
                          {folder.fileCount}
                        </span>
                        <div className="absolute inset-0 flex items-center justify-center opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto">
                          <DriveMenu
                            compact
                            label={`Actions for ${folder.name}`}
                            items={buildFolderMenuItems(folder)}
                          />
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Bottom storage + actions */}
        <div className="shrink-0 pt-3 space-y-3">
          <div className="space-y-3.5 pt-3.5 border-t border-[#1F1F23]">
            <div className="space-y-1 px-1">
              <div className="flex justify-between text-xs">
                <span className="text-[#8A8A93]">Storage</span>
                <span className="text-[#F4F4F5] tabular-nums font-medium">{formatSize(totalBytes)} used</span>
              </div>
              <p className="text-[11px] text-[#666670]">
                Synced in your SkyLocker Drive channel
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowSettings(true)}
                className="flex-1 h-8 rounded-[10px] border border-[#26262C] bg-[#131317] px-3 text-xs font-medium text-[#E4E4E7] hover:bg-[#1E1E24] transition-colors whitespace-nowrap cursor-pointer"
              >
                Settings
              </button>
              <WorkspaceMenu
                current="telegram"
                telegramSignedIn
                cloudSignedIn={cloudSignedIn}
                onSelectTelegram={() => {}}
                onSelectCloud={onSwitchToCloud}
                onGoHome={onGoHome}
                onLogout={() => void handleLogout()}
                loggingOut={loggingOut}
              />
            </div>
          </div>
        </div>
      </aside>

      {/* Main area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Mobile header */}
        <header className="lg:hidden border-b border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#0A66F5] text-[#F2F2F2]"
              aria-hidden="true"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5">
                <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
              </svg>
            </span>
            <span className="font-display font-semibold text-base tracking-tight truncate">
              SkyLocker
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowSettings(true)}
              className="rounded-[10px] border border-[var(--color-border-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-ink)]"
            >
              Settings
            </button>
            <WorkspaceMenu
              current="telegram"
              telegramSignedIn
              cloudSignedIn={cloudSignedIn}
              onSelectTelegram={() => {}}
              onSelectCloud={onSwitchToCloud}
              onGoHome={onGoHome}
              onLogout={() => void handleLogout()}
              loggingOut={loggingOut}
              compact
            />
          </div>
        </header>

        <main className="flex-1 max-w-[1160px] w-full mx-auto px-4 sm:px-8 py-6 sm:py-8 space-y-6 pb-28">
          {isNotesView ? (
            <NotesView
              existingNotes={savedNotes}
              supportsExpiry={false}
              folders={visibleFolders.filter((f) => !f.encVerify && !f.locked).map((f) => ({ id: f.id, name: f.name }))}
              saving={savingNote}
              formatSize={formatSize}
              onSave={async (input) => {
                setSavingNote(true);
                setError(null);
                const controller = new AbortController();
                try {
                  let targetFolderId: string | null =
                    typeof input.folderId === "string" ? input.folderId : null;
                  if (!targetFolderId) {
                    const docs = folders.find((f) => f.name.toLowerCase() === "documents");
                    if (docs) targetFolderId = docs.id;
                  }
                  const mod = await import("./telegram/files.ts");
                  const res = await mod.uploadSavedFile(input.file, {
                    signal: controller.signal,
                    passphrase: undefined,
                    onProgress: () => {},
                    onFloodWait: (sec) => setFloodWaitSec(sec),
                  });
                  if (targetFolderId && res.messageId !== null && !manifestCorrupt) {
                    const saved = await mod.assignFilesToFolderInManifest(
                      manifest,
                      manifestRef,
                      [res.messageId],
                      targetFolderId,
                      { onFloodWait: (sec) => setFloodWaitSec(sec) },
                    );
                    setManifest(saved.manifest);
                    setManifestRef(saved.ref);
                  }
                  setNotice(`Saved note "${input.file.name}".`);
                  await loadFiles();
                } finally {
                  setSavingNote(false);
                }
              }}
              onOpenNote={(id) => {
                const match = files.find((f) => f.id === Number(id));
                if (match) void openPreview(match);
              }}
            />
          ) : (
            <>
          {/* Heading + Upload */}
          <section className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
            <div className="space-y-1 min-w-0">
              {activeFolder ? (
                <nav
                  aria-label="Folder path"
                  className="flex flex-wrap items-center gap-1 text-xs text-[#8A8A93] pb-0.5"
                >
                  <button
                    type="button"
                    onClick={() => setSelectedFolder("all")}
                    className="hover:text-[#F2F2F2] transition-colors cursor-pointer"
                  >
                    My Drive
                  </button>
                  {activeAncestors.map((ancestor) => (
                    <span key={ancestor.id} className="inline-flex items-center gap-1">
                      <span className="opacity-50">/</span>
                      <button
                        type="button"
                        onClick={() => setSelectedFolder(ancestor.id)}
                        className="hover:text-[#F2F2F2] transition-colors cursor-pointer"
                      >
                        {ancestor.name}
                      </button>
                    </span>
                  ))}
                  <span className="opacity-50">/</span>
                  <span className="text-[#F2F2F2] font-medium">{activeFolder.name}</span>
                </nav>
              ) : null}
              <h1 className="font-display font-semibold text-3xl sm:text-4xl text-[var(--color-ink)] truncate">
                {viewTitle}
              </h1>
              {activeFolder ? (
                <div className="flex flex-wrap items-center gap-2 pt-1.5">
                  <button
                    type="button"
                    onClick={() => handleCreateFolder()}
                    className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] transition-colors cursor-pointer"
                  >
                    New subfolder
                  </button>
                  {activeFolder.encVerify && unlockedFolderKeys[activeFolder.id] ? (
                    <button
                      type="button"
                      onClick={() => {
                        setUnlockedFolderKeys((prev) => {
                          const next = { ...prev };
                          delete next[activeFolder.id];
                          return next;
                        });
                        setNotice(`Locked "${activeFolder.name}".`);
                      }}
                      className="rounded-[10px] border border-emerald-500/35 bg-emerald-500/12 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 transition-colors cursor-pointer"
                    >
                      Lock folder
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={activeFolder.locked}
                    onClick={() => handleRenameFolder(activeFolder)}
                    className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                  >
                    Rename folder
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteFolder(activeFolder)}
                    className="rounded-[10px] border border-[#FF5C5C]/30 bg-[#FF5C5C]/10 px-3 py-1.5 text-xs font-medium text-[#FF8A8A] hover:bg-[#FF5C5C]/20 transition-colors cursor-pointer"
                  >
                    Delete folder
                  </button>
                </div>
              ) : (
                <p className="text-xs text-[var(--color-muted)]">
                  Free disk storage through your Telegram connection.
                </p>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void loadFiles()}
                disabled={loading}
                aria-label="Refresh files"
                title="Refresh files"
                className="inline-flex h-10 w-10 items-center justify-center rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] text-[var(--color-muted)] hover:text-[var(--color-ink)] hover:bg-[#222222] disabled:opacity-50 transition-colors cursor-pointer"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M21 3v5h-5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                onChange={handleFilePick}
                disabled={uploadState !== null || downloadState !== null}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploadState !== null || downloadState !== null}
                className="flex-1 sm:flex-none rounded-[14px] bg-[#0A66F5] px-5 py-2.5 text-sm font-medium text-[#F2F2F2] hover:bg-[#0A66F5]/90 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <RollText>Upload file</RollText>
              </button>
            </div>
          </section>

          {/* Mobile folder chips */}
          <section className="lg:hidden flex items-center gap-2 overflow-x-auto pb-1">
            <button
              type="button"
              onClick={() => setSelectedFolder("all")}
              className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium border ${
                selectedFolder === "all"
                  ? "bg-[#F2F2F2] text-[#0B0B0B] border-[#F2F2F2]"
                  : "bg-[var(--color-panel)] text-[var(--color-muted)] border-[var(--color-border-subtle)]"
              }`}
            >
              My Drive
            </button>
            <button
              type="button"
              onClick={() => setSelectedFolder("root")}
              className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium border ${
                selectedFolder === "root"
                  ? "bg-[#F2F2F2] text-[#0B0B0B] border-[#F2F2F2]"
                  : "bg-[var(--color-panel)] text-[var(--color-muted)] border-[var(--color-border-subtle)]"
              }`}
            >
              All files
            </button>
            {flattenedFolders.map(({ folder, depth }) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => setSelectedFolder(folder.id)}
                className={`shrink-0 inline-flex items-center gap-1 rounded-full px-3.5 py-1.5 text-xs font-medium border ${
                  selectedFolder === folder.id
                    ? "bg-[#F2F2F2] text-[#0B0B0B] border-[#F2F2F2]"
                    : "bg-[var(--color-panel)] text-[var(--color-muted)] border-[var(--color-border-subtle)]"
                }`}
              >
                {depth > 0 ? <span className="opacity-60">↳</span> : null}
                {folder.encrypted ? <FolderLockIcon className="h-3 w-3 shrink-0" /> : null}
                <span>{folder.name}</span>
              </button>
            ))}
            <button
              type="button"
              onClick={() => setSelectedFolder("notes")}
              className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium border ${
                isNotesView
                  ? "bg-[#F2F2F2] text-[#0B0B0B] border-[#F2F2F2]"
                  : "bg-[var(--color-panel)] text-[var(--color-muted)] border-[var(--color-border-subtle)]"
              }`}
            >
              Notes
            </button>
            <button
              type="button"
              onClick={handleCreateFolder}
              className="shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium border border-dashed border-[var(--color-border-subtle)] text-[#CFC6FF]"
            >
              + Folder
            </button>
          </section>

          {/* Storage donut + 7-day uploads overview (shown in My Drive only; no limits shown) */}
          {selectedFolder === "all" ? (
            <StorageOverview
              totalBytes={totalBytes}
              fileCount={files.length}
              categories={personalCategoryStats}
              uploads={files.map((f) => ({ timestamp: f.date, bytes: f.size }))}
              formatSize={formatSize}
              subtitle="Browser only"
            />
          ) : null}

          {(() => {
            const activeTransfer = uploadState ?? downloadState;
            if (!activeTransfer) return null;
            const isLarge = activeTransfer.total >= 50 * 1024 * 1024;
            const isMobile =
              typeof navigator !== "undefined" &&
              /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
            if (!isLarge && !isMobile) return null;
            return (
              <div className="rounded-[14px] border border-[#FFB020]/30 bg-[#FFB020]/10 px-4 py-3 text-xs text-[#FFD59A] leading-relaxed">
                <strong>Keep this tab open</strong> and don&rsquo;t lock your screen until{" "}
                <span className="font-medium text-[#F2F2F2]">{activeTransfer.name}</span> finishes.
              </div>
            );
          })()}

          {manifestCorrupt ? (
            <div className="rounded-[14px] border border-[#FFB020]/40 bg-[#FFB020]/10 px-4 py-3 text-xs text-[#FFD59A] leading-relaxed">
              Folder data in SkyLocker Drive could not be read. None of your files were deleted — they are all safe below.
            </div>
          ) : lockedFolderCount > 0 ? (
            <div className="rounded-[14px] border border-[#2A2A2A] bg-[var(--color-panel)] px-4 py-3 text-xs text-[var(--color-muted)] flex flex-wrap items-center justify-between gap-2">
              <span>
                {folderUnlockFailed
                  ? `Your Vault password could not unlock ${lockedFolderCount} encrypted ${lockedFolderCount === 1 ? "folder" : "folders"}.`
                  : `${lockedFolderCount} encrypted ${lockedFolderCount === 1 ? "folder is" : "folders are"} locked. Enter your Vault password to see ${lockedFolderCount === 1 ? "its name" : "their names"}.`}
              </span>
              <button
                type="button"
                onClick={() => setShowSettings(true)}
                className="text-xs font-medium text-[#CFC6FF] hover:text-[#F2F2F2] cursor-pointer"
              >
                Open Vault
              </button>
            </div>
          ) : null}

          {floodWaitSec > 0 ? (
            <div className="rounded-[14px] border border-[#FFB020]/40 bg-[#FFB020]/15 px-4 py-3 text-xs text-[#FFD59A]">
              Telegram asked to slow down — waiting <strong>{floodWaitSec}s</strong> automatically...
            </div>
          ) : null}

          {notice ? (
            <div className="flex items-center justify-between gap-3 rounded-[14px] border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">
              <span>{notice}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                aria-label="Dismiss notification"
                className="shrink-0 text-emerald-300/70 hover:text-emerald-200 cursor-pointer leading-none text-base"
              >
                ×
              </button>
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 rounded-[14px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-4 py-3 text-sm text-[#FF9B9B]"
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setError(null)}
                aria-label="Dismiss error"
                className="shrink-0 text-[#FF9B9B]/70 hover:text-[#FFD2D2] cursor-pointer leading-none text-base"
              >
                ×
              </button>
            </div>
          ) : null}

          {/* Search, sort, view mode */}
          <section className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[180px]">
              <input
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search files... (/ or Ctrl+K)"
                className="w-full rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] pl-4 pr-10 py-2.5 text-sm text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none transition-colors"
              />
              <button
                type="button"
                onClick={() => setShowShortcuts(true)}
                title="Keyboard shortcuts (?)"
                aria-label="Keyboard shortcuts"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-[7px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)] hover:text-[#F2F2F2] hover:border-[#3A3A3A] cursor-pointer transition-colors"
              >
                ?
              </button>
            </div>
            <select
              aria-label="Sort files"
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as SortMode)}
              className="rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-2.5 text-xs font-medium text-[var(--color-ink)] focus:border-[#0A66F5] focus:outline-none"
            >
              <option value="newest" className="bg-[#161616]">Newest</option>
              <option value="oldest" className="bg-[#161616]">Oldest</option>
              <option value="name" className="bg-[#161616]">Name A–Z</option>
              <option value="largest" className="bg-[#161616]">Largest</option>
            </select>
            <div className="inline-flex rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-1">
              <button
                type="button"
                onClick={() => setViewMode("list")}
                className={`rounded-[10px] px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                  viewMode === "list"
                    ? "bg-[#2A2A2A] text-[#F2F2F2]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                }`}
              >
                List
              </button>
              <button
                type="button"
                onClick={() => setViewMode("grid")}
                className={`rounded-[10px] px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                  viewMode === "grid"
                    ? "bg-[#2A2A2A] text-[#F2F2F2]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                }`}
              >
                Grid
              </button>
            </div>
          </section>

          {/* Pinned folder cards inside My Drive (sidebar handles all folders) */}
          {selectedFolder === "all" && !searchQuery.trim() && visibleFolders.some((f) => f.pinned) ? (
            <section className="space-y-3">
              <div className="flex items-center justify-between px-0.5">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  Folders
                </h2>
                <button
                  type="button"
                  onClick={handleCreateFolder}
                  className="rounded-full border border-[var(--color-border-subtle)] bg-[#111111] px-3.5 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#1E1E1E] transition-colors cursor-pointer"
                >
                  New folder
                </button>
              </div>
              <div className="grid gap-3.5 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">
                {visibleFolders.filter((f) => f.pinned).map((folder) => {
                  const isDropTarget = dropTargetKey === `card-${folder.id}`;
                  const folderItems = files.filter((it) => fileFolderMap[it.id] === folder.id);
                  const folderBytes = folderItems.reduce((sum, it) => sum + (it.size || 0), 0);
                  const latestTs = folderItems.reduce(
                    (max, it) => (it.date > max ? it.date : max),
                    0,
                  );
                  return (
                    <div
                      key={folder.id}
                      draggable={!manifestCorrupt}
                      onDragStart={(e) => startFolderDrag(e, folder)}
                      onDragEnd={endFolderDrag}
                      onClick={() => setSelectedFolder(folder.id)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setContextMenu({
                          x: e.clientX,
                          y: e.clientY,
                          items: buildFolderMenuItems(folder),
                        });
                      }}
                      onDragOver={(e) => handleFolderDragOver(e, `card-${folder.id}`)}
                      onDragLeave={() =>
                        setDropTargetKey((k) => (k === `card-${folder.id}` ? null : k))
                      }
                      onDrop={(e) => void handleFolderDrop(e, folder.id)}
                      className={`group relative rounded-[16px] border px-4 py-3.5 flex items-center gap-4 text-left transition-colors cursor-pointer ${
                        isDropTarget
                          ? "border-[#0A66F5] bg-[#0A66F5]/18 ring-2 ring-[#0A66F5]"
                          : "border-[#222222] bg-[#0F0F0F] hover:bg-[#161616] hover:border-[#303030]"
                      } ${draggedFolderId === folder.id ? "opacity-50" : ""}`}
                    >
                      <FolderCardArt
                        name={folder.name}
                        encrypted={folder.encrypted}
                        locked={folder.locked}
                        className="h-[62px] w-[82px] shrink-0"
                      />
                      <div className="min-w-0 flex-1 pr-10 space-y-0.5">
                        <p className="font-semibold text-[15px] text-[#F2F2F2] truncate">
                          {folder.name}
                        </p>
                        <p className="text-xs text-[#9A9A9A] tabular-nums">
                          {isDropTarget
                            ? "Drop to move here"
                            : folder.locked
                              ? "Unlock Vault to view name"
                              : `${folder.fileCount} ${folder.fileCount === 1 ? "file" : "files"}${folder.subfolderCount > 0 ? ` · ${folder.subfolderCount} ${folder.subfolderCount === 1 ? "subfolder" : "subfolders"}` : ""}`}
                        </p>
                        <p className="text-[11px] text-[#6E6E6E] tabular-nums truncate">
                          {formatSize(folderBytes)}
                          {latestTs > 0 ? ` · ${formatRelativeTime(latestTs)}` : ""}
                        </p>
                      </div>
                      <div
                        className="absolute top-2.5 right-2.5 flex items-center gap-0.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          aria-label={folder.pinned ? "Unpin folder" : "Pin folder"}
                          title={folder.pinned ? "Unpin from main" : "Pin to main"}
                          onClick={() => void handleTogglePinFolder(folder)}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-[7px] text-[#8A8A8A] hover:bg-[#242424] hover:text-[#F2F2F2] transition-colors cursor-pointer"
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" className="h-3.5 w-3.5" aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d="m12 3 2.7 5.5 6 .9-4.35 4.25 1 6L12 16.8l-5.35 2.85 1-6L3.3 9.4l6-.9L12 3Z" />
                          </svg>
                        </button>
                        <DriveMenu
                          compact
                          items={buildFolderMenuItems(folder)}
                          label={`More actions for ${folder.name}`}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Subfolders inside the open folder */}
          {activeFolder &&
          activeSubfolders.length > 0 &&
          !manifestCorrupt &&
          !(activeFolder.encVerify && !unlockedFolderKeys[activeFolder.id]) &&
          !searchQuery.trim() ? (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="font-display font-semibold text-lg text-[var(--color-ink)]">
                  Subfolders
                </h2>
                <button
                  type="button"
                  onClick={() => handleCreateFolder()}
                  className="rounded-full border border-[var(--color-border-subtle)] bg-[#111111] px-3 py-1 text-xs font-medium text-[var(--color-ink)] hover:bg-[#1E1E1E] transition-colors cursor-pointer"
                >
                  New subfolder
                </button>
              </div>
              <div className="grid gap-2.5 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">
                {activeSubfolders.map((folder) => {
                  const key = `sub-${folder.id}`;
                  const isDropTarget = dropTargetKey === key;
                  return (
                    <div
                      key={folder.id}
                      draggable={!manifestCorrupt}
                      onDragStart={(e) => startFolderDrag(e, folder)}
                      onDragEnd={endFolderDrag}
                      onClick={() => setSelectedFolder(folder.id)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setContextMenu({
                          x: e.clientX,
                          y: e.clientY,
                          items: buildFolderMenuItems(folder),
                        });
                      }}
                      onDragOver={(e) => handleFolderDragOver(e, key)}
                      onDragLeave={() =>
                        setDropTargetKey((k) => (k === key ? null : k))
                      }
                      onDrop={(e) => void handleFolderDrop(e, folder.id)}
                      className={`group relative rounded-[14px] border px-3.5 py-3 flex items-center gap-3 cursor-pointer transition-colors ${
                        draggedFolderId === folder.id ? "opacity-50" : ""
                      } ${
                        isDropTarget
                          ? "border-[#0A66F5] bg-[#0A66F5]/18 ring-2 ring-[#0A66F5]"
                          : "border-[#222222] bg-[#0F0F0F] hover:bg-[#161616] hover:border-[#303030]"
                      }`}
                    >
                      <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[#2A2A2A] bg-[#141414] text-[#6BA5FF]">
                        {folder.encrypted ? (
                          <FolderLockIcon className="h-3.5 w-3.5" />
                        ) : (
                          <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4" aria-hidden="true">
                            <path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.4.6l1.4 1.4H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
                          </svg>
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-sm text-[#F2F2F2] truncate">
                          {folder.name}
                        </p>
                        <p className="text-[11px] text-[#8A8A8A] tabular-nums">
                          {isDropTarget
                            ? "Drop to move here"
                            : `${folder.fileCount} ${folder.fileCount === 1 ? "file" : "files"} · ${folder.subfolderCount} ${folder.subfolderCount === 1 ? "subfolder" : "subfolders"}`}
                        </p>
                      </div>
                      <div onClick={(e) => e.stopPropagation()}>
                        <DriveMenu
                          compact
                          label={`Actions for ${folder.name}`}
                          items={buildFolderMenuItems(folder)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Files */}
          {activeFolder?.encVerify && !unlockedFolderKeys[activeFolder.id] ? (
            <UnlockFolderView
              folderName={activeFolder.name}
              encVerify={activeFolder.encVerify}
              onUnlock={(pass) => {
                setUnlockedFolderKeys((prev) => ({
                  ...prev,
                  [activeFolder.id]: pass,
                }));
                setNotice(`Unlocked "${activeFolder.name}".`);
              }}
            />
          ) : loading ? (
            <div className="rounded-[24px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-12 text-center text-sm text-[var(--color-muted)]">
              Reading your files from SkyLocker Drive...
            </div>
          ) : visibleFiles.length === 0 ? (
            <EmptyState
              title={searchQuery.trim() ? "No files match your search" : "No files here yet"}
              actionLabel={!searchQuery.trim() ? "Upload file" : undefined}
              onAction={!searchQuery.trim() ? () => fileInputRef.current?.click() : undefined}
            />
          ) : viewMode === "grid" ? (
            <section className="grid gap-3.5 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {visibleFiles.map((item) => {
                const masked = isItemMasked(item);
                const previewKind = masked
                  ? null
                  : item.encrypted
                    ? "encrypted"
                    : getPersonalPreviewKind(item.name);
                const isSelected = selectedIds.includes(item.id);
                const badgeText = masked || item.encrypted ? "ENC" : getExtBadge(item.name);
                return (
                  <div
                    key={item.id}
                    draggable={!masked}
                    onDragStart={(e) => {
                      if (!masked) startFileDrag(e, item);
                    }}
                    onDragEnd={endFileDrag}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setContextMenu({
                        x: e.clientX,
                        y: e.clientY,
                        items: buildMenuItems(item),
                      });
                    }}
                    className={`group rounded-[14px] border bg-[#101010] overflow-hidden flex flex-col transition-colors ${
                      masked ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"
                    } ${
                      draggedFileId === item.id ? "opacity-50 scale-[0.98]" : ""
                    } ${
                      isSelected
                        ? "border-[#0A66F5] ring-2 ring-[#0A66F5]"
                        : "border-[#222222] hover:border-[#343434]"
                    }`}
                  >
                    <div className="relative aspect-[4/3] w-full bg-[#0A0A0A] overflow-hidden">
                      <label
                        onClick={(e) => e.stopPropagation()}
                        className={`absolute top-2 left-2 z-10 inline-flex h-5 w-5 items-center justify-center rounded-[6px] bg-[#0B0B0B]/70 backdrop-blur-[2px] cursor-pointer transition-opacity ${
                          isSelected ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                        }`}
                      >
                        <input
                          type="checkbox"
                          aria-label={masked ? "Select encrypted file" : `Select ${item.name}`}
                          checked={isSelected}
                          onChange={() => toggleSelected(item.id)}
                          className="accent-[#0A66F5] h-3.5 w-3.5 cursor-pointer"
                        />
                      </label>

                      {masked ? (
                        <button
                          type="button"
                          onClick={() => {
                            const fid = fileFolderMap[item.id];
                            if (fid) setSelectedFolder(fid);
                          }}
                          className="w-full h-full flex items-center justify-center cursor-pointer"
                          aria-label="Encrypted file"
                        >
                          <span className="inline-flex h-11 w-11 items-center justify-center rounded-[12px] border border-[#0A66F5]/30 bg-[#0A66F5]/12 text-[#6BA5FF]">
                            <svg viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5" aria-hidden="true">
                              <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                            </svg>
                          </span>
                        </button>
                      ) : previewKind ? (
                        <button
                          type="button"
                          onClick={() => void openPreview(item)}
                          aria-label={`Preview ${item.name}`}
                          className="relative block w-full h-full overflow-hidden cursor-pointer"
                        >
                          {thumbs[itemKey(item)] ? (
                            <>
                              <img
                                src={thumbs[itemKey(item)]}
                                alt={item.name}
                                loading="lazy"
                                decoding="async"
                                className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                              />
                              {previewKind === "video" ? (
                                <span
                                  aria-hidden="true"
                                  className="absolute inset-0 flex items-center justify-center"
                                >
                                  <span className="h-9 w-9 rounded-full bg-[#0B0B0B]/70 border border-white/25 text-white flex items-center justify-center backdrop-blur-[2px]">
                                    <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4 ml-0.5">
                                      <path d="M8 5.14v14l11-7-11-7Z" />
                                    </svg>
                                  </span>
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <div className="w-full h-full flex items-center justify-center bg-[#141414]">
                              <FileIcon name={item.name} size="lg" />
                            </div>
                          )}
                        </button>
                      ) : (
                        <div className="w-full h-full flex items-center justify-center bg-[#141414]">
                          <FileIcon name={item.name} size="lg" />
                        </div>
                      )}

                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute bottom-2 left-2 rounded-[5px] bg-[#F4F4F5]/90 px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-[#18181B] shadow-sm"
                      >
                        {badgeText}
                      </span>
                    </div>

                    <div className="px-3 py-2.5 space-y-1">
                      {masked ? (
                        <button
                          type="button"
                          onClick={() => {
                            const fid = fileFolderMap[item.id];
                            if (fid) setSelectedFolder(fid);
                          }}
                          className="font-medium text-[13px] text-[#9CC2FF] hover:text-[#F2F2F2] truncate block max-w-full text-left cursor-pointer"
                        >
                          Encrypted file
                        </button>
                      ) : previewKind ? (
                        <button
                          type="button"
                          onClick={() => void openPreview(item)}
                          className="font-medium text-[13px] text-[#F2F2F2] hover:text-[#9CC2FF] truncate block max-w-full text-left cursor-pointer"
                          title={item.name}
                        >
                          {item.name}
                        </button>
                      ) : (
                        <p className="font-medium text-[13px] text-[#F2F2F2] truncate" title={item.name}>
                          {item.name}
                        </p>
                      )}
                      <div className="flex items-center justify-between gap-1.5">
                        <p className="text-[11px] text-[#7E7E7E] tabular-nums truncate">
                          {masked
                            ? "Locked"
                            : `${formatSize(item.size)} · ${formatRelativeTime(item.date)}`}
                        </p>
                        <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                          <DriveMenu
                            compact
                            items={buildMenuItems(item)}
                            label={
                              masked
                                ? "More actions for encrypted file"
                                : `More actions for ${item.name}`
                            }
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </section>
          ) : (
            <section className="rounded-[20px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-[var(--color-border-subtle)] text-xs font-medium text-[var(--color-muted)]">
                      <th className="pl-4 pr-1 py-3 w-9">
                        <input
                          type="checkbox"
                          aria-label="Select all files"
                          className="accent-[#0A66F5]"
                          checked={
                            visibleFiles.length > 0 &&
                            visibleFiles.every((f) => selectedIds.includes(f.id))
                          }
                          onChange={(e) =>
                            setSelectedIds(
                              e.target.checked ? visibleFiles.map((f) => f.id) : [],
                            )
                          }
                        />
                      </th>
                      <th className="px-3 py-3">Name</th>
                      <th className="px-3 py-3 whitespace-nowrap">Size</th>
                      <th className="px-3 py-3 whitespace-nowrap hidden sm:table-cell">Saved</th>
                      <th className="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--color-border-subtle)]">
                    {visibleFiles.map((item) => {
                      const masked = isItemMasked(item);
                      const previewKind = masked
                        ? null
                        : item.encrypted
                          ? "encrypted"
                          : getPersonalPreviewKind(item.name);
                      const isSelected = selectedIds.includes(item.id);
                      return (
                        <tr
                          key={item.id}
                          draggable={!masked}
                          onDragStart={(e) => {
                            if (!masked) startFileDrag(e, item);
                          }}
                          onDragEnd={endFileDrag}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setContextMenu({
                              x: e.clientX,
                              y: e.clientY,
                              items: buildMenuItems(item),
                            });
                          }}
                          onClick={(e) => {
                            const target = e.target as HTMLElement | null;
                            if (target?.closest("button, a, input, [role='menu']")) return;
                            if (masked) {
                              const fid = fileFolderMap[item.id];
                              if (fid) setSelectedFolder(fid);
                              return;
                            }
                            if (!previewKind) return;
                            void openPreview(item);
                          }}
                          className={`transition-colors ${
                            masked || previewKind ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"
                          } ${
                            draggedFileId === item.id ? "opacity-45" : ""
                          } ${isSelected ? "bg-[#0A66F5]/12" : "hover:bg-[#1E1E1E]"}`}
                        >
                          <td className="pl-4 pr-1 py-3 w-9">
                            <input
                              type="checkbox"
                              aria-label={masked ? "Select encrypted file" : `Select ${item.name}`}
                              className="accent-[#0A66F5]"
                              checked={isSelected}
                              onChange={() => toggleSelected(item.id)}
                            />
                          </td>
                          <td className="px-3 py-2.5 max-w-[220px] sm:max-w-[360px]">
                            <div className="flex items-center gap-3 min-w-0">
                              {masked ? (
                                <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] border border-[#0A66F5]/30 bg-[#0A66F5]/12 text-[#6BA5FF]">
                                  <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4" aria-hidden="true">
                                    <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                                  </svg>
                                </span>
                              ) : thumbs[itemKey(item)] ? (
                                <div className="relative h-10 w-10 shrink-0 rounded-[10px] overflow-hidden border border-[var(--color-border-subtle)] bg-[#121212]">
                                  <img
                                    src={thumbs[itemKey(item)]}
                                    alt={item.name}
                                    decoding="async"
                                    className="w-full h-full object-cover"
                                  />
                                  {previewKind === "video" ? (
                                    <span
                                      aria-hidden="true"
                                      className="absolute inset-0 flex items-center justify-center"
                                    >
                                      <span className="h-5 w-5 rounded-full bg-[#0B0B0B]/70 border border-white/25 text-white flex items-center justify-center">
                                        <svg viewBox="0 0 24 24" fill="currentColor" className="h-2.5 w-2.5 ml-0.5">
                                          <path d="M8 5.14v14l11-7-11-7Z" />
                                        </svg>
                                      </span>
                                    </span>
                                  ) : null}
                                </div>
                              ) : (
                                <FileIcon name={item.name} size="sm" showExt />
                              )}
                              <div className="min-w-0">
                                {masked ? (
                                  <span className="font-medium text-[#9CC2FF] truncate block">
                                    Encrypted file
                                  </span>
                                ) : previewKind ? (
                                  <button
                                    type="button"
                                    onClick={() => void openPreview(item)}
                                    className="font-medium text-[var(--color-ink)] hover:text-[#CFC6FF] truncate block max-w-full text-left cursor-pointer"
                                    title={item.name}
                                  >
                                    {item.name}
                                  </button>
                                ) : (
                                  <span className="font-medium text-[var(--color-ink)] truncate block" title={item.name}>
                                    {item.name}
                                  </span>
                                )}
                                {!masked && item.encrypted ? (
                                  <span className="inline-block mt-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                                    Vault
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          </td>
                          <td className="px-3 py-3 text-[var(--color-muted)] whitespace-nowrap tabular-nums text-xs">
                            {formatSize(item.size)}
                          </td>
                          <td className="px-3 py-3 text-[var(--color-muted)] whitespace-nowrap hidden sm:table-cell text-xs">
                            {new Date(item.date).toLocaleString()}
                          </td>
                          <td className="px-4 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {!masked ? (
                                <button
                                  type="button"
                                  disabled={uploadState !== null || downloadState !== null}
                                  onClick={() => void handleDownload(item)}
                                  className="hidden sm:inline-flex rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] disabled:opacity-50 cursor-pointer"
                                >
                                  Download
                                </button>
                              ) : null}
                              <DriveMenu items={buildMenuItems(item)} label={`More actions for ${item.name}`} />
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-[var(--color-muted)]">
            <span>Uses the Telegram API. Not affiliated with Telegram.</span>
            <GitHubLink
              label="Open source on GitHub"
              className="hover:text-[var(--color-ink)] transition-colors"
              iconClassName="h-3.5 w-3.5"
            />
          </div>
            </>
          )}
        </main>
      </div>

      {/* Floating bottom Delete drop zone while dragging files */}
      {draggedFileId !== null ? (
        <div
          onDragOver={(e) => handleFolderDragOver(e, "__delete__")}
          onDragLeave={() => setDropTargetKey((prev) => (prev === "__delete__" ? null : prev))}
          onDrop={handleDeleteDrop}
          className={`fixed bottom-5 left-1/2 -translate-x-1/2 z-50 rounded-full border-2 border-dashed px-6 py-3 text-sm font-medium flex items-center gap-2.5 shadow-2xl backdrop-blur-md transition-all sl-slide-in ${
            dropTargetKey === "__delete__"
              ? "border-[#FF5C5C] bg-[#FF5C5C]/25 text-[#FFD2D2] scale-105 shadow-[0_0_28px_rgba(255,92,92,0.4)]"
              : "border-[#FF5C5C]/55 bg-[#161616]/95 text-[#FF9B9B]"
          }`}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden="true">
            <path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>
            Drop here to delete{" "}
            {selectedIds.includes(draggedFileId) && selectedIds.length > 1
              ? `${selectedIds.length} files`
              : "file"}
          </span>
        </div>
      ) : selectedIds.length > 0 ? (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 rounded-full border border-[var(--color-border-subtle)] bg-[#161616]/95 backdrop-blur-md px-4 py-2.5 shadow-2xl flex items-center gap-3 text-xs sl-slide-in">
          <span className="font-medium text-[#F2F2F2] whitespace-nowrap">
            {selectedIds.length} selected
          </span>
          <button
            type="button"
            disabled={uploadState !== null || downloadState !== null}
            onClick={() => void handleBulkDownload()}
            className="rounded-full border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-1 font-medium text-[#F2F2F2] hover:bg-[#242424] cursor-pointer disabled:opacity-50"
          >
            Download
          </button>
          <select
            aria-label="Move selected files to folder"
            defaultValue=""
            disabled={busy}
            onChange={(e) => {
              if (!e.target.value) return;
              const v = e.target.value;
              e.target.value = "";
              void moveItemsToFolder(selectedIds, v === "__root__" ? null : v);
            }}
            className="rounded-full border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-1 text-xs text-[#F2F2F2]"
          >
            <option value="">Move to...</option>
            <option value="__root__">All files</option>
            {visibleFolders.map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={busy}
            onClick={handleBulkDelete}
            className="rounded-full bg-[#FF5C5C]/20 text-[#FF8A8A] border border-[#FF5C5C]/30 px-3 py-1 font-medium cursor-pointer disabled:opacity-50"
          >
            Delete
          </button>
          <button
            type="button"
            onClick={() => setSelectedIds([])}
            className="text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer px-1"
          >
            Clear
          </button>
        </div>
      ) : null}

      {/* Progress dock at bottom-right */}
      {uploadState || downloadState || crossTransfer ? (
        <div className="fixed bottom-4 right-4 z-40 w-[min(360px,calc(100vw-2rem))] space-y-2.5">
          {uploadState ? (
            <section className="rounded-[18px] border border-[var(--color-border-subtle)] bg-[#161616] p-4 shadow-2xl space-y-2.5 sl-slide-in">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <FileIcon name={uploadState.name} size="sm" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <p className="text-xs font-medium text-[#F2F2F2] truncate">{uploadState.name}</p>
                      {uploadQueue && uploadQueue.total > 1 ? (
                        <span className="shrink-0 rounded-full bg-[#242424] px-2 py-0.5 text-[10px] font-medium text-[#CFC6FF] tabular-nums">
                          {uploadQueue.index}/{uploadQueue.total}
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[11px] text-[#9A9A9A] truncate">
                      Uploading {uploadPct}%{formatSpeedEta(uploadState.done, uploadState.total, uploadState.startedAt)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => transferAbortRef.current?.abort()}
                  className="rounded-lg border border-[var(--color-border-subtle)] px-2.5 py-1 text-[11px] text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer"
                >
                  Cancel
                </button>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[#2A2A2A] overflow-hidden">
                <div className="h-full bg-[#0A66F5] transition-all" style={{ width: `${uploadPct}%` }} />
              </div>
              {uploadQueue && uploadQueue.upcoming.length > 0 ? (
                <div className="border-t border-[var(--color-border-subtle)] pt-2 space-y-1">
                  <p className="text-[10px] font-medium uppercase tracking-wider text-[var(--color-muted)]">
                    Up next ({uploadQueue.upcoming.length})
                  </p>
                  <div className="space-y-0.5 text-[11px] text-[#B8B8B8]">
                    {uploadQueue.upcoming.slice(0, 2).map((name, idx) => (
                      <p key={`${name}-${idx}`} className="truncate">
                        · {name}
                      </p>
                    ))}
                    {uploadQueue.upcoming.length > 2 ? (
                      <p className="text-[11px] text-[#CFC6FF]/85 font-medium">
                        … +{uploadQueue.upcoming.length - 2} more
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}

          {downloadState ? (
            <section className="rounded-[18px] border border-[var(--color-border-subtle)] bg-[#161616] p-4 shadow-2xl space-y-2.5 sl-slide-in">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <FileIcon name={downloadState.name} size="sm" />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-[#F2F2F2] truncate">{downloadState.name}</p>
                    <p className="text-[11px] text-[#9A9A9A] truncate">
                      Downloading {downloadPct}%{formatSpeedEta(downloadState.done, downloadState.total, downloadState.startedAt)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => transferAbortRef.current?.abort()}
                  className="rounded-lg border border-[var(--color-border-subtle)] px-2.5 py-1 text-[11px] text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer"
                >
                  Cancel
                </button>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[#2A2A2A] overflow-hidden">
                <div className="h-full bg-[#CFC6FF] transition-all" style={{ width: `${downloadPct}%` }} />
              </div>
            </section>
          ) : null}

          {crossTransfer ? (
            <section className="rounded-[18px] border border-[var(--color-border-subtle)] bg-[#161616] p-4 shadow-2xl space-y-2.5 sl-slide-in">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <FileIcon name={crossTransfer.name} size="sm" />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-[#F2F2F2] truncate">{crossTransfer.name}</p>
                    <p className="text-[11px] text-[#9A9A9A] truncate">
                      {crossTransfer.label}{" "}
                      {Math.min(100, Math.round((crossTransfer.done / Math.max(1, crossTransfer.total)) * 100))}%
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => crossAbortRef.current?.abort()}
                  className="rounded-lg border border-[var(--color-border-subtle)] px-2.5 py-1 text-[11px] text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer"
                >
                  Cancel
                </button>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[#2A2A2A] overflow-hidden">
                <div
                  className="h-full bg-[#0A66F5] transition-all"
                  style={{
                    width: `${Math.min(100, Math.round((crossTransfer.done / Math.max(1, crossTransfer.total)) * 100))}%`,
                  }}
                />
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {/* Settings side sheet */}
      {showSettings ? (
        <SettingsSheet
          onClose={() => setShowSettings(false)}
          storageLabel={`${formatSize(totalBytes)} across ${files.length} ${files.length === 1 ? "file" : "files"}`}
          storageDetail="Synced in your private SkyLocker Drive channel."
          onSignOut={() => void handleLogout()}
          signingOut={loggingOut}
          onExternalChannelsChanged={() => {
            void loadFiles();
          }}
          showCloudShareLinks={CLOUD_ENABLED && cloudSignedIn}
          onWipeChannel={async (confirmText) => {
            if (confirmText !== "DELETE") throw new Error("Type DELETE to confirm.");
            const mod = await import("./telegram/files.ts");
            for (const item of files) {
              if (item.source === "external" || item.readOnly) continue;
              try {
                await mod.deleteSavedFile(item, (sec) => setFloodWaitSec(sec));
              } catch {
                // Continue best-effort across remaining channel files.
              }
            }
            setFloodWaitSec(0);
            setShowSettings(false);
            await loadFiles();
          }}
          vault={{
            enabled: encryptionEnabled,
            onToggle: handleVaultToggle,
            passphrase: vaultPassphrase,
            onPassphraseChange: handleVaultPassphraseChange,
            autoLockMinutes,
            onAutoLockChange: handleAutoLockChange,
          }}
          cloudEncryptedFolders={{
            enabled: encFoldersEnabled,
            onToggle: (next) => {
              setEncFoldersEnabled(next);
              try {
                if (next) localStorage.setItem("skylocker_tg_enc_folders_enabled", "1");
                else localStorage.removeItem("skylocker_tg_enc_folders_enabled");
              } catch {
                // ignore
              }
              if (!next) {
                setUnlockedFolderKeys({});
                if (activeFolder?.encVerify) setSelectedFolder("all");
              }
            },
            hidden: hideEncryptedFolders,
            onToggleHidden: (next) => {
              setHideEncryptedFolders(next);
              try {
                if (next) localStorage.setItem("skylocker_tg_hide_enc_folders", "1");
                else localStorage.removeItem("skylocker_tg_hide_enc_folders");
              } catch {
                // ignore
              }
              if (next) {
                setUnlockedFolderKeys({});
                if (activeFolder?.encVerify) setSelectedFolder("all");
              }
            },
            unlockedCount: Object.keys(unlockedFolderKeys).length,
            onLockAll: () => {
              setUnlockedFolderKeys({});
              setNotice("Locked all encrypted folders.");
            },
          }}
        />
      ) : null}

      {/* Dark Preview Modal */}
      {preview ? (
        <div
          className="fixed inset-0 z-50 bg-[#0B0B0B]/85 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={closePreview}
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${preview.item.name}`}
        >
          <div
            className="w-full max-w-4xl max-h-[90vh] rounded-[24px] border border-[var(--color-border-subtle)] bg-[#161616] shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-[var(--color-border-subtle)] flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-[#F2F2F2] truncate">
                {preview.item.name}
              </h2>
              <div className="flex items-center gap-2 shrink-0">
                {prevPreviewItem || nextPreviewItem ? (
                  <div className="flex items-center gap-1 mr-1">
                    <button
                      type="button"
                      disabled={!prevPreviewItem}
                      onClick={() => prevPreviewItem && void openPreview(prevPreviewItem)}
                      aria-label="Previous file"
                      className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-2.5 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#242424] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                    >
                      &larr;
                    </button>
                    <button
                      type="button"
                      disabled={!nextPreviewItem}
                      onClick={() => nextPreviewItem && void openPreview(nextPreviewItem)}
                      aria-label="Next file"
                      className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-2.5 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#242424] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                    >
                      &rarr;
                    </button>
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    const target = preview.item;
                    closePreview();
                    void handleDownload(target);
                  }}
                  className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#242424] cursor-pointer"
                >
                  Download
                </button>
                <button
                  type="button"
                  onClick={closePreview}
                  className="rounded-[10px] bg-[#F2F2F2] px-3 py-1.5 text-xs font-medium text-[#0B0B0B] hover:bg-[#CFC6FF] cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto bg-[#0B0B0B] flex items-center justify-center p-4 min-h-[260px]">
              {preview.loading ? (
                <div className="flex flex-col items-center gap-3 text-center">
                  {preview.kind === "image" && thumbs[itemKey(preview.item)] ? (
                    <img
                      src={thumbs[itemKey(preview.item)]}
                      alt={preview.item.name}
                      className="max-w-full max-h-[60vh] object-contain rounded-[12px] blur-[3px] opacity-80"
                    />
                  ) : null}
                  <p className="text-xs text-[#9A9A9A] tabular-nums">
                    Loading preview
                    {preview.totalBytes && preview.totalBytes > 0
                      ? ` · ${Math.min(100, Math.round(((preview.loadedBytes ?? 0) / preview.totalBytes) * 100))}% (${formatSize(preview.loadedBytes ?? 0)} / ${formatSize(preview.totalBytes)})`
                      : "..."}
                  </p>
                </div>
              ) : preview.error ? (
                <p className="text-sm text-[#FF9B9B]">{preview.error}</p>
              ) : preview.kind === "image" && preview.url ? (
                <img
                  src={preview.url}
                  alt={preview.item.name}
                  className="max-w-full max-h-[72vh] object-contain rounded-[12px]"
                />
              ) : preview.kind === "video" && preview.url ? (
                <SmartVideoPlayer
                  src={preview.url}
                  name={preview.item.name}
                  posterCacheKey={!preview.item.encrypted ? `tg:${preview.item.source ?? "saved"}:${preview.item.id}:${preview.item.size}` : undefined}
                  onDownload={() => void handleDownload(preview.item)}
                />
              ) : preview.kind === "audio" && preview.url ? (
                <audio src={preview.url} controls className="w-full max-w-md" />
              ) : preview.kind === "pdf" && preview.url ? (
                <div className="w-full h-[74vh]">
                  <PdfReader
                    url={preview.url}
                    fileKey={`tg_${preview.item.id}_${preview.item.size}`}
                    fileName={preview.item.name}
                    downloadUrl={preview.url}
                  />
                </div>
              ) : preview.kind === "text" && preview.text !== null ? (
                <RichTextViewer name={preview.item.name} text={preview.text} />
              ) : preview.kind === "zip" && preview.zipEntries ? (
                <ZipEntriesViewer entries={preview.zipEntries} />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {modal ? <PromptModal state={modal} onClose={() => setModal(null)} /> : null}
      {showCreateFolderModal ? (
        <CreateFolderModal
          existingNames={folders
            .filter((f) => !f.locked && (f.parentId ?? null) === currentParentFolderId())
            .map((f) => f.name)}
          onClose={() => setShowCreateFolderModal(false)}
          onCreate={async ({ name, encrypted, encVerify, passphrase }) => {
            setError(null);
            setNotice(null);
            setBusy(true);
            const parentId = currentParentFolderId();
            const parentName = parentId ? allFolderById.get(parentId)?.name ?? null : null;
            try {
              const mod = await import("./telegram/files.ts");
              const saved = await mod.createFolderInManifest(
                manifest,
                manifestRef,
                name,
                {
                  passphrase: activePassphrase,
                  encVerify: encrypted ? encVerify : undefined,
                  parentId,
                  onFloodWait: (sec) => setFloodWaitSec(sec),
                },
              );
              setManifest(saved.manifest);
              setManifestRef(saved.ref);
              if (encrypted && passphrase) {
                setUnlockedFolderKeys((prev) => ({ ...prev, [saved.folderId]: passphrase }));
                setNotice(`Encrypted folder "${name}" created and unlocked.`);
              } else if (parentName) {
                setNotice(`Folder "${name}" created inside "${parentName}".`);
              } else {
                setNotice(`Folder "${name}" created.`);
              }
              setSelectedFolder(saved.folderId);
            } finally {
              setFloodWaitSec(0);
              setBusy(false);
            }
          }}
        />
      ) : null}
      {shareTarget ? (
        <ShareModal
          target={shareTarget}
          maxDownloads={shareMaxDownloads}
          onMaxDownloadsChange={setShareMaxDownloads}
          password={sharePassword}
          onPasswordChange={setSharePassword}
          label={shareLabel}
          onLabelChange={setShareLabel}
          allowPreview={shareAllowPreview}
          onAllowPreviewChange={setShareAllowPreview}
          allowDownload={shareAllowDownload}
          onAllowDownloadChange={setShareAllowDownload}
          includeSubfolders={shareIncludeSubfolders}
          onIncludeSubfoldersChange={setShareIncludeSubfolders}
          createdShare={createdShare}
          shares={fileShares}
          busy={shareBusy}
          onCreate={(expiry) => void handleCreateShareLink(expiry)}
          onRevoke={(prefix) => void handleRevokeShareLink(prefix)}
          onCopy={(url) => {
            void navigator.clipboard.writeText(url).then(
              () => setNotice("Share link copied to clipboard."),
              () => setError("Could not copy link."),
            );
          }}
          onClose={() => {
            setShareTarget(null);
            setCreatedShare(null);
          }}
        />
      ) : null}
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
      {showShortcuts ? <ShortcutsModal onClose={() => setShowShortcuts(false)} /> : null}
    </div>
  );
}
