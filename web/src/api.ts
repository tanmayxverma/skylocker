import { CLOUD_ENABLED } from "./config.ts";
import { formatRetryAdvice, parseRetryAfter, type UploadRetryHint } from "./retryAfter.ts";
import {
  DEFAULT_UPLOAD_STALL_TIMEOUT_MS,
  UploadOutcomeUnknownError,
  createPollTracker,
  evaluateUploadPollProgress,
} from "./ui/uploadStage.ts";

export { UploadOutcomeUnknownError };

export class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryHint?: UploadRetryHint,
  ) {
    super(message);
    this.name = "ApiHttpError";
  }
}

function responseError(response: Response, data: { retryAfterSeconds?: unknown }, message: string): ApiHttpError {
  const hint = response.status === 429
    ? parseRetryAfter(response.headers.get("Retry-After"), data.retryAfterSeconds)
    : undefined;
  return new ApiHttpError(
    response.status,
    hint ? `${message} ${formatRetryAdvice(hint)}` : message,
    hint,
  );
}

export interface UserProfile {
  id: number;
  email: string;
  role: "owner" | "user";
  quotaBytes: number;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  if (!CLOUD_ENABLED) {
    throw new Error("SkyLocker Cloud is currently under development.");
  }
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    retryAfterSeconds?: unknown;
  } & T;

  if (!response.ok) {
    if (data.error) {
      throw responseError(response, data, data.error);
    }
    if (response.status === 404 || response.status === 502 || response.status === 504) {
      throw responseError(
        response,
        data,
        typeof window !== "undefined" &&
          (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")
          ? "Cannot reach the local SkyLocker server on port 3000."
          : "Could not reach the SkyLocker server. Please try again in a moment.",
      );
    }
    throw responseError(
      response,
      data,
      response.status === 429
        ? "Request limit reached. Please wait before trying again."
        : "Something went wrong. Please try again.",
    );
  }

  return data;
}

export async function fetchCurrentUser(): Promise<UserProfile | null> {
  if (!CLOUD_ENABLED) {
    return null;
  }
  const response = await fetch("/api/auth/me", {
    credentials: "same-origin",
  });
  if (response.status === 401) {
    return null;
  }
  if (!response.ok) {
    throw new Error("Could not check login status.");
  }
  const data = (await response.json()) as { user: UserProfile };
  return data.user;
}

export type AuthResult =
  | { user: UserProfile; requiresOtp?: false }
  | { requiresOtp: true; email: string };

