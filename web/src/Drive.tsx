import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import {
  ApiHttpError,
  UploadOutcomeUnknownError,
  bulkRevokeShares,
  cancelUpload,
  changePassword,
  checkDuplicateSha256,
  clearActivity,
  createFolder,
  createFolderShareLink,
  createShareLink,
  deleteFile,
  deleteFolder,
  deleteOwnAccount,
  dismissWarning,
  downloadFileWithProgress,
  fetchActivity,
  fetchAllMyShares,
  fetchCloudFileAsFile,
  fetchFiles,
  fetchFileShares,
  fetchFolders,
  fetchFolderShares,
  fetchPendingUploads,
  fetchTrashedFolders,
  fetchWarnings,
  moveFile,
  moveFolder,
  renameFile,
  renameFolder,
  restoreFile,
  restoreFolderTree,
  revokeFolderShareLink,
  revokeShareLink,
  setFolderPinned,
  trashFile,
  uploadFileResumable,
  type ActivityItem,
  type CreatedShare,
  type FileItem,
  type FolderItem,
  type ManagedShareLink,
  type PendingUploadItem,
  type ShareExpiryPayload,
  type ShareSummary,
  type TrashedFolderItem,
  type UploadStage,
  type UserWarning,
  type UserProfile,
} from "./api.ts";
import PreviewModal, { getPreviewKind } from "./PreviewModal.tsx";
import { FileIcon } from "./ui/FileIcon.tsx";
import { EmptyState } from "./ui/EmptyState.tsx";
import { DriveMenu, type DriveMenuItem } from "./ui/DriveMenu.tsx";
import { RollText } from "./ui/RollText.tsx";
import { PromptModal, type PromptModalState } from "./ui/PromptModal.tsx";
import { SettingsSheet } from "./ui/SettingsSheet.tsx";
import { SendToTelegramModal } from "./ui/SendToTelegramModal.tsx";
import { GitHubLink } from "./ui/GitHubLink.tsx";
import { WorkspaceMenu } from "./ui/WorkspaceMenu.tsx";
import { ShortcutsModal } from "./ui/ShortcutsModal.tsx";
import { ShareModal, type ShareTarget } from "./ui/ShareModal.tsx";
import { ProgressiveImageThumb, VideoPosterThumb } from "./ui/MediaThumb.tsx";
import { DEFAULT_FOLDER_NAMES, matchAutoFolderName } from "./ui/autoFolders.ts";
import { ContextMenu, type ContextMenuState } from "./ui/ContextMenu.tsx";
import { LoadingDots } from "./ui/LoadingDots.tsx";
import { CreateFolderModal, UnlockFolderView } from "./ui/EncryptedFolderModals.tsx";
import { FolderCardArt, formatRelativeTime, getExtBadge } from "./ui/FolderCardArt.tsx";
import { LinksView } from "./ui/LinksView.tsx";
import { StorageOverview } from "./ui/StorageOverview.tsx";
import { NotesView } from "./ui/NotesView.tsx";
import { runUploadQueue, summarizeUploadQueue, createUploadBatchReport, isRetryLaterUploadStatus, type UploadOutcome, type UploadBatchResult } from "./ui/cloudUploadQueue.ts";
import { formatUploadStageLabel } from "./ui/uploadStage.ts";
import {
  collectDroppedEntries,
  collectEntriesFromFileList,
  ensureFolderPath,
  hasNestedFolders,
  type FolderLike,
  type FolderUploadEntry,
  type FolderUploadError,
} from "./ui/folderUpload.ts";
import { TakeoutImportDialog } from "./ui/TakeoutImportDialog.tsx";
import { compareOptionalDate, validSourceTimestamp } from "./ui/takeoutMetadata.ts";

const DRAG_FILE_MIME = "application/x-skylocker-file-id";
const DRAG_FOLDER_MIME = "application/x-skylocker-folder-id";

interface DriveProps {
  user: UserProfile;
  telegramSignedIn: boolean;
  onLogout: () => Promise<void>;
  onSwitchToTelegram: () => void;
  onGoHome: () => void;
  onOpenAdmin?: () => void;
  loggingOut: boolean;
}

type FolderFilter = "all" | "root" | "trash" | "links" | "notes" | number;
type SortMode = "newest" | "oldest" | "capture-newest" | "capture-oldest" | "modified-newest" | "modified-oldest" | "name" | "largest";
type ViewMode = "list" | "grid";

interface UploadState {
  file: File;
  uploadId: string;
  stage: UploadStage;
  uploadedBytes: number;
  tgUploadedBytes: number;
  totalBytes: number;
  startedAt: number;
  tgStartedAt: number | null;
  cooldownUntilMs?: number | null;
}

