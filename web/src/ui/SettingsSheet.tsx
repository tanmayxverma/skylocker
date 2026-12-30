import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { GITHUB_REPO_URL, GitHubIcon, SUPPORT_PAGE_URL } from "./GitHubLink";
import { ConnectedAppsPanel } from "./ConnectedAppsPanel.tsx";
import {
  clearTeldriveEncryptionKeys,
  listAvailableExternalChannels,
  listTeldriveKeyVersions,
  loadExternalChannelConfigs,
  loadTeldriveMetadata,
  parseTeldriveMetadataJson,
  saveExternalChannelConfigs,
  saveTeldriveMetadata,
  setTeldriveEncryptionKey,
  type AvailableChannelInfo,
  type ExternalChannelConfig,
} from "../telegram/externalChannels.ts";
import {
  createRecoveryBackup,
  restoreFromRecoveryBackup,
  type AutoLockMinutes,
  type VaultRecoveryFile,
} from "../telegram/recovery.ts";

export type ThemeChoice = "dark" | "light" | "system";

const THEME_STORAGE_KEY = "skylocker_theme";

export function getSavedTheme(): ThemeChoice {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") return raw;
  } catch {
    // ignore
  }
  return "dark";
}

export function applyTheme(choice: ThemeChoice): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // ignore
  }
  const prefersLight =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: light)").matches;
  const effective = choice === "system" ? (prefersLight ? "light" : "dark") : choice;
  if (effective === "light") {
    document.documentElement.setAttribute("data-theme", "light");
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
}

const AUTO_LOCK_OPTIONS: Array<{ value: AutoLockMinutes; label: string }> = [
  { value: 0, label: "Off" },
  { value: 5, label: "5m" },
  { value: 15, label: "15m" },
  { value: 30, label: "30m" },
];

interface SettingsSheetProps {
  onClose: () => void;
  storageLabel: string;
  storageDetail: string;
  onSignOut: () => void;
  signingOut?: boolean;
  /** Only provided in Own Telegram mode */
  vault?: {
    enabled: boolean;
    onToggle: (next: boolean) => void;
    passphrase: string;
    onPassphraseChange: (next: string) => void;
    autoLockMinutes: AutoLockMinutes;
    onAutoLockChange: (next: AutoLockMinutes) => void;
  };
  /** Only provided in Email (Cloud) mode */
  onChangePassword?: (currentPassword: string, newPassword: string) => Promise<void>;
  /** Only provided for non-owner users in Email (Cloud) mode */
  onDeleteAccount?: (password: string, confirmText: string) => Promise<void>;
  /** Only provided in Self Host mode: delete all SkyLocker-tagged files from user's channel */
  onWipeChannel?: (confirmText: string) => Promise<void>;
  /** Only provided in Self Host mode: called after external read-only channels change */
  onExternalChannelsChanged?: () => void;
  /** Only provided in Self Host mode when Cloud is enabled & signed in: manage/revoke share links inline */
  showCloudShareLinks?: boolean;
  /** Only provided in SkyLocker Cloud mode */
  cloudEncryptUpload?: {
    enabled: boolean;
    onToggle: (next: boolean) => void;
  };
  cloudEncryptedFolders?: {
    enabled: boolean;
    onToggle: (next: boolean) => void;
    hidden: boolean;
    onToggleHidden: (next: boolean) => void;
    unlockedCount: number;
    onLockAll: () => void;
  };
}