export async function signUpWithInvite(input: {
  email: string;
  password: string;
  inviteCode?: string;
  acceptedTerms: boolean;
}): Promise<AuthResult> {
  const data = await requestJson<{ user?: UserProfile; requiresOtp?: boolean; email?: string }>(
    "/api/auth/signup",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  if (data.requiresOtp && data.email) {
    return { requiresOtp: true, email: data.email };
  }
  return { user: data.user as UserProfile };
}

export async function logIn(input: {
  email: string;
  password: string;
}): Promise<AuthResult> {
  const data = await requestJson<{ user?: UserProfile; requiresOtp?: boolean; email?: string }>(
    "/api/auth/login",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  if (data.requiresOtp && data.email) {
    return { requiresOtp: true, email: data.email };
  }
  return { user: data.user as UserProfile };
}

export async function verifyEmailOtp(email: string, code: string): Promise<UserProfile> {
  const data = await requestJson<{ user: UserProfile }>("/api/auth/verify-otp", {
    method: "POST",
    body: JSON.stringify({ email, code }),
  });
  return data.user;
}

export async function resendEmailOtp(email: string): Promise<void> {
  await requestJson<{ ok: boolean }>("/api/auth/resend-otp", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

export interface ApiKeyInfo {
  id: number;
  name: string;
  keyPrefix: string;
  scope: "read" | "read_write";
  revoked: boolean;
  lastUsedAt: number | null;
  createdAt: number;
}

export async function fetchApiKeys(): Promise<ApiKeyInfo[]> {
  const data = await requestJson<{ keys: ApiKeyInfo[] }>("/api/keys", {
    method: "GET",
  });
  return data.keys;
}

export async function createApiKey(
  name: string,
  scope: "read" | "read_write",
): Promise<{ key: string; info: ApiKeyInfo }> {
  return requestJson<{ key: string; info: ApiKeyInfo }>("/api/keys", {
    method: "POST",
    body: JSON.stringify({ name, scope }),
  });
}

export async function revokeApiKey(id: number): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/keys/${id}`, {
    method: "DELETE",
  });
}

export async function changePassword(
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  await requestJson<{ ok: boolean }>("/api/auth/change-password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export async function fetchGoogleNonce(): Promise<string> {
  const data = await requestJson<{ nonce: string }>("/api/auth/google/nonce", {
    method: "GET",
  });
  return data.nonce;
}

export async function loginWithGoogle(idToken: string): Promise<AuthResult> {
  return requestJson<AuthResult>("/api/auth/google", {
    method: "POST",
    body: JSON.stringify({ idToken }),
  });
}

export async function deleteOwnAccount(
  password: string,
  confirmText: string,
): Promise<{ deletedFiles: number; failedFiles: number }> {
  return requestJson<{ ok: boolean; deletedFiles: number; failedFiles: number }>(
    "/api/auth/account",
    {
      method: "DELETE",
      body: JSON.stringify({ password, confirmText }),
    },
  );
}

export interface UserWarning {
  id: number;
  message: string;
  createdAt: number;
}

export async function fetchWarnings(): Promise<UserWarning[]> {
  const data = await requestJson<{ warnings: UserWarning[] }>("/api/warnings", {
    method: "GET",
  });
  return data.warnings;
}

export async function dismissWarning(id: number): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/warnings/${id}/dismiss`, {
    method: "POST",
  });
}

export async function logOut(): Promise<void> {
  await requestJson<{ ok: boolean }>("/api/auth/logout", {
    method: "POST",
  });
}

/** Optional user-reported source dates; never substitute these for upload time. */
export interface FileSourceMetadata {
  sourceModifiedAt?: number | null;
  capturedAt?: number | null;
  captureSource?: "google_takeout" | null;
}

export interface FileItem {
  id: number;
  folderId: number | null;
  name: string;
  size: number;
  sha256: string | null;
  mimeType?: string | null;
  status: string;
  createdAt: number;
  deletedAt?: number | null;
  expiresAt?: number | null;
  clientEncrypted?: boolean;
  sourceModifiedAt?: number | null;
  capturedAt?: number | null;
  captureSource?: "google_takeout" | null;
}

export interface ActivityItem {
  id: number;
  action: string;
  targetName: string;
  createdAt: number;
}

export async function fetchActivity(): Promise<ActivityItem[]> {
  const data = await requestJson<{ activity: ActivityItem[] }>("/api/activity", {
    method: "GET",
  });
  return data.activity;
}

export async function clearActivity(): Promise<void> {
  await requestJson<{ ok: boolean }>("/api/activity", {
    method: "DELETE",
  });
}

export interface FilesResponse {
  files: FileItem[];
  savedBytes: number;
  trashBytes: number;
  pendingBytes: number;
  usedBytes: number;
  quotaBytes: number;
  remainingBytes: number;
  fileCount: number;
  trashCount: number;
  maxFileSize: number;
}

export interface FolderItem {
  id: number;
  name: string;
  parentId: number | null;
  createdAt: number;
  fileCount: number;
  subfolderCount: number;
  pinned?: boolean;
  encrypted?: boolean;
  encVerify?: string | null;
}

export interface TrashedFolderItem {
  id: number;
  name: string;
  parentId: number | null;
  deletedAt: number;
  subfolderCount: number;
  fileCount: number;
}

export async function fetchTrashedFolders(): Promise<TrashedFolderItem[]> {
  const data = await requestJson<{ folders: TrashedFolderItem[] }>("/api/folders/trash", {
    method: "GET",
  });
  return data.folders;
}

export async function trashFolderTree(folderId: number): Promise<{
  trashedFolders: number;
  trashedFiles: number;
}> {
  return requestJson(`/api/folders/${folderId}/trash`, {
    method: "POST",
  });
}

export async function restoreFolderTree(folderId: number): Promise<{
  restoredToTopLevel: boolean;
  restoredFolders: number;
  restoredFiles: number;
  name: string;
}> {
  return requestJson(`/api/folders/${folderId}/restore`, {
    method: "POST",
  });
}

export async function fetchFolders(): Promise<FolderItem[]> {
  const data = await requestJson<{ folders: FolderItem[] }>("/api/folders", {
    method: "GET",
  });
  return data.folders;
}

export async function createFolder(
  name: string,
  options?: { encrypted?: boolean; encVerify?: string; parentId?: number | null },
): Promise<FolderItem> {
  const data = await requestJson<{ folder: FolderItem }>("/api/folders", {
    method: "POST",
    body: JSON.stringify({
      name,
      ...(options?.parentId ? { parentId: options.parentId } : {}),
      ...(options?.encrypted ? { encrypted: true, encVerify: options.encVerify } : {}),
    }),
  });
  return data.folder;
}

export async function moveFolder(id: number, parentId: number | null): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/folders/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ parentId }),
  });
}

export async function renameFolder(id: number, name: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/folders/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export async function setFolderPinned(id: number, pinned: boolean): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/folders/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ pinned }),
  });
}

export async function deleteFolder(id: number, deleteFiles = false): Promise<{ trashedCount?: number }> {
  const qs = deleteFiles ? "?deleteFiles=1" : "";
  return requestJson<{ ok: boolean; trashedCount?: number }>(`/api/folders/${id}${qs}`, {
    method: "DELETE",
  });
}

