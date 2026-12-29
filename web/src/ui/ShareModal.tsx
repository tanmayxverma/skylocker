import { useEffect, useMemo, useState } from "react";
import type {
  CreatedShare,
  FileItem,
  FolderItem,
  ShareExpiryPayload,
  ShareSummary,
} from "../api.ts";
import { QrCode } from "./QrCode.tsx";

export type ShareTarget =
  | { kind: "file"; item: FileItem }
  | { kind: "folder"; item: FolderItem };

export const NEVER_EXPIRES_AT = 253402300799000;

type ExpiryMode = "hours" | "days" | "date" | "never";

const HOUR_PRESETS = ["1", "6", "12", "24"] as const;
const DAY_PRESETS = ["1", "3", "7", "14", "30"] as const;

function toLocalDateTimeInput(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatExpiryLabel(ts: number, neverExpires?: boolean): string {
  if (neverExpires || ts >= NEVER_EXPIRES_AT) return "Never expires";
  return `Expires ${new Date(ts).toLocaleString([], {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })}`;
}

interface ShareModalProps {
  target: ShareTarget;
  maxDownloads: string;
  onMaxDownloadsChange: (value: string) => void;
  password: string;
  onPasswordChange: (value: string) => void;
  label: string;
  onLabelChange: (value: string) => void;
  allowPreview: boolean;
  onAllowPreviewChange: (value: boolean) => void;
  allowDownload: boolean;
  onAllowDownloadChange: (value: boolean) => void;
  includeSubfolders: boolean;
  onIncludeSubfoldersChange: (value: boolean) => void;
  createdShare: CreatedShare | null;
  shares: ShareSummary[];
  busy: boolean;
  onCreate: (expiry: ShareExpiryPayload) => void;
  onRevoke: (prefix: string) => void;
  onCopy: (url: string) => void;
  onClose: () => void;
}

export function ShareModal({
  target,
  maxDownloads,
  onMaxDownloadsChange,
  password,
  onPasswordChange,
  label,
  onLabelChange,
  allowPreview,
  onAllowPreviewChange,
  allowDownload,
  onAllowDownloadChange,
  includeSubfolders,
  onIncludeSubfoldersChange,
  createdShare,
  shares,
  busy,
  onCreate,
  onRevoke,
  onCopy,
  onClose,
}: ShareModalProps) {
  const [copied, setCopied] = useState(false);
  const [showPass, setShowPass] = useState(false);

  const [expiryMode, setExpiryMode] = useState<ExpiryMode>("hours");
  const [hoursValue, setHoursValue] = useState("24");
  const [daysValue, setDaysValue] = useState("7");
  const [dateValue, setDateValue] = useState(() =>
    toLocalDateTimeInput(Date.now() + 7 * 24 * 60 * 60 * 1000),
  );

  const isFolder = target.kind === "folder";
  const isEncryptedFolder = isFolder && Boolean(target.item.encrypted);

  useEffect(() => {
    setCopied(false);
  }, [createdShare?.token]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const expiryPreview = useMemo(() => {
    if (expiryMode === "never") return { text: "Never expires", valid: true };
    if (expiryMode === "hours") {
      const h = Number(hoursValue);
      if (!Number.isFinite(h) || h < 1 || h > 87600) {
        return { text: "Enter 1+ hours", valid: false };
      }
      return {
        text: formatExpiryLabel(Date.now() + h * 60 * 60 * 1000),
        valid: true,
      };
    }
    if (expiryMode === "days") {
      const d = Number(daysValue);
      if (!Number.isFinite(d) || d < 1 || d > 3650) {
        return { text: "Enter 1+ days", valid: false };
      }
      return {
        text: formatExpiryLabel(Date.now() + d * 24 * 60 * 60 * 1000),
        valid: true,
      };
    }
    const ts = dateValue ? new Date(dateValue).getTime() : NaN;
    if (!Number.isFinite(ts) || ts <= Date.now() + 60_000) {
      return { text: "Pick a future date", valid: false };
    }
    return { text: formatExpiryLabel(ts), valid: true };
  }, [expiryMode, hoursValue, daysValue, dateValue]);

  const fullUrl = createdShare ? `${window.location.origin}${createdShare.urlPath}` : "";

  function handleCopy() {
    if (!fullUrl) return;
    onCopy(fullUrl);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  function handleSubmit() {
    if (!expiryPreview.valid) return;
    if (expiryMode === "never") {
      onCreate({ never: true });
    } else if (expiryMode === "hours") {
      onCreate({ expiresHours: Number(hoursValue) });
    } else if (expiryMode === "days") {
      onCreate({ expiresHours: Number(daysValue) * 24 });
    } else {
      onCreate({ expiresAt: new Date(dateValue).getTime() });
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-[#0B0B0B]/75 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Share ${isFolder ? "folder" : "file"}`}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[500px] max-h-[90vh] flex flex-col rounded-[20px] border border-[#262626] bg-[#141414] overflow-hidden shadow-2xl"
      >
        <div className="h-[2px] w-full shrink-0 bg-[#0A66F5]" aria-hidden="true" />

        <div className="p-6 space-y-5 overflow-y-auto">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="font-display font-semibold text-lg text-[#F2F2F2] truncate">
                  Share {isFolder ? "folder " : ""}&ldquo;{target.item.name}&rdquo;
                </h2>
                {isEncryptedFolder ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[#0A66F5]/35 bg-[#0A66F5]/12 px-2 py-0.5 text-[10px] font-medium text-[#6BA5FF]">
                    <svg viewBox="0 0 24 24" fill="currentColor" className="h-2.5 w-2.5" aria-hidden="true">
                      <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
                    </svg>
                    Encrypted
                  </span>
                ) : null}
              </div>
              <p className="text-xs text-[#8F8F8F]">
                {isFolder
                  ? includeSubfolders
                    ? "Files directly in this folder AND all files in its subfolders are shared."
                    : "Only files directly inside this folder are shared. Subfolders are not included."
                  : "Anyone with this link can download until it expires or is revoked."}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close share dialog"
              className="shrink-0 rounded-[10px] border border-[#2A2A2A] px-2.5 py-1 text-xs font-medium text-[#9A9A9A] hover:text-[#F2F2F2] hover:bg-[#1E1E1E] cursor-pointer transition-colors"
            >
              Close
            </button>
          </div>

          {isEncryptedFolder ? (
            <div className="rounded-[12px] border border-[#0A66F5]/30 bg-[#0A66F5]/10 px-3.5 py-2.5 text-xs text-[#9CC2FF]">
              Recipients will also need this folder&apos;s passphrase to unlock its contents.
            </div>
          ) : null}

          {/* Controls */}
          <div className="space-y-4">
            {isFolder ? (
              <div className="space-y-1.5">
                <label
                  htmlFor="share-label"
                  className="block text-xs font-medium text-[#D4D4D4]"
                >
                  Custom title <span className="text-[#707070] font-normal">(optional)</span>
                </label>
                <input
                  id="share-label"
                  type="text"
                  maxLength={80}
                  value={label}
                  onChange={(e) => onLabelChange(e.target.value)}
                  placeholder={target.item.name}
                  className="h-10 w-full rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 text-sm text-[#F2F2F2] placeholder:text-[#5E5E5E] focus:border-[#0A66F5] focus:outline-none"
                />
              </div>
            ) : null}

            {/* Expiry segmented control */}
            <div className="space-y-2.5 rounded-[14px] border border-[#242424] bg-[#0F0F0F] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[#D4D4D4]">Expires</span>
                <span
                  className={`text-[11px] tabular-nums ${
                    expiryPreview.valid ? "text-[#8A8A8A]" : "text-[#FF8A8A]"
                  }`}
                >
                  {expiryPreview.text}
                </span>
              </div>

              <div className="grid grid-cols-4 gap-1 rounded-[10px] bg-[#0B0B0B] p-1 border border-[#222]">
                {(
                  [
                    { id: "hours", label: "Hours" },
                    { id: "days", label: "Days" },
                    { id: "date", label: "Date" },
                    { id: "never", label: "Never" },
                  ] as const
                ).map((tab) => {
                  const active = expiryMode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setExpiryMode(tab.id)}
                      className={`rounded-[7px] py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                        active
                          ? "bg-[#0A66F5] text-[#F2F2F2]"
                          : "text-[#8A8A8A] hover:text-[#F2F2F2]"
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {expiryMode === "hours" ? (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {HOUR_PRESETS.map((preset) => {
                    const active = hoursValue === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setHoursValue(preset)}
                        className={`rounded-[9px] px-2.5 py-1.5 text-xs font-medium tabular-nums transition-colors cursor-pointer ${
                          active
                            ? "border border-[#0A66F5]/60 bg-[#0A66F5]/18 text-[#9CC2FF]"
                            : "border border-[#262626] bg-[#0B0B0B] text-[#A8A8A8] hover:text-[#F2F2F2]"
                        }`}
                      >
                        {preset}h
                      </button>
                    );
                  })}
                  <div className="flex items-center gap-1.5 ml-auto">
                    <input
                      type="number"
                      min={1}
                      max={87600}
                      value={hoursValue}
                      onChange={(e) => setHoursValue(e.target.value)}
                      aria-label="Hours until expiry"
                      className="h-8 w-20 rounded-[9px] border border-[#2A2A2A] bg-[#0B0B0B] px-2.5 text-xs text-[#F2F2F2] tabular-nums focus:border-[#0A66F5] focus:outline-none"
                    />
                    <span className="text-[11px] text-[#7A7A7A]">hrs</span>
                  </div>
                </div>
              ) : expiryMode === "days" ? (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {DAY_PRESETS.map((preset) => {
                    const active = daysValue === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setDaysValue(preset)}
                        className={`rounded-[9px] px-2.5 py-1.5 text-xs font-medium tabular-nums transition-colors cursor-pointer ${
                          active
                            ? "border border-[#0A66F5]/60 bg-[#0A66F5]/18 text-[#9CC2FF]"
                            : "border border-[#262626] bg-[#0B0B0B] text-[#A8A8A8] hover:text-[#F2F2F2]"
                        }`}
                      >
                        {preset}d
                      </button>
                    );
                  })}
                  <div className="flex items-center gap-1.5 ml-auto">
                    <input
                      type="number"
                      min={1}
                      max={3650}
                      value={daysValue}
                      onChange={(e) => setDaysValue(e.target.value)}
                      aria-label="Days until expiry"
                      className="h-8 w-20 rounded-[9px] border border-[#2A2A2A] bg-[#0B0B0B] px-2.5 text-xs text-[#F2F2F2] tabular-nums focus:border-[#0A66F5] focus:outline-none"
                    />
                    <span className="text-[11px] text-[#7A7A7A]">days</span>
                  </div>
                </div>
              ) : expiryMode === "date" ? (
                <input
                  type="datetime-local"
                  value={dateValue}
                  min={toLocalDateTimeInput(Date.now() + 5 * 60_000)}
                  onChange={(e) => setDateValue(e.target.value)}
                  aria-label="Expiry date and time"
                  className="h-9 w-full rounded-[10px] border border-[#2A2A2A] bg-[#0B0B0B] px-3 text-xs text-[#F2F2F2] [color-scheme:dark] focus:border-[#0A66F5] focus:outline-none"
                />
              ) : (
                <p className="text-[11px] text-[#808080] py-0.5">
                  Stays active until you revoke it or it reaches the download limit.
                </p>
              )}
            </div>

            {/* Max downloads + Password */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="share-limit"
                    className="block text-xs font-medium text-[#D4D4D4]"
                  >
                    Max downloads
                  </label>
                  {maxDownloads ? (
                    <button
                      type="button"
                      onClick={() => onMaxDownloadsChange("")}
                      className="text-[11px] text-[#6BA5FF] hover:underline cursor-pointer"
                    >
                      Unlimited
                    </button>
                  ) : null}
                </div>
                <input
                  id="share-limit"
                  type="number"
                  min={1}
                  max={10000}
                  placeholder="Unlimited"
                  value={maxDownloads}
                  onChange={(e) => onMaxDownloadsChange(e.target.value)}
                  className="h-10 w-full rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 text-sm text-[#F2F2F2] placeholder:text-[#5E5E5E] tabular-nums focus:border-[#0A66F5] focus:outline-none"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="share-password"
                  className="block text-xs font-medium text-[#D4D4D4]"
                >
                  {isEncryptedFolder ? "Extra password" : "Password"}{" "}
                  <span className="text-[#707070] font-normal">(optional)</span>
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    id="share-password"
                    type={showPass ? "text" : "password"}
                    autoComplete="new-password"
                    placeholder="None"
                    value={password}
                    onChange={(e) => onPasswordChange(e.target.value)}
                    className="h-10 flex-1 min-w-0 rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-3.5 text-sm text-[#F2F2F2] placeholder:text-[#5E5E5E] focus:border-[#0A66F5] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPass((v) => !v)}
                    className="h-10 shrink-0 rounded-[12px] border border-[#2A2A2A] bg-[#0B0B0B] px-2.5 text-[11px] font-medium text-[#A8A8A8] hover:text-[#F2F2F2] cursor-pointer"
                  >
                    {showPass ? "Hide" : "Show"}
                  </button>
                </div>
              </div>
            </div>

            {/* Folder subfolder scope */}
            {isFolder ? (
              <label className="flex items-start gap-2.5 rounded-[12px] border border-[#242424] bg-[#0F0F0F] px-3.5 py-2.5 text-xs text-[#D4D4D4] cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeSubfolders}
                  onChange={(e) => onIncludeSubfoldersChange(e.target.checked)}
                  className="mt-0.5 accent-[#0A66F5]"
                />
                <span>
                  <span className="font-medium text-[#F2F2F2]">
                    Include files in subfolders
                  </span>
                  <span className="block text-[11px] text-[#8A8A8A] leading-relaxed pt-0.5">
                    Recipients can see and download files from every nested subfolder inside this folder.
                  </span>
                </span>
              </label>
            ) : null}

            {/* Folder permissions */}
            {isFolder ? (
              <div className="flex flex-wrap items-center gap-4 rounded-[12px] border border-[#242424] bg-[#0F0F0F] px-3.5 py-2.5">
                <label className="inline-flex items-center gap-2 text-xs text-[#D4D4D4] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allowPreview}
                    onChange={(e) => onAllowPreviewChange(e.target.checked)}
                    className="accent-[#0A66F5]"
                  />
                  <span>Allow preview</span>
                </label>
                <label
                  className={`inline-flex items-center gap-2 text-xs ${
                    isEncryptedFolder
                      ? "text-[#7A7A7A] cursor-not-allowed"
                      : "text-[#D4D4D4] cursor-pointer"
                  }`}
                  title={
                    isEncryptedFolder
                      ? "Required so recipients can decrypt files in the browser"
                      : undefined
                  }
                >
                  <input
                    type="checkbox"
                    checked={isEncryptedFolder ? true : allowDownload}
                    disabled={isEncryptedFolder}
                    onChange={(e) => onAllowDownloadChange(e.target.checked)}
                    className="accent-[#0A66F5]"
                  />
                  <span>Allow downloads</span>
                </label>
                {isEncryptedFolder ? (
                  <span className="text-[10px] text-[#7A7A7A] ml-auto">
                    On for decryption
                  </span>
                ) : !allowPreview && !allowDownload ? (
                  <span className="text-[10px] text-[#FF8A8A] ml-auto">
                    Pick at least one
                  </span>
                ) : null}
              </div>
            ) : null}

            <button
              type="button"
              disabled={
                busy ||
                !expiryPreview.valid ||
                (isFolder && !isEncryptedFolder && !allowPreview && !allowDownload)
              }
              onClick={handleSubmit}
              className="h-10 w-full rounded-[12px] bg-[#0A66F5] px-4 text-sm font-medium text-[#F2F2F2] hover:bg-[#1E75FF] disabled:opacity-50 transition-colors cursor-pointer"
            >
              {busy ? "Generating link…" : createdShare ? "Generate another link" : "Create link"}
            </button>
          </div>

          {/* Newly created link */}
          {createdShare ? (
            <div className="rounded-[14px] border border-[#0A66F5]/35 bg-[#0A66F5]/10 p-4 space-y-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-medium text-[#F2F2F2] mr-1">
                  Link ready
                </span>
                <span className="rounded-full bg-[#0B0B0B]/70 border border-[#0A66F5]/30 px-2 py-0.5 text-[10px] text-[#9CC2FF]">
                  {createdShare.neverExpires || createdShare.expiresAt >= NEVER_EXPIRES_AT
                    ? "Never expires"
                    : new Date(createdShare.expiresAt).toLocaleDateString()}
                </span>
                {createdShare.hasPassword ? (
                  <span className="rounded-full bg-[#0B0B0B]/70 border border-[#0A66F5]/30 px-2 py-0.5 text-[10px] text-[#9CC2FF]">
                    Password
                  </span>
                ) : null}
                {createdShare.encrypted ? (
                  <span className="rounded-full bg-[#0B0B0B]/70 border border-[#0A66F5]/30 px-2 py-0.5 text-[10px] text-[#9CC2FF]">
                    Passphrase required
                  </span>
                ) : null}
                {isFolder && createdShare.allowDownload === false ? (
                  <span className="rounded-full bg-[#0B0B0B]/70 border border-[#2A2A2A] px-2 py-0.5 text-[10px] text-[#D4D4D4]">
                    View only
                  </span>
                ) : null}
                {isFolder && createdShare.allowPreview === false ? (
                  <span className="rounded-full bg-[#0B0B0B]/70 border border-[#2A2A2A] px-2 py-0.5 text-[10px] text-[#D4D4D4]">
                    No preview
                  </span>
                ) : null}
                {isFolder && createdShare.includeSubfolders ? (
                  <span className="rounded-full bg-[#0B0B0B]/70 border border-[#0A66F5]/30 px-2 py-0.5 text-[10px] text-[#9CC2FF]">
                    Includes subfolders
                  </span>
                ) : null}
              </div>
              <div className="flex flex-col sm:flex-row items-center gap-3">
                <div className="shrink-0">
                  <QrCode value={fullUrl} size={116} label="Share link QR code" />
                </div>
                <div className="flex-1 w-full space-y-2 min-w-0">
                  <input
                    type="text"
                    readOnly
                    value={fullUrl}
                    onFocus={(e) => e.currentTarget.select()}
                    className="w-full rounded-[10px] border border-[#0A66F5]/35 bg-[#0B0B0B] px-3 py-2 text-xs font-mono text-[#F2F2F2]"
                  />
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="rounded-[10px] bg-[#0A66F5] px-3.5 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#1E75FF] cursor-pointer transition-colors"
                  >
                    {copied ? "Copied ✓" : "Copy link"}
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {/* Existing links */}
          {shares.length > 0 ? (
            <div className="space-y-2 pt-3 border-t border-[#242424]">
              <p className="text-xs font-medium text-[#9A9A9A]">Existing links</p>
              <ul className="divide-y divide-[#222] text-xs max-h-44 overflow-y-auto">
                {shares.map((s) => (
                  <li key={s.id} className="py-2 flex items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-[#E5E5E5] truncate">
                        {s.label ? (
                          <span className="font-medium">{s.label}</span>
                        ) : (
                          <code className="font-mono">{s.id.slice(0, 8)}...</code>
                        )}
                        {s.hasPassword ? (
                          <span className="ml-1.5 rounded bg-[#222] px-1.5 py-0.5 text-[10px] text-[#9CC2FF]">
                            Password
                          </span>
                        ) : null}
                        {isFolder && s.allowDownload === false ? (
                          <span className="ml-1.5 rounded bg-[#222] px-1.5 py-0.5 text-[10px] text-[#D4D4D4]">
                            View only
                          </span>
                        ) : null}
                        {isFolder && s.allowPreview === false ? (
                          <span className="ml-1.5 rounded bg-[#222] px-1.5 py-0.5 text-[10px] text-[#9A9A9A]">
                            No preview
                          </span>
                        ) : null}
                        {isFolder && s.includeSubfolders ? (
                          <span className="ml-1.5 rounded bg-[#222] px-1.5 py-0.5 text-[10px] text-[#9CC2FF]">
                            Includes subfolders
                          </span>
                        ) : null}
                      </p>
                      <p className="text-[11px] text-[#7A7A7A] tabular-nums">
                        {s.downloadCount}
                        {s.maxDownloads !== null ? ` / ${s.maxDownloads}` : ""} downloads ·{" "}
                        {s.revoked
                          ? "Revoked"
                          : s.expired
                            ? "Expired"
                            : formatExpiryLabel(s.expiresAt, s.neverExpires)}
                      </p>
                    </div>
                    {!s.revoked && !s.expired ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onRevoke(s.id)}
                        className="shrink-0 rounded-[8px] border border-[#FF5C5C]/30 px-2.5 py-1 text-[11px] text-[#FF8A8A] hover:bg-[#FF5C5C]/15 cursor-pointer"
                      >
                        Revoke
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