export function SettingsSheet({
  onClose,
  storageLabel,
  storageDetail,
  onSignOut,
  signingOut,
  vault,
  onChangePassword,
  onDeleteAccount,
  onWipeChannel,
  onExternalChannelsChanged,
  showCloudShareLinks,
  cloudEncryptUpload,
  cloudEncryptedFolders,
}: SettingsSheetProps) {
  const [theme, setTheme] = useState<ThemeChoice>(() => getSavedTheme());
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showPwForm, setShowPwForm] = useState(false);
  const [curPw, setCurPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwNotice, setPwNotice] = useState<string | null>(null);
  const [showDelForm, setShowDelForm] = useState(false);
  const [delPw, setDelPw] = useState("");
  const [delText, setDelText] = useState("");
  const [delBusy, setDelBusy] = useState(false);
  const [delError, setDelError] = useState<string | null>(null);
  const [extChannels, setExtChannels] = useState<ExternalChannelConfig[]>(() =>
    loadExternalChannelConfigs(),
  );
  const [availChannels, setAvailChannels] = useState<AvailableChannelInfo[] | null>(null);
  const [extBusy, setExtBusy] = useState(false);
  const [extError, setExtError] = useState<string | null>(null);
  const [extMetaCount, setExtMetaCount] = useState<number>(() => loadTeldriveMetadata().length);
  const [extNotice, setExtNotice] = useState<string | null>(null);
  const [tdKeyVersion, setTdKeyVersion] = useState("1");
  const [tdKeySecret, setTdKeySecret] = useState("");
  const [tdKeyVersions, setTdKeyVersions] = useState<number[]>(() => listTeldriveKeyVersions());
  const [cloudLinks, setCloudLinks] = useState<import("../api.ts").ManagedShareLink[] | null>(null);
  const [cloudLinksBusy, setCloudLinksBusy] = useState(false);
  const [cloudLinksError, setCloudLinksError] = useState<string | null>(null);
  const teldriveJsonInputRef = useRef<HTMLInputElement>(null);

  async function refreshCloudLinks() {
    setCloudLinksBusy(true);
    setCloudLinksError(null);
    try {
      const apiMod = await import("../api.ts");
      const list = await apiMod.fetchAllMyShares();
      setCloudLinks(list);
    } catch (err) {
      setCloudLinksError(err instanceof Error ? err.message : "Could not load share links.");
    } finally {
      setCloudLinksBusy(false);
    }
  }

  async function handleRevokeCloudLink(link: import("../api.ts").ManagedShareLink) {
    setCloudLinksBusy(true);
    setCloudLinksError(null);
    try {
      const apiMod = await import("../api.ts");
      if (link.kind === "folder") {
        await apiMod.revokeFolderShareLink(link.targetId, link.id);
      } else {
        await apiMod.revokeShareLink(link.targetId, link.id);
      }
      setCloudLinks((prev) =>
        prev ? prev.map((l) => (l.id === link.id ? { ...l, revoked: true } : l)) : prev,
      );
    } catch (err) {
      setCloudLinksError(err instanceof Error ? err.message : "Could not revoke link.");
    } finally {
      setCloudLinksBusy(false);
    }
  }
  const [vaultSettingsVisible, setVaultSettingsVisible] = useState<boolean>(() => {
    if (vault?.enabled) return true;
    try {
      return localStorage.getItem("skylocker_tg_vault_ui_enabled") === "1";
    } catch {
      return false;
    }
  });
  const [showKey, setShowKey] = useState(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);
  const [generatedBackup, setGeneratedBackup] = useState<{
    phrase: string;
    file: VaultRecoveryFile;
  } | null>(null);
  const [downloadedFile, setDownloadedFile] = useState(false);
  const [copiedPhrase, setCopiedPhrase] = useState(false);
  const [showRestore, setShowRestore] = useState(false);
  const [restorePhrase, setRestorePhrase] = useState("");
  const [restoreJson, setRestoreJson] = useState<string | null>(null);
  const [restoreFileName, setRestoreFileName] = useState<string | null>(null);
  const recoveryInputRef = useRef<HTMLInputElement>(null);

  function resetRecoveryPanels(keepNotice = false) {
    setGeneratedBackup(null);
    setDownloadedFile(false);
    setCopiedPhrase(false);
    setShowRestore(false);
    setRestorePhrase("");
    setRestoreJson(null);
    setRestoreFileName(null);
    setRecoveryError(null);
    if (!keepNotice) setRecoveryNotice(null);
  }

  function handleVaultToggleInternal(next: boolean) {
    if (!vault) return;
    if (!next) {
      resetRecoveryPanels(false);
    }
    vault.onToggle(next);
  }

  function handlePassphraseInput(next: string) {
    if (!vault) return;
    // Clear stale recovery cards/notices whenever the user edits the passphrase.
    if (generatedBackup || recoveryNotice || recoveryError) {
      setGeneratedBackup(null);
      setDownloadedFile(false);
      setCopiedPhrase(false);
      setRecoveryNotice(null);
      setRecoveryError(null);
    }
    vault.onPassphraseChange(next);
  }

  async function handleCreateBackup() {
    if (!vault?.passphrase) {
      setRecoveryError("Enter your Vault passphrase first.");
      return;
    }
    setRecoveryBusy(true);
    setShowRestore(false);
    setRestorePhrase("");
    setRestoreJson(null);
    setRestoreFileName(null);
    setRecoveryError(null);
    setRecoveryNotice(null);
    setCopiedPhrase(false);
    setDownloadedFile(false);
    try {
      const backup = await createRecoveryBackup(vault.passphrase);
      setGeneratedBackup(backup);
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : "Could not create recovery backup.");
    } finally {
      setRecoveryBusy(false);
    }
  }

  function handleDownloadRecoveryFile() {
    if (!generatedBackup) return;
    const blob = new Blob([JSON.stringify(generatedBackup.file, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `skylocker-vault-recovery-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setDownloadedFile(true);
    setRecoveryNotice("Recovery file downloaded. Store both the .json file and your 12 words safely.");
  }

  async function handleCopyPhrase() {
    if (!generatedBackup) return;
    try {
      await navigator.clipboard.writeText(generatedBackup.phrase);
      setCopiedPhrase(true);
      setTimeout(() => setCopiedPhrase(false), 1800);
    } catch {
      setRecoveryError("Could not copy automatically. Select and copy the 12 words manually.");
    }
  }

  async function handlePickRecoveryFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setRestoreJson(text);
      setRestoreFileName(file.name);
      setRecoveryError(null);
    } catch {
      setRecoveryError("Could not read that recovery file.");
    }
    e.target.value = "";
  }

  async function handleRestoreBackup() {
    if (!vault || !restoreJson) {
      setRecoveryError("Choose your recovery .json file first.");
      return;
    }
    setRecoveryBusy(true);
    setRecoveryError(null);
    setRecoveryNotice(null);
    try {
      const recovered = await restoreFromRecoveryBackup(restoreJson, restorePhrase);
      vault.onToggle(true);
      vault.onPassphraseChange(recovered);
      // Clear any old backup creation card so UI state stays clean and unambiguous.
      resetRecoveryPanels(true);
      setRecoveryNotice("Vault unlocked from recovery backup.");
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : "Could not restore Vault.");
    } finally {
      setRecoveryBusy(false);
    }
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  function selectTheme(next: ThemeChoice) {
    setTheme(next);
    applyTheme(next);
  }

  const recoveryWords = generatedBackup ? generatedBackup.phrase.split(" ") : [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onClick={onClose}
      className="fixed inset-0 z-50 bg-[#0B0B0B]/65 backdrop-blur-xs flex justify-end"
    >
      <aside
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[400px] h-full bg-[var(--color-panel)] border-l border-[var(--color-border-subtle)] flex flex-col overflow-hidden shadow-2xl sl-slide-in"
      >
        {/* Fixed header */}
        <div className="shrink-0 flex items-center justify-between gap-3 px-5 sm:px-6 pt-5 pb-4 border-b border-[var(--color-border-subtle)]/60">
          <h2 className="font-display font-semibold text-2xl text-[var(--color-ink)]">
            Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-1.5 text-xs font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] cursor-pointer transition-colors"
          >
            Done
          </button>
        </div>

        {/* Scrollable body with stable gutter (never shifts when expanding sections) */}
        <div
          style={{ scrollbarGutter: "stable" }}
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-6 py-5 space-y-6 [scrollbar-width:thin] [scrollbar-color:rgba(255,255,255,0.16)_transparent]"
        >

          {/* Theme */}
          <div className="space-y-3 pb-5 border-b border-[var(--color-border-subtle)]">
            <div>
              <p className="text-sm font-medium text-[var(--color-ink)]">Theme</p>
              <p className="text-xs text-[var(--color-muted)]">Choose how SkyLocker looks.</p>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: "dark", label: "Dark", swatch: "bg-[#0B0B0B] border-[#2A2A2A]" },
                  { id: "light", label: "Light", swatch: "bg-[#F7F7F5] border-[#D4D4D0]" },
                  {
                    id: "system",
                    label: "System",
                    swatch:
                      "bg-gradient-to-br from-[#0B0B0B] from-50% to-[#F7F7F5] to-50% border-[#2A2A2A]",
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => selectTheme(opt.id)}
                  className={`rounded-[14px] border p-2.5 text-center space-y-2 transition-all cursor-pointer ${
                    theme === opt.id
                      ? "border-[#0A66F5] ring-2 ring-[#0A66F5]/40 bg-[#0A66F5]/10"
                      : "border-[var(--color-border-subtle)] bg-[var(--color-page)] hover:border-[#3A3A3A]"
                  }`}
                >
                  <span
                    className={`block h-8 w-full rounded-[8px] border ${opt.swatch}`}
                    aria-hidden="true"
                  />
                  <span className="block text-xs font-medium text-[var(--color-ink)]">
                    {opt.label}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Vault (Own Telegram only) */}
          {vault && vaultSettingsVisible ? (
            <div className="space-y-4 pb-5 border-b border-[var(--color-border-subtle)] min-w-0">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-0.5 min-w-0">
                  <p className="text-sm font-medium text-[var(--color-ink)]">
                    Vault (encrypt with your passphrase)
                  </p>
                  <p className="text-xs text-[var(--color-muted)] leading-relaxed">
                    Encrypts names and files in your browser before Telegram.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={vault.enabled}
                  onClick={() => handleVaultToggleInternal(!vault.enabled)}
                  className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                    vault.enabled ? "bg-[#0A66F5]" : "bg-[#2A2A2A]"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full bg-[#F2F2F2] transition-transform ${
                      vault.enabled ? "translate-x-6" : "translate-x-1"
                    }`}
                  />
                </button>
              </div>

              {vault.enabled ? (
                <div className="space-y-3.5 min-w-0">
                  {/* Passphrase input */}
                  <div className="flex items-stretch gap-2 min-w-0">
                    <input
                      type={showKey ? "text" : "password"}
                      value={vault.passphrase}
                      onChange={(e) => handlePassphraseInput(e.target.value)}
                      placeholder="Enter Vault passphrase"
                      autoComplete="off"
                      className="flex-1 min-w-0 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-sm text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey((v) => !v)}
                      className="shrink-0 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] hover:border-[#3A3A3A] cursor-pointer transition-colors"
                    >
                      {showKey ? "Hide" : "Show"}
                    </button>
                  </div>

                  <p className="rounded-[12px] border border-[#FFB020]/30 bg-[#FFB020]/10 px-3 py-2.5 text-xs leading-relaxed text-[#FFD59A]">
                    If you forget this password, you won&rsquo;t be able to open these files again.
                  </p>

                  {/* Auto-lock segmented timer bar */}
                  <div className="space-y-2 pt-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[var(--color-ink)]">
                        Auto-lock when idle
                      </span>
                      <span className="text-[11px] text-[var(--color-muted)] tabular-nums">
                        {vault.autoLockMinutes === 0
                          ? "Disabled"
                          : `After ${vault.autoLockMinutes} min`}
                      </span>
                    </div>
                    <div
                      role="group"
                      aria-label="Vault auto-lock timer"
                      className="grid grid-cols-4 gap-1 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] p-1"
                    >
                      {AUTO_LOCK_OPTIONS.map((opt) => {
                        const active = vault.autoLockMinutes === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => vault.onAutoLockChange(opt.value)}
                            className={`rounded-[9px] py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                              active
                                ? "bg-[#0A66F5] text-white shadow-xs"
                                : "text-[var(--color-muted)] hover:text-[var(--color-ink)] hover:bg-[#222222]"
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                      Clears your Vault passphrase from memory after inactivity.
                    </p>
                  </div>

                  {/* Recovery backup actions */}
                  <div className="grid grid-cols-2 gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={recoveryBusy || !vault.passphrase}
                      onClick={() => void handleCreateBackup()}
                      className="min-w-0 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs font-medium text-[var(--color-ink)] hover:bg-[#222222] disabled:opacity-45 disabled:hover:bg-[var(--color-page)] cursor-pointer disabled:cursor-not-allowed transition-colors"
                    >
                      {recoveryBusy && !showRestore ? "Working..." : "Create backup"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const next = !showRestore;
                        setShowRestore(next);
                        if (next) {
                          setGeneratedBackup(null);
                          setDownloadedFile(false);
                          setCopiedPhrase(false);
                          setRecoveryNotice(null);
                        }
                        setRecoveryError(null);
                      }}
                      className={`min-w-0 rounded-[12px] border px-3 py-2 text-xs font-medium cursor-pointer transition-colors ${
                        showRestore
                          ? "border-[#0A66F5]/60 bg-[#0A66F5]/15 text-[#9CC2FF]"
                          : "border-[var(--color-border-subtle)] bg-[var(--color-page)] text-[var(--color-muted)] hover:text-[var(--color-ink)] hover:bg-[#222222]"
                      }`}
                    >
                      {showRestore ? "Cancel restore" : "Restore backup"}
                    </button>
                  </div>

                  {/* 12-word generated recovery kit */}
                  {generatedBackup ? (
                    <div className="rounded-[16px] border border-[#0A66F5]/40 bg-[#0A66F5]/10 p-3.5 space-y-3 min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-xs font-medium text-[#F2F2F2] leading-snug">
                          Save these 12 words and download the recovery file:
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            setGeneratedBackup(null);
                            setDownloadedFile(false);
                            setCopiedPhrase(false);
                          }}
                          aria-label="Close recovery kit"
                          className="shrink-0 rounded-[8px] px-1.5 py-0.5 text-xs text-[#9A9A9A] hover:text-[#F2F2F2] hover:bg-white/10 cursor-pointer transition-colors"
                        >
                          ×
                        </button>
                      </div>

                      <ol className="grid grid-cols-3 gap-1.5 rounded-[12px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] p-2.5">
                        {recoveryWords.map((word, idx) => (
                          <li
                            key={`${idx}-${word}`}
                            className="flex items-center gap-1 rounded-[7px] bg-[#161616] px-2 py-1 text-[11px] min-w-0"
                          >
                            <span className="text-[#6E6E6E] tabular-nums shrink-0 text-[10px]">
                              {idx + 1}.
                            </span>
                            <span className="font-mono text-[#CFC6FF] truncate select-all">
                              {word}
                            </span>
                          </li>
                        ))}
                      </ol>

                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => void handleCopyPhrase()}
                          className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-2 text-xs font-medium text-[#F2F2F2] hover:bg-[#222222] cursor-pointer transition-colors"
                        >
                          {copiedPhrase ? "Copied ✓" : "Copy words"}
                        </button>
                        <button
                          type="button"
                          onClick={handleDownloadRecoveryFile}
                          className="rounded-[10px] bg-[#0A66F5] px-3 py-2 text-xs font-medium text-white hover:bg-[#0854cc] cursor-pointer transition-colors"
                        >
                          {downloadedFile ? "Downloaded ✓" : "Download .json"}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {/* Restore panel */}
                  {showRestore ? (
                    <div className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] p-3.5 space-y-2.5 min-w-0">
                      <input
                        ref={recoveryInputRef}
                        type="file"
                        accept="application/json,.json"
                        onChange={(e) => void handlePickRecoveryFile(e)}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => recoveryInputRef.current?.click()}
                        className="w-full rounded-[10px] border border-dashed border-[var(--color-border-subtle)] bg-[#0B0B0B]/60 px-3 py-2.5 text-xs text-[var(--color-muted)] hover:text-[var(--color-ink)] hover:border-[#3A3A3A] cursor-pointer truncate transition-colors"
                      >
                        {restoreFileName
                          ? `Selected: ${restoreFileName}`
                          : "Choose recovery .json file"}
                      </button>
                      <input
                        type="text"
                        value={restorePhrase}
                        onChange={(e) => setRestorePhrase(e.target.value)}
                        placeholder="Paste or type your 12-word phrase"
                        autoComplete="off"
                        className="w-full min-w-0 rounded-[10px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3 py-2 text-xs text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={recoveryBusy || !restoreJson || !restorePhrase.trim()}
                        onClick={() => void handleRestoreBackup()}
                        className="w-full rounded-[10px] bg-[#0A66F5] px-3 py-2 text-xs font-medium text-white hover:bg-[#0854cc] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed transition-colors"
                      >
                        {recoveryBusy ? "Unlocking..." : "Unlock Vault from backup"}
                      </button>
                    </div>
                  ) : null}

                  {recoveryError ? (
                    <p
                      role="alert"
                      className="rounded-[10px] border border-[#FF5C5C]/35 bg-[#FF5C5C]/10 px-3 py-2 text-xs text-[#FF9B9B]"
                    >
                      {recoveryError}
                    </p>
                  ) : null}
                  {recoveryNotice ? (
                    <p className="rounded-[10px] border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                      {recoveryNotice}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Storage */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium text-[var(--color-ink)]">Storage</p>
              <div className="flex items-center gap-3">
                <a
                  href={`${GITHUB_REPO_URL}/blob/main/docs/SELF_HOST_DOCKER.md`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[11px] font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] underline underline-offset-2 transition-colors"
                >
                  Self-host (Docker)
                </a>
                {onChangePassword ? (
                  <>
                    <a
                      href="/api/export/metadata"
                      download
                      className="text-[11px] font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] underline underline-offset-2 transition-colors"
                    >
                      Export (.json)
                    </a>
                    <a
                      href="/api/export/archive"
                      download
                      className="text-[11px] font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] underline underline-offset-2 transition-colors"
                    >
                      Export (.zip)
                    </a>
                  </>
                ) : null}
              </div>
            </div>
            <p className="text-xs text-[var(--color-ink)] tabular-nums">{storageLabel}</p>
            <p className="text-xs text-[var(--color-muted)]">{storageDetail}</p>
          </div>

          {/* Connected apps (API & WebDAV) */}
          {onChangePassword ? <ConnectedAppsPanel /> : null}

          {/* Account: Change password & Delete account */}
          {onChangePassword ? (
            <div className="pt-3 border-t border-[var(--color-border-subtle)]/60 space-y-2">
              <button
                type="button"
                onClick={() => {
                  setShowPwForm((v) => !v);
                  setPwError(null);
                  setPwNotice(null);
                }}
                aria-expanded={showPwForm}
                className="w-full py-1.5 flex items-center justify-between gap-2 text-left text-sm font-medium text-[var(--color-ink)] hover:text-white transition-colors cursor-pointer"
              >
                <span>Change password</span>
                <span className="text-[11px] font-normal text-[var(--color-muted)]">
                  {showPwForm ? "▴" : "▾"}
                </span>
              </button>
              {showPwForm ? (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setPwError(null);
                    setPwNotice(null);
                    if (newPw.length < 10) {
                      setPwError("New password must be at least 10 characters long.");
                      return;
                    }
                    if (newPw !== confirmPw) {
                      setPwError("New passwords do not match.");
                      return;
                    }
                    setPwBusy(true);
                    try {
                      await onChangePassword(curPw, newPw);
                      setCurPw("");
                      setNewPw("");
                      setConfirmPw("");
                      setPwNotice("Password updated. Other devices were signed out.");
                    } catch (err) {
                      setPwError(
                        err instanceof Error ? err.message : "Could not change password.",
                      );
                    } finally {
                      setPwBusy(false);
                    }
                  }}
                  className="space-y-2 pt-1"
                >
                  <input
                    type="password"
                    required
                    autoComplete="current-password"
                    value={curPw}
                    onChange={(e) => setCurPw(e.target.value)}
                    placeholder="Current password"
                    className="w-full rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none"
                  />
                  <input
                    type="password"
                    required
                    minLength={10}
                    autoComplete="new-password"
                    value={newPw}
                    onChange={(e) => setNewPw(e.target.value)}
                    placeholder="New password (min 10 chars)"
                    className="w-full rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none"
                  />
                  <input
                    type="password"
                    required
                    minLength={10}
                    autoComplete="new-password"
                    value={confirmPw}
                    onChange={(e) => setConfirmPw(e.target.value)}
                    placeholder="Confirm new password"
                    className="w-full rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none"
                  />
                  {pwError ? (
                    <p role="alert" className="text-[11px] text-[#FF9B9B]">
                      {pwError}
                    </p>
                  ) : null}
                  {pwNotice ? (
                    <p className="text-[11px] text-emerald-300">{pwNotice}</p>
                  ) : null}
                  <button
                    type="submit"
                    disabled={pwBusy}
                    className="w-full rounded-[10px] bg-[#0A66F5] px-3 py-2 text-xs font-medium text-[#F2F2F2] hover:bg-[#2577F7] disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    {pwBusy ? "Updating..." : "Update password"}
                  </button>
                </form>
              ) : null}

              {onDeleteAccount ? (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setShowDelForm((v) => !v);
                      setDelError(null);
                    }}
                    aria-expanded={showDelForm}
                    className="w-full py-1.5 flex items-center justify-between text-left text-xs font-medium text-[#FF9B9B]/90 hover:text-[#FFB3B3] transition-colors cursor-pointer"
                  >
                    <span>Delete account &amp; all data</span>
                    <span className="text-[11px] font-normal">{showDelForm ? "▴" : "▾"}</span>
                  </button>
                  {showDelForm ? (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        setDelError(null);
                        if (delText.trim() !== "DELETE") {
                          setDelError("Type DELETE exactly to confirm.");
                          return;
                        }
                        setDelBusy(true);
                        try {
                          await onDeleteAccount(delPw, delText.trim());
                        } catch (err) {
                          setDelError(
                            err instanceof Error ? err.message : "Could not delete account.",
                          );
                          setDelBusy(false);
                        }
                      }}
                      className="space-y-2 pt-1.5"
                    >
                      <p className="text-[11px] text-[#FF9B9B]/85 leading-relaxed">
                        Permanent and irreversible. Deletes your account, all files from both
                        storage channels, share links, folders, notes, and API keys.
                      </p>
                      <input
                        type="password"
                        required
                        value={delPw}
                        onChange={(e) => setDelPw(e.target.value)}
                        placeholder="Current password"
                        className="w-full rounded-[10px] border border-[#FF5C5C]/30 bg-[var(--color-page)] px-3 py-2 text-xs text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#FF5C5C] focus:outline-none"
                      />
                      <input
                        type="text"
                        required
                        value={delText}
                        onChange={(e) => setDelText(e.target.value)}
                        placeholder="Type DELETE to confirm"
                        className="w-full rounded-[10px] border border-[#FF5C5C]/30 bg-[var(--color-page)] px-3 py-2 text-xs font-mono text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#FF5C5C] focus:outline-none"
                      />
                      {delError ? (
                        <p role="alert" className="text-[11px] text-[#FF9B9B]">
                          {delError}
                        </p>
                      ) : null}
                      <button
                        type="submit"
                        disabled={delBusy || delText.trim() !== "DELETE"}
                        className="w-full rounded-[10px] bg-[#DC2626] px-3 py-2 text-xs font-semibold text-white hover:bg-[#B91C1C] disabled:opacity-45 cursor-pointer"
                      >
                        {delBusy ? "Deleting everything…" : "Permanently delete account"}
                      </button>
                    </form>
                  ) : null}
                </div>
              ) : (
                <div className="pt-1 flex items-center justify-between text-[11px] text-[var(--color-muted)]">
                  <span>Delete account</span>
                  <span>Disabled for owner</span>
                </div>
              )}
            </div>
          ) : null}

          {/* Self Host: Delete all SkyLocker channel contents */}
          {onWipeChannel ? (
            <div className="pt-3 border-t border-[var(--color-border-subtle)]/60">
              <button
                type="button"
                onClick={() => {
                  setShowDelForm((v) => !v);
                  setDelError(null);
                }}
                aria-expanded={showDelForm}
                className="w-full py-1.5 flex items-center justify-between text-left text-xs font-medium text-[#FF9B9B]/90 hover:text-[#FFB3B3] transition-colors cursor-pointer"
              >
                <span>Delete all channel contents</span>
                <span className="text-[11px] font-normal">{showDelForm ? "▴" : "▾"}</span>
              </button>
              {showDelForm ? (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setDelError(null);
                    if (delText.trim() !== "DELETE") {
                      setDelError("Type DELETE exactly to confirm.");
                      return;
                    }
                    setDelBusy(true);
                    try {
                      await onWipeChannel(delText.trim());
                      setDelText("");
                      setShowDelForm(false);
                    } catch (err) {
                      setDelError(
                        err instanceof Error ? err.message : "Could not delete channel contents.",
                      );
                    } finally {
                      setDelBusy(false);
                    }
                  }}
                  className="space-y-2 pt-1.5"
                >
                  <p className="text-[11px] text-[#FF9B9B]/85 leading-relaxed">
                    Permanent and irreversible. Deletes every SkyLocker-tagged file inside your
                    private <code className="font-mono">SkyLocker Drive</code> Telegram channel.
                    Your Telegram account itself is untouched.
                  </p>
                  <input
                    type="text"
                    required
                    value={delText}
                    onChange={(e) => setDelText(e.target.value)}
                    placeholder="Type DELETE to confirm"
                    className="w-full rounded-[10px] border border-[#FF5C5C]/30 bg-[var(--color-page)] px-3 py-2 text-xs font-mono text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#FF5C5C] focus:outline-none"
                  />
                  {delError ? (
                    <p role="alert" className="text-[11px] text-[#FF9B9B]">
                      {delError}
                    </p>
                  ) : null}
                  <button
                    type="submit"
                    disabled={delBusy || delText.trim() !== "DELETE"}
                    className="w-full rounded-[10px] bg-[#DC2626] px-3 py-2 text-xs font-semibold text-white hover:bg-[#B91C1C] disabled:opacity-45 cursor-pointer"
                  >
                    {delBusy ? "Deleting channel files…" : "Permanently delete channel contents"}
                  </button>
                </form>
              ) : null}
            </div>
          ) : null}

          {/* Advanced settings (subtle & collapsed by default) */}
          {cloudEncryptUpload || cloudEncryptedFolders || vault ? (
            <div className="pt-2 border-t border-[var(--color-border-subtle)]/60">
              <button
                type="button"
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
                className="w-full py-1.5 flex items-center justify-between gap-2 text-left text-[11px] font-medium text-[#7A7A7A] hover:text-[#B5B5B5] transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" className="h-3.5 w-3.5 opacity-75" aria-hidden="true">
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <span>Advanced settings</span>
                </span>
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className={`h-3 w-3 opacity-70 transition-transform ${showAdvanced ? "rotate-180" : ""}`}
                  aria-hidden="true"
                >
                  <path d="m6 9 6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>

              {showAdvanced ? (
                <div className="mt-2 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3.5 py-3 space-y-3.5">
                  {vault ? (
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-0.5 min-w-0">
                        <p className="text-xs font-medium text-[var(--color-ink)]">
                          Vault settings
                        </p>
                        <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                          Shows passphrase encryption, auto-lock timer, and 12-word recovery backup controls in Settings.
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={vaultSettingsVisible}
                        onClick={() => {
                          const next = !vaultSettingsVisible;
                          setVaultSettingsVisible(next);
                          try {
                            if (next) localStorage.setItem("skylocker_tg_vault_ui_enabled", "1");
                            else localStorage.removeItem("skylocker_tg_vault_ui_enabled");
                          } catch {
                            // ignore
                          }
                          if (!next && vault.enabled) {
                            handleVaultToggleInternal(false);
                          }
                        }}
                        className={`shrink-0 relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer ${
                          vaultSettingsVisible ? "bg-[#0A66F5]" : "bg-[#2C2C2C]"
                        }`}
                      >
                        <span
                          className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                            vaultSettingsVisible ? "translate-x-6" : "translate-x-1"
                          }`}
                        />
                      </button>
                    </div>
                  ) : null}
                  {showCloudShareLinks ? (
                    <div className="space-y-2.5 pt-3 border-t border-[var(--color-border-subtle)]">
                      <div className="flex items-start justify-between gap-2">
                        <div className="space-y-0.5 min-w-0">
                          <p className="text-xs font-medium text-[var(--color-ink)]">
                            Share links
                          </p>
                          <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                            View and revoke links created from your drive.
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={cloudLinksBusy}
                          onClick={() => void refreshCloudLinks()}
                          className="shrink-0 rounded-[9px] border border-[var(--color-border-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--color-ink)] hover:bg-white/5 disabled:opacity-50 cursor-pointer"
                        >
                          {cloudLinksBusy ? "Loading…" : cloudLinks ? "Refresh" : "Load links"}
                        </button>
                      </div>
                      {cloudLinksError ? (
                        <p className="text-[11px] text-[#FF9B9B]">{cloudLinksError}</p>
                      ) : null}
                      {cloudLinks ? (
                        cloudLinks.length === 0 ? (
                          <p className="text-[11px] text-[var(--color-muted)]">
                            No share links yet.
                          </p>
                        ) : (
                          <ul className="space-y-1.5 max-h-52 overflow-y-auto pr-0.5">
                            {cloudLinks.map((link) => {
                              const active =
                                !link.revoked &&
                                !link.expired &&
                                !link.limitReached &&
                                !link.restricted;
                              return (
                                <li
                                  key={link.id}
                                  className="flex items-center justify-between gap-2 rounded-[10px] border border-[var(--color-border-subtle)] bg-[#141414] px-2.5 py-2"
                                >
                                  <div className="min-w-0">
                                    <p className="text-[11px] font-medium text-[var(--color-ink)] truncate">
                                      {link.label || link.targetName}
                                    </p>
                                    <p className="text-[10px] text-[var(--color-muted)] truncate">
                                      {link.revoked
                                        ? "Revoked"
                                        : link.expired
                                          ? "Expired"
                                          : link.limitReached
                                            ? "Limit reached"
                                            : link.restricted
                                              ? "Restricted"
                                              : "Active"}
                                      {` · ${link.downloadCount}${link.maxDownloads ? `/${link.maxDownloads}` : ""} dl`}
                                    </p>
                                  </div>
                                  {active ? (
                                    <button
                                      type="button"
                                      disabled={cloudLinksBusy}
                                      onClick={() => void handleRevokeCloudLink(link)}
                                      className="shrink-0 rounded-[7px] border border-[#FF5C5C]/30 px-2 py-1 text-[10px] font-medium text-[#FF9B9B] hover:bg-[#FF5C5C]/15 disabled:opacity-50 cursor-pointer"
                                    >
                                      Revoke
                                    </button>
                                  ) : null}
                                </li>
                              );
                            })}
                          </ul>
                        )
                      ) : null}
                    </div>
                  ) : null}
                  {vault ? (
                    <div className="space-y-2.5 pt-3 border-t border-[var(--color-border-subtle)]">
                      <div className="flex items-start justify-between gap-2">
                        <div className="space-y-0.5 min-w-0">
                          <p className="text-xs font-medium text-[var(--color-ink)]">
                            SFTP, WebDAV &amp; rclone
                          </p>
                          <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                            Browser-only mode cannot open listening ports. Run the SkyLocker Docker container with your own bot token to mount your channel over SFTP (:2222), WebDAV, or HTTP API.
                          </p>
                        </div>
                        <a
                          href={`${GITHUB_REPO_URL}/blob/main/docs/SELF_HOST_DOCKER.md`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="shrink-0 text-[11px] font-medium text-[#7BAEFF] hover:underline pt-0.5"
                        >
                          Guide ↗
                        </a>
                      </div>
                    </div>
                  ) : null}
                  {vault ? (
                    <div className="space-y-3 pt-3 border-t border-[var(--color-border-subtle)]">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-medium text-[var(--color-ink)]">
                            External channels &amp; Teldrive
                          </p>
                          <a
                            href={`${GITHUB_REPO_URL}/blob/main/docs/TELDRIVE_IMPORT.md`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[11px] font-medium text-[#7BAEFF] hover:underline shrink-0"
                          >
                            Guide ↗
                          </a>
                        </div>
                        <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                          View, preview, and download files from existing Telegram or Teldrive channels (strictly read-only — new uploads always go to SkyLocker Drive).
                        </p>
                      </div>

                      {extChannels.length > 0 ? (
                        <ul className="space-y-1.5">
                          {extChannels.map((c) => (
                            <li
                              key={c.channelId}
                              className="flex items-center justify-between gap-2 rounded-[9px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-2.5 py-1.5 text-xs"
                            >
                              <span className="truncate text-[var(--color-ink)]">{c.title}</span>
                              <button
                                type="button"
                                onClick={() => {
                                  const next = extChannels.filter((x) => x.channelId !== c.channelId);
                                  setExtChannels(next);
                                  saveExternalChannelConfigs(next);
                                  onExternalChannelsChanged?.();
                                }}
                                className="shrink-0 text-[11px] text-[#FF9B9B] hover:text-[#FFB8B8] cursor-pointer"
                              >
                                Remove
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}

                      <button
                        type="button"
                        disabled={extBusy}
                        onClick={async () => {
                          setExtBusy(true);
                          setExtError(null);
                          try {
                            setAvailChannels(await listAvailableExternalChannels());
                          } catch (err) {
                            setExtError(
                              err instanceof Error ? err.message : "Could not load Telegram channels.",
                            );
                          } finally {
                            setExtBusy(false);
                          }
                        }}
                        className="w-full rounded-[9px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-2 text-xs font-medium text-[var(--color-ink)] hover:bg-[#222228] disabled:opacity-50 cursor-pointer"
                      >
                        {extBusy ? "Scanning channels…" : "Choose existing channel"}
                      </button>

                      {extError ? (
                        <p role="alert" className="text-[11px] text-[#FF9B9B]">
                          {extError}
                        </p>
                      ) : null}
                      {extNotice ? (
                        <p className="text-[11px] text-emerald-300">{extNotice}</p>
                      ) : null}

                      <div className="pt-2 border-t border-[var(--color-border-subtle)]/70 space-y-1.5">
                        <input
                          ref={teldriveJsonInputRef}
                          type="file"
                          accept="application/json,.json"
                          className="hidden"
                          onChange={async (e) => {
                            const file = e.target.files?.[0];
                            e.target.value = "";
                            if (!file) return;
                            setExtError(null);
                            setExtNotice(null);
                            try {
                              const entries = parseTeldriveMetadataJson(await file.text());
                              saveTeldriveMetadata(entries);
                              setExtMetaCount(entries.length);
                              setExtNotice(`Imported ${entries.length} Teldrive metadata entries.`);
                              onExternalChannelsChanged?.();
                            } catch (err) {
                              setExtError(
                                err instanceof Error ? err.message : "Could not parse Teldrive JSON.",
                              );
                            }
                          }}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => teldriveJsonInputRef.current?.click()}
                            className="flex-1 rounded-[9px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#222228] cursor-pointer"
                          >
                            Import Teldrive JSON{extMetaCount > 0 ? ` (${extMetaCount})` : ""}
                          </button>
                          {extMetaCount > 0 ? (
                            <button
                              type="button"
                              onClick={() => {
                                saveTeldriveMetadata([]);
                                setExtMetaCount(0);
                                setExtNotice("Cleared Teldrive metadata.");
                                onExternalChannelsChanged?.();
                              }}
                              className="shrink-0 rounded-[9px] border border-[#FF5C5C]/30 px-2.5 py-1.5 text-[11px] text-[#FF9B9B] hover:bg-[#FF5C5C]/15 cursor-pointer"
                            >
                              Clear
                            </button>
                          ) : null}
                        </div>

                        {/* Phase 3: Optional in-memory Teldrive encryption keys */}
                        <div className="pt-2 border-t border-[var(--color-border-subtle)]/60 space-y-1.5">
                          <p className="text-[11px] font-medium text-[var(--color-ink)]">
                            Teldrive encryption key (in-memory only)
                          </p>
                          <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                            Only needed if you manually enabled <code className="font-mono">encryption.keys</code> in Teldrive. Cleared when you refresh the tab.
                          </p>
                          <div className="grid grid-cols-[60px_1fr_auto] gap-1.5">
                            <input
                              type="number"
                              min={1}
                              value={tdKeyVersion}
                              onChange={(e) => setTdKeyVersion(e.target.value)}
                              aria-label="Key version"
                              placeholder="v1"
                              className="min-w-0 rounded-[8px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-2 py-1.5 text-xs text-[var(--color-ink)]"
                            />
                            <input
                              type="password"
                              value={tdKeySecret}
                              onChange={(e) => setTdKeySecret(e.target.value)}
                              placeholder="Paste key secret"
                              autoComplete="off"
                              className="min-w-0 rounded-[8px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-2.5 py-1.5 text-xs text-[var(--color-ink)]"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setExtError(null);
                                try {
                                  setTeldriveEncryptionKey(Number(tdKeyVersion), tdKeySecret);
                                  setTdKeySecret("");
                                  setTdKeyVersions(listTeldriveKeyVersions());
                                  setExtNotice(`Loaded Teldrive key v${tdKeyVersion} in memory.`);
                                } catch (err) {
                                  setExtError(
                                    err instanceof Error ? err.message : "Invalid key version.",
                                  );
                                }
                              }}
                              className="rounded-[8px] border border-[#0A66F5]/45 bg-[#0A66F5]/15 px-2.5 py-1.5 text-[11px] font-medium text-[#9CC2FF] cursor-pointer"
                            >
                              Set
                            </button>
                          </div>
                          {tdKeyVersions.length > 0 ? (
                            <div className="flex items-center justify-between text-[11px] text-emerald-300">
                              <span>Loaded: {tdKeyVersions.map((v) => `v${v}`).join(", ")}</span>
                              <button
                                type="button"
                                onClick={() => {
                                  clearTeldriveEncryptionKeys();
                                  setTdKeyVersions([]);
                                  setExtNotice("Cleared in-memory Teldrive keys.");
                                }}
                                className="text-[#FF9B9B] hover:underline cursor-pointer"
                              >
                                Clear keys
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>

                      {availChannels ? (
                        availChannels.length === 0 ? (
                          <p className="text-[11px] text-[var(--color-muted)]">
                            No other Telegram channels found in your account.
                          </p>
                        ) : (
                          <ul className="max-h-40 overflow-y-auto divide-y divide-[var(--color-border-subtle)]/70 rounded-[9px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] [scrollbar-width:thin]">
                            {availChannels.map((ch) => {
                              const connected = extChannels.some((e) => e.channelId === ch.channelId);
                              return (
                                <li
                                  key={ch.channelId}
                                  className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs"
                                >
                                  <span className="truncate text-[var(--color-ink)]">{ch.title}</span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const next = connected
                                        ? extChannels.filter((e) => e.channelId !== ch.channelId)
                                        : [
                                            ...extChannels,
                                            {
                                              channelId: ch.channelId,
                                              accessHash: ch.accessHash,
                                              title: ch.title,
                                              kind: "teldrive" as const,
                                              addedAt: Date.now(),
                                            },
                                          ];
                                      setExtChannels(next);
                                      saveExternalChannelConfigs(next);
                                      onExternalChannelsChanged?.();
                                    }}
                                    className={`shrink-0 rounded-[7px] px-2.5 py-1 text-[11px] font-medium cursor-pointer ${
                                      connected
                                        ? "border border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
                                        : "border border-[#0A66F5]/45 bg-[#0A66F5]/15 text-[#9CC2FF]"
                                    }`}
                                  >
                                    {connected ? "Added" : "Add"}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )
                      ) : null}
                    </div>
                  ) : null}
                  {cloudEncryptUpload ? (
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-0.5 min-w-0">
                        <p className="text-xs font-medium text-[var(--color-ink)]">
                          Encrypt &amp; upload files
                        </p>
                        <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                          Shows a small lock icon before Upload file to encrypt individual files in your browser first.
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={cloudEncryptUpload.enabled}
                        onClick={() => cloudEncryptUpload.onToggle(!cloudEncryptUpload.enabled)}
                        className={`shrink-0 relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer ${
                          cloudEncryptUpload.enabled ? "bg-[#0A66F5]" : "bg-[#2C2C2C]"
                        }`}
                      >
                        <span
                          className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                            cloudEncryptUpload.enabled ? "translate-x-6" : "translate-x-1"
                          }`}
                        />
                      </button>
                    </div>
                  ) : null}

                  {cloudEncryptedFolders ? (
                    <div className="space-y-2.5 pt-3 border-t border-[var(--color-border-subtle)]">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-0.5 min-w-0">
                          <p className="text-xs font-medium text-[var(--color-ink)]">
                            Encrypted folders
                          </p>
                          <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                            Enables creating passphrase-locked folders with recovery kits. When off, existing encrypted folders are hidden.
                          </p>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={cloudEncryptedFolders.enabled}
                          onClick={() => cloudEncryptedFolders.onToggle(!cloudEncryptedFolders.enabled)}
                          className={`shrink-0 relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer ${
                            cloudEncryptedFolders.enabled ? "bg-[#0A66F5]" : "bg-[#2C2C2C]"
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                              cloudEncryptedFolders.enabled ? "translate-x-6" : "translate-x-1"
                            }`}
                          />
                        </button>
                      </div>
                      {cloudEncryptedFolders.enabled ? (
                        <div className="flex items-start justify-between gap-3 pt-1">
                          <div className="space-y-0.5 min-w-0">
                            <p className="text-xs font-medium text-[var(--color-ink)]">
                              Hide encrypted folders
                            </p>
                            <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                              Temporarily hides encrypted folders and their files from your Drive.
                            </p>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={cloudEncryptedFolders.hidden}
                            onClick={() => cloudEncryptedFolders.onToggleHidden(!cloudEncryptedFolders.hidden)}
                            className={`shrink-0 relative inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer ${
                              cloudEncryptedFolders.hidden ? "bg-[#0A66F5]" : "bg-[#2C2C2C]"
                            }`}
                          >
                            <span
                              className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                                cloudEncryptedFolders.hidden ? "translate-x-6" : "translate-x-1"
                              }`}
                            />
                          </button>
                        </div>
                      ) : null}
                      {cloudEncryptedFolders.unlockedCount > 0 ? (
                        <button
                          type="button"
                          onClick={cloudEncryptedFolders.onLockAll}
                          className="w-full rounded-[10px] border border-[#0A66F5]/35 bg-[#0A66F5]/12 px-3 py-2 text-xs font-medium text-[#9CC2FF] hover:bg-[#0A66F5]/22 transition-colors cursor-pointer"
                        >
                          Lock all encrypted folders ({cloudEncryptedFolders.unlockedCount} unlocked)
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Fixed footer */}
        <div className="shrink-0 px-5 sm:px-6 pt-4 pb-5 border-t border-[var(--color-border-subtle)] space-y-2.5 bg-[var(--color-panel)]">
          <div className="grid grid-cols-2 gap-2">
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#222222] transition-colors"
            >
              <GitHubIcon className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Open source</span>
            </a>
            <a
              href={SUPPORT_PAGE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#222222] transition-colors"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true">
                <path d="M12 21.35 10.55 20.03C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35Z" />
              </svg>
              <span className="truncate">Support via UPI</span>
            </a>
          </div>
          <button
            type="button"
            disabled={signingOut}
            onClick={onSignOut}
            className="w-full rounded-[14px] border border-[#FF5C5C]/35 bg-[#FF5C5C]/10 px-4 py-3 text-sm font-medium text-[#FF8A8A] hover:bg-[#FF5C5C]/20 disabled:opacity-50 transition-colors cursor-pointer"
          >
            {signingOut ? "Signing out..." : "Sign out"}
          </button>
        </div>
      </aside>
    </div>
  );
}