export async function fetchFiles(
  folderFilter?: "all" | "root" | "trash" | number,
): Promise<FilesResponse> {
  const query =
    folderFilter === "trash"
      ? "?folderId=trash"
      : folderFilter === "root"
        ? "?folderId=root"
        : typeof folderFilter === "number"
          ? `?folderId=${folderFilter}`
          : "";
  return requestJson<FilesResponse>(`/api/files${query}`, {
    method: "GET",
  });
}

export async function renameFile(fileId: number, name: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/files/${fileId}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export async function trashFile(fileId: number): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/files/${fileId}/trash`, {
    method: "POST",
  });
}

export async function restoreFile(fileId: number): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/files/${fileId}/restore`, {
    method: "POST",
  });
}

export async function moveFile(fileId: number, folderId: number | null): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/files/${fileId}`, {
    method: "PATCH",
    body: JSON.stringify({ folderId }),
  });
}

export async function deleteFile(fileId: number): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/files/${fileId}`, {
    method: "DELETE",
  });
}

export type UploadStage =
  | "uploading"
  | "flushing_part"
  | "queued"
  | "hashing"
  | "waiting_bot"
  | "encrypting"
  | "uploading_main"
  | "copying_backup"
  | "saved"
  | "failed";

interface UploadStatusResponse {
  uploadId: string;
  fileId: number;
  chunkSize: number;
  receivedBytes: number;
  stage: UploadStage;
  tgUploadedBytes: number;
  errorMessage: string | null;
  cooldownUntilMs?: number | null;
  stageUpdatedAt?: number | null;
  queued?: boolean;
}

const RESUME_KEY_PREFIX = "skylocker_upload_";
// Match the backend PART_PLAIN_SIZE (server/src/files.ts). Upload requests
// may not cross a rolling slice boundary, even when chunkSize is larger
// than the bytes still available in that slice.
const UPLOAD_PART_PLAIN_SIZE = 1900 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fileResumeKey(file: File): string {
  return `${RESUME_KEY_PREFIX}${file.name}:${file.size}:${file.lastModified}`;
}

export async function checkDuplicateSha256(
  sha256: string,
): Promise<{ id: number; name: string; size: number; createdAt: number } | null> {
  const data = await requestJson<{
    duplicate: { id: number; name: string; size: number; createdAt: number } | null;
  }>("/api/uploads/check-duplicate", {
    method: "POST",
    body: JSON.stringify({ sha256 }),
  });
  return data.duplicate;
}

