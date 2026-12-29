import { useRef, useState } from "react";
import { fetchCloudFileAsFile, type FileItem } from "../api.ts";

const MAX_TRANSFER_BYTES = 1900 * 1024 * 1024;
const SENT_CACHE_KEY = "skylocker_sent_to_tg_v1";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function fileFingerprint(file: FileItem): string {
  return `${file.id}:${file.size}:${file.name}`;
}

function loadSentSet(): Set<string> {
  try {
    const raw = localStorage.getItem(SENT_CACHE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveSentSet(set: Set<string>): void {
  try {
    localStorage.setItem(SENT_CACHE_KEY, JSON.stringify(Array.from(set).slice(-2000)));
  } catch {
    // ignore quota errors
  }
}

interface SendToTelegramModalProps {
  title: string;
  files: FileItem[];
  telegramSignedIn: boolean;
  onConnectTelegram: () => void;
  onClose: () => void;
}

type Stage = "confirm" | "running" | "done";

export function SendToTelegramModal({
  title,
  files,
  telegramSignedIn,
  onConnectTelegram,
  onClose,
}: SendToTelegramModalProps) {
  const [stage, setStage] = useState<Stage>("confirm");
  const [sentFiles, setSentFiles] = useState<FileItem[]>([]);
  const [skippedFiles, setSkippedFiles] = useState<Array<{ file: FileItem; reason: string }>>([]);
  const [failedFiles, setFailedFiles] = useState<Array<{ file: FileItem; error: string }>>([]);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [currentName, setCurrentName] = useState("");
  const [currentPhase, setCurrentPhase] = useState("");
  const [currentDone, setCurrentDone] = useState(0);
  const [currentTotal, setCurrentTotal] = useState(1);
  const [canceled, setCanceled] = useState(false);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const estDataBytes = totalBytes * 2; // download from SkyCloud + upload to Telegram
  const oversizedCount = files.filter((f) => f.size > MAX_TRANSFER_BYTES).length;
  const alreadySentCount = (() => {
    const sent = loadSentSet();
    return files.filter((f) => sent.has(fileFingerprint(f))).length;
  })();

  async function runTransfer(targetList: FileItem[]) {
    if (!telegramSignedIn) {
      onConnectTelegram();
      return;
    }

    let vaultEnabled = false;
    let vaultPass: string | undefined;
    try {
      vaultEnabled = sessionStorage.getItem("skylocker_vault_enabled") === "1";
      const storedPass = sessionStorage.getItem("skylocker_vault_passphrase") ?? "";
      if (vaultEnabled && storedPass) vaultPass = storedPass;
    } catch {
      // ignore
    }
    if (vaultEnabled && !vaultPass) {
      setFatalError("Your Telegram Vault is locked. Open Self Host → Settings and enter your Vault passphrase first.");
      return;
    }

    setFatalError(null);
    setCanceled(false);
    setStage("running");
    setSentFiles([]);
    setSkippedFiles([]);
    setFailedFiles([]);

    const controller = new AbortController();
    abortRef.current = controller;

    const tgMod = await import("../telegram/files.ts");
    const { getActiveClient } = await import("../telegram/client.ts");
    if (!getActiveClient()) {
      setStage("confirm");
      setFatalError("Your Telegram session isn't connected right now. Sign in to Self Host first.");
      return;
    }

    const sentCache = loadSentSet();
    let destFolderId: string | null = null;
    let curManifest: Awaited<ReturnType<typeof tgMod.loadDriveSnapshot>>["manifest"] | null = null;
    let curRef: Awaited<ReturnType<typeof tgMod.loadDriveSnapshot>>["manifestRef"] | null = null;
    try {
      const snap = await tgMod.loadDriveSnapshot();
      if (!snap.manifestCorrupt) {
        const resolved = await tgMod.resolveFolderViews(snap.manifest, [], vaultPass);
        const DEST_NAME = "From SkyCloud";
        curManifest = snap.manifest;
        curRef = snap.manifestRef;
        const existing = resolved.folders.find(
          (f) => f.name.toLowerCase() === DEST_NAME.toLowerCase(),
        );
        if (existing) {
          destFolderId = existing.id;
        } else {
          const created = await tgMod.createFolderInManifest(curManifest, curRef, DEST_NAME, {
            passphrase: vaultPass,
          });
          curManifest = created.manifest;
          curRef = created.ref;
          destFolderId = created.folderId;
        }
      }
    } catch {
      // Continue without folder assignment if manifest cannot be prepared.
    }

    const ok: FileItem[] = [];
    const skipped: Array<{ file: FileItem; reason: string }> = [];
    const failed: Array<{ file: FileItem; error: string }> = [];

    for (let i = 0; i < targetList.length; i++) {
      if (controller.signal.aborted) {
        setCanceled(true);
        break;
      }
      const file = targetList[i]!;
      setCurrentIdx(i + 1);
      setCurrentName(file.name);
      setCurrentDone(0);
      setCurrentTotal(Math.max(1, file.size));

      const fp = fileFingerprint(file);
      if (sentCache.has(fp)) {
        skipped.push({ file, reason: "Already sent previously" });
        setSkippedFiles([...skipped]);
        continue;
      }
      if (file.size > MAX_TRANSFER_BYTES) {
        skipped.push({ file, reason: "Larger than 1.9 GB limit" });
        setSkippedFiles([...skipped]);
        continue;
      }

      try {
        setCurrentPhase("Downloading from Email drive…");
        const fileObj = await fetchCloudFileAsFile(file, {
          signal: controller.signal,
          onProgress: (done, total) => {
            setCurrentDone(done);
            setCurrentTotal(Math.max(1, total));
          },
        });

        setCurrentPhase("Uploading to My Telegram…");
        setCurrentDone(0);
        setCurrentTotal(Math.max(1, fileObj.size));
        const uploaded = await tgMod.uploadSavedFile(fileObj, {
          signal: controller.signal,
          passphrase: vaultPass,
          onProgress: (done, total) => {
            setCurrentDone(done);
            setCurrentTotal(Math.max(1, total));
          },
        });

        if (uploaded.messageId !== null && destFolderId && curManifest && curRef) {
          try {
            const updated = await tgMod.assignFilesToFolderInManifest(
              curManifest,
              curRef,
              [uploaded.messageId],
              destFolderId,
            );
            curManifest = updated.manifest;
            curRef = updated.ref;
          } catch {
            // File itself is safely in the channel.
          }
        }

        sentCache.add(fp);
        saveSentSet(sentCache);
        ok.push(file);
        setSentFiles([...ok]);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          setCanceled(true);
          break;
        }
        failed.push({
          file,
          error: err instanceof Error ? err.message : "Transfer failed",
        });
        setFailedFiles([...failed]);
      }
    }

    abortRef.current = null;
    setStage("done");
  }

  const pct = Math.min(100, Math.round((currentDone / Math.max(1, currentTotal)) * 100));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={() => {
        if (stage !== "running") onClose();
      }}
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-[20px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-6 space-y-4 shadow-2xl"
      >
        <div className="space-y-1">
          <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">{title}</h2>
          <p className="text-xs text-[var(--color-muted)]">
            Copies into your own Telegram <code className="font-mono">From SkyCloud</code> folder.
            Nothing is deleted from your Email drive.
          </p>
        </div>

        {fatalError ? (
          <p role="alert" className="rounded-[10px] border border-[#FF5C5C]/35 bg-[#FF5C5C]/10 px-3 py-2 text-xs text-[#FF9B9B]">
            {fatalError}
          </p>
        ) : null}

        {stage === "confirm" ? (
          <>
            <div className="rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] p-3.5 grid grid-cols-3 gap-2 text-center">
              <div>
                <p className="text-[11px] text-[var(--color-muted)]">Files</p>
                <p className="text-sm font-semibold tabular-nums">{files.length}</p>
              </div>
              <div>
                <p className="text-[11px] text-[var(--color-muted)]">Total size</p>
                <p className="text-sm font-semibold tabular-nums">{formatSize(totalBytes)}</p>
              </div>
              <div>
                <p className="text-[11px] text-[var(--color-muted)]">Est. data</p>
                <p className="text-sm font-semibold tabular-nums">{formatSize(estDataBytes)}</p>
              </div>
            </div>

            {oversizedCount > 0 ? (
              <p className="text-xs text-[#FFD59A]">
                {oversizedCount} file(s) exceed 1.9 GB and will be skipped automatically.
              </p>
            ) : null}
            {alreadySentCount > 0 ? (
              <p className="text-xs text-[var(--color-muted)]">
                {alreadySentCount} file(s) were already sent before and will be skipped to avoid duplicates.
              </p>
            ) : null}
            <p className="text-xs text-[var(--color-muted)]">
              Keep this tab open until finished. Data flows directly through your browser — our server never sees your Telegram session.
            </p>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="rounded-[10px] border border-[var(--color-border-subtle)] px-4 py-2 text-xs font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={files.length === 0}
                onClick={() =>
                  telegramSignedIn ? void runTransfer(files) : onConnectTelegram()
                }
                className="rounded-[10px] bg-[#0A66F5] px-4 py-2 text-xs font-medium text-white hover:bg-[#2577F7] disabled:opacity-45 cursor-pointer"
              >
                {telegramSignedIn ? "Start copy" : "Sign in to Telegram"}
              </button>
            </div>
          </>
        ) : stage === "running" ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-[var(--color-ink)] truncate">{currentName}</span>
              <span className="shrink-0 text-[var(--color-muted)] tabular-nums">
                {currentIdx} / {files.length}
              </span>
            </div>
            <p className="text-xs text-[var(--color-muted)]">
              {currentPhase} · {pct}%
            </p>
            <div className="h-1.5 w-full rounded-full bg-[#2A2A2A] overflow-hidden">
              <div
                className="h-full bg-[#0A66F5] transition-all"
                style={{ width: `${pct}%` }}
              />
            </div>
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="rounded-[10px] border border-[#FF5C5C]/35 bg-[#FF5C5C]/10 px-4 py-1.5 text-xs font-medium text-[#FF9B9B] hover:bg-[#FF5C5C]/20 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] p-3.5 grid grid-cols-3 gap-2 text-center">
              <div>
                <p className="text-[11px] text-emerald-300">Sent</p>
                <p className="text-sm font-semibold tabular-nums">{sentFiles.length}</p>
              </div>
              <div>
                <p className="text-[11px] text-[var(--color-muted)]">Skipped</p>
                <p className="text-sm font-semibold tabular-nums">{skippedFiles.length}</p>
              </div>
              <div>
                <p className="text-[11px] text-[#FF9B9B]">Failed</p>
                <p className="text-sm font-semibold tabular-nums">{failedFiles.length}</p>
              </div>
            </div>
            {canceled ? (
              <p className="text-xs text-[#FFD59A]">Transfer canceled. Already-sent files are saved.</p>
            ) : null}
            {failedFiles.length > 0 ? (
              <ul className="max-h-28 overflow-y-auto rounded-[10px] border border-[#FF5C5C]/30 bg-[#FF5C5C]/10 px-3 py-2 space-y-1 text-xs text-[#FF9B9B]">
                {failedFiles.map((item) => (
                  <li key={item.file.id} className="truncate">
                    {item.file.name}: {item.error}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="flex items-center justify-end gap-2 pt-1">
              {failedFiles.length > 0 ? (
                <button
                  type="button"
                  onClick={() => void runTransfer(failedFiles.map((f) => f.file))}
                  className="rounded-[10px] border border-[#0A66F5]/45 bg-[#0A66F5]/15 px-4 py-2 text-xs font-medium text-[#9CC2FF] hover:bg-[#0A66F5]/25 cursor-pointer"
                >
                  Retry failed
                </button>
              ) : null}
              <button
                type="button"
                onClick={onClose}
                className="rounded-[10px] bg-[#0A66F5] px-4 py-2 text-xs font-medium text-white hover:bg-[#2577F7] cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