function classifyCategory(file: FileItem): string {
  const mime = (file.mimeType || "").toLowerCase();
  const ext = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
  if (mime.startsWith("image/") || ["jpg", "jpeg", "png", "gif", "webp", "heic", "svg"].includes(ext)) return "Images";
  if (mime.startsWith("video/") || ["mp4", "webm", "mkv", "mov", "avi"].includes(ext)) return "Videos";
  if (mime.startsWith("audio/") || ["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)) return "Audio";
  if (mime === "application/pdf" || ["pdf", "doc", "docx", "txt", "md", "csv", "xlsx", "pptx"].includes(ext)) return "Documents";
  if (mime === "application/zip" || ["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "Archives";
  return "Other";
}

function formatSpeedEta(bytesDone: number, totalBytes: number, startedAt: number | null): string {
  if (!startedAt || bytesDone <= 0) return "";
  const elapsedSec = (Date.now() - startedAt) / 1000;
  if (elapsedSec < 0.4) return "";
  const bps = bytesDone / elapsedSec;
  if (!Number.isFinite(bps) || bps <= 0) return "";
  const speed = `${formatSize(bps)}/s`;
  const remaining = Math.max(0, totalBytes - bytesDone);
  const etaSec = Math.round(remaining / bps);
  if (!Number.isFinite(etaSec) || remaining <= 0) return ` · ${speed}`;
  const eta = etaSec < 60 ? `${etaSec}s` : `${Math.floor(etaSec / 60)}m ${etaSec % 60}s`;
  return ` · ${speed} · ~${eta} left`;
}

interface DownloadState {
  file: FileItem;
  downloadedBytes: number;
  totalBytes: number;
  streamedToDisk: boolean;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

function captureDate(file: FileItem): number | null {
  return !file.clientEncrypted && file.captureSource === "google_takeout" && validSourceTimestamp(file.capturedAt) ? file.capturedAt : null;
}
function sourceModifiedDate(file: FileItem): number | null {
  return !file.clientEncrypted && validSourceTimestamp(file.sourceModifiedAt) ? file.sourceModifiedAt : null;
}
function fileGridDate(file: FileItem, mode: SortMode): string {
  if (mode === "capture-newest" || mode === "capture-oldest") {
    const date = captureDate(file);
    return date === null ? "Capture unknown" : `Capture ${new Date(date).toLocaleDateString()}`;
  }
  if (mode === "modified-newest" || mode === "modified-oldest") {
    const date = sourceModifiedDate(file);
    return date === null ? "Source modified unknown" : `Source modified ${new Date(date).toLocaleDateString()}`;
  }
  return `Uploaded ${formatRelativeTime(file.createdAt)}`;
}

export default function Drive({
  user,
  telegramSignedIn,
  onLogout,
  onSwitchToTelegram,
  onGoHome,
  onOpenAdmin,
  loggingOut,
}: DriveProps) {
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [trashedFolders, setTrashedFolders] = useState<TrashedFolderItem[]>([]);
  const [duplicatePrompt, setDuplicatePrompt] = useState<{
    file: File;
    targetFolderId: number | null;
    existingName: string;
  } | null>(null);
  const [batchTgModal, setBatchTgModal] = useState<{
    title: string;
    files: FileItem[];
  } | null>(null);
  const [selectedFolder, setSelectedFolder] = useState<FolderFilter>("all");
  const [files, setFiles] = useState<FileItem[]>([]);
  const [pendingUploads, setPendingUploads] = useState<PendingUploadItem[]>([]);
  const [savedBytes, setSavedBytes] = useState(0);
  const [trashBytes, setTrashBytes] = useState(0);
  const [pendingBytes, setPendingBytes] = useState(0);
  const [fileCount, setFileCount] = useState(0);
  const [trashCount, setTrashCount] = useState(0);
  const [maxFileSize, setMaxFileSize] = useState(2 * 1024 * 1024 * 1024);

  const [searchQuery, setSearchQuery] = useState("");
  const [sortMode, setSortMode] = useState<SortMode>("newest");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [isDragging, setIsDragging] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [previewFile, setPreviewFile] = useState<FileItem | null>(null);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [showActivity, setShowActivity] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [uploadExpiresHours, setUploadExpiresHours] = useState<string>("");
  const [modal, setModal] = useState<PromptModalState | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [draggedFileId, setDraggedFileId] = useState<number | null>(null);
  const [draggedFolderId, setDraggedFolderId] = useState<number | null>(null);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploadRateLimit, setUploadRateLimit] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<UserWarning[]>([]);

  useEffect(() => {
    void fetchWarnings()
      .then(setWarnings)
      .catch(() => {});
  }, []);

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
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [uploadQueue, setUploadQueue] = useState<{
    index: number;
    total: number;
    upcoming: string[];
  } | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [queueStopping, setQueueStopping] = useState(false);
  const [batchResult, setBatchResult] = useState<UploadBatchResult | null>(null);
  const [download, setDownload] = useState<DownloadState | null>(null);
  const [crossTransfer, setCrossTransfer] = useState<{
    name: string;
    label: string;
    done: number;
    total: number;
  } | null>(null);
  const crossAbortRef = useRef<AbortController | null>(null);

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
  const [myLinks, setMyLinks] = useState<ManagedShareLink[]>([]);
  const [linksLoading, setLinksLoading] = useState(false);
  const [linksBusy, setLinksBusy] = useState(false);
  const [savingNote, setSavingNote] = useState(false);
  const [bulkShares, setBulkShares] = useState<Array<{ name: string; url: string }> | null>(null);
  const visibleIdsRef = useRef<number[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const takeoutOpenRef = useRef(false);
  const [takeoutTarget, setTakeoutTarget] = useState<{ userId: number; folderId: number | null; label: string } | null>(null);
  const encFileInputRef = useRef<HTMLInputElement>(null);
  const [encUploadEnabled, setEncUploadEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem("skylocker_cloud_e2ee_upload_enabled") === "1";
    } catch {
      return false;
    }
  });
  const [encUploadFile, setEncUploadFile] = useState<File | null>(null);
  const [encFoldersEnabled, setEncFoldersEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem("skylocker_cloud_enc_folders_enabled") === "1";
    } catch {
      return false;
    }
  });
  const [hideEncryptedFolders, setHideEncryptedFolders] = useState<boolean>(() => {
    try {
      return localStorage.getItem("skylocker_cloud_hide_enc_folders") === "1";
    } catch {
      return false;
    }
  });
  const hideEncNow = !encFoldersEnabled || hideEncryptedFolders;
  const [showCreateFolderModal, setShowCreateFolderModal] = useState(false);
  // Per-folder in-memory passphrases (never saved to disk/localStorage/server).
  const [unlockedFolderKeys, setUnlockedFolderKeys] = useState<Record<number, string>>({});
  const [encPassphrase, setEncPassphrase] = useState("");
  const [encShowPass, setEncShowPass] = useState(false);
  const [encBusy, setEncBusy] = useState(false);
  const [encError, setEncError] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const uploadLockRef = useRef(false);
  const queueStopRef = useRef<AbortController | null>(null);
  const visibleFolderRef = useRef(selectedFolder);
  useEffect(() => { visibleFolderRef.current = selectedFolder; }, [selectedFolder]);
  // Leaving this view stops the remaining queue, not the current file.
  useEffect(() => () => { queueStopRef.current?.abort(); }, []);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const startUploadRef = useRef<(file: File) => Promise<UploadOutcome>>(async () => ({ kind: "skipped", reason: "Not ready." }));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (takeoutOpenRef.current) return;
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
      if (takeoutOpenRef.current) return;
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

  const refreshLinks = useCallback(async () => {
    setLinksLoading(true);
    try {
      const list = await fetchAllMyShares();
      setMyLinks(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load share links.");
    } finally {
      setLinksLoading(false);
    }
  }, []);

  const refresh = useCallback(async (filter: FolderFilter) => {
    try {
      const [fileData, folderData, trashedFolderData, pendingData, activityData, linksData] = await Promise.all([
        fetchFiles(filter === "root" || filter === "links" || filter === "notes" ? "all" : filter),
        fetchFolders(),
        fetchTrashedFolders().catch(() => [] as TrashedFolderItem[]),
        fetchPendingUploads().catch(() => [] as PendingUploadItem[]),
        fetchActivity().catch(() => [] as ActivityItem[]),
        fetchAllMyShares().catch(() => [] as ManagedShareLink[]),
      ]);
      setFiles(fileData.files);
      setTrashedFolders(trashedFolderData);
      setSelectedIds([]);
      setPendingUploads(pendingData);
      setActivity(activityData);
      setMyLinks(linksData);
      setSavedBytes(
        Number.isFinite(fileData.savedBytes)
          ? fileData.savedBytes
          : Number.isFinite(fileData.usedBytes)
            ? fileData.usedBytes
            : 0,
      );
      setTrashBytes(Number.isFinite(fileData.trashBytes) ? fileData.trashBytes : 0);
      setPendingBytes(Number.isFinite(fileData.pendingBytes) ? fileData.pendingBytes : 0);
      setFileCount(Number.isFinite(fileData.fileCount) ? fileData.fileCount : 0);
      setTrashCount(Number.isFinite(fileData.trashCount) ? fileData.trashCount : 0);
      setMaxFileSize(
        Number.isFinite(fileData.maxFileSize)
          ? fileData.maxFileSize
          : 2 * 1024 * 1024 * 1024,
      );
      setFolders(folderData);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load your files.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh(selectedFolder);
  }, [refresh, selectedFolder]);

  useEffect(() => {
    startUploadRef.current = async (file) => startUploadFile(file);
    visibleIdsRef.current = visibleFiles.map((f) => f.id);
  });

  const hiddenEncryptedFolderIds = useMemo(() => {
    if (!hideEncNow) return new Set<number>();
    const hidden = new Set(folders.filter((f) => f.encrypted).map((f) => f.id));
    let changed = true;
    while (changed) {
      changed = false;
      for (const f of folders) {
        if (f.parentId !== null && hidden.has(f.parentId) && !hidden.has(f.id)) {
          hidden.add(f.id);
          changed = true;
        }
      }
    }
    return hidden;
  }, [folders, hideEncNow]);

  const visibleFolders = useMemo(
    () => folders.filter((f) => !hiddenEncryptedFolderIds.has(f.id)),
    [folders, hiddenEncryptedFolderIds],
  );

  const folderById = useMemo(
    () => new Map(visibleFolders.map((f) => [f.id, f])),
    [visibleFolders],
  );
  const allFolderById = useMemo(
    () => new Map(folders.map((f) => [f.id, f])),
    [folders],
  );

  function folderPathOf(folderId: number | null): string {
    const names: string[] = [];
    const seen = new Set<number>();
    let cur = folderId;
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const f = allFolderById.get(cur) ?? folderById.get(cur);
      if (!f) break;
      names.unshift(f.name);
      cur = f.parentId ?? null;
    }
    return names.join(" / ");
  }

  function folderParentOf(folderId: number): number | null {
    return allFolderById.get(folderId)?.parentId ?? null;
  }

  function folderIsDescendantOf(folderId: number, ancestorId: number): boolean {
    const seen = new Set<number>();
    let cur: number | null = folderParentOf(folderId);
    while (cur !== null && !seen.has(cur)) {
      if (cur === ancestorId) return true;
      seen.add(cur);
      cur = folderParentOf(cur);
    }
    return false;
  }

  const flattenedFolders = useMemo(() => {
    const children = new Map<number | null, FolderItem[]>();
    for (const f of visibleFolders) {
      const key = f.parentId ?? null;
      const list = children.get(key) ?? [];
      list.push(f);
      children.set(key, list);
    }
    for (const list of children.values()) {
      list.sort((a, b) => a.name.localeCompare(b.name));
    }
    const out: Array<{ folder: FolderItem; depth: number }> = [];
    const seen = new Set<number>();
    const visit = (parentId: number | null, depth: number) => {
      for (const folder of children.get(parentId) ?? []) {
        if (seen.has(folder.id)) continue;
        seen.add(folder.id);
        out.push({ folder, depth });
        visit(folder.id, depth + 1);
      }
    };
    visit(null, 0);
    // Safety net for any folder whose parent was filtered out.
    for (const f of visibleFolders) {
      if (!seen.has(f.id)) out.push({ folder: f, depth: 0 });
    }
    return out;
  }, [visibleFolders]);

  const visibleFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const base =
      hiddenEncryptedFolderIds.size > 0
        ? files.filter((f) => f.folderId === null || !hiddenEncryptedFolderIds.has(f.folderId))
        : files;
    const filtered = q
      ? base.filter((f) => f.name.toLowerCase().includes(q))
      : base;
    const sorted = [...filtered];
    if (sortMode === "oldest") {
      sorted.sort((a, b) => a.createdAt - b.createdAt);
    } else if (sortMode === "capture-newest" || sortMode === "capture-oldest") {
      sorted.sort((a, b) => compareOptionalDate(captureDate(a), captureDate(b), sortMode === "capture-newest") || a.id - b.id);
    } else if (sortMode === "modified-newest" || sortMode === "modified-oldest") {
      sorted.sort((a, b) => compareOptionalDate(sourceModifiedDate(a), sourceModifiedDate(b), sortMode === "modified-newest") || a.id - b.id);
    } else if (sortMode === "name") {
      sorted.sort((a, b) => a.name.localeCompare(b.name));
    } else if (sortMode === "largest") {
      sorted.sort((a, b) => b.size - a.size);
    } else {
      sorted.sort((a, b) => b.createdAt - a.createdAt);
    }
    return sorted;
  }, [files, hiddenEncryptedFolderIds, searchQuery, sortMode]);

  function showUploadRateLimit(err: unknown): boolean {
    if (!(err instanceof ApiHttpError) || err.status !== 429) return false;
    const timing = err.retryHint ? "" : " The server did not provide a retry time. Wait before trying again.";
    setUploadRateLimit(`${err.message}${timing} Retry only files not confirmed saved.`);
    return true;
  }

  async function startUploadFile(
    file: File,
    skipDuplicateCheck = false,
    skipBusyCheck = false,
    forcedConflictMode?: "keep_both" | "replace",
    forcedFolderId?: number | null,
  ): Promise<UploadOutcome> {
    const inBatch = skipBusyCheck;
    const fail = (reason: string, halt = false): UploadOutcome => {
      if (!inBatch) setError(reason);
      return { kind: "failed", reason, ...(halt ? { halt: true } : {}) };
    };
    if (takeoutOpenRef.current) return { kind: "skipped", reason: "Takeout import is open." };
    if (!inBatch && (uploadLockRef.current || uploadAbortRef.current || upload)) {
      return fail("Wait for the current upload to finish before starting another.");
    }
    if (!inBatch) {
      uploadLockRef.current = true;
      setUploadBusy(true);
      setError(null);
      setNotice(null);
      setUploadRateLimit(null);
    }
    let ownedController: AbortController | null = null;
    try {
      if (file.size <= 0) return fail("Empty files cannot be uploaded.");
      if (file.size > maxFileSize) return fail(`File is larger than the ${formatSize(maxFileSize)} limit.`);

      // Pre-flight SHA-256 duplicate warning for files up to 100 MB (runs locally in browser).
      if (!skipDuplicateCheck && file.size <= 100 * 1024 * 1024 && typeof crypto?.subtle?.digest === "function") {
        try {
          const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
          const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
          const dup = await checkDuplicateSha256(hex);
          if (takeoutOpenRef.current) return { kind: "skipped", reason: "Takeout import is open." };
          if (dup) {
            setModal({
              mode: "confirm",
              title: "Duplicate file detected",
              description: `An identical copy is already saved as "${dup.name}" (${formatSize(dup.size)}). Upload another copy anyway?`,
              confirmLabel: "Upload anyway",
              onSubmit: async () => {
                await startUploadFile(file, true);
              },
            });
            return { kind: "skipped", reason: "Awaiting duplicate confirmation." };
          }
        } catch (err) {
          if (showUploadRateLimit(err)) {
            return {
              kind: "failed",
              reason: err instanceof Error ? err.message : "Upload rate limit reached.",
              halt: true,
            };
          }
          // Ignore checksum errors and proceed with upload normally.
        }
      }

      const controller = new AbortController();
      ownedController = controller;
      uploadAbortRef.current = controller;
      let targetFolderId =
        forcedFolderId !== undefined
          ? forcedFolderId
          : typeof selectedFolder === "number"
            ? selectedFolder
            : null;
      const selectedFolderObj =
        targetFolderId !== null ? folders.find((f) => f.id === targetFolderId) ?? null : null;
      if (forcedFolderId === undefined) {
        const inDefaultFolder =
          selectedFolderObj !== null &&
          selectedFolderObj.parentId === null &&
          DEFAULT_FOLDER_NAMES.some(
            (n) => n.toLowerCase() === selectedFolderObj.name.toLowerCase(),
          );
        if (targetFolderId === null || inDefaultFolder) {
          const autoName = matchAutoFolderName(file.name);
          if (autoName) {
            const match = folders.find(
              (f) => f.parentId === null && f.name.toLowerCase() === autoName.toLowerCase(),
            );
            if (match) targetFolderId = match.id;
          }
        }
      }

      // Duplicate filename prompt (Replace / Keep both / Skip) for non-encrypted uploads.
      if (!forcedConflictMode && !selectedFolderObj?.encrypted) {
        const sameName = files.find(
          (f) =>
            f.folderId === targetFolderId &&
            f.name.toLowerCase() === file.name.toLowerCase(),
        );
        if (sameName) {
          uploadAbortRef.current = null;
          setDuplicatePrompt({
            file,
            targetFolderId,
            existingName: sameName.name,
          });
          return { kind: "skipped", reason: "Awaiting duplicate name confirmation." };
        }
      }

      let uploadTargetFile = file;
      let isClientEncryptedUpload = false;
      if (selectedFolderObj?.encrypted) {
        const folderPass = unlockedFolderKeys[selectedFolderObj.id];
        if (!folderPass) {
          return fail(`Unlock "${selectedFolderObj.name}" before uploading files into it.`);
        }
        if (file.size > 1900 * 1024 * 1024) {
          return fail("Browser encryption inside encrypted folders supports files up to 1.9 GB.");
        }
        try {
          const { encryptFileInBrowser } = await import("./telegram/e2ee.ts");
          const enc = await encryptFileInBrowser(file, folderPass);
          uploadTargetFile = new File([enc.blob], enc.opaqueName, {
            type: "application/octet-stream",
          });
          isClientEncryptedUpload = true;
        } catch (err) {
          return fail(err instanceof Error ? err.message : "Could not encrypt file before upload.");
        }
      }

      const now = Date.now();
      setUpload({
        file: uploadTargetFile,
        uploadId: "",
        stage: "uploading",
        uploadedBytes: 0,
        tgUploadedBytes: 0,
        totalBytes: uploadTargetFile.size,
        startedAt: now,
        tgStartedAt: null,
      });
      try {
        await uploadFileResumable(uploadTargetFile, {
          folderId: targetFolderId,
          expiresHours: uploadExpiresHours ? Number(uploadExpiresHours) : null,
          clientEncrypted: isClientEncryptedUpload,
          conflictMode: forcedConflictMode ?? "keep_both",
          signal: controller.signal,
          onProgress: (info) => {
            setUpload((prev) => ({
              file: uploadTargetFile,
              uploadId: info.uploadId,
              stage: info.stage,
              uploadedBytes: info.uploadedBytes,
              tgUploadedBytes: info.tgUploadedBytes,
              totalBytes: info.totalBytes,
              startedAt: prev?.startedAt ?? now,
              tgStartedAt:
                info.stage === "uploading_main"
                  ? prev?.tgStartedAt ?? Date.now()
                  : prev?.tgStartedAt ?? null,
              cooldownUntilMs: info.cooldownUntilMs ?? null,
            }));
          },
        });
        if (!inBatch) {
          setNotice(`Uploaded "${file.name}" and saved a backup copy.`);
          await refresh(selectedFolder);
        }
        return { kind: "saved" };
      } catch (err) {
        if (!inBatch) await refresh(selectedFolder);
        if (controller.signal.aborted) {
          if (!inBatch) setNotice("Upload canceled.");
          return { kind: "canceled" };
        }
        const rateLimited = showUploadRateLimit(err);
        if (rateLimited) {
          return {
            kind: "failed",
            reason: err instanceof Error ? err.message : "Upload rate limit reached.",
            halt: true,
          };
        }
        return fail(err instanceof Error ? err.message : "Upload failed. Please try again.",
          err instanceof UploadOutcomeUnknownError ||
          (err instanceof ApiHttpError && isRetryLaterUploadStatus(err.status)));
      } finally {
        setUpload(null);
      }
    } finally {
      if (ownedController && uploadAbortRef.current === ownedController) uploadAbortRef.current = null;
      if (!inBatch) {
        uploadLockRef.current = false;
        setUploadBusy(false);
      }
    }
  }

  async function uploadMultipleFiles(fileList: File[]) {
    if (takeoutOpenRef.current) return;
    if (fileList.length === 0) return;
    if (fileList.length === 1) {
      await startUploadFile(fileList[0]!);
      return;
    }
    if (uploadLockRef.current || uploadAbortRef.current || upload || duplicatePrompt || modal) {
      setError("Wait for the current upload or duplicate decision to finish.");
      return;
    }
    uploadLockRef.current = true;
    setUploadBusy(true);
    setQueueStopping(false);
    setBatchResult(null);
    setError(null);
    setUploadRateLimit(null);
    const stop = new AbortController();
    queueStopRef.current = stop;
    setNotice(`Queued ${fileList.length} files. Existing files with matching names will be kept.`);
    try {
      // Use the existing per-file route; a queued filename conflict keeps both copies.
      const result = await runUploadQueue(
        fileList,
        stop.signal,
        (file) => startUploadFile(file, true, true, "keep_both"),
        (index) => setUploadQueue({
          index: index + 1,
          total: fileList.length,
          upcoming: fileList.slice(index + 1, index + 3).map((f) => f.name),
        }),
      );
      setBatchResult(result);
      if (result.haltedReason) {
        setUploadRateLimit((message) =>
          `${message ?? result.haltedReason} Queue stopped: ${result.saved} of ${fileList.length} confirmed saved; ${result.notStarted} not started.`,
        );
      }
      await refresh(visibleFolderRef.current);
    } finally {
      queueStopRef.current = null;
      uploadLockRef.current = false;
      setUploadBusy(false);
      setQueueStopping(false);
      setUploadQueue(null);
    }
  }

  function stopUploadQueue() {
    queueStopRef.current?.abort();
    setQueueStopping(true);
  }

  function handleFileSelect(event: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (picked.length === 0) return;
    void uploadMultipleFiles(picked);
  }

  async function uploadFolderEntries(
    entries: FolderUploadEntry[],
    readErrors: FolderUploadError[] = [],
  ) {
    const attachReadErrors = (base: UploadBatchResult): UploadBatchResult => {
      if (readErrors.length === 0) return base;
      const baseCount = base.items.length;
      const extraItems = readErrors.map((err, idx) => ({
        index: baseCount + idx,
        name: err.path,
        kind: "failed" as const,
        reason: err.reason,
      }));
      return {
        ...base,
        failures: [
          ...base.failures,
          ...readErrors.map((err) => ({ name: err.path, reason: err.reason })),
        ],
        items: [...base.items, ...extraItems],
      };
    };

    if (readErrors.length > 0) {
      const preview = readErrors
        .slice(0, 5)
        .map((e) => e.path)
        .join(", ");
      const more = readErrors.length > 5 ? ` (+${readErrors.length - 5} more)` : "";
      setError(`Could not read ${readErrors.length} dropped item(s): ${preview}${more}.`);
    }

    if (entries.length === 0) {
      if (readErrors.length > 0) {
        setBatchResult(
          attachReadErrors({
            saved: 0,
            skipped: 0,
            canceled: 0,
            notStarted: 0,
            failures: [],
            items: [],
          }),
        );
      }
      return;
    }
    if (!hasNestedFolders(entries) && readErrors.length === 0) {
      await uploadMultipleFiles(entries.map((e) => e.file));
      return;
    }
    if (selectedFolder === "trash") {
      setError("Switch out of Trash before uploading a folder.");
      return;
    }
    if (uploadLockRef.current || uploadAbortRef.current || upload || duplicatePrompt || modal) {
      setError("Wait for the current upload or duplicate decision to finish.");
      return;
    }
    const baseParentId = typeof selectedFolder === "number" ? selectedFolder : null;
    const baseFolderObj =
      baseParentId !== null ? folders.find((f) => f.id === baseParentId) ?? null : null;
    if (baseFolderObj?.encrypted) {
      setError(`Folder import is not supported inside encrypted folder "${baseFolderObj.name}".`);
      return;
    }

    uploadLockRef.current = true;
    setUploadBusy(true);
    setQueueStopping(false);
    setBatchResult(null);
    setError(null);
    setUploadRateLimit(null);
    const stop = new AbortController();
    queueStopRef.current = stop;
    const knownFolders: FolderLike[] = folders.map((f) => ({
      id: f.id,
      name: f.name,
      parentId: f.parentId,
      encrypted: f.encrypted,
    }));
    const folderCache = new Map<string, number>();
    setNotice(`Queued folder upload (${entries.length} files). Matching filenames will be kept.`);

    try {
      const items = entries.map((entry) => ({
        name: entry.folderSegments.length
          ? `${entry.folderSegments.join("/")}/${entry.file.name}`
          : entry.file.name,
        size: entry.file.size,
        entry,
      }));
      const result = await runUploadQueue(
        items,
        stop.signal,
        async (item) => {
          let targetId = baseParentId;
          if (item.entry.folderSegments.length > 0) {
            try {
              targetId = await ensureFolderPath(
                baseParentId,
                item.entry.folderSegments,
                knownFolders,
                (name, opts) => createFolder(name, opts ? { parentId: opts.parentId } : undefined),
                folderCache,
              );
            } catch (err) {
              return {
                kind: "failed",
                reason: err instanceof Error ? err.message : "Could not create subfolder.",
                halt: true,
              };
            }
          }
          return startUploadFile(item.entry.file, true, true, "keep_both", targetId);
        },
        (index) =>
          setUploadQueue({
            index: index + 1,
            total: items.length,
            upcoming: items.slice(index + 1, index + 3).map((i) => i.name),
          }),
      );
      setBatchResult(attachReadErrors(result));
      if (result.haltedReason) {
        setUploadRateLimit((message) =>
          `${message ?? result.haltedReason} Queue stopped: ${result.saved} of ${items.length} confirmed saved; ${result.notStarted} not started.`,
        );
      }
      await refresh(visibleFolderRef.current);
    } finally {
      queueStopRef.current = null;
      uploadLockRef.current = false;
      setUploadBusy(false);
      setQueueStopping(false);
      setUploadQueue(null);
    }
  }

  function handleFolderSelect(event: ChangeEvent<HTMLInputElement>) {
    const entries = collectEntriesFromFileList(event.target.files ?? []);
    event.target.value = "";
    if (entries.length === 0) return;
    void uploadFolderEntries(entries);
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
    if (selectedFolder === "trash") {
      setError("Switch out of Trash before uploading a file.");
      return;
    }
    void collectDroppedEntries(event.dataTransfer)
      .then(({ entries, errors }) => {
        if (entries.length > 0 || errors.length > 0) {
          void uploadFolderEntries(entries, errors);
        }
      })
      .catch((err) => {
        setError(
          err instanceof Error
            ? `Could not read dropped files: ${err.message}`
            : "Could not read dropped files.",
        );
      });
  }

  function startFileDrag(event: DragEvent<HTMLElement>, file: FileItem) {
    setDraggedFileId(file.id);
    const idsToMove = selectedIds.includes(file.id) ? selectedIds : [file.id];
    event.dataTransfer.setData(DRAG_FILE_MIME, JSON.stringify(idsToMove));
    event.dataTransfer.effectAllowed = "move";
    if (idsToMove.length > 1) {
      const badge = document.createElement("div");
      badge.textContent = `${idsToMove.length} files`;
      badge.style.cssText =
        "position:fixed;top:-999px;left:-999px;padding:6px 12px;border-radius:999px;background:#0A66F5;color:#fff;font:600 12px system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,0.45);";
      document.body.appendChild(badge);
      event.dataTransfer.setDragImage(badge, 24, 16);
      setTimeout(() => badge.remove(), 0);
    }
  }

  function extractDraggedIds(event: DragEvent<HTMLElement>, fallbackId: number | null): number[] {
    try {
      const parsed = JSON.parse(event.dataTransfer.getData(DRAG_FILE_MIME));
      if (Array.isArray(parsed)) {
        const ids = parsed.filter((id): id is number => typeof id === "number");
        if (ids.length > 0) return ids;
      }
    } catch {
      // fall back to draggedFileId
    }
    return fallbackId !== null ? [fallbackId] : [];
  }

  async function handleTrashDrop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes(DRAG_FILE_MIME)) return;
    event.preventDefault();
    event.stopPropagation();
    const fallbackId = draggedFileId;
    setDropTargetKey(null);
    setDraggedFileId(null);

    const ids = extractDraggedIds(event, fallbackId);
    if (ids.length === 0) return;

    setError(null);
    setNotice(null);
    setBusyId(-1);
    try {
      for (const id of ids) {
        await trashFile(id);
      }
      setNotice(
        ids.length === 1
          ? "Moved 1 file to Trash."
          : `Moved ${ids.length} files to Trash.`,
      );
      await refresh(selectedFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not move dropped files to Trash.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRestoreDrop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes(DRAG_FILE_MIME)) return;
    event.preventDefault();
    event.stopPropagation();
    const fallbackId = draggedFileId;
    setDropTargetKey(null);
    setDraggedFileId(null);

    const ids = extractDraggedIds(event, fallbackId);
    if (ids.length === 0) return;

    setError(null);
    setNotice(null);
    setBusyId(-1);
    try {
      for (const id of ids) {
        await restoreFile(id);
      }
      setNotice(
        ids.length === 1
          ? "Restored 1 file from Trash."
          : `Restored ${ids.length} files from Trash.`,
      );
      await refresh(selectedFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restore dropped files.");
    } finally {
      setBusyId(null);
    }
  }

  function handlePermDeleteDrop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes(DRAG_FILE_MIME)) return;
    event.preventDefault();
    event.stopPropagation();
    const fallbackId = draggedFileId;
    setDropTargetKey(null);
    setDraggedFileId(null);

    const ids = extractDraggedIds(event, fallbackId);
    if (ids.length === 0) return;

    setModal({
      mode: "confirm",
      title:
        ids.length === 1
          ? "Permanently delete 1 file?"
          : `Permanently delete ${ids.length} files?`,
      description:
        "This deletes the file data forever from both Telegram channels. It cannot be undone.",
      confirmLabel: "Delete forever",
      danger: true,
      onSubmit: async () => {
        setError(null);
        setNotice(null);
        setBusyId(-1);
        try {
          for (const id of ids) {
            await deleteFile(id);
          }
          setNotice(
            ids.length === 1
              ? "Deleted 1 file permanently."
              : `Deleted ${ids.length} files permanently.`,
          );
          await refresh(selectedFolder);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not delete files permanently.");
        } finally {
          setBusyId(null);
        }
      },
    });
  }

  function endFileDrag() {
    setDraggedFileId(null);
    setDropTargetKey(null);
  }

  function startFolderDrag(event: DragEvent<HTMLElement>, folder: FolderItem) {
    setDraggedFolderId(folder.id);
    event.dataTransfer.setData(DRAG_FOLDER_MIME, String(folder.id));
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

  async function performMoveFiles(ids: number[], targetFolderId: number | null, targetLabel: string) {
    if (ids.length === 0) return;

    setError(null);
    setNotice(null);
    setBusyId(-1);
    try {
      await Promise.all(ids.map((id) => moveFile(id, targetFolderId)));
      setNotice(
        ids.length === 1
          ? `Moved file to "${targetLabel}".`
          : `Moved ${ids.length} files to "${targetLabel}".`,
      );
      await refresh(selectedFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not move file.");
    } finally {
      setBusyId(null);
    }
  }

  async function performMoveFolder(
    folder: FolderItem,
    targetParentId: number | null,
    targetLabel: string,
  ) {
    if ((folder.parentId ?? null) === targetParentId) return;
    if (targetParentId === folder.id || (targetParentId !== null && folderIsDescendantOf(targetParentId, folder.id))) {
      setError("A folder cannot be moved inside itself or one of its subfolders.");
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await moveFolder(folder.id, targetParentId);
      setNotice(
        targetParentId === null
          ? `Moved folder "${folder.name}" to the top level.`
          : `Moved folder "${folder.name}" into "${targetLabel}".`,
      );
      await refresh(selectedFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not move folder.");
    }
  }

  async function handleFolderDrop(
    event: DragEvent<HTMLElement>,
    targetFolderId: number | null,
    targetLabel: string,
  ) {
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
      const draggedId = raw ? Number(raw) : draggedFolderId;
      setDraggedFolderId(null);
      const dragged = folders.find((f) => f.id === draggedId);
      if (!dragged) return;
      await performMoveFolder(dragged, targetFolderId, targetLabel);
      return;
    }

    const fallbackId = draggedFileId;
    setDraggedFileId(null);
    const ids = extractDraggedIds(event, fallbackId);
    if (ids.length === 0) return;

    if (isTrashView) {
      setError(null);
      setNotice(null);
      setBusyId(-1);
      try {
        for (const id of ids) {
          const item = files.find((f) => f.id === id);
          const srcFolder =
            item && item.folderId !== null
              ? folders.find((f) => f.id === item.folderId) ?? null
              : null;
          await restoreFile(id);
          if (targetFolderId !== null && !srcFolder?.encrypted) {
            await moveFile(id, targetFolderId);
          }
        }
        setNotice(
          ids.length === 1
            ? `Restored file to "${targetLabel}".`
            : `Restored ${ids.length} files to "${targetLabel}".`,
        );
        await refresh(selectedFolder);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not restore file.");
      } finally {
        setBusyId(null);
      }
      return;
    }

    await performMoveFiles(ids, targetFolderId, targetLabel);
  }

  function handleCreateFolder() {
    const parentId = typeof selectedFolder === "number" ? selectedFolder : null;
    const parentName = parentId !== null ? allFolderById.get(parentId)?.name ?? null : null;
    if (encFoldersEnabled) {
      setShowCreateFolderModal(true);
      return;
    }
    setModal({
      mode: "prompt",
      title: parentName ? `New folder in "${parentName}"` : "New folder",
      description: parentName
        ? `This folder will be created inside "${parentName}".`
        : undefined,
      placeholder: "e.g. Photos, Receipts, Projects",
      confirmLabel: "Create folder",
      onSubmit: async (name) => {
        setError(null);
        setNotice(null);
        try {
          const created = await createFolder(
            name,
            parentId !== null ? { parentId } : undefined,
          );
          setNotice(
            parentName
              ? `Folder "${created.name}" created inside "${parentName}".`
              : `Folder "${created.name}" created.`,
          );
          setSelectedFolder(created.id);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not create folder.");
        }
      },
    });
  }

  function handleRenameFolder(folder: FolderItem) {
    setModal({
      mode: "prompt",
      title: "Rename folder",
      initialValue: folder.name,
      placeholder: "Folder name",
      confirmLabel: "Save name",
      onSubmit: async (name) => {
        if (name === folder.name) return;
        setError(null);
        setNotice(null);
        try {
          await renameFolder(folder.id, name);
          setNotice(`Renamed folder to "${name}".`);
          await refresh(selectedFolder);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not rename folder.");
        }
      },
    });
  }

  function handleDeleteFolder(folder: FolderItem) {
    const parentId = folder.parentId ?? null;
    const parentName = parentId !== null ? allFolderById.get(parentId)?.name ?? null : null;
    const fallbackFilter: FolderFilter = parentId ?? "all";
    setModal({
      mode: "confirm",
      title: `Delete "${folder.name}"?`,
      description:
        "Child folders and files inside this folder move safely up to its parent folder (or top level), never deleted.",
      confirmLabel: "Delete folder",
      danger: true,
      checkbox: {
        label: "Also move files directly inside this folder to Trash",
        defaultChecked: false,
      },
      onSubmit: async (_val, deleteFiles) => {
        setError(null);
        setNotice(null);
        try {
          const res = await deleteFolder(folder.id, Boolean(deleteFiles));
          setNotice(
            deleteFiles
              ? `Deleted folder "${folder.name}" and moved ${res.trashedCount ?? 0} ${res.trashedCount === 1 ? "file" : "files"} to Trash. Child folders moved to "${parentName ?? "All files"}".`
              : `Deleted folder "${folder.name}". Subfolders and files moved to "${parentName ?? "All files"}".`,
          );
          setSelectedFolder(fallbackFilter);
          await refresh(fallbackFilter);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not delete folder.");
        }
      },
    });
  }

  function handleRenameFile(file: FileItem) {
    setModal({
      mode: "prompt",
      title: "Rename file",
      description: "Metadata only — instant, no re-upload needed.",
      initialValue: file.name,
      placeholder: "File name",
      confirmLabel: "Save name",
      onSubmit: async (nextName) => {
        if (nextName === file.name) return;
        setError(null);
        setNotice(null);
        setBusyId(file.id);
        try {
          await renameFile(file.id, nextName);
          setNotice(`Renamed file to "${nextName}".`);
          await refresh(selectedFolder);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not rename file.");
        } finally {
          setBusyId(null);
        }
      },
    });
  }

  async function handleMoveFile(file: FileItem, targetValue: string) {
    const folderId = targetValue === "" ? null : Number(targetValue);
    const label =
      folderId !== null ? folderPathOf(folderId) || "folder" : "All files";
    await performMoveFiles([file.id], folderId, label);
  }

  async function handleTrashFile(file: FileItem) {
    setError(null);
    setNotice(null);
    setBusyId(file.id);
    try {
      await trashFile(file.id);
      setNotice(`Moved "${file.name}" to Trash. Active share links were revoked.`);
      await refresh(selectedFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not move file to Trash.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRestoreFile(file: FileItem) {
    setError(null);
    setNotice(null);
    setBusyId(file.id);
    try {
      await restoreFile(file.id);
      setNotice(`Restored "${file.name}" from Trash.`);
      await refresh(selectedFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restore file.");
    } finally {
      setBusyId(null);
    }
  }

  function handleDeleteFileForever(file: FileItem) {
    setModal({
      mode: "confirm",
      title: `Delete "${file.name}" forever?`,
      description: "This removes the file from BOTH Telegram channels and cannot be undone.",
      confirmLabel: "Delete forever",
      danger: true,
      onSubmit: async () => {
        setError(null);
        setNotice(null);
        setBusyId(file.id);
        try {
          await deleteFile(file.id);
          setNotice(`Deleted "${file.name}" permanently from both Telegram channels.`);
          await refresh(selectedFolder);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not delete file.");
        } finally {
          setBusyId(null);
        }
      },
    });
  }

  async function handleEncryptedUploadSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!encUploadFile || encBusy || upload || uploadLockRef.current) return;
    if (encPassphrase.length < 4) {
      setEncError("Passphrase must be at least 4 characters.");
      return;
    }
    const MAX_ENC_BYTES = 1900 * 1024 * 1024;
    if (encUploadFile.size > MAX_ENC_BYTES) {
      setEncError("Encrypted browser uploads support files up to 1.9 GB.");
      return;
    }
    setEncBusy(true);
    setUploadRateLimit(null);
    setEncError(null);
    setError(null);
    setNotice(null);

    const originalFile = encUploadFile;
    const pass = encPassphrase;
    const controller = new AbortController();
    uploadAbortRef.current = controller;

    try {
      const { encryptFileInBrowser } = await import("./telegram/e2ee.ts");
      const encrypted = await encryptFileInBrowser(originalFile, pass);
      const cipherFile = new File([encrypted.blob], encrypted.opaqueName, {
        type: "application/octet-stream",
      });

      // Ensure dedicated "Encrypted files" folder exists so encrypted files stay organized.
      const ENC_FOLDER_NAME = "Encrypted files";
      let destFolder = folders.find(
        (f) => f.parentId === null && f.name.toLowerCase() === ENC_FOLDER_NAME.toLowerCase(),
      );
      if (!destFolder) {
        destFolder = await createFolder(ENC_FOLDER_NAME);
      }

      setEncUploadFile(null);
      setEncPassphrase("");
      setEncShowPass(false);

      const now = Date.now();
      setUpload({
        file: cipherFile,
        uploadId: "",
        stage: "uploading",
        uploadedBytes: 0,
        tgUploadedBytes: 0,
        totalBytes: cipherFile.size,
        startedAt: now,
        tgStartedAt: null,
      });

      await uploadFileResumable(cipherFile, {
        folderId: destFolder.id,
        expiresHours: uploadExpiresHours ? Number(uploadExpiresHours) : null,
        clientEncrypted: true,
        signal: controller.signal,
        onProgress: (info) => {
          setUpload((prev) => ({
            file: cipherFile,
            uploadId: info.uploadId,
            stage: info.stage,
            uploadedBytes: info.uploadedBytes,
            tgUploadedBytes: info.tgUploadedBytes,
            totalBytes: info.totalBytes,
            startedAt: prev?.startedAt ?? now,
            tgStartedAt:
              info.stage === "uploading_main"
                ? (prev?.tgStartedAt ?? Date.now())
                : (prev?.tgStartedAt ?? null),
          }));
        },
      });

      setNotice(`Encrypted & saved "${originalFile.name}" inside "${ENC_FOLDER_NAME}".`);
      await refresh(selectedFolder);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setNotice("Encrypted upload canceled.");
      } else {
        const msg = err instanceof Error ? err.message : "Encrypted upload failed.";
        setEncError(msg);
        if (!showUploadRateLimit(err)) setError(msg);
      }
    } finally {
      uploadAbortRef.current = null;
      setUpload(null);
      setEncBusy(false);
    }
  }

  async function handleDownloadFile(file: FileItem, skipBusyCheck = false) {
    if (!skipBusyCheck && download) return;
    if (file.clientEncrypted) {
      const folderKey =
        file.folderId !== null ? unlockedFolderKeys[file.folderId] : undefined;
      if (folderKey) {
        setError(null);
        setNotice(null);
        const controller = new AbortController();
        downloadAbortRef.current = controller;
        setDownload({
          file,
          downloadedBytes: 0,
          totalBytes: file.size,
          streamedToDisk: false,
        });
        try {
          const cipherFile = await fetchCloudFileAsFile(file, {
            signal: controller.signal,
            onProgress: (downloadedBytes, totalBytes) => {
              setDownload({
                file,
                downloadedBytes,
                totalBytes,
                streamedToDisk: false,
              });
            },
          });
          const bytes = new Uint8Array(await cipherFile.arrayBuffer());
          const { decryptBytesInBrowser } = await import("./telegram/e2ee.ts");
          const decrypted = await decryptBytesInBrowser(bytes, folderKey);
          const blob = new Blob([decrypted.bytes as BlobPart], {
            type: decrypted.meta.type || "application/octet-stream",
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = decrypted.meta.name || file.name;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          setNotice(`Decrypted & downloaded "${decrypted.meta.name}".`);
          return;
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") {
            setNotice("Download canceled.");
            return;
          }
          // Fall through to manual passphrase prompt if this file used a different key.
        } finally {
          downloadAbortRef.current = null;
          setDownload(null);
        }
      }
      setModal({
        mode: "prompt",
        title: "Unlock encrypted file",
        description:
          "Enter the passphrase you used when uploading this file. It decrypts right inside your browser.",
        placeholder: "Enter passphrase (min 4 chars)",
        confirmLabel: "Decrypt & download",
        onSubmit: async (pass) => {
          if (!pass || pass.length < 4) {
            setError("Passphrase must be at least 4 characters.");
            return;
          }
          setError(null);
          setNotice(null);
          const controller = new AbortController();
          downloadAbortRef.current = controller;
          setDownload({
            file,
            downloadedBytes: 0,
            totalBytes: file.size,
            streamedToDisk: false,
          });
          try {
            const cipherFile = await fetchCloudFileAsFile(file, {
              signal: controller.signal,
              onProgress: (downloadedBytes, totalBytes) => {
                setDownload({
                  file,
                  downloadedBytes,
                  totalBytes,
                  streamedToDisk: false,
                });
              },
            });
            const bytes = new Uint8Array(await cipherFile.arrayBuffer());
            const { decryptBytesInBrowser } = await import("./telegram/e2ee.ts");
            const decrypted = await decryptBytesInBrowser(bytes, pass);
            const blob = new Blob([decrypted.bytes as BlobPart], {
              type: decrypted.meta.type || "application/octet-stream",
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = decrypted.meta.name || file.name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            setNotice(`Decrypted & downloaded "${decrypted.meta.name}".`);
          } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") {
              setNotice("Download canceled.");
            } else {
              setError(
                err instanceof Error
                  ? err.message
                  : "Wrong passphrase or corrupted encrypted file.",
              );
            }
          } finally {
            downloadAbortRef.current = null;
            setDownload(null);
          }
        },
      });
      return;
    }
    setError(null);
    setNotice(null);
    const controller = new AbortController();
    downloadAbortRef.current = controller;

    setDownload({
      file,
      downloadedBytes: 0,
      totalBytes: file.size,
      streamedToDisk:
        typeof (window as { showSaveFilePicker?: unknown }).showSaveFilePicker === "function",
    });

    try {
      const result = await downloadFileWithProgress(file, {
        signal: controller.signal,
        onProgress: (info) => {
          setDownload({
            file,
            downloadedBytes: info.downloadedBytes,
            totalBytes: info.totalBytes,
            streamedToDisk: info.streamedToDisk,
          });
        },
      });
      setNotice(
        result.streamedToDisk
          ? `Downloaded "${file.name}" directly to disk.`
          : `Downloaded "${file.name}".`,
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setNotice("Download canceled.");
      } else {
        setError(err instanceof Error ? err.message : "Could not download file.");
      }
    } finally {
      downloadAbortRef.current = null;
      setDownload(null);
    }
  }

  async function openSharePanel(file: FileItem) {
    setShareTarget({ kind: "file", item: file });
    setCreatedShare(null);
    setSharePassword("");
    setShareLabel("");
    setShareAllowPreview(true);
    setShareAllowDownload(true);
    setShareIncludeSubfolders(false);
    setError(null);
    setShareBusy(true);
    try {
      const list = await fetchFileShares(file.id);
      setFileShares(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load share links.");
    } finally {
      setShareBusy(false);
    }
  }

  async function openFolderSharePanel(folder: FolderItem) {
    setShareTarget({ kind: "folder", item: folder });
    setCreatedShare(null);
    setSharePassword("");
    setShareLabel("");
    setShareAllowPreview(true);
    setShareAllowDownload(true);
    setShareIncludeSubfolders(false);
    setError(null);
    setShareBusy(true);
    try {
      const list = await fetchFolderShares(folder.id);
      setFileShares(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load folder share links.");
    } finally {
      setShareBusy(false);
    }
  }

  async function handleCreateShare(expiry: ShareExpiryPayload) {
    if (!shareTarget) return;
    setShareBusy(true);
    setError(null);
    try {
      const basePayload = {
        ...expiry,
        maxDownloads: shareMaxDownloads.trim() ? Number(shareMaxDownloads) : null,
        password: sharePassword || undefined,
      };
      const created =
        shareTarget.kind === "folder"
          ? await createFolderShareLink(shareTarget.item.id, {
              ...basePayload,
              label: shareLabel.trim() || undefined,
              allowPreview: shareAllowPreview,
              allowDownload: shareTarget.item.encrypted ? true : shareAllowDownload,
              includeSubfolders: shareIncludeSubfolders,
            })
          : await createShareLink(shareTarget.item.id, basePayload);
      setCreatedShare(created);
      setSharePassword("");
      const list =
        shareTarget.kind === "folder"
          ? await fetchFolderShares(shareTarget.item.id)
          : await fetchFileShares(shareTarget.item.id);
      setFileShares(list);
      void refreshLinks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create share link.");
    } finally {
      setShareBusy(false);
    }
  }

  async function handleRevokeShare(prefix: string) {
    if (!shareTarget) return;
    setShareBusy(true);
    setError(null);
    try {
      if (shareTarget.kind === "folder") {
        await revokeFolderShareLink(shareTarget.item.id, prefix);
        setFileShares(await fetchFolderShares(shareTarget.item.id));
      } else {
        await revokeShareLink(shareTarget.item.id, prefix);
        setFileShares(await fetchFileShares(shareTarget.item.id));
      }
      setNotice("Share link revoked.");
      void refreshLinks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke share link.");
    } finally {
      setShareBusy(false);
    }
  }

  async function handleRevokeManagedLink(link: ManagedShareLink) {
    setLinksBusy(true);
    setError(null);
    try {
      if (link.kind === "folder") {
        await revokeFolderShareLink(link.targetId, link.id);
      } else {
        await revokeShareLink(link.targetId, link.id);
      }
      setNotice("Share link revoked.");
      await refreshLinks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke share link.");
    } finally {
      setLinksBusy(false);
    }
  }

  async function handleBulkRevokeLinks(linksToRevoke: ManagedShareLink[]) {
    if (linksToRevoke.length === 0) return;
    setLinksBusy(true);
    setError(null);
    try {
      const res = await bulkRevokeShares(
        linksToRevoke.map((l) => ({ kind: l.kind, targetId: l.targetId, prefix: l.id })),
      );
      setNotice(`Revoked ${res.revokedCount} ${res.revokedCount === 1 ? "link" : "links"}.`);
      await refreshLinks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke selected links.");
    } finally {
      setLinksBusy(false);
    }
  }

  async function handleSaveCloudNote(input: {
    title: string;
    content: string;
    file: File;
    expiresHours: number | null;
    folderId: string | number | null;
  }) {
    setSavingNote(true);
    setError(null);
    const controller = new AbortController();
    let targetFolderId: number | null =
      typeof input.folderId === "number" ? input.folderId : null;
    if (targetFolderId === null) {
      const docs = folders.find((f) => f.parentId === null && f.name.toLowerCase() === "documents");
      if (docs) targetFolderId = docs.id;
    }
    try {
      await uploadFileResumable(input.file, {
        folderId: targetFolderId,
        expiresHours: input.expiresHours,
        signal: controller.signal,
        onProgress: () => {},
      });
      await refresh("notes");
      setNotice(`Saved note "${input.file.name}".`);
    } finally {
      setSavingNote(false);
    }
  }

  function handleOpenLinkTarget(link: ManagedShareLink) {
    if (link.kind === "folder") {
      setSelectedFolder(link.targetId);
      return;
    }
    if (link.targetStatus === "trash") {
      setSelectedFolder("trash");
      return;
    }
    const found = files.find((f) => f.id === link.targetId);
    if (found && found.folderId !== null) {
      setSelectedFolder(found.folderId);
    } else {
      setSelectedFolder("all");
      setSearchQuery(link.targetName);
    }
  }

  async function handleDiscardPending(item: PendingUploadItem) {
    setError(null);
    setNotice(null);
    try {
      await cancelUpload(item.id);
      setNotice(`Removed incomplete upload "${item.name}". Quota freed.`);
      await refresh(selectedFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not discard upload.");
    }
  }

  function toggleSelected(id: number) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function handleBulkDownload() {
    if (download || selectedIds.length === 0) return;
    const targets = files.filter((f) => selectedIds.includes(f.id));
    for (const file of targets) {
      await handleDownloadFile(file, true);
    }
  }

  async function handleBulkShare() {
    if (shareBusy || selectedIds.length === 0) return;
    setShareBusy(true);
    setError(null);
    const targets = files.filter((f) => selectedIds.includes(f.id));
    const created: Array<{ name: string; url: string }> = [];
    try {
      for (const file of targets) {
        const res = await createShareLink(file.id, {
          expiresHours: 24,
          maxDownloads: null,
        });
        created.push({
          name: file.name,
          url: `${window.location.origin}${res.urlPath}`,
        });
      }
      setBulkShares(created);
      setNotice(`Created ${created.length} share ${created.length === 1 ? "link" : "links"}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create share links for selection.");
    } finally {
      setShareBusy(false);
    }
  }

  async function handleBulkMove(targetValue: string) {
    if (selectedIds.length === 0) return;
    const folderId = targetValue === "__root__" ? null : Number(targetValue);
    const label =
      folderId !== null ? folders.find((f) => f.id === folderId)?.name ?? "folder" : "All files";
    await performMoveFiles(selectedIds, folderId, label);
  }

  async function handleBulkAction() {
    if (selectedIds.length === 0) return;
    setError(null);
    setNotice(null);
    setBusyId(-1);
    try {
      if (isTrashView) {
        await Promise.all(selectedIds.map((id) => restoreFile(id)));
        setNotice(`Restored ${selectedIds.length} file(s).`);
      } else {
        await Promise.all(selectedIds.map((id) => trashFile(id)));
        setNotice(`Moved ${selectedIds.length} file(s) to Trash.`);
      }
      await refresh(selectedFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bulk action failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleCancelUpload() {
    const current = upload;
    uploadAbortRef.current?.abort();
    if (current?.uploadId && current.stage === "uploading") {
      await cancelUpload(current.uploadId, current.file);
    }
    setUpload(null);
    await refresh(selectedFolder);
  }

  const encryptedFolderIds = useMemo(
    () => new Set(folders.filter((f) => f.encrypted).map((f) => f.id)),
    [folders],
  );

  function isFileMasked(file: FileItem): boolean {
    if (file.folderId === null || !encryptedFolderIds.has(file.folderId)) return false;
    return !(selectedFolder === file.folderId && unlockedFolderKeys[file.folderId]);
  }

  const categoryStats = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of files) {
      if (f.folderId !== null && encryptedFolderIds.has(f.folderId)) {
        const label = hideEncNow ? "Hidden" : "Encrypted";
        map.set(label, (map.get(label) ?? 0) + f.size);
      } else {
        const cat = classifyCategory(f);
        map.set(cat, (map.get(cat) ?? 0) + f.size);
      }
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [files, encryptedFolderIds, hideEncNow]);

  const activeFolder =
    typeof selectedFolder === "number"
      ? folders.find((f) => f.id === selectedFolder) ?? null
      : null;

  const activeAncestors: FolderItem[] = (() => {
    if (!activeFolder) return [];
    const chain: FolderItem[] = [];
    const seen = new Set<number>([activeFolder.id]);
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

  const takeoutDestinationAllowed = typeof selectedFolder !== "number" || Boolean(activeFolder && !activeFolder.encrypted && !activeAncestors.some(folder => folder.encrypted));
  function openTakeoutImport() {
    if (takeoutOpenRef.current || upload || uploadQueue || uploadAbortRef.current || duplicatePrompt || loading || encBusy || encUploadFile || modal) return;
    if (!takeoutDestinationAllowed || selectedFolder === "trash" || selectedFolder === "links" || selectedFolder === "notes") return;
    takeoutOpenRef.current = true;
    setTakeoutTarget({ userId: user.id, folderId: activeFolder?.id ?? null, label: activeFolder ? folderPathOf(activeFolder.id) : "Top level" });
  }

  const activeSubfolders = activeFolder
    ? visibleFolders
        .filter((f) => f.parentId === activeFolder.id)
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];

  const isTrashView = selectedFolder === "trash";
  const isLinksView = selectedFolder === "links";
  const isNotesView = selectedFolder === "notes";
  const savedNotes = useMemo(
    () =>
      files
        .filter((f) => /\.(md|txt)$/i.test(f.name) && !f.clientEncrypted)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((f) => ({ id: f.id, name: f.name, size: f.size, createdAt: f.createdAt })),
    [files],
  );
  const activeLinkCount = useMemo(
    () =>
      myLinks.filter((l) => !l.revoked && !l.expired && !l.limitReached && !l.restricted).length,
    [myLinks],
  );
  const totalUsed = savedBytes + trashBytes + pendingBytes;

  const serverUploadPct =
    upload && upload.totalBytes > 0
      ? Math.min(100, Math.round((upload.uploadedBytes / upload.totalBytes) * 100))
      : 0;
  const tgUploadPct =
    upload && upload.totalBytes > 0
      ? Math.min(100, Math.round((upload.tgUploadedBytes / upload.totalBytes) * 100))
      : 0;

  const downloadPct =
    download && download.totalBytes > 0
      ? Math.min(100, Math.round((download.downloadedBytes / download.totalBytes) * 100))
      : 0;

  async function handleSendToTelegram(file: FileItem) {
    if (!telegramSignedIn) {
      setModal({
        mode: "confirm",
        title: "Connect Own Telegram?",
        description:
          "You aren't signed in to Self Host yet. Sign in first, then you can send files straight into a \"From SkyCloud\" folder.",
        confirmLabel: "Sign in to Telegram",
        onSubmit: () => {
          onSwitchToTelegram();
        },
      });
      return;
    }
    if (crossTransfer) return;

    const MAX_CROSS_BYTES = 1900 * 1024 * 1024;
    if (file.size > MAX_CROSS_BYTES) {
      setError(
        "Sending directly between SkyCloud and Own Telegram supports files up to 1.9 GB. For larger files, download and upload directly.",
      );
      return;
    }

    let vaultEnabled = false;
    let vaultPass: string | undefined;
    try {
      vaultEnabled = sessionStorage.getItem("skylocker_vault_enabled") === "1";
      const storedPass = sessionStorage.getItem("skylocker_vault_passphrase") ?? "";
      if (vaultEnabled && storedPass) vaultPass = storedPass;
    } catch {
      // ignore storage errors
    }
    if (vaultEnabled && !vaultPass) {
      setError("Your Telegram Vault is locked. Open Own Telegram → Settings and enter your Vault passphrase first.");
      return;
    }

    const controller = new AbortController();
    crossAbortRef.current = controller;
    setError(null);
    setNotice(null);
    setCrossTransfer({
      name: file.name,
      label: "Reading from SkyCloud…",
      done: 0,
      total: Math.max(1, file.size),
    });

    try {
      const fileObj = await fetchCloudFileAsFile(file, {
        signal: controller.signal,
        onProgress: (done, total) => {
          setCrossTransfer({
            name: file.name,
            label: "Reading from SkyCloud…",
            done,
            total: Math.max(1, total),
          });
        },
      });

      const tgMod = await import("./telegram/files.ts");
      const { getActiveClient } = await import("./telegram/client.ts");
      if (!getActiveClient()) {
        setModal({
          mode: "confirm",
          title: "Reconnect Own Telegram?",
          description:
            "Your Telegram session isn't connected right now. Sign in to reconnect, then try sending this file again.",
          confirmLabel: "Sign in to Telegram",
          onSubmit: () => {
            onSwitchToTelegram();
          },
        });
        return;
      }

      setCrossTransfer({
        name: file.name,
        label: "Sending to Own Telegram…",
        done: 0,
        total: Math.max(1, fileObj.size),
      });

      const uploaded = await tgMod.uploadSavedFile(fileObj, {
        signal: controller.signal,
        passphrase: vaultPass,
        onProgress: (done, total) => {
          setCrossTransfer({
            name: file.name,
            label: "Sending to Own Telegram…",
            done,
            total: Math.max(1, total),
          });
        },
      });

      let savedToFolder = false;
      let folderCorrupt = false;
      if (uploaded.messageId !== null) {
        try {
          const snap = await tgMod.loadDriveSnapshot();
          if (snap.manifestCorrupt) {
            folderCorrupt = true;
          } else {
            const resolved = await tgMod.resolveFolderViews(snap.manifest, [], vaultPass);
            const DEST_NAME = "From SkyCloud";
            let destFolderId =
              resolved.folders.find((f) => f.name.toLowerCase() === DEST_NAME.toLowerCase())?.id ??
              null;
            let curManifest = snap.manifest;
            let curRef = snap.manifestRef;
            if (!destFolderId) {
              const created = await tgMod.createFolderInManifest(
                curManifest,
                curRef,
                DEST_NAME,
                { passphrase: vaultPass },
              );
              curManifest = created.manifest;
              curRef = created.ref;
              destFolderId = created.folderId;
            }
            await tgMod.assignFilesToFolderInManifest(
              curManifest,
              curRef,
              [uploaded.messageId],
              destFolderId,
            );
            savedToFolder = true;
          }
        } catch {
          // File is already uploaded safely to SkyLocker Drive channel.
        }
      }

      if (savedToFolder) {
        setNotice(`Sent "${file.name}" to Own Telegram → "From SkyCloud".`);
      } else if (folderCorrupt) {
        setNotice(
          `Sent "${file.name}" to Own Telegram (folder data couldn't be read, so it was saved without a folder).`,
        );
      } else {
        setNotice(`Sent "${file.name}" to Own Telegram.`);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setNotice("Send canceled.");
      } else {
        setError(err instanceof Error ? err.message : "Could not send file to Own Telegram.");
      }
    } finally {
      crossAbortRef.current = null;
      setCrossTransfer(null);
    }
  }

  async function handleTogglePinFolder(folder: FolderItem) {
    const nextPinned = !folder.pinned;
    setError(null);
    setNotice(null);
    try {
      await setFolderPinned(folder.id, nextPinned);
      setFolders((prev) =>
        prev.map((f) => (f.id === folder.id ? { ...f, pinned: nextPinned } : f)),
      );
      setNotice(
        nextPinned
          ? `Pinned "${folder.name}" to main view.`
          : `Unpinned "${folder.name}" from main view.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update folder pin.");
    }
  }

  function buildFolderMenuItems(folder: FolderItem): DriveMenuItem[] {
    const items: DriveMenuItem[] = [
      { label: "Open", onClick: () => setSelectedFolder(folder.id) },
      {
        label: folder.pinned ? "Unpin from main" : "Pin to main",
        onClick: () => void handleTogglePinFolder(folder),
      },
      {
        label: "Share folder",
        onClick: () => void openFolderSharePanel(folder),
      },
      {
        label: "Send to My Telegram",
        onClick: () => {
          void fetchFiles("all")
            .then((all) => {
              const ids = new Set<number>([folder.id]);
              let changed = true;
              while (changed) {
                changed = false;
                for (const f of folders) {
                  if (f.parentId !== null && ids.has(f.parentId) && !ids.has(f.id)) {
                    ids.add(f.id);
                    changed = true;
                  }
                }
              }
              const matched = all.files.filter(
                (fi) => fi.folderId !== null && ids.has(fi.folderId),
              );
              setBatchTgModal({
                title: `Send "${folder.name}" to My Telegram`,
                files: matched,
              });
            })
            .catch(() => {
              setError("Could not load folder files for transfer.");
            });
        },
      },
      { label: "Rename", onClick: () => handleRenameFolder(folder) },
      { label: "Delete", onClick: () => handleDeleteFolder(folder), danger: true },
    ];
    const moveTargets: DriveMenuItem[] = [];
    if ((folder.parentId ?? null) !== null) {
      moveTargets.push({
        label: "Top level",
        onClick: () => void performMoveFolder(folder, null, "Top level"),
      });
    }
    for (const target of flattenedFolders) {
      const candidate = target.folder;
      if (candidate.id === folder.id) continue;
      if ((folder.parentId ?? null) === candidate.id) continue;
      if (folderIsDescendantOf(candidate.id, folder.id)) continue;
      moveTargets.push({
        label: folderPathOf(candidate.id),
        onClick: () => void performMoveFolder(folder, candidate.id, folderPathOf(candidate.id)),
      });
    }
    if (moveTargets.length > 0) {
      items.splice(4, 0, { label: "Move to", children: moveTargets });
    }
    return items;
  }

  function buildFileMenuItems(file: FileItem): DriveMenuItem[] {
    if (isFileMasked(file)) {
      return [
        {
          label: "Open",
          onClick: () => {
            if (file.folderId !== null) setSelectedFolder(file.folderId);
          },
        },
      ];
    }
    if (isTrashView) {
      return [
        { label: "Restore", onClick: () => void handleRestoreFile(file), disabled: busyId === file.id },
        {
          label: "Delete forever",
          onClick: () => void handleDeleteFileForever(file),
          danger: true,
          disabled: busyId === file.id,
        },
      ];
    }
    const items: DriveMenuItem[] = [];
    if (!file.clientEncrypted && getPreviewKind(file)) {
      items.push({ label: "Preview", onClick: () => setPreviewFile(file) });
    }
    items.push({
      label: "Download",
      onClick: () => void handleDownloadFile(file),
      disabled: download !== null,
    });
    items.push({ label: "Share", onClick: () => void openSharePanel(file) });
    items.push({
      label: "Send to Own Telegram",
      onClick: () => void handleSendToTelegram(file),
      disabled: busyId === file.id || crossTransfer !== null,
    });
    items.push({ label: "Rename", onClick: () => void handleRenameFile(file), disabled: busyId === file.id });
    if (visibleFolders.length > 0 || file.folderId !== null) {
      const moveTargets: DriveMenuItem[] = [];
      if (file.folderId !== null) {
        moveTargets.push({ label: "All files", onClick: () => void handleMoveFile(file, "") });
      }
      flattenedFolders.forEach(({ folder, depth }) => {
        if (folder.id !== file.folderId) {
          moveTargets.push({
            label: `${depth > 0 ? "↳ " : ""}${folderPathOf(folder.id)}`,
            onClick: () => void handleMoveFile(file, String(folder.id)),
          });
        }
      });
      if (moveTargets.length > 0) {
        items.push({ label: "Move to", children: moveTargets });
      }
    }
    items.push({
      label: "Move to Trash",
      onClick: () => void handleTrashFile(file),
      danger: true,
      disabled: busyId === file.id,
    });
    return items;
  }

  const viewTitle = isTrashView
    ? "Trash"
    : activeFolder
      ? activeFolder.name
      : selectedFolder === "root"
        ? "All files"
        : "My Drive";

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
              Max {formatSize(maxFileSize)} · saved to {activeFolder ? activeFolder.name : "My Drive"}
            </p>
          </div>
        </div>
      ) : null}

      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-[248px] lg:shrink-0 lg:sticky lg:top-0 lg:h-screen flex-col justify-between border-r border-[#1F1F23] bg-[#0D0D0F] p-3.5">
        <div className="space-y-6 overflow-y-auto pr-0.5">
          {/* Brand */}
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
              Email
            </span>
          </div>

          {/* Primary nav */}
          <nav className="space-y-0.5 text-[13px]" aria-label="Drive navigation">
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
              <span className="text-[11px] opacity-60 tabular-nums">{fileCount}</span>
            </button>
            <button
              type="button"
              onClick={() => setSelectedFolder("root")}
              onDragOver={(e) => handleFolderDragOver(e, "sidebar-root")}
              onDragLeave={() => setDropTargetKey((k) => (k === "sidebar-root" ? null : k))}
              onDrop={(e) => void handleFolderDrop(e, null, "All files")}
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
            <button
              type="button"
              onClick={() => setSelectedFolder("links")}
              className={`w-full flex items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 font-medium transition-colors cursor-pointer ${
                isLinksView
                  ? "bg-[#0A66F5]/14 text-[#F4F4F5] ring-1 ring-inset ring-[#0A66F5]/25"
                  : "text-[#9A9AA2] hover:bg-[#17171B] hover:text-[#F4F4F5]"
              }`}
            >
              <span className="inline-flex items-center gap-2.5 min-w-0">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={`h-[15px] w-[15px] shrink-0 ${isLinksView ? "text-[#6BA5FF]" : "text-[#6E6E77]"}`} aria-hidden="true">
                  <path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93" />
                  <path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 19.07" />
                </svg>
                <span>Links</span>
              </span>
              {activeLinkCount > 0 ? (
                <span className="text-[11px] opacity-60 tabular-nums">{activeLinkCount}</span>
              ) : null}
            </button>
            <button
              type="button"
              onClick={() => setSelectedFolder("trash")}
              className={`w-full flex items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 font-medium transition-colors cursor-pointer ${
                isTrashView
                  ? "bg-[#FF5C5C]/15 text-[#FF9B9B] ring-1 ring-inset ring-[#FF5C5C]/25"
                  : "text-[#9A9AA2] hover:bg-[#17171B] hover:text-[#FF9B9B]"
              }`}
            >
              <span className="inline-flex items-center gap-2.5 min-w-0">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={`h-[15px] w-[15px] shrink-0 ${isTrashView ? "text-[#FF8A8A]" : "text-[#6E6E77]"}`} aria-hidden="true">
                  <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
                </svg>
                <span>Trash</span>
              </span>
              {trashCount > 0 ? (
                <span className="text-[11px] text-[#FF8A8A] tabular-nums">{trashCount}</span>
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
                onClick={() => void handleCreateFolder()}
                className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[#6BA5FF] hover:bg-[#1A1A20] transition-colors cursor-pointer"
              >
                + New
              </button>
            </div>
            <div className="space-y-0.5 text-sm">
              {visibleFolders.length === 0 ? (
                <p className="px-2 py-1 text-xs text-[var(--color-muted)]/70">
                  No folders yet
                </p>
              ) : (
                flattenedFolders.map(({ folder, depth }) => {
                  const isDropTarget = dropTargetKey === `sidebar-${folder.id}`;
                  const isActive = selectedFolder === folder.id;
                  return (
                    <div
                      key={folder.id}
                      draggable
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
                      onDrop={(e) => void handleFolderDrop(e, folder.id, folderPathOf(folder.id))}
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
                        {folder.encrypted ? (
                          <svg
                            viewBox="0 0 24 24"
                            fill="currentColor"
                            className={`h-[14px] w-[14px] shrink-0 ${unlockedFolderKeys[folder.id] ? "text-emerald-400" : "text-[#6BA5FF]"}`}
                            aria-hidden="true"
                          >
                            <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                          </svg>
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
                        <span className="text-xs opacity-60 tabular-nums transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 pointer-events-none">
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

        {/* Bottom storage + account */}
        <div className="shrink-0 pt-3 space-y-3">
          <div className="space-y-4 pt-4 border-t border-[var(--color-border-subtle)]">
            <div className="space-y-1 px-1">
              <div className="flex justify-between text-xs">
                <span className="text-[var(--color-muted)]">Storage</span>
                <span className="text-[var(--color-ink)] tabular-nums font-medium">
                  {formatSize(totalUsed)} used
                </span>
              </div>
              {trashBytes > 0 || pendingBytes > 0 ? (
                <p className="text-[11px] text-[var(--color-muted)] tabular-nums">
                  {trashBytes > 0 ? `${formatSize(trashBytes)} in Trash` : ""}
                  {trashBytes > 0 && pendingBytes > 0 ? " · " : ""}
                  {pendingBytes > 0 ? `${formatSize(pendingBytes)} pending` : ""}
                </p>
              ) : null}
            </div>

            <div className="space-y-2">
              <p className="px-1 text-xs text-[var(--color-muted)] truncate" title={user.email}>
                {user.email}
              </p>
              {user.role === "owner" && onOpenAdmin ? (
                <button
                  type="button"
                  onClick={onOpenAdmin}
                  className="w-full rounded-[10px] border border-[#0A66F5]/35 bg-[#0A66F5]/10 px-3 py-1.5 text-xs font-medium text-[#CFC6FF] hover:bg-[#0A66F5]/20 transition-colors whitespace-nowrap cursor-pointer"
                >
                  Admin panel
                </button>
              ) : null}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowSettings(true)}
                  className="flex-1 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#222222] transition-colors whitespace-nowrap cursor-pointer"
                >
                  Settings
                </button>
                <WorkspaceMenu
                  current="cloud"
                  telegramSignedIn={telegramSignedIn}
                  cloudSignedIn
                  onSelectTelegram={onSwitchToTelegram}
                  onSelectCloud={() => {}}
                  onGoHome={onGoHome}
                  onLogout={() => void onLogout()}
                  loggingOut={loggingOut}
                />
              </div>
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
            {user.role === "owner" && onOpenAdmin ? (
              <button
                type="button"
                onClick={onOpenAdmin}
                className="rounded-[10px] border border-[var(--color-border-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-ink)]"
              >
                Admin
              </button>
            ) : null}
            <WorkspaceMenu
              current="cloud"
              telegramSignedIn={telegramSignedIn}
              cloudSignedIn
              onSelectTelegram={onSwitchToTelegram}
              onSelectCloud={() => {}}
              onGoHome={onGoHome}
              onLogout={() => void onLogout()}
              loggingOut={loggingOut}
              compact
            />
          </div>
        </header>

        <main className="flex-1 max-w-[1160px] w-full mx-auto px-4 sm:px-8 py-6 sm:py-8 space-y-6 pb-28">
          {warnings.length > 0 ? (
            <div className="space-y-2">
              {warnings.map((w) => (
                <div
                  key={w.id}
                  role="alert"
                  className="flex items-start justify-between gap-3 rounded-[14px] border border-[#FFB020]/40 bg-[#FFB020]/10 px-4 py-3 text-xs text-[#FFD59A]"
                >
                  <p className="leading-relaxed">
                    <strong className="font-semibold">Admin notice:</strong> {w.message}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setWarnings((prev) => prev.filter((item) => item.id !== w.id));
                      void dismissWarning(w.id).catch(() => {});
                    }}
                    className="shrink-0 rounded-[8px] border border-[#FFB020]/35 px-2.5 py-1 text-[11px] font-medium hover:bg-[#FFB020]/15 cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          {isLinksView ? (
            <LinksView
              links={myLinks}
              loading={linksLoading}
              busy={linksBusy}
              onRefresh={() => void refreshLinks()}
              onRevoke={(link) => void handleRevokeManagedLink(link)}
              onBulkRevoke={(linksToRevoke) => void handleBulkRevokeLinks(linksToRevoke)}
              onOpenTarget={handleOpenLinkTarget}
            />
          ) : isNotesView ? (
            <NotesView
              existingNotes={savedNotes}
              supportsExpiry
              folders={visibleFolders.filter((f) => !f.encrypted).map((f) => ({ id: f.id, name: f.name }))}
              saving={savingNote}
              formatSize={formatSize}
              onSave={handleSaveCloudNote}
              onOpenNote={(id) => {
                const match = files.find((f) => f.id === Number(id));
                if (match) setPreviewFile(match);
              }}
            />
          ) : (
            <>
          {/* Top greeting + actions bar */}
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
                    onClick={() => void handleCreateFolder()}
                    className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] transition-colors cursor-pointer"
                  >
                    New subfolder
                  </button>
                  {activeFolder.encrypted && unlockedFolderKeys[activeFolder.id] ? (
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
                    onClick={() => void openFolderSharePanel(activeFolder)}
                    className="rounded-[10px] border border-[#0A66F5]/40 bg-[#0A66F5]/15 px-3 py-1.5 text-xs font-medium text-[#9CC2FF] hover:bg-[#0A66F5]/25 transition-colors cursor-pointer"
                  >
                    Share folder
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRenameFolder(activeFolder)}
                    className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] transition-colors cursor-pointer"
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
              ) : null}
            </div>

            <div className="shrink-0 flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                onChange={handleFileSelect}
                disabled={upload !== null || uploadBusy || isTrashView}
              />
              <button
                type="button"
                onClick={openTakeoutImport}
                disabled={Boolean(upload || uploadQueue || duplicatePrompt || loading || encBusy || encUploadFile || modal || takeoutTarget || isTrashView || !takeoutDestinationAllowed)}
                title={takeoutDestinationAllowed ? "Import original media and exact Takeout capture timestamps" : "Select an unencrypted destination"}
                className="rounded-[12px] border border-[var(--color-border-subtle)] px-3 py-2 text-xs disabled:opacity-50 cursor-pointer"
              >Import Takeout dates</button>
              <input
                ref={folderInputRef}
                type="file"
                multiple
                {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
                className="sr-only"
                onChange={handleFolderSelect}
                disabled={upload !== null || uploadBusy || isTrashView}
              />
              <input
                ref={encFileInputRef}
                type="file"
                className="sr-only"
                onChange={(e) => {
                  const picked = e.target.files?.[0] ?? null;
                  e.target.value = "";
                  if (!picked) return;
                  if (picked.size <= 0) {
                    setError("Empty files cannot be uploaded.");
                    return;
                  }
                  setEncError(null);
                  setEncPassphrase("");
                  setEncShowPass(false);
                  setEncUploadFile(picked);
                }}
                disabled={upload !== null || uploadBusy || isTrashView}
              />
              {encUploadEnabled ? (
                <button
                  type="button"
                  onClick={() => encFileInputRef.current?.click()}
                  disabled={upload !== null || uploadBusy || isTrashView}
                  aria-label="Encrypt and upload file"
                  title="Encrypt & upload with passphrase"
                  className="shrink-0 inline-flex h-10 w-10 items-center justify-center rounded-[12px] border border-[#0A66F5]/40 bg-[#0A66F5]/12 text-[#6BA5FF] hover:bg-[#0A66F5]/22 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4" aria-hidden="true">
                    <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                  </svg>
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => folderInputRef.current?.click()}
                disabled={upload !== null || uploadBusy || isTrashView}
                className="hidden sm:inline-flex rounded-[14px] border border-[var(--color-border-subtle)] bg-[#161616] px-4 py-2.5 text-sm font-medium text-[#D4D4D4] hover:bg-[#242424] hover:text-[#F2F2F2] disabled:opacity-50 transition-colors cursor-pointer"
              >
                Upload folder
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={upload !== null || uploadBusy || isTrashView}
                className="w-full sm:w-auto rounded-[14px] bg-[#0A66F5] px-5 py-2.5 text-sm font-medium text-[#F2F2F2] hover:bg-[#0A66F5]/90 disabled:opacity-50 transition-colors cursor-pointer"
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
                className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium border ${
                  selectedFolder === folder.id
                    ? "bg-[#F2F2F2] text-[#0B0B0B] border-[#F2F2F2]"
                    : "bg-[var(--color-panel)] text-[var(--color-muted)] border-[var(--color-border-subtle)]"
                }`}
              >
                {depth > 0 ? "↳ " : ""}
                {folder.name}
              </button>
            ))}
            <button
              type="button"
              onClick={() => void handleCreateFolder()}
              className="shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium border border-dashed border-[var(--color-border-subtle)] text-[#CFC6FF]"
            >
              + Folder
            </button>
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
              onClick={() => setSelectedFolder("links")}
              className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium border ${
                isLinksView
                  ? "bg-[#F2F2F2] text-[#0B0B0B] border-[#F2F2F2]"
                  : "bg-[var(--color-panel)] text-[var(--color-muted)] border-[var(--color-border-subtle)]"
              }`}
            >
              Links{activeLinkCount > 0 ? ` (${activeLinkCount})` : ""}
            </button>
            <button
              type="button"
              onClick={() => setSelectedFolder("trash")}
              className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium border ${
                isTrashView
                  ? "bg-[#FF5C5C] text-[#0B0B0B] border-[#FF5C5C]"
                  : "bg-[var(--color-panel)] text-[#FF8A8A] border-[#FF5C5C]/30"
              }`}
            >
              Trash{trashCount > 0 ? ` (${trashCount})` : ""}
            </button>
          </section>

          {/* Storage donut + 7-day uploads overview (shown in My Drive only; no limits shown) */}
          {selectedFolder === "all" ? (
            <StorageOverview
              totalBytes={totalUsed}
              fileCount={fileCount}
              categories={categoryStats.map(([label, bytes]) => ({ label, bytes }))}
              uploads={files.map((f) => ({ timestamp: f.createdAt, bytes: f.size }))}
              formatSize={formatSize}
              subtitle="Used"
            />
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
            <div className="relative">
              <select
                aria-label="Sort files"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                className="appearance-none rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] pl-3.5 pr-8 py-2.5 text-xs font-medium text-[var(--color-ink)] focus:border-[#0A66F5] focus:outline-none cursor-pointer transition-colors"
              >
                <option value="newest" className="bg-[#161616]">Uploaded: newest</option>
                <option value="oldest" className="bg-[#161616]">Uploaded: oldest</option>
                <option value="capture-newest" className="bg-[#161616]">Capture: newest</option>
                <option value="capture-oldest" className="bg-[#161616]">Capture: oldest</option>
                <option value="modified-newest" className="bg-[#161616]">Source modified: newest</option>
                <option value="modified-oldest" className="bg-[#161616]">Source modified: oldest</option>
                <option value="name" className="bg-[#161616]">Name A–Z</option>
                <option value="largest" className="bg-[#161616]">Largest</option>
              </select>
              <svg
                viewBox="0 0 20 20"
                fill="currentColor"
                aria-hidden="true"
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--color-muted)]"
              >
                <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.168l3.71-3.938a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z" clipRule="evenodd" />
              </svg>
            </div>
            <div className="relative">
              <select
                aria-label="Auto-delete timer for next upload"
                title="Self-destruct timer for new uploads"
                value={uploadExpiresHours}
                onChange={(e) => setUploadExpiresHours(e.target.value)}
                className={`appearance-none rounded-[14px] border pl-3.5 pr-8 py-2.5 text-xs font-medium focus:outline-none cursor-pointer transition-colors ${
                  uploadExpiresHours
                    ? "border-[#FFB020]/50 bg-[#FFB020]/10 text-[#FFD59A] focus:border-[#FFB020]"
                    : "border-[var(--color-border-subtle)] bg-[var(--color-panel)] text-[var(--color-ink)] focus:border-[#0A66F5]"
                }`}
              >
                <option value="" className="bg-[#161616] text-[#F2F2F2]">Keep forever</option>
                <option value="1" className="bg-[#161616] text-[#F2F2F2]">Auto-delete: 1h</option>
                <option value="24" className="bg-[#161616] text-[#F2F2F2]">Auto-delete: 24h</option>
                <option value="168" className="bg-[#161616] text-[#F2F2F2]">Auto-delete: 7d</option>
                <option value="720" className="bg-[#161616] text-[#F2F2F2]">Auto-delete: 30d</option>
              </select>
              <svg
                viewBox="0 0 20 20"
                fill="currentColor"
                aria-hidden="true"
                className={`pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 ${
                  uploadExpiresHours ? "text-[#FFD59A]" : "text-[var(--color-muted)]"
                }`}
              >
                <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.168l3.71-3.938a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z" clipRule="evenodd" />
              </svg>
            </div>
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

          {batchResult ? (
            <section role="status" aria-atomic="true" className="rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-3 space-y-2 text-sm">
              <div className="flex items-start justify-between gap-3">
                <span>{summarizeUploadQueue(batchResult)}</span>
                <button type="button" onClick={() => setBatchResult(null)} className="text-xs underline cursor-pointer">Dismiss</button>
              </div>
              {batchResult.haltedReason ? <p>Queue stopped: {batchResult.haltedReason} No further files were started.</p> : null}
              {batchResult.items.some((item) => item.kind !== "saved") ? (
                <details>
                  <summary className="cursor-pointer">Files requiring attention</summary>
                  <ul className="mt-2 space-y-1 max-h-48 overflow-auto break-words">
                    {batchResult.items.filter((item) => item.kind !== "saved").slice(0, 100).map((item) => (
                      <li key={item.index}>{item.name}: {"reason" in item ? item.reason : item.kind.replace("_", " ")}</li>
                    ))}
                  </ul>
                  {batchResult.items.length - batchResult.saved > 100 ? <p>Download the report for all file outcomes.</p> : null}
                </details>
              ) : null}
              <button type="button" className="text-xs underline cursor-pointer" onClick={() => {
                const url = URL.createObjectURL(new Blob([createUploadBatchReport(batchResult)], { type: "application/json" }));
                const link = document.createElement("a");
                link.href = url;
                link.download = "skylocker-upload-report.json";
                link.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
              }}>Download upload report (includes filenames)</button>
            </section>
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

          {!upload && pendingUploads.length > 0 ? (
            <section className="rounded-[20px] border border-[#FFB020]/30 bg-[#FFB020]/10 p-4 space-y-2">
              <p className="text-xs font-semibold text-[#FFD59A]">
                Incomplete uploads ({pendingUploads.length})
              </p>
              <ul className="divide-y divide-[#FFB020]/20">
                {pendingUploads.map((item) => (
                  <li key={item.id} className="py-2 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <p className="font-medium text-[#F2F2F2] truncate">{item.name}</p>
                      <p className="text-[#FFD59A]/85">
                        {formatSize(item.receivedBytes)} / {formatSize(item.totalSize)} received
                        {item.stage === "failed"
                          ? ` · Failed${item.errorMessage ? `: ${item.errorMessage}` : ""}`
                          : " · paused / incomplete"}
                      </p>
                    </div>
                    {item.stage === "uploading" || item.stage === "failed" ? (
                      <button
                        type="button"
                        onClick={() => void handleDiscardPending(item)}
                        className="shrink-0 rounded-[10px] border border-[#FFB020]/40 bg-[#0B0B0B]/40 px-3 py-1.5 text-xs font-medium text-[#FFD59A] hover:bg-[#0B0B0B]/70 cursor-pointer"
                      >
                        Discard
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {uploadRateLimit ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 rounded-[14px] border border-[#FFB020]/40 bg-[#FFB020]/10 px-4 py-3 text-sm text-[#FFD59A]"
            >
              <span>{uploadRateLimit}</span>
              <button
                type="button"
                onClick={() => setUploadRateLimit(null)}
                aria-label="Dismiss upload wait advice"
                className="shrink-0 text-[#FFD59A]/70 hover:text-[#FFD59A] cursor-pointer leading-none text-base"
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

          {/* Pinned folder cards (only folders explicitly pinned appear here; sidebar holds all folders) */}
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
                  const folderFiles = files.filter((it) => it.folderId === folder.id);
                  const folderBytes = folderFiles.reduce((sum, it) => sum + (it.size || 0), 0);
                  const latestTs = folderFiles.reduce(
                    (max, it) => (it.createdAt > max ? it.createdAt : max),
                    folder.createdAt,
                  );
                  return (
                    <div
                      key={folder.id}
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
                      onDrop={(e) => void handleFolderDrop(e, folder.id, folder.name)}
                      className={`group relative rounded-[16px] border px-4 py-3.5 flex items-center gap-4 text-left transition-colors cursor-pointer ${
                        isDropTarget
                          ? "border-[#0A66F5] bg-[#0A66F5]/18 ring-2 ring-[#0A66F5]"
                          : "border-[#222222] bg-[#0F0F0F] hover:bg-[#161616] hover:border-[#303030]"
                      }`}
                    >
                      <FolderCardArt
                        name={folder.name}
                        encrypted={folder.encrypted}
                        className="h-[62px] w-[82px] shrink-0"
                      />
                      <div className="min-w-0 flex-1 pr-10 space-y-0.5">
                        <p className="font-semibold text-[15px] text-[#F2F2F2] truncate">
                          {folder.name}
                        </p>
                        <p className="text-xs text-[#9A9A9A] tabular-nums">
                          {isDropTarget
                            ? "Drop to move here"
                            : `${folder.fileCount} ${folder.fileCount === 1 ? "file" : "files"}`}
                        </p>
                        <p className="text-[11px] text-[#6E6E6E] tabular-nums truncate">
                          {formatSize(folderBytes)} · {formatRelativeTime(latestTs)}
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
          !(activeFolder.encrypted && activeFolder.encVerify && !unlockedFolderKeys[activeFolder.id]) &&
          !searchQuery.trim() ? (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="font-display font-semibold text-lg text-[var(--color-ink)]">
                  Subfolders
                </h2>
                <button
                  type="button"
                  onClick={() => void handleCreateFolder()}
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
                      draggable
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
                      onDrop={(e) =>
                        void handleFolderDrop(e, folder.id, folderPathOf(folder.id))
                      }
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
                          <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5" aria-hidden="true">
                            <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                          </svg>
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
                            : `${folder.fileCount} ${folder.fileCount === 1 ? "file" : "files"} · ${folder.subfolderCount ?? 0} ${(folder.subfolderCount ?? 0) === 1 ? "subfolder" : "subfolders"}`}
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

          {/* Trashed folders (whole-tree restore) */}
          {isTrashView && trashedFolders.length > 0 ? (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 px-1">
                <h2 className="text-xs font-medium text-[var(--color-muted)]">
                  Trashed folders ({trashedFolders.length})
                </h2>
              </div>
              <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">
                {trashedFolders.map((tf) => (
                  <div
                    key={tf.id}
                    className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-4 py-3 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-[var(--color-ink)] truncate">
                        {tf.name}
                      </p>
                      <p className="text-xs text-[var(--color-muted)] tabular-nums">
                        {tf.fileCount} {tf.fileCount === 1 ? "file" : "files"}
                        {tf.subfolderCount > 0
                          ? ` · ${tf.subfolderCount} ${tf.subfolderCount === 1 ? "subfolder" : "subfolders"}`
                          : ""}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        setError(null);
                        try {
                          const res = await restoreFolderTree(tf.id);
                          setNotice(
                            res.restoredToTopLevel
                              ? `Restored "${tf.name}" to top level (its parent folder was gone).`
                              : `Restored "${tf.name}" (${res.restoredFiles} files).`,
                          );
                          await refresh("trash");
                        } catch (err) {
                          setError(err instanceof Error ? err.message : "Could not restore folder.");
                        }
                      }}
                      className="shrink-0 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#24242A] transition-colors cursor-pointer"
                    >
                      Restore
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Files */}
          {activeFolder?.encrypted &&
          activeFolder.encVerify &&
          !unlockedFolderKeys[activeFolder.id] ? (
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
              Opening your files...
            </div>
          ) : visibleFiles.length === 0 && !(isTrashView && trashedFolders.length > 0) ? (
            <EmptyState
              title={
                searchQuery.trim()
                  ? "No files match your search"
                  : isTrashView
                    ? "Trash is empty"
                    : "No files here yet"
              }
              actionLabel={!isTrashView && !searchQuery.trim() ? "Upload file" : undefined}
              onAction={!isTrashView && !searchQuery.trim() ? () => fileInputRef.current?.click() : undefined}
            />
          ) : viewMode === "grid" ? (
            <section className="grid gap-3.5 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {visibleFiles.map((file) => {
                const masked = isFileMasked(file);
                const previewKind = !isTrashView && !masked && !file.clientEncrypted ? getPreviewKind(file) : null;
                const isSelected = selectedIds.includes(file.id);
                const badgeText = masked || file.clientEncrypted ? "ENC" : getExtBadge(file.name);
                return (
                  <div
                    key={file.id}
                    draggable={!masked}
                    onDragStart={(e) => {
                      if (!masked) startFileDrag(e, file);
                    }}
                    onDragEnd={endFileDrag}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setContextMenu({
                        x: e.clientX,
                        y: e.clientY,
                        items: buildFileMenuItems(file),
                      });
                    }}
                    className={`group rounded-[14px] border bg-[#101010] overflow-hidden flex flex-col transition-colors ${
                      masked ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"
                    } ${
                      draggedFileId === file.id ? "opacity-50 scale-[0.98]" : ""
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
                          aria-label={masked ? "Select encrypted file" : `Select ${file.name}`}
                          checked={isSelected}
                          onChange={() => toggleSelected(file.id)}
                          className="accent-[#0A66F5] h-3.5 w-3.5 cursor-pointer"
                        />
                      </label>

                      {masked ? (
                        <button
                          type="button"
                          onClick={() => file.folderId !== null && setSelectedFolder(file.folderId)}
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
                          onClick={() => setPreviewFile(file)}
                          aria-label={`Preview ${file.name}`}
                          className="block w-full h-full overflow-hidden cursor-pointer text-left"
                        >
                          {previewKind === "image" ? (
                            <ProgressiveImageThumb
                              cacheKey={`cloud:img:${file.id}:${file.size}`}
                              src={`/api/files/${file.id}/preview`}
                              alt={file.name}
                              variant="grid"
                            />
                          ) : previewKind === "video" ? (
                            <VideoPosterThumb
                              cacheKey={`cloud:vid:${file.id}:${file.size}`}
                              src={`/api/files/${file.id}/preview`}
                              name={file.name}
                              mimeType={file.mimeType}
                              variant="grid"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center bg-[#141414]">
                              <FileIcon name={file.name} mimeType={file.mimeType} size="lg" />
                            </div>
                          )}
                        </button>
                      ) : (
                        <div className="w-full h-full flex items-center justify-center bg-[#141414]">
                          {file.clientEncrypted ? (
                            <span className="inline-flex h-11 w-11 items-center justify-center rounded-[12px] border border-[#0A66F5]/30 bg-[#0A66F5]/12 text-[#6BA5FF]">
                              <svg viewBox="0 0 24 24" fill="currentColor" className="h-5 w-5" aria-hidden="true">
                                <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                              </svg>
                            </span>
                          ) : (
                            <FileIcon name={file.name} mimeType={file.mimeType} size="lg" />
                          )}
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
                          onClick={() => file.folderId !== null && setSelectedFolder(file.folderId)}
                          className="font-medium text-[13px] text-[#9CC2FF] hover:text-[#F2F2F2] truncate block max-w-full text-left cursor-pointer"
                        >
                          Encrypted file
                        </button>
                      ) : previewKind ? (
                        <button
                          type="button"
                          onClick={() => setPreviewFile(file)}
                          className="font-medium text-[13px] text-[#F2F2F2] hover:text-[#9CC2FF] truncate block max-w-full text-left cursor-pointer"
                          title={file.name}
                        >
                          {file.name}
                        </button>
                      ) : (
                        <p className="font-medium text-[13px] text-[#F2F2F2] truncate" title={file.name}>
                          {file.name}
                        </p>
                      )}
                      <div className="flex items-center justify-between gap-1.5">
                        <p className="text-[11px] text-[#7E7E7E] tabular-nums truncate">
                          {masked
                            ? "Locked"
                            : `${formatSize(file.size)} · ${fileGridDate(file, sortMode)}`}
                        </p>
                        <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                          <DriveMenu
                            compact
                            items={buildFileMenuItems(file)}
                            label={
                              masked
                                ? "More actions for encrypted file"
                                : `More actions for ${file.name}`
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
            <section className="rounded-[20px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] overflow-visible">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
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
                      <th className="px-3 py-3 whitespace-nowrap hidden md:table-cell">
                        {isTrashView ? "Trashed" : "Dates"}
                      </th>
                      <th className="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--color-border-subtle)] text-sm">
                    {visibleFiles.map((file) => {
                      const masked = isFileMasked(file);
                      const previewKind = !isTrashView && !masked && !file.clientEncrypted ? getPreviewKind(file) : null;
                      const isSelected = selectedIds.includes(file.id);
                      return (
                        <tr
                          key={file.id}
                          draggable={!masked}
                          onDragStart={(e) => {
                            if (!masked) startFileDrag(e, file);
                          }}
                          onDragEnd={endFileDrag}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setContextMenu({
                              x: e.clientX,
                              y: e.clientY,
                              items: buildFileMenuItems(file),
                            });
                          }}
                          onClick={(e) => {
                            const target = e.target as HTMLElement | null;
                            if (target?.closest("button, a, input, [role='menu']")) return;
                            if (masked) {
                              if (file.folderId !== null) setSelectedFolder(file.folderId);
                              return;
                            }
                            if (!previewKind) return;
                            setPreviewFile(file);
                          }}
                          className={`transition-colors ${
                            masked || previewKind
                              ? "cursor-pointer"
                              : "cursor-grab active:cursor-grabbing"
                          } ${
                            draggedFileId === file.id ? "opacity-45" : ""
                          } ${
                            isSelected ? "bg-[#0A66F5]/12" : "hover:bg-[#1E1E1E]"
                          }`}
                        >
                          <td className="pl-4 pr-1 py-3 w-9">
                            <input
                              type="checkbox"
                              aria-label={masked ? "Select encrypted file" : `Select ${file.name}`}
                              className="accent-[#0A66F5]"
                              checked={isSelected}
                              onChange={() => toggleSelected(file.id)}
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
                              ) : previewKind === "image" ? (
                                <ProgressiveImageThumb
                                  cacheKey={`cloud:img:${file.id}:${file.size}`}
                                  src={`/api/files/${file.id}/preview`}
                                  alt={file.name}
                                  variant="list"
                                />
                              ) : previewKind === "video" ? (
                                <VideoPosterThumb
                                  cacheKey={`cloud:vid:${file.id}:${file.size}`}
                                  src={`/api/files/${file.id}/preview`}
                                  name={file.name}
                                  mimeType={file.mimeType}
                                  variant="list"
                                />
                              ) : (
                                <FileIcon name={file.name} mimeType={file.mimeType} size="sm" showExt />
                              )}
                              {masked ? (
                                <span className="font-medium text-[#9CC2FF] truncate">
                                  Encrypted file
                                </span>
                              ) : previewKind ? (
                                <button
                                  type="button"
                                  onClick={() => setPreviewFile(file)}
                                  className="font-medium text-[var(--color-ink)] hover:text-[#CFC6FF] truncate text-left cursor-pointer"
                                  title={file.name}
                                >
                                  {file.name}
                                </button>
                              ) : (
                                <span className="font-medium text-[var(--color-ink)] truncate" title={file.name}>
                                  {file.name}
                                </span>
                              )}
                              {!masked && file.clientEncrypted ? (
                                <span className="shrink-0 rounded-full border border-[#0A66F5]/40 bg-[#0A66F5]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#9CC2FF]">
                                  Locked
                                </span>
                              ) : null}
                              {file.expiresAt ? (
                                <span
                                  className="shrink-0 rounded-full border border-[#FFB020]/35 bg-[#FFB020]/10 px-2 py-0.5 text-[10px] font-medium text-[#FFD59A]"
                                  title={`Auto-deletes ${formatDate(file.expiresAt)}`}
                                >
                                  Expires {new Date(file.expiresAt).toLocaleDateString()}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-3 py-3 text-[var(--color-muted)] whitespace-nowrap tabular-nums text-xs">
                            {formatSize(file.size)}
                          </td>
                          <td className="px-3 py-3 text-[var(--color-muted)] whitespace-nowrap hidden md:table-cell text-xs">
                            {isTrashView ? formatDate(file.deletedAt ?? file.createdAt) : (
                              <>
                                <div>Uploaded: {formatDate(file.createdAt)}</div>
                                {!masked && captureDate(file) !== null ? <div title={new Date(captureDate(file)!).toISOString()}>Capture (Takeout): {formatDate(captureDate(file)!)}</div> : null}
                                {!masked && sourceModifiedDate(file) !== null ? <div title={new Date(sourceModifiedDate(file)!).toISOString()}>Source modified (reported): {formatDate(sourceModifiedDate(file)!)}</div> : null}
                              </>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {!isTrashView ? (
                                !masked ? (
                                  <button
                                    type="button"
                                    disabled={download !== null}
                                    onClick={() => void handleDownloadFile(file)}
                                    className="hidden sm:inline-flex rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] disabled:opacity-50 cursor-pointer"
                                  >
                                    Download
                                  </button>
                                ) : null
                              ) : (
                                <button
                                  type="button"
                                  disabled={busyId === file.id}
                                  onClick={() => void handleRestoreFile(file)}
                                  className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] cursor-pointer"
                                >
                                  Restore
                                </button>
                              )}
                              <DriveMenu items={buildFileMenuItems(file)} label={masked ? "More actions for encrypted file" : `More actions for ${file.name}`} />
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

          {/* Recent activity */}
          <section className="rounded-[20px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] overflow-hidden">
            <div className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-xs font-medium text-[var(--color-muted)]">
              <button
                type="button"
                onClick={() => setShowActivity((prev) => !prev)}
                className="flex-1 text-left hover:text-[var(--color-ink)] cursor-pointer"
              >
                Recent activity ({activity.length})
              </button>
              <div className="flex items-center gap-3 shrink-0">
                {activity.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setModal({
                        mode: "confirm",
                        title: "Clear recent activity?",
                        description: "This removes your activity history list. Your files are not affected.",
                        confirmLabel: "Clear",
                        danger: true,
                        onSubmit: async () => {
                          setError(null);
                          setNotice(null);
                          try {
                            await clearActivity();
                            setActivity([]);
                            setNotice("Cleared recent activity.");
                          } catch (err) {
                            setError(err instanceof Error ? err.message : "Could not clear activity.");
                          }
                        },
                      });
                    }}
                    className="text-[var(--color-muted)] hover:text-[var(--color-ink)] transition-colors cursor-pointer"
                  >
                    Clear
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setShowActivity((prev) => !prev)}
                  className="hover:text-[var(--color-ink)] cursor-pointer"
                >
                  {showActivity ? "Hide" : "Show"}
                </button>
              </div>
            </div>
            {showActivity ? (
              activity.length === 0 ? (
                <div className="px-5 pb-4 text-xs text-[var(--color-muted)]">No activity recorded yet.</div>
              ) : (
                <ul className="border-t border-[var(--color-border-subtle)] divide-y divide-[var(--color-border-subtle)] text-xs">
                  {activity.map((item) => (
                    <li key={item.id} className="px-5 py-2.5 flex items-center justify-between gap-3">
                      <span className="text-[var(--color-muted)] truncate">
                        <span className="capitalize font-medium text-[var(--color-ink)]">{item.action}</span>{" "}
                        {item.targetName}
                      </span>
                      <span className="text-[var(--color-muted)]/70 whitespace-nowrap">
                        {formatDate(item.createdAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )
            ) : null}
          </section>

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

      {/* Floating bottom drop zone(s) while dragging files */}
      {isTrashView && draggedFileId !== null ? (
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 flex flex-wrap items-center justify-center gap-3 sl-slide-in">
          <div
            onDragOver={(e) => handleFolderDragOver(e, "__restore__")}
            onDragLeave={() => setDropTargetKey((prev) => (prev === "__restore__" ? null : prev))}
            onDrop={(e) => void handleRestoreDrop(e)}
            className={`rounded-full border-2 border-dashed px-6 py-3 text-sm font-medium flex items-center gap-2.5 shadow-2xl backdrop-blur-md transition-all ${
              dropTargetKey === "__restore__"
                ? "border-emerald-400 bg-emerald-500/25 text-emerald-100 scale-105 shadow-[0_0_28px_rgba(16,185,129,0.4)]"
                : "border-emerald-500/55 bg-[#161616]/95 text-emerald-300"
            }`}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden="true">
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>
              Drop to restore{" "}
              {selectedIds.includes(draggedFileId) && selectedIds.length > 1
                ? `${selectedIds.length} files`
                : "file"}
            </span>
          </div>
          <div
            onDragOver={(e) => handleFolderDragOver(e, "__permdelete__")}
            onDragLeave={() => setDropTargetKey((prev) => (prev === "__permdelete__" ? null : prev))}
            onDrop={(e) => handlePermDeleteDrop(e)}
            className={`rounded-full border-2 border-dashed px-6 py-3 text-sm font-medium flex items-center gap-2.5 shadow-2xl backdrop-blur-md transition-all ${
              dropTargetKey === "__permdelete__"
                ? "border-[#FF5C5C] bg-[#FF5C5C]/25 text-[#FFD2D2] scale-105 shadow-[0_0_28px_rgba(255,92,92,0.4)]"
                : "border-[#FF5C5C]/55 bg-[#161616]/95 text-[#FF9B9B]"
            }`}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden="true">
              <path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14M10 11v6M14 11v6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>
              Drop to delete forever
            </span>
          </div>
        </div>
      ) : !isTrashView && draggedFileId !== null ? (
        <div
          onDragOver={(e) => handleFolderDragOver(e, "__trash__")}
          onDragLeave={() => setDropTargetKey((prev) => (prev === "__trash__" ? null : prev))}
          onDrop={(e) => void handleTrashDrop(e)}
          className={`fixed bottom-5 left-1/2 -translate-x-1/2 z-50 rounded-full border-2 border-dashed px-6 py-3 text-sm font-medium flex items-center gap-2.5 shadow-2xl backdrop-blur-md transition-all sl-slide-in ${
            dropTargetKey === "__trash__"
              ? "border-[#FF5C5C] bg-[#FF5C5C]/25 text-[#FFD2D2] scale-105 shadow-[0_0_28px_rgba(255,92,92,0.4)]"
              : "border-[#FF5C5C]/55 bg-[#161616]/95 text-[#FF9B9B]"
          }`}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden="true">
            <path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>
            Drop here to trash{" "}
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
          {!isTrashView ? (
            <>
              <button
                type="button"
                disabled={download !== null}
                onClick={() => void handleBulkDownload()}
                className="rounded-full border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-1 font-medium text-[#F2F2F2] hover:bg-[#242424] cursor-pointer disabled:opacity-50"
              >
                Download
              </button>
              <button
                type="button"
                disabled={shareBusy}
                onClick={() => void handleBulkShare()}
                className="rounded-full border border-[#0A66F5]/45 bg-[#0A66F5]/15 px-3 py-1 font-medium text-[#9CC2FF] hover:bg-[#0A66F5]/25 cursor-pointer disabled:opacity-50"
              >
                Share
              </button>
              <button
                type="button"
                onClick={() => {
                  const chosen = visibleFiles.filter((f) => selectedIds.includes(f.id));
                  setBatchTgModal({
                    title: `Send ${chosen.length} file${chosen.length === 1 ? "" : "s"} to My Telegram`,
                    files: chosen,
                  });
                }}
                className="rounded-full border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-1 font-medium text-[#F2F2F2] hover:bg-[#242424] cursor-pointer"
              >
                To Telegram
              </button>
              <select
                aria-label="Move selected files to folder"
                defaultValue=""
                disabled={busyId !== null}
                onChange={(e) => {
                  if (!e.target.value) return;
                  const v = e.target.value;
                  e.target.value = "";
                  void handleBulkMove(v);
                }}
                className="rounded-full border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-1 text-xs text-[#F2F2F2]"
              >
                <option value="">Move to...</option>
                <option value="__root__">All files</option>
                {visibleFolders.map((folder) => (
                  <option key={folder.id} value={String(folder.id)}>
                    {folder.name}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <button
            type="button"
            disabled={busyId !== null}
            onClick={() => void handleBulkAction()}
            className={`rounded-full px-3 py-1 font-medium cursor-pointer disabled:opacity-50 ${
              isTrashView
                ? "bg-[#F2F2F2] text-[#0B0B0B]"
                : "bg-[#FF5C5C]/20 text-[#FF8A8A] border border-[#FF5C5C]/30"
            }`}
          >
            {isTrashView ? "Restore" : "Trash"}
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
      {upload || uploadQueue || download || crossTransfer ? (
        <div className="fixed bottom-4 right-4 z-40 w-[min(360px,calc(100vw-2rem))] space-y-2.5">
          {uploadQueue && !upload ? (
            <section className="rounded-[18px] border border-[var(--color-border-subtle)] bg-[#161616] p-4 shadow-2xl flex items-center justify-between gap-2">
              <p className="text-xs" role="status">Upload {uploadQueue.index}/{uploadQueue.total}…</p>
              <button type="button" disabled={queueStopping} onClick={stopUploadQueue} className="text-xs underline cursor-pointer disabled:opacity-50">{queueStopping ? "Stopping…" : "Stop after current"}</button>
            </section>
          ) : null}
          {upload ? (
            <section className="rounded-[18px] border border-[var(--color-border-subtle)] bg-[#161616] p-4 shadow-2xl space-y-2.5 sl-slide-in">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <FileIcon name={upload.file.name} mimeType={upload.file.type} size="sm" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <p className="text-xs font-medium text-[#F2F2F2] truncate">{upload.file.name}</p>
                      {uploadQueue && uploadQueue.total > 1 ? (
                        <span className="shrink-0 rounded-full bg-[#242424] px-2 py-0.5 text-[10px] font-medium text-[#CFC6FF] tabular-nums">
                          {uploadQueue.index}/{uploadQueue.total}
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[11px] text-[#9A9A9A] truncate">
                      {formatUploadStageLabel({
                        stage: upload.stage,
                        serverUploadPct,
                        tgUploadPct,
                        uploadedBytes: upload.uploadedBytes,
                        speedEtaSuffix: formatSpeedEta(upload.uploadedBytes, upload.totalBytes, upload.startedAt),
                        cooldownUntilMs: upload.cooldownUntilMs,
                      })}
                    </p>
                  </div>
                </div>
                {uploadQueue || upload.stage === "uploading" ? (
                  <button
                    type="button"
                    disabled={Boolean(uploadQueue && queueStopping)}
                    onClick={uploadQueue ? stopUploadQueue : () => void handleCancelUpload()}
                    className="rounded-lg border border-[var(--color-border-subtle)] px-2.5 py-1 text-[11px] text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer disabled:opacity-50"
                  >
                    {uploadQueue ? queueStopping ? "Stopping…" : "Stop after current" : "Cancel"}
                  </button>
                ) : null}
              </div>
              <div className="h-1.5 w-full rounded-full bg-[#2A2A2A] overflow-hidden">
                {upload.stage === "uploading" && upload.uploadedBytes > 0 ? (
                  <div className="h-full bg-[#0A66F5] transition-all" style={{ width: `${serverUploadPct}%` }} />
                ) : upload.stage === "uploading_main" && upload.tgUploadedBytes > 0 ? (
                  <div className="h-full bg-emerald-400 transition-all" style={{ width: `${tgUploadPct}%` }} />
                ) : (
                  <div className="h-full w-1/3 bg-[#CFC6FF] animate-pulse" />
                )}
              </div>
              {uploadQueue && uploadQueue.upcoming.length > 0 ? (
                <div className="border-t border-[var(--color-border-subtle)] pt-2 space-y-1">
                  <p className="text-[10px] font-medium uppercase tracking-wider text-[var(--color-muted)]">
                    Up next ({uploadQueue.total - uploadQueue.index})
                  </p>
                  <div className="space-y-0.5 text-[11px] text-[#B8B8B8]">
                    {uploadQueue.upcoming.slice(0, 2).map((name, idx) => (
                      <p key={`${name}-${idx}`} className="truncate">
                        · {name}
                      </p>
                    ))}
                    {uploadQueue.total - uploadQueue.index > 2 ? (
                      <p className="text-[11px] text-[#CFC6FF]/85 font-medium">
                        … +{uploadQueue.total - uploadQueue.index - 2} more
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}

          {download ? (
            <section className="rounded-[18px] border border-[var(--color-border-subtle)] bg-[#161616] p-4 shadow-2xl space-y-2.5 sl-slide-in">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <FileIcon name={download.file.name} mimeType={download.file.mimeType} size="sm" />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-[#F2F2F2] truncate">{download.file.name}</p>
                    <p className="text-[11px] text-[#9A9A9A] inline-flex items-center gap-1">
                      {download.file.clientEncrypted ? (
                        <>
                          <span>Decrypting</span>
                          <LoadingDots label="Decrypting" className="text-[#0A66F5]" />
                          <span className="tabular-nums">{downloadPct}%</span>
                        </>
                      ) : (
                        <span>
                          Downloading {downloadPct}% · {formatSize(download.downloadedBytes)} / {formatSize(download.totalBytes)}
                        </span>
                      )}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => downloadAbortRef.current?.abort()}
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

      {showSettings ? (
        <SettingsSheet
          onClose={() => setShowSettings(false)}
          storageLabel={`${formatSize(totalUsed)} used`}
          storageDetail={`${fileCount} saved file(s)${trashCount > 0 ? ` · ${trashCount} in Trash` : ""}`}
          onSignOut={() => void onLogout()}
          signingOut={loggingOut}
          onChangePassword={changePassword}
          onDeleteAccount={
            user.role !== "owner"
              ? async (pw, confirmText) => {
                  await deleteOwnAccount(pw, confirmText);
                  await onLogout();
                }
              : undefined
          }
          cloudEncryptUpload={{
            enabled: encUploadEnabled,
            onToggle: (next) => {
              setEncUploadEnabled(next);
              try {
                if (next) localStorage.setItem("skylocker_cloud_e2ee_upload_enabled", "1");
                else localStorage.removeItem("skylocker_cloud_e2ee_upload_enabled");
              } catch {
                // ignore
              }
            },
          }}
          cloudEncryptedFolders={{
            enabled: encFoldersEnabled,
            onToggle: (next) => {
              setEncFoldersEnabled(next);
              try {
                if (next) localStorage.setItem("skylocker_cloud_enc_folders_enabled", "1");
                else localStorage.removeItem("skylocker_cloud_enc_folders_enabled");
              } catch {
                // ignore
              }
              if (!next) {
                setUnlockedFolderKeys({});
                if (activeFolder?.encrypted) setSelectedFolder("all");
              }
            },
            hidden: hideEncryptedFolders,
            onToggleHidden: (next) => {
              setHideEncryptedFolders(next);
              try {
                if (next) localStorage.setItem("skylocker_cloud_hide_enc_folders", "1");
                else localStorage.removeItem("skylocker_cloud_hide_enc_folders");
              } catch {
                // ignore
              }
              if (next) {
                setUnlockedFolderKeys({});
                if (activeFolder?.encrypted) setSelectedFolder("all");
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

      {duplicatePrompt ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Duplicate file name"
          onClick={() => setDuplicatePrompt(null)}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-[20px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-6 space-y-4 shadow-2xl"
          >
            <div className="space-y-1.5">
              <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                File already exists
              </h2>
              <p className="text-xs text-[var(--color-muted)] leading-relaxed">
                A file named <span className="text-[var(--color-ink)] font-medium">{duplicatePrompt.existingName}</span>{" "}
                is already in this folder. Replace moves the old copy to Trash only after the new upload finishes.
              </p>
            </div>
            <div className="grid grid-cols-3 gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  const f = duplicatePrompt.file;
                  setDuplicatePrompt(null);
                  void startUploadFile(f, true, false, "replace");
                }}
                className="rounded-[10px] bg-[#0A66F5] px-3 py-2 text-xs font-medium text-white hover:bg-[#2577F7] transition-colors cursor-pointer"
              >
                Replace
              </button>
              <button
                type="button"
                onClick={() => {
                  const f = duplicatePrompt.file;
                  setDuplicatePrompt(null);
                  void startUploadFile(f, true, false, "keep_both");
                }}
                className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs font-medium text-[var(--color-ink)] hover:bg-[#24242A] transition-colors cursor-pointer"
              >
                Keep both
              </button>
              <button
                type="button"
                onClick={() => {
                  setNotice(`Skipped "${duplicatePrompt.file.name}".`);
                  setDuplicatePrompt(null);
                }}
                className="rounded-[10px] border border-[var(--color-border-subtle)] px-3 py-2 text-xs font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] transition-colors cursor-pointer"
              >
                Skip
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {batchTgModal ? (
        <SendToTelegramModal
          title={batchTgModal.title}
          files={batchTgModal.files}
          telegramSignedIn={telegramSignedIn}
          onConnectTelegram={() => {
            setBatchTgModal(null);
            onSwitchToTelegram();
          }}
          onClose={() => setBatchTgModal(null)}
        />
      ) : null}

      {takeoutTarget ? (
        <TakeoutImportDialog
          userId={takeoutTarget.userId} folderId={takeoutTarget.folderId} folderLabel={takeoutTarget.label} maxFileSize={maxFileSize}
          onClose={() => { takeoutOpenRef.current = false; setTakeoutTarget(null); void refresh(selectedFolder); }}
        />
      ) : null}
      {modal ? <PromptModal state={modal} onClose={() => setModal(null)} /> : null}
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
          onCreate={(expiry) => void handleCreateShare(expiry)}
          onRevoke={(prefix) => void handleRevokeShare(prefix)}
          onCopy={(url) => {
            void navigator.clipboard.writeText(url);
            setNotice("Share link copied to clipboard.");
          }}
          onClose={() => setShareTarget(null)}
        />
      ) : null}
      {showCreateFolderModal ? (
        <CreateFolderModal
          existingNames={folders
            .filter(
              (f) =>
                (f.parentId ?? null) ===
                (typeof selectedFolder === "number" ? selectedFolder : null),
            )
            .map((f) => f.name)}
          onClose={() => setShowCreateFolderModal(false)}
          onCreate={async ({ name, encrypted, encVerify, passphrase }) => {
            setError(null);
            setNotice(null);
            const parentId = typeof selectedFolder === "number" ? selectedFolder : null;
            const created = await createFolder(name, {
              ...(parentId !== null ? { parentId } : {}),
              ...(encrypted ? { encrypted: true, encVerify } : {}),
            });
            if (encrypted && passphrase) {
              setUnlockedFolderKeys((prev) => ({ ...prev, [created.id]: passphrase }));
              setNotice(`Encrypted folder "${created.name}" created and unlocked.`);
            } else {
              setNotice(
                parentId !== null
                  ? `Folder "${created.name}" created inside the current folder.`
                  : `Folder "${created.name}" created.`,
              );
            }
            setSelectedFolder(created.id);
          }}
        />
      ) : null}
      {encUploadFile ? (
        <div
          className="fixed inset-0 z-50 bg-[#0B0B0B]/80 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Dual-encrypted upload"
          onClick={() => !encBusy && setEncUploadFile(null)}
        >
          <form
            onSubmit={(e) => void handleEncryptedUploadSubmit(e)}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-[24px] border border-[var(--color-border-subtle)] bg-[#161616] p-6 space-y-4 shadow-2xl sl-slide-in"
          >
            <div className="space-y-1">
              <h2 className="font-display font-semibold text-xl text-[#F2F2F2]">
                Encrypt &amp; upload
              </h2>
              <p className="text-xs text-[#9A9A9A] leading-relaxed">
                Encrypted in your browser before uploading. Saved inside{" "}
                <span className="text-[#F2F2F2] font-medium">Encrypted files</span>.
              </p>
            </div>

            <div className="rounded-[12px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
              <span className="text-[#F2F2F2] font-medium truncate">{encUploadFile.name}</span>
              <span className="text-[#9A9A9A] tabular-nums shrink-0">{formatSize(encUploadFile.size)}</span>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="enc-passphrase" className="block text-xs font-medium text-[#D4D4D4]">
                File passphrase (min 4 characters)
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="enc-passphrase"
                  type={encShowPass ? "text" : "password"}
                  value={encPassphrase}
                  onChange={(e) => {
                    setEncPassphrase(e.target.value);
                    setEncError(null);
                  }}
                  placeholder="Enter a unique passphrase"
                  autoFocus
                  minLength={4}
                  required
                  className="flex-1 min-w-0 rounded-[12px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3.5 py-2.5 text-sm text-[#F2F2F2] placeholder:text-[#666] focus:border-[#0A66F5] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setEncShowPass((v) => !v)}
                  className="shrink-0 rounded-[12px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-2.5 text-xs font-medium text-[#D4D4D4] hover:bg-[#222222] cursor-pointer"
                >
                  {encShowPass ? "Hide" : "Show"}
                </button>
              </div>
              <p className="text-[11px] text-[#9CC2FF]/85">
                Share this passphrase separately with anyone you send the link to.
              </p>
            </div>

            {encError ? (
              <div role="alert" className="rounded-[12px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-3.5 py-2 text-xs text-[#FF9B9B]">
                {encError}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                disabled={encBusy}
                onClick={() => setEncUploadFile(null)}
                className="rounded-[12px] border border-[var(--color-border-subtle)] px-4 py-2 text-xs font-medium text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={encBusy || encPassphrase.length < 4}
                className="rounded-[12px] bg-[#0A66F5] px-4 py-2 text-xs font-semibold text-[#F2F2F2] hover:bg-[#0A66F5]/90 cursor-pointer disabled:opacity-50"
              >
                {encBusy ? "Encrypting…" : "Encrypt & upload"}
              </button>
            </div>
          </form>
        </div>
      ) : null}
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
      {showShortcuts ? <ShortcutsModal onClose={() => setShowShortcuts(false)} /> : null}

      {bulkShares ? (
        <div
          className="fixed inset-0 z-50 bg-[#0B0B0B]/80 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Created share links"
          onClick={() => setBulkShares(null)}
        >
          <div
            className="w-full max-w-lg rounded-[24px] border border-[var(--color-border-subtle)] bg-[#161616] p-6 space-y-4 shadow-2xl sl-slide-in"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-display font-semibold text-lg text-[#F2F2F2]">
                {bulkShares.length} share {bulkShares.length === 1 ? "link" : "links"} ready
              </h2>
              <button
                type="button"
                onClick={() => setBulkShares(null)}
                className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-2.5 py-1 text-xs text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer"
              >
                Close
              </button>
            </div>
            <p className="text-xs text-[#9A9A9A]">Valid for 24 hours. Copy them now — links are never stored in plain text.</p>
            <ul className="divide-y divide-[#2A2A2A] max-h-64 overflow-y-auto rounded-[14px] border border-[#2A2A2A] bg-[#0B0B0B]">
              {bulkShares.map((s, idx) => (
                <li key={idx} className="p-3 space-y-1">
                  <p className="text-xs font-medium text-[#F2F2F2] truncate">{s.name}</p>
                  <p className="font-mono text-[11px] text-[#9CC2FF] break-all select-all">{s.url}</p>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => {
                const text = bulkShares.map((s) => `${s.name}: ${s.url}`).join("\n");
                void navigator.clipboard.writeText(text);
                setNotice("Copied all share links to clipboard.");
              }}
              className="w-full rounded-[12px] bg-[#0A66F5] px-4 py-2.5 text-xs font-semibold text-white hover:bg-[#0854cc] cursor-pointer"
            >
              Copy all links
            </button>
          </div>
        </div>
      ) : null}

      {previewFile ? (() => {
        const previewable = visibleFiles.filter((f) => Boolean(getPreviewKind(f)));
        const idx = previewable.findIndex((f) => f.id === previewFile.id);
        const prevItem = idx > 0 ? previewable[idx - 1] : null;
        const nextItem = idx >= 0 && idx < previewable.length - 1 ? previewable[idx + 1] : null;
        return (
          <PreviewModal
            file={previewFile}
            onClose={() => setPreviewFile(null)}
            onDownload={(f) => {
              setPreviewFile(null);
              void handleDownloadFile(f);
            }}
            onPrev={prevItem ? () => setPreviewFile(prevItem) : undefined}
            onNext={nextItem ? () => setPreviewFile(nextItem) : undefined}
          />
        );
      })() : null}
    </div>
  );
}