export async function uploadFileResumable(
  file: File,
  options: {
    folderId?: number | null;
    expiresHours?: number | null;
    clientEncrypted?: boolean;
    conflictMode?: "keep_both" | "replace" | "ask";
    signal: AbortSignal;
    stallTimeoutMs?: number;
    onProgress: (info: {
      stage: UploadStage;
      uploadedBytes: number;
      tgUploadedBytes: number;
      totalBytes: number;
      uploadId: string;
      cooldownUntilMs?: number | null;
      stageUpdatedAt?: number | null;
      queued?: boolean;
    }) => void;
  },
): Promise<void> {
  const resumeKey = fileResumeKey(file);
  let uploadId = "";
  let chunkSize = 16 * 1024 * 1024;
  let offset = 0;
  let stage: UploadStage = "uploading";

  // Check if an earlier upload of this exact file can resume.
  const savedId = localStorage.getItem(resumeKey);
  if (savedId) {
    try {
      const status = await requestJson<UploadStatusResponse>(
        `/api/uploads/${encodeURIComponent(savedId)}`,
        { method: "GET", signal: options.signal },
      );
      if (status.stage === "saved") {
        localStorage.removeItem(resumeKey);
        return;
      }
      if (status.stage !== "failed") {
        uploadId = status.uploadId;
        chunkSize = status.chunkSize;
        offset = status.receivedBytes;
        stage = status.stage;
      } else {
        localStorage.removeItem(resumeKey);
      }
    } catch (err) {
      // A temporary rate-limit response is not evidence that the earlier upload
      // is gone. Preserve its resume reference and do not start another upload.
      if (err instanceof ApiHttpError && err.status === 429) throw err;
      localStorage.removeItem(resumeKey);
    }
  }

  if (!uploadId) {
    const init = await requestJson<UploadStatusResponse>("/api/uploads/init", {
      method: "POST",
      signal: options.signal,
      body: JSON.stringify({
        name: file.name,
        size: file.size,
        folderId: options.folderId ?? null,
        expiresHours: options.expiresHours ?? null,
        clientEncrypted: Boolean(options.clientEncrypted),
        conflictMode: options.conflictMode ?? "keep_both",
      }),
    });
    uploadId = init.uploadId;
    chunkSize = init.chunkSize;
    offset = init.receivedBytes;
    stage = init.stage;
    localStorage.setItem(resumeKey, uploadId);
  }

  options.onProgress({
    stage,
    uploadedBytes: offset,
    tgUploadedBytes: 0,
    totalBytes: file.size,
    uploadId,
  });

  // Phase A: Stream server-sized chunks from browser to server.
  // If resuming during an active server buffer flush, wait for it to return to "uploading".
  if (stage === "flushing_part") {
    while (true) {
      if (options.signal.aborted) {
        throw new DOMException("Upload aborted", "AbortError");
      }
      await sleep(1000);
      const poll = await requestJson<UploadStatusResponse>(
        `/api/uploads/${encodeURIComponent(uploadId)}`,
        { method: "GET", signal: options.signal },
      );
      if (poll.stage === "failed") {
        localStorage.removeItem(resumeKey);
        throw new Error(poll.errorMessage || "Upload failed. Please try again.");
      }
      if (poll.stage === "uploading") {
        offset = poll.receivedBytes;
        stage = "uploading";
        break;
      }
    }
  }

  if (stage === "uploading") {
    while (offset < file.size) {
      const remainingInPart = UPLOAD_PART_PLAIN_SIZE - (offset % UPLOAD_PART_PLAIN_SIZE);
      const end = Math.min(offset + chunkSize, file.size, offset + remainingInPart);
      const slice = file.slice(offset, end);

      const response = await fetch(
        `/api/uploads/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`,
        {
          method: "PUT",
          credentials: "same-origin",
          signal: options.signal,
          headers: {
            "Content-Type": "application/octet-stream",
          },
          body: slice,
        },
      );

      const data = (await response.json().catch(() => ({}))) as {
        error?: string;
        retryAfterSeconds?: unknown;
        receivedBytes?: number;
        stage?: UploadStage;
      };

      if (!response.ok) {
        throw responseError(
          response,
          data,
          data.error || "Chunk upload failed. Select the file again to resume.",
        );
      }

      offset = typeof data.receivedBytes === "number" ? data.receivedBytes : end;
      options.onProgress({
        stage: "uploading",
        uploadedBytes: offset,
        tgUploadedBytes: 0,
        totalBytes: file.size,
        uploadId,
      });

      // Invisible per-part server flush: wait quietly while the server pushes a full
      // 1.9 GB buffer slice to Telegram and frees disk, then continue the same upload seamlessly.
      if (data.stage === "flushing_part") {
        stage = "flushing_part";
        while (true) {
          if (options.signal.aborted) {
            throw new DOMException("Upload aborted", "AbortError");
          }
          await sleep(1000);
          const poll = await requestJson<UploadStatusResponse>(
            `/api/uploads/${encodeURIComponent(uploadId)}`,
            { method: "GET", signal: options.signal },
          );
          if (poll.stage === "failed") {
            localStorage.removeItem(resumeKey);
            throw new Error(poll.errorMessage || "Upload failed. Please try again.");
          }
          if (poll.stage === "uploading") {
            offset = poll.receivedBytes;
            stage = "uploading";
            break;
          }
          options.onProgress({
            stage: "uploading",
            uploadedBytes: offset,
            tgUploadedBytes: poll.tgUploadedBytes,
            totalBytes: file.size,
            uploadId,
          });
        }
      }
    }

    // Kick off async Telegram upload (returns 202 immediately).
    const completeData = await requestJson<{
      uploadId?: string;
      stage?: UploadStage;
      file?: FileItem;
    }>(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: "POST",
      signal: options.signal,
    });
    if (completeData.file || completeData.stage === "saved") {
      localStorage.removeItem(resumeKey);
      return;
    }
    if (!completeData.stage) {
      localStorage.removeItem(resumeKey);
      throw new Error(
        "The backend server did not report an upload stage. Please restart the server and try again.",
      );
    }
    stage = completeData.stage;
  }

  // Phase B: Poll REAL progress from Telegram's progressCallback until saved or failed,
  // honoring active bot cooldown deadlines and stopping cleanly on prolonged stalls
  // without discarding the resume key or re-sending an uncertain upload.
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_UPLOAD_STALL_TIMEOUT_MS;
  let tracker = createPollTracker({
    stage,
    tgUploadedBytes: 0,
    cooldownUntilMs: null,
  });

  while (true) {
    if (options.signal.aborted) {
      throw new DOMException("Upload aborted", "AbortError");
    }

    const status = await requestJson<UploadStatusResponse>(
      `/api/uploads/${encodeURIComponent(uploadId)}`,
      { method: "GET", signal: options.signal },
    );

    if (!status.stage) {
      localStorage.removeItem(resumeKey);
      throw new Error(
        "Backend server is out of date. Please restart it (Ctrl+C, then npm.cmd start).",
      );
    }

    const tgBytes = Number(status.tgUploadedBytes) || 0;
    const cooldownUntilMs =
      typeof status.cooldownUntilMs === "number" && Number.isFinite(status.cooldownUntilMs)
        ? status.cooldownUntilMs
        : null;
    const stageUpdatedAt =
      typeof status.stageUpdatedAt === "number" && Number.isFinite(status.stageUpdatedAt)
        ? status.stageUpdatedAt
        : null;

    const queued = status.queued === true || status.stage === "queued";

    options.onProgress({
      stage: status.stage,
      uploadedBytes: file.size,
      tgUploadedBytes: tgBytes,
      totalBytes: file.size,
      uploadId,
      cooldownUntilMs,
      stageUpdatedAt,
      queued,
    });

    if (status.stage === "saved") {
      localStorage.removeItem(resumeKey);
      return;
    }
    if (status.stage === "failed") {
      localStorage.removeItem(resumeKey);
      throw new Error(status.errorMessage || "Upload to Telegram failed.");
    }

    const evaluation = evaluateUploadPollProgress(
      tracker,
      {
        stage: status.stage,
        tgUploadedBytes: tgBytes,
        cooldownUntilMs,
        stageUpdatedAt,
        queued,
      },
      Date.now(),
      stallTimeoutMs,
    );
    tracker = evaluation.nextState;
    if (evaluation.stalled) {
      // Preserve resumeKey so refreshing / resuming checks status instead of re-sending.
      throw new UploadOutcomeUnknownError(
        "Upload is taking longer than expected with no new progress. Its final status is unknown — do not re-upload or delete your original yet; refresh Drive to check if it finished saving.",
        uploadId,
        status.stage,
        cooldownUntilMs,
      );
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 500);
      options.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new DOMException("Upload aborted", "AbortError"));
        },
        { once: true },
      );
    });
  }
}

/**
 * Explicit date-bearing imports deliberately use a new, single-slice transfer.
 * The ordinary legacy resume cache is never read, written, or cleared here.
 */
export const MAX_TAKEOUT_IMPORT_FILE_BYTES = 1900 * 1024 * 1024;
export interface TakeoutUploadProgress {
  uploadId: string;
  fileId: number;
  stage: UploadStage;
  uploadedBytes: number;
  tgUploadedBytes: number;
}

interface SourceImportAck { sourceMetadata?: unknown; sourceImportUserId?: number; sourceFolderId?: number | null }
function acknowledgedSourceMetadata(actual: unknown, expected: FileSourceMetadata): boolean {
  if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
  const value = actual as Record<string, unknown>;
  return value.sourceModifiedAt === (expected.sourceModifiedAt ?? null) &&
    value.capturedAt === (expected.capturedAt ?? null) &&
    value.captureSource === (expected.captureSource ?? null);
}

export async function uploadTakeoutMedia(file: File, options: {
  userId: number;
  folderId: number | null;
  sourceMetadata: FileSourceMetadata;
  signal: AbortSignal;
  onProgress?: (info: TakeoutUploadProgress) => void;
}): Promise<{ uploadId: string; fileId: number }> {
  options.signal.throwIfAborted();
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_TAKEOUT_IMPORT_FILE_BYTES) {
    throw new Error("Source-date import supports nonempty media files up to 1,900 MiB.");
  }
  if (!Number.isSafeInteger(options.userId) || options.userId <= 0) throw new Error("Invalid import account.");
  // A separate path avoids both accidental reuse of a different legacy resume
  // record and destructive duplicate replacement. No date or media bytes are
  // sent to an E2EE upload path. The server also checks the target and account.
  const init = await requestJson<UploadStatusResponse & SourceImportAck>("/api/uploads/init", {
    method: "POST", signal: options.signal,
    body: JSON.stringify({
      name: file.name, size: file.size, folderId: options.folderId, conflictMode: "keep_both",
      clientEncrypted: false, sourceImportUserId: options.userId, sourceMetadata: options.sourceMetadata,
    }),
  });
  if (typeof init.uploadId !== "string" || !init.uploadId || !Number.isSafeInteger(init.fileId) || init.fileId <= 0 ||
      init.stage !== "uploading" || init.receivedBytes !== 0 || !Number.isSafeInteger(init.chunkSize) || init.chunkSize <= 0) {
    throw new Error("Server did not initialize a fresh source-date upload. No media bytes were sent; check pending uploads.");
  }
  const { uploadId, fileId } = init;
  const report = (stage: UploadStage, uploadedBytes: number, tgUploadedBytes: number) =>
    options.onProgress?.({ uploadId, fileId, stage, uploadedBytes, tgUploadedBytes });
  report("uploading", 0, 0);
  if (init.sourceImportUserId !== options.userId || init.sourceFolderId !== options.folderId ||
      !acknowledgedSourceMetadata(init.sourceMetadata, options.sourceMetadata)) {
    throw new Error("Server did not acknowledge the selected source dates. No media bytes were sent; check pending uploads.");
  }
  const route = `/api/uploads/${encodeURIComponent(uploadId)}`;
  let offset = 0;
  while (offset < file.size) {
    options.signal.throwIfAborted();
    const end = Math.min(offset + Math.min(init.chunkSize, 16 * 1024 * 1024), file.size);
    const chunk = await requestJson<{ receivedBytes: number; stage: UploadStage }>(`${route}/chunk?offset=${offset}`, {
      method: "PUT", signal: options.signal, headers: { "Content-Type": "application/octet-stream" },
      body: file.slice(offset, end),
    });
    if (chunk.receivedBytes !== end || chunk.stage !== "uploading") {
      throw new Error("Unexpected chunk acknowledgment. Import stopped; inspect pending uploads.");
    }
    offset = end;
    report("uploading", offset, 0);
  }
  options.signal.throwIfAborted();
  const complete = await requestJson<{ uploadId?: string; stage?: UploadStage }>(`${route}/complete`, {
    method: "POST", signal: options.signal,
  });
  const pendingStages: readonly UploadStage[] = [
    "queued",
    "hashing",
    "waiting_bot",
    "encrypting",
    "uploading_main",
    "copying_backup",
    "saved",
  ];
  if (complete.uploadId !== uploadId || !complete.stage || !pendingStages.includes(complete.stage)) {
    throw new Error("Unexpected completion acknowledgment. Inspect pending uploads before retrying.");
  }
  // A matching terminal status, not a generic HTTP success or an unrelated
  // saved row, is required before reporting this particular import saved.
  while (true) {
    options.signal.throwIfAborted();
    const status = await requestJson<UploadStatusResponse & SourceImportAck & { totalSize?: number }>(route, {
      method: "GET", signal: options.signal,
    });
    if (status.uploadId !== uploadId || status.fileId !== fileId || status.totalSize !== file.size ||
        status.receivedBytes !== file.size || status.sourceImportUserId !== options.userId || status.sourceFolderId !== options.folderId ||
        !acknowledgedSourceMetadata(status.sourceMetadata, options.sourceMetadata)) {
      throw new Error("Server could not confirm the same file and source metadata. Inspect pending uploads before retrying.");
    }
    if (status.stage === "failed") throw new Error(status.errorMessage || "Source-date media upload failed.");
    if (!pendingStages.includes(status.stage)) throw new Error("Unexpected upload state. Inspect pending uploads before retrying.");
    report(status.stage, file.size, Number(status.tgUploadedBytes) || 0);
    if (status.stage === "saved") return { uploadId, fileId };
    await sleep(500);
  }
}

export interface PendingUploadItem {
  id: string;
  fileId: number;
  name: string;
  totalSize: number;
  receivedBytes: number;
  stage: UploadStage;
  tgUploadedBytes: number;
  errorMessage: string | null;
  expiresAt: number;
}

export async function fetchPendingUploads(): Promise<PendingUploadItem[]> {
  const data = await requestJson<{ uploads: PendingUploadItem[] }>("/api/uploads", {
    method: "GET",
  });
  return data.uploads;
}

export async function cancelUpload(uploadId: string, file?: File): Promise<void> {
  if (file) {
    localStorage.removeItem(fileResumeKey(file));
  }
  await fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, {
    method: "DELETE",
    credentials: "same-origin",
  }).catch(() => {});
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

export async function downloadFileWithProgress(
  file: FileItem,
  options: {
    signal: AbortSignal;
    onProgress: (info: {
      downloadedBytes: number;
      totalBytes: number;
      streamedToDisk: boolean;
    }) => void;
  },
): Promise<{ streamedToDisk: boolean }> {
  const win = window as SavePickerWindow;
  const canStreamToDisk = typeof win.showSaveFilePicker === "function";

  let writable: {
    write: (chunk: Uint8Array) => Promise<void>;
    close: () => Promise<void>;
    abort: () => Promise<void>;
  } | null = null;

  if (canStreamToDisk) {
    const handle = await win.showSaveFilePicker!({ suggestedName: file.name });
    writable = await handle.createWritable();
  }

  try {
    const response = await fetch(`/api/files/${file.id}/download`, {
      method: "GET",
      credentials: "same-origin",
      signal: options.signal,
    });

    if (!response.ok) {
      const errData = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData.error || "Could not download file.");
    }

    const totalHeader = Number(response.headers.get("content-length"));
    const totalBytes =
      Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : file.size;

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Streaming downloads are not supported by this browser.");
    }

    const memoryChunks: Uint8Array[] = [];
    let downloadedBytes = 0;
    options.onProgress({ downloadedBytes: 0, totalBytes, streamedToDisk: canStreamToDisk });

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (writable) {
          await writable.write(value);
        } else {
          memoryChunks.push(value);
        }
        downloadedBytes += value.byteLength;
        options.onProgress({
          downloadedBytes,
          totalBytes,
          streamedToDisk: canStreamToDisk,
        });
      }
    }

    if (writable) {
      await writable.close();
      writable = null;
    } else {
      const blob = new Blob(memoryChunks as BlobPart[]);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    return { streamedToDisk: canStreamToDisk };
  } catch (err) {
    if (writable) {
      await writable.abort().catch(() => {});
    }
    throw err;
  }
}

/**
 * Downloads a Cloud file into a browser File object so it can be sent
 * directly to Own Telegram without making the user save and re-pick it.
 */
export async function fetchCloudFileAsFile(
  file: FileItem,
  options: {
    signal: AbortSignal;
    onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  },
): Promise<File> {
  if (!CLOUD_ENABLED) {
    throw new Error("SkyLocker Cloud is currently under development.");
  }
  const response = await fetch(`/api/files/${file.id}/download`, {
    method: "GET",
    credentials: "same-origin",
    signal: options.signal,
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || "Could not read file from SkyCloud.");
  }
  const contentLengthHeader = Number(response.headers.get("content-length") || 0);
  const totalBytes = contentLengthHeader > 0 ? contentLengthHeader : file.size;
  const contentType =
    response.headers.get("content-type")?.split(";")[0]?.trim() ||
    file.mimeType ||
    "application/octet-stream";

  const chunks: Uint8Array[] = [];
  let downloadedBytes = 0;
  options.onProgress?.(0, totalBytes);

  if (response.body) {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        downloadedBytes += value.byteLength;
        options.onProgress?.(downloadedBytes, totalBytes);
      }
    }
  } else {
    const buf = new Uint8Array(await response.arrayBuffer());
    chunks.push(buf);
    downloadedBytes = buf.byteLength;
    options.onProgress?.(downloadedBytes, totalBytes);
  }

  return new File(chunks as BlobPart[], file.name, { type: contentType });
}

export interface CreatedShare {
  token: string;
  urlPath: string;
  fileId?: number;
  fileName?: string;
  folderId?: number;
  folderName?: string;
  label?: string | null;
  expiresAt: number;
  neverExpires?: boolean;
  maxDownloads: number | null;
  hasPassword?: boolean;
  allowPreview?: boolean;
  allowDownload?: boolean;
  includeSubfolders?: boolean;
  encrypted?: boolean;
}

export interface ShareSummary {
  id: string;
  expiresAt: number;
  neverExpires?: boolean;
  maxDownloads: number | null;
  downloadCount: number;
  revoked: boolean;
  expired: boolean;
  hasPassword?: boolean;
  label?: string | null;
  allowPreview?: boolean;
  allowDownload?: boolean;
  includeSubfolders?: boolean;
  createdAt: number;
}

export interface ShareExpiryPayload {
  expiresHours?: number;
  expiresAt?: number;
  never?: boolean;
}

export async function createShareLink(
  fileId: number,
  input: ShareExpiryPayload & { maxDownloads: number | null; password?: string },
): Promise<CreatedShare> {
  const data = await requestJson<{ share: CreatedShare }>(`/api/files/${fileId}/shares`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.share;
}

export async function fetchFileShares(fileId: number): Promise<ShareSummary[]> {
  const data = await requestJson<{ shares: ShareSummary[] }>(`/api/files/${fileId}/shares`, {
    method: "GET",
  });
  return data.shares;
}

export async function revokeShareLink(fileId: number, prefix: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/files/${fileId}/shares/${encodeURIComponent(prefix)}`,
    { method: "DELETE" },
  );
}

export async function createFolderShareLink(
  folderId: number,
  input: ShareExpiryPayload & {
    maxDownloads: number | null;
    password?: string;
    label?: string;
    allowPreview?: boolean;
    allowDownload?: boolean;
    includeSubfolders?: boolean;
  },
): Promise<CreatedShare> {
  const data = await requestJson<{ share: CreatedShare }>(`/api/folders/${folderId}/shares`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.share;
}

export async function fetchFolderShares(folderId: number): Promise<ShareSummary[]> {
  const data = await requestJson<{ shares: ShareSummary[] }>(`/api/folders/${folderId}/shares`, {
    method: "GET",
  });
  return data.shares;
}

export async function revokeFolderShareLink(folderId: number, prefix: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/folders/${folderId}/shares/${encodeURIComponent(prefix)}`,
    { method: "DELETE" },
  );
}

export interface ManagedShareLink {
  kind: "file" | "folder";
  id: string;
  targetId: number;
  targetName: string;
  targetStatus: string;
  encrypted: boolean;
  label: string | null;
  expiresAt: number;
  neverExpires: boolean;
  maxDownloads: number | null;
  downloadCount: number;
  revoked: boolean;
  expired: boolean;
  limitReached: boolean;
  restricted: boolean;
  revokedReason: "reports" | "manual" | null;
  hasPassword: boolean;
  allowPreview: boolean;
  allowDownload: boolean;
  includeSubfolders: boolean;
  createdAt: number;
}

export async function fetchAllMyShares(): Promise<ManagedShareLink[]> {
  const data = await requestJson<{ links: ManagedShareLink[] }>("/api/shares", {
    method: "GET",
  });
  return data.links;
}

export async function bulkRevokeShares(
  items: Array<{ kind: "file" | "folder"; targetId: number; prefix: string }>,
): Promise<{ revokedCount: number }> {
  return requestJson<{ ok: boolean; revokedCount: number }>("/api/shares/bulk-revoke", {
    method: "POST",
    body: JSON.stringify({ items }),
  });
}

export interface PublicShareInfo {
  name: string;
  size: number;
  expiresAt: number;
  neverExpires?: boolean;
  maxDownloads: number | null;
  downloadCount: number;
  clientEncrypted?: boolean;
}

export interface PublicFolderItem {
  id: string;
  name: string;
  size: number;
  mimeType?: string | null;
  /** Folder path relative to the shared folder (only when subfolders are included). */
  folderPath?: string | null;
  clientEncrypted?: boolean;
}

export interface PublicFolderInfo {
  name: string;
  label?: string | null;
  expiresAt: number;
  neverExpires?: boolean;
  maxDownloads: number | null;
  downloadCount: number;
  allowPreview?: boolean;
  allowDownload?: boolean;
  includeSubfolders?: boolean;
  encrypted?: boolean;
  encVerify?: string | null;
  items: PublicFolderItem[];
}

export interface PublicShareStatus {
  kind?: "file" | "folder";
  requiresPassword: boolean;
  unlocked: boolean;
  file?: PublicShareInfo;
  folder?: PublicFolderInfo;
}

export async function fetchPublicShare(token: string): Promise<PublicShareStatus> {
  return requestJson<PublicShareStatus>(
    `/api/shares/${encodeURIComponent(token)}`,
    { method: "GET" },
  );
}

export async function unlockPublicShare(token: string, password: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/shares/${encodeURIComponent(token)}/unlock`,
    {
      method: "POST",
      body: JSON.stringify({ password }),
    },
  );
}

export async function reportShareLink(token: string, reason: string): Promise<string> {
  const data = await requestJson<{ ok: boolean; message: string }>(
    `/api/shares/${encodeURIComponent(token)}/report`,
    {
      method: "POST",
      body: JSON.stringify({ reason }),
    },
  );
  return data.message;
}

export interface AdminUser {
  id: number;
  email: string;
  role: "owner" | "user";
  quotaBytes: number;
  blocked: number;
  createdAt: number;
  usedBytes: number;
  fileCount: number;
}

export interface AdminFile {
  id: number;
  name: string;
  size: number;
  status: string;
  shareBlocked: number;
  createdAt: number;
  ownerEmail: string;
}

export interface AdminReport {
  id: number;
  reason: string;
  createdAt: number;
  fileId: number;
  fileName: string;
  ownerEmail: string;
  uniqueReporters?: number;
}

export interface AdminStats {
  totalUsers: number;
  totalFiles: number;
  totalBytes: number;
  bytesToday: number;
  bytesThisWeek: number;
  dailyUploads: Array<{ date: string; bytes: number; count: number }>;
  categoryBreakdown: Array<{ label: string; bytes: number }>;
}

export interface AdminUserFile {
  id: number;
  name: string;
  size: number;
  status: string;
  shareBlocked: number;
  clientEncrypted: number;
  createdAt: number;
}

export interface SafeBotStatus {
  id: string;
  inFlight: number;
  cooldownSec: number;
  warm: boolean;
}

export interface BotTestResult {
  id: string;
  ok: boolean;
  username?: string;
  latencyMs: number;
  error?: string;
}

export async function adminTestBots(): Promise<BotTestResult[]> {
  const data = await requestJson<{ results: BotTestResult[] }>("/api/admin/bots/test", {
    method: "POST",
  });
  return data.results;
}

export interface AdminOverview {
  users: AdminUser[];
  files: AdminFile[];
  reports: AdminReport[];
  invites?: {
    total: number;
    unused: number;
  };
  botPool?: SafeBotStatus[];
  stats?: AdminStats;
}

export async function adminGetUserFiles(userId: number): Promise<AdminUserFile[]> {
  const data = await requestJson<{ files: AdminUserFile[] }>(`/api/admin/users/${userId}/files`, {
    method: "GET",
  });
  return data.files;
}

export async function adminBlockFile(fileId: number, blocked: boolean): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/admin/files/${fileId}/block`, {
    method: "PATCH",
    body: JSON.stringify({ blocked }),
  });
}

export async function adminWarnUser(userId: number, message: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/admin/users/${userId}/warn`, {
    method: "POST",
    body: JSON.stringify({ message }),
  });
}

export async function fetchAdminOverview(): Promise<AdminOverview> {
  return requestJson<AdminOverview>("/api/admin/overview", { method: "GET" });
}

export async function adminCreateInvite(): Promise<string> {
  const data = await requestJson<{ code: string }>("/api/admin/invites", {
    method: "POST",
  });
  return data.code;
}

export async function adminSetUserQuota(userId: number, quotaGb: number): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/admin/users/${userId}/quota`, {
    method: "PATCH",
    body: JSON.stringify({ quotaGb }),
  });
}

export async function setUserBlocked(userId: number, blocked: boolean): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/admin/users/${userId}/block`, {
    method: "PATCH",
    body: JSON.stringify({ blocked }),
  });
}

export async function adminDeleteFile(fileId: number): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/admin/files/${fileId}`, {
    method: "DELETE",
  });
}

export async function adminClearFileReview(fileId: number): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/admin/files/${fileId}/review`, {
    method: "PATCH",
  });
}
