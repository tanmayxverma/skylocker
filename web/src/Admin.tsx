import { useCallback, useEffect, useState } from "react";
import { PromptModal, type PromptModalState } from "./ui/PromptModal.tsx";
import {
  adminBlockFile,
  adminClearFileReview,
  adminCreateInvite,
  adminDeleteFile,
  adminGetUserFiles,
  adminSetUserQuota,
  adminTestBots,
  adminWarnUser,
  fetchAdminOverview,
  setUserBlocked,
  type AdminFile,
  type AdminOverview,
  type AdminUser,
  type AdminUserFile,
  type BotTestResult,
} from "./api.ts";

interface AdminProps {
  onBack: () => void;
  onLogout: () => Promise<void>;
  loggingOut: boolean;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export default function Admin({ onBack, onLogout, loggingOut }: AdminProps) {
  const [data, setData] = useState<AdminOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<PromptModalState | null>(null);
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
  const [newInviteCode, setNewInviteCode] = useState<string | null>(null);
  const [userSort, setUserSort] = useState<"largest" | "newest" | "oldest" | "az" | "za">("largest");
  const [selectedUser, setSelectedUser] = useState<AdminUser | null>(null);
  const [selectedUserFiles, setSelectedUserFiles] = useState<AdminUserFile[]>([]);
  const [userFilesLoading, setUserFilesLoading] = useState(false);
  const [warnText, setWarnText] = useState("");
  const [botTestResults, setBotTestResults] = useState<BotTestResult[] | null>(null);
  const [botTesting, setBotTesting] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);

  async function handleTestBots() {
    setBotTesting(true);
    setError(null);
    try {
      const results = await adminTestBots();
      setBotTestResults(results);
      const okCount = results.filter((r) => r.ok).length;
      setNotice(`Tested ${results.length} bot(s): ${okCount} OK.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not test bots.");
    } finally {
      setBotTesting(false);
    }
  }

  async function openUserDetail(u: AdminUser) {
    setSelectedUser(u);
    setSelectedUserFiles([]);
    setWarnText("");
    setUserFilesLoading(true);
    try {
      setSelectedUserFiles(await adminGetUserFiles(u.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load user files.");
    } finally {
      setUserFilesLoading(false);
    }
  }

  async function handleSendWarning() {
    if (!selectedUser || !warnText.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await adminWarnUser(selectedUser.id, warnText.trim());
      setNotice(`Warning sent to ${selectedUser.email}.`);
      setWarnText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send warning.");
    } finally {
      setBusy(false);
    }
  }

  async function handleKillSwitchFile(fileId: number, block: boolean) {
    setBusy(true);
    setError(null);
    try {
      await adminBlockFile(fileId, block);
      setSelectedUserFiles((prev) =>
        prev.map((f) => (f.id === fileId ? { ...f, shareBlocked: block ? 1 : 0 } : f)),
      );
      setNotice(block ? "File sharing blocked & links revoked." : "File sharing restored.");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update file block status.");
    } finally {
      setBusy(false);
    }
  }

  const load = useCallback(async () => {
    try {
      const overview = await fetchAdminOverview();
      setData(overview);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load admin panel.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCreateInvite() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const code = await adminCreateInvite();
      setNewInviteCode(code);
      setNotice("Created a one-time invite code.");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create invite.");
    } finally {
      setBusy(false);
    }
  }

  function handleChangeQuota(user: AdminUser) {
    const currentGb = user.quotaBytes <= 0 ? 0 : Math.max(1, Math.round(user.quotaBytes / (1024 * 1024 * 1024)));
    setModal({
      mode: "prompt",
      title: `Change quota for ${user.email}`,
      description: "Enter 0 for unlimited storage, or a limit in GB (1–1000).",
      initialValue: String(currentGb),
      placeholder: "0 for unlimited",
      confirmLabel: "Update quota",
      onSubmit: async (raw) => {
        const quotaGb = Number(raw);
        if (!Number.isFinite(quotaGb) || quotaGb < 0 || quotaGb > 1000) {
          setError("Quota must be 0 (unlimited) or between 1 and 1000 GB.");
          return;
        }
        setError(null);
        setNotice(null);
        setBusy(true);
        try {
          await adminSetUserQuota(user.id, quotaGb);
          setNotice(
            quotaGb === 0
              ? `Set ${user.email} to unlimited storage.`
              : `Updated quota for ${user.email} to ${quotaGb} GB.`,
          );
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not update quota.");
        } finally {
          setBusy(false);
        }
      },
    });
  }

  function handleToggleBlock(user: AdminUser) {
    const nextBlocked = !user.blocked;
    setModal({
      mode: "confirm",
      title: nextBlocked ? `Block "${user.email}"?` : `Unblock "${user.email}"?`,
      description: nextBlocked ? "They will be logged out immediately." : undefined,
      confirmLabel: nextBlocked ? "Block user" : "Unblock user",
      danger: nextBlocked,
      onSubmit: async () => {
        setError(null);
        setNotice(null);
        setBusy(true);
        try {
          await setUserBlocked(user.id, nextBlocked);
          setNotice(nextBlocked ? `Blocked ${user.email}.` : `Unblocked ${user.email}.`);
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Action failed.");
        } finally {
          setBusy(false);
        }
      },
    });
  }

  async function handleClearReview(file: AdminFile) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await adminClearFileReview(file.id);
      setNotice(`Marked "${file.name}" as reviewed. Sharing is allowed again.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not clear review hold.");
    } finally {
      setBusy(false);
    }
  }

  function handleDeleteFile(file: AdminFile) {
    setModal({
      mode: "confirm",
      title: `Delete "${file.name}"?`,
      description: `Owned by ${file.ownerEmail}. This removes it from BOTH Telegram channels.`,
      confirmLabel: "Delete file",
      danger: true,
      onSubmit: async () => {
        setError(null);
        setNotice(null);
        setBusy(true);
        try {
          await adminDeleteFile(file.id);
          setNotice(`Deleted "${file.name}".`);
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not delete file.");
        } finally {
          setBusy(false);
        }
      },
    });
  }

  return (
    <div className="min-h-screen bg-[var(--color-page)] text-[var(--color-ink)] flex flex-col">
      <header className="border-b border-[var(--color-border-subtle)] bg-[var(--color-panel)]">
        <div className="max-w-5xl mx-auto px-5 py-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="font-display font-semibold tracking-tight text-lg text-[var(--color-ink)]">
              SkyLocker Admin
            </span>
            <button
              type="button"
              onClick={onBack}
              className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] cursor-pointer"
            >
              Back to files
            </button>
          </div>
          <button
            type="button"
            onClick={() => void onLogout()}
            disabled={loggingOut}
            className="rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-1.5 text-xs font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] hover:bg-[#242424] disabled:opacity-50 cursor-pointer"
          >
            Log out
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-5 py-6 space-y-5">
        {notice ? (
          <div className="flex items-center justify-between gap-3 rounded-[12px] border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-300">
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
            className="flex items-center justify-between gap-3 rounded-[12px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-4 py-2.5 text-xs text-[#FF9B9B]"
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

        {loading || !data ? (
          <div className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-8 text-center text-sm text-[var(--color-muted)]">
            Loading admin overview...
          </div>
        ) : (
          <>
            <section className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-[var(--color-ink)]">Invite codes</h2>
                  <p className="text-xs text-[var(--color-muted)]">
                    {data.invites
                      ? `${data.invites.unused} unused · ${data.invites.total} total`
                      : "Generate one-time invite codes for new accounts."}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleCreateInvite()}
                  className="rounded-[10px] bg-[#0A66F5] px-3.5 py-2 text-xs font-medium text-[#F2F2F2] hover:bg-[#0A66F5]/90 disabled:opacity-50 cursor-pointer"
                >
                  + Generate invite
                </button>
              </div>
              {newInviteCode ? (
                <div className="rounded-[12px] border border-emerald-500/30 bg-emerald-500/10 p-2.5 flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={newInviteCode}
                    className="flex-1 rounded-[8px] border border-emerald-500/30 bg-[#0B0B0B] px-2.5 py-1.5 text-xs font-mono text-[#F2F2F2]"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(newInviteCode);
                      setNotice("Invite code copied to clipboard.");
                    }}
                    className="rounded-[8px] bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-[#0B0B0B] hover:bg-emerald-400 cursor-pointer"
                  >
                    Copy
                  </button>
                </div>
              ) : null}
            </section>

            {data.stats ? (
              <section className="space-y-4">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-4 space-y-1">
                    <p className="text-[11px] text-[var(--color-muted)] uppercase tracking-wider">Users</p>
                    <p className="text-2xl font-display font-semibold tabular-nums">{data.stats.totalUsers}</p>
                  </div>
                  <div className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-4 space-y-1">
                    <p className="text-[11px] text-[var(--color-muted)] uppercase tracking-wider">Total storage</p>
                    <p className="text-2xl font-display font-semibold tabular-nums">{formatSize(data.stats.totalBytes)}</p>
                  </div>
                  <div className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-4 space-y-1">
                    <p className="text-[11px] text-[var(--color-muted)] uppercase tracking-wider">Total files</p>
                    <p className="text-2xl font-display font-semibold tabular-nums">{data.stats.totalFiles}</p>
                  </div>
                  <div className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-4 space-y-1">
                    <p className="text-[11px] text-[var(--color-muted)] uppercase tracking-wider">Today / 7d</p>
                    <p className="text-lg font-display font-semibold tabular-nums">
                      {formatSize(data.stats.bytesToday)}
                      <span className="text-xs font-normal text-[var(--color-muted)]">
                        {" "}
                        / {formatSize(data.stats.bytesThisWeek)}
                      </span>
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                  <div className="lg:col-span-2 rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-muted)]">
                        Uploads (last 30 days)
                      </h3>
                      <span className="text-[11px] text-[var(--color-muted)]">By size</span>
                    </div>
                    <div className="flex items-end gap-1 h-24">
                      {(() => {
                        const max = Math.max(1, ...data.stats.dailyUploads.map((d) => d.bytes));
                        return data.stats.dailyUploads.map((d) => {
                          const pct = Math.max(d.bytes > 0 ? 6 : 2, Math.round((d.bytes / max) * 100));
                          return (
                            <div
                              key={d.date}
                              title={`${d.date}: ${formatSize(d.bytes)} (${d.count} files)`}
                              className="flex-1 rounded-t bg-[#0A66F5]/75 hover:bg-[#0A66F5] transition-colors"
                              style={{ height: `${pct}%` }}
                            />
                          );
                        });
                      })()}
                    </div>
                  </div>
                  <div className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-4 space-y-3">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-muted)]">
                      By type (metadata)
                    </h3>
                    {(() => {
                      const palette = ["#0A66F5", "#CFC6FF", "#FF8A2A", "#FF7DA8", "#FFD59A", "#52525B"];
                      const total = Math.max(1, data.stats!.totalBytes);
                      const r = 36;
                      const c = 2 * Math.PI * r;
                      let offset = 0;
                      const items = data.stats!.categoryBreakdown.map((item, idx) => {
                        const frac = data.stats!.totalBytes > 0 ? item.bytes / total : 0;
                        const len = frac * c;
                        const seg = { ...item, color: palette[idx % palette.length]!, len, offset, pct: Math.round(frac * 100) };
                        offset += len;
                        return seg;
                      });
                      return (
                        <div className="flex items-center gap-4">
                          <svg viewBox="0 0 96 96" className="h-24 w-24 shrink-0 -rotate-90" aria-label="Storage breakdown by file type">
                            <circle cx="48" cy="48" r={r} fill="none" stroke="#24242A" strokeWidth="10" />
                            {data.stats!.totalBytes > 0
                              ? items.map((seg) =>
                                  seg.len > 0 ? (
                                    <circle
                                      key={seg.label}
                                      cx="48"
                                      cy="48"
                                      r={r}
                                      fill="none"
                                      stroke={seg.color}
                                      strokeWidth="10"
                                      strokeDasharray={`${seg.len} ${c}`}
                                      strokeDashoffset={-seg.offset}
                                    />
                                  ) : null,
                                )
                              : null}
                          </svg>
                          <div className="flex-1 min-w-0 space-y-1 text-[11px]">
                            {items.map((seg) => (
                              <div key={seg.label} className="flex items-center justify-between gap-2">
                                <span className="flex items-center gap-1.5 truncate text-[var(--color-ink)]">
                                  <span
                                    className="h-2 w-2 rounded-full shrink-0"
                                    style={{ backgroundColor: seg.color }}
                                    aria-hidden="true"
                                  />
                                  {seg.label}
                                </span>
                                <span className="text-[var(--color-muted)] tabular-nums shrink-0">
                                  {formatSize(seg.bytes)} ({seg.pct}%)
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                </div>

                {data.botPool && data.botPool.length > 0 ? (
                  <div className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-muted)]">
                          Bot pool ({data.botPool.length})
                        </h3>
                        <p className="text-[11px] text-[var(--color-muted)]">
                          Add comma-separated <code className="font-mono">BOT_TOKENS</code> in <code className="font-mono">.env</code> for parallel speed. New bots from @BotFather may be throttled for ~24 hours.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {data.botPool.map((b) => (
                          <span
                            key={b.id}
                            className={`rounded-full px-2.5 py-1 text-[11px] font-medium border ${
                              b.cooldownSec > 0
                                ? "border-[#FFB020]/35 bg-[#FFB020]/10 text-[#FFD59A]"
                                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                            }`}
                          >
                            {b.id} · {b.cooldownSec > 0 ? `wait ${b.cooldownSec}s` : `${b.inFlight} active`}
                            {b.warm ? " · warm" : ""}
                          </span>
                        ))}
                        <button
                          type="button"
                          disabled={botTesting}
                          onClick={() => void handleTestBots()}
                          className="rounded-[8px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-ink)] hover:bg-[#24242A] disabled:opacity-50 cursor-pointer"
                        >
                          {botTesting ? "Testing…" : "Test bots (getMe)"}
                        </button>
                      </div>
                    </div>
                    {botTestResults ? (
                      <div className="flex flex-wrap gap-1.5 pt-1 border-t border-[var(--color-border-subtle)]">
                        {botTestResults.map((r) => (
                          <span
                            key={r.id}
                            title={r.error || (r.username ? `@${r.username}` : "OK")}
                            className={`rounded-full px-2.5 py-1 text-[11px] border tabular-nums ${
                              r.ok
                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                : "border-[#FF5C5C]/30 bg-[#FF5C5C]/10 text-[#FF9B9B]"
                            }`}
                          >
                            {r.id}: {r.ok ? `OK${r.username ? ` · @${r.username}` : ""} · ${r.latencyMs}ms` : `Invalid · ${r.latencyMs}ms`}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </section>
            ) : null}

            <section className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--color-border-subtle)] flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-muted)]">
                  Users ({data.users.length})
                </h2>
                <select
                  value={userSort}
                  onChange={(e) => setUserSort(e.target.value as typeof userSort)}
                  className="rounded-[8px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1 text-[11px] text-[var(--color-ink)]"
                >
                  <option value="largest">Sort: Largest storage</option>
                  <option value="newest">Sort: Newest joined</option>
                  <option value="oldest">Sort: Oldest joined</option>
                  <option value="az">Sort: A–Z</option>
                  <option value="za">Sort: Z–A</option>
                </select>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[var(--color-border-subtle)] text-[var(--color-muted)]">
                      <th className="px-4 py-2 font-medium">Email</th>
                      <th className="px-4 py-2 font-medium">Role</th>
                      <th className="px-4 py-2 font-medium">Files</th>
                      <th className="px-4 py-2 font-medium">Storage</th>
                      <th className="px-4 py-2 font-medium">Status</th>
                      <th className="px-4 py-2 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--color-border-subtle)]">
                    {[...data.users]
                      .sort((a, b) => {
                        if (userSort === "largest") return b.usedBytes - a.usedBytes;
                        if (userSort === "newest") return b.createdAt - a.createdAt;
                        if (userSort === "oldest") return a.createdAt - b.createdAt;
                        if (userSort === "az") return a.email.localeCompare(b.email);
                        return b.email.localeCompare(a.email);
                      })
                      .map((u) => (
                      <tr key={u.id} className="hover:bg-[#1C1C22]/50">
                        <td className="px-4 py-2 font-medium text-[var(--color-ink)]">
                          <button
                            type="button"
                            onClick={() => void openUserDetail(u)}
                            className="hover:text-[#7BAEFF] hover:underline cursor-pointer text-left"
                          >
                            {u.email}
                          </button>
                        </td>
                        <td className="px-4 py-2 capitalize text-[var(--color-muted)]">
                          {u.role}
                        </td>
                        <td className="px-4 py-2 text-[var(--color-muted)] tabular-nums">
                          {u.fileCount}
                        </td>
                        <td className="px-4 py-2 text-[var(--color-muted)] whitespace-nowrap tabular-nums">
                          {formatSize(u.usedBytes)} / {u.quotaBytes <= 0 ? "Unlimited" : formatSize(u.quotaBytes)}
                        </td>
                        <td className="px-4 py-2">
                          {u.blocked ? (
                            <span className="rounded-full bg-[#FF5C5C]/15 border border-[#FF5C5C]/30 px-2 py-0.5 text-[11px] font-medium text-[#FF8A8A]">
                              Blocked
                            </span>
                          ) : (
                            <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                              Active
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2 text-right whitespace-nowrap space-x-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleChangeQuota(u)}
                            className="rounded-[8px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] cursor-pointer disabled:opacity-50"
                          >
                            Quota
                          </button>
                          {u.role !== "owner" ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleToggleBlock(u)}
                              className={`rounded-[8px] border px-2.5 py-1 text-xs font-medium cursor-pointer disabled:opacity-50 ${
                                u.blocked
                                  ? "border-[var(--color-border-subtle)] bg-[var(--color-page)] text-[var(--color-ink)] hover:bg-[#242424]"
                                  : "border-[#FF5C5C]/30 bg-[#FF5C5C]/10 text-[#FF8A8A] hover:bg-[#FF5C5C]/20"
                              }`}
                            >
                              {u.blocked ? "Unblock" : "Block"}
                            </button>
                          ) : (
                            <span className="text-[11px] text-[var(--color-muted)]">Owner</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--color-border-subtle)]">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-muted)]">
                  Reports ({data.reports.length})
                </h2>
              </div>
              {data.reports.length === 0 ? (
                <div className="p-4 text-xs text-[var(--color-muted)]">No reports yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-[var(--color-border-subtle)] text-[var(--color-muted)]">
                        <th className="px-4 py-2 font-medium">File</th>
                        <th className="px-4 py-2 font-medium">Owner</th>
                        <th className="px-4 py-2 font-medium">Reason</th>
                        <th className="px-4 py-2 font-medium">Time</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border-subtle)]">
                      {data.reports.map((r) => (
                        <tr key={r.id}>
                          <td className="px-4 py-2 font-medium text-[var(--color-ink)]">
                            {r.fileName}
                            {typeof r.uniqueReporters === "number" && r.uniqueReporters > 0 ? (
                              <span
                                className="ml-2 rounded-full bg-[#FF5C5C]/15 border border-[#FF5C5C]/30 px-2 py-0.5 text-[10px] font-medium text-[#FF8A8A] tabular-nums"
                                title="Unique active reporters for this file"
                              >
                                {r.uniqueReporters} unique
                              </span>
                            ) : null}
                          </td>
                          <td className="px-4 py-2 text-[var(--color-muted)]">
                            {r.ownerEmail}
                          </td>
                          <td className="px-4 py-2 text-[var(--color-ink)]/85">{r.reason}</td>
                          <td className="px-4 py-2 text-[var(--color-muted)] whitespace-nowrap tabular-nums">
                            {new Date(r.createdAt).toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="rounded-[16px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--color-border-subtle)] flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-muted)]">
                  Recent uploads ({data.files.length})
                </h2>
                {data.files.length > 10 ? (
                  <button
                    type="button"
                    onClick={() => setShowAllFiles((v) => !v)}
                    className="rounded-[8px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-ink)] hover:bg-[#24242A] cursor-pointer"
                  >
                    {showAllFiles ? "Show latest 10" : `View all (${data.files.length})`}
                  </button>
                ) : null}
              </div>
              {data.files.length === 0 ? (
                <div className="p-4 text-xs text-[var(--color-muted)]">No files stored yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-[var(--color-border-subtle)] text-[var(--color-muted)]">
                        <th className="px-4 py-2 font-medium">Name</th>
                        <th className="px-4 py-2 font-medium">Owner</th>
                        <th className="px-4 py-2 font-medium">Size</th>
                        <th className="px-4 py-2 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border-subtle)]">
                      {(showAllFiles ? data.files : data.files.slice(0, 10)).map((f) => (
                        <tr key={f.id}>
                          <td className="px-4 py-2 font-medium text-[var(--color-ink)] max-w-[260px] truncate">
                            {f.name}
                            {f.status === "deleting" ? (
                              <span className="ml-2 rounded-full bg-[#FFB020]/15 border border-[#FFB020]/30 px-2 py-0.5 text-[10px] font-medium text-[#FFD59A]">
                                Deleting
                              </span>
                            ) : null}
                            {f.shareBlocked ? (
                              <span className="ml-2 rounded-full bg-[#FF5C5C]/15 border border-[#FF5C5C]/30 px-2 py-0.5 text-[10px] font-medium text-[#FF8A8A]">
                                Reported
                              </span>
                            ) : null}
                          </td>
                          <td className="px-4 py-2 text-[var(--color-muted)]">
                            {f.ownerEmail}
                          </td>
                          <td className="px-4 py-2 text-[var(--color-muted)] whitespace-nowrap tabular-nums">
                            {formatSize(f.size)}
                          </td>
                          <td className="px-4 py-2 text-right whitespace-nowrap space-x-1.5">
                            {f.shareBlocked ? (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleClearReview(f)}
                                className="rounded-[8px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] cursor-pointer disabled:opacity-50"
                              >
                                Allow sharing
                              </button>
                            ) : null}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleDeleteFile(f)}
                              className="rounded-[8px] border border-[#FF5C5C]/30 bg-[#FF5C5C]/10 px-2.5 py-1 text-xs font-medium text-[#FF8A8A] hover:bg-[#FF5C5C]/20 cursor-pointer disabled:opacity-50"
                            >
                              {f.status === "deleting" ? "Retry delete" : "Delete"}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </main>

      {selectedUser ? (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setSelectedUser(null)}
        >
          <div
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-[20px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-6 space-y-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  {selectedUser.email}
                </h2>
                <p className="text-xs text-[var(--color-muted)]">
                  {selectedUser.role} · {selectedUser.fileCount} files · {formatSize(selectedUser.usedBytes)}
                  {" · Joined "}
                  {new Date(selectedUser.createdAt).toLocaleDateString()}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedUser(null)}
                className="rounded-[8px] border border-[var(--color-border-subtle)] px-2.5 py-1 text-xs text-[var(--color-muted)] hover:text-[var(--color-ink)] cursor-pointer"
              >
                Close
              </button>
            </div>

            {/* Send Warning */}
            <div className="rounded-[12px] border border-[#FFB020]/30 bg-[#FFB020]/[0.06] p-3.5 space-y-2">
              <p className="text-xs font-medium text-[#FFD59A]">Send in-app warning</p>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={warnText}
                  onChange={(e) => setWarnText(e.target.value)}
                  placeholder="Write a warning message shown in this user's Drive…"
                  maxLength={500}
                  className="flex-1 rounded-[10px] border border-[#FFB020]/30 bg-[var(--color-page)] px-3 py-2 text-xs text-[var(--color-ink)] focus:border-[#FFB020] focus:outline-none"
                />
                <button
                  type="button"
                  disabled={busy || !warnText.trim()}
                  onClick={() => void handleSendWarning()}
                  className="shrink-0 rounded-[10px] bg-[#FFB020] px-3 py-2 text-xs font-semibold text-[#0B0B0B] hover:bg-[#FFC247] disabled:opacity-45 cursor-pointer"
                >
                  Warn
                </button>
              </div>
            </div>

            {/* User files (metadata only) */}
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-muted)]">
                Files (metadata only · E2EE contents stay private)
              </p>
              {userFilesLoading ? (
                <p className="text-xs text-[var(--color-muted)] py-4">Loading files…</p>
              ) : selectedUserFiles.length === 0 ? (
                <p className="text-xs text-[var(--color-muted)] py-4">No files yet.</p>
              ) : (
                <div className="divide-y divide-[var(--color-border-subtle)] rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)]">
                  {selectedUserFiles.map((f) => (
                    <div key={f.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                      <div className="min-w-0">
                        <p className="truncate font-medium text-[var(--color-ink)]">
                          {f.name}
                          {f.clientEncrypted ? (
                            <span className="ml-1.5 rounded bg-[#0A66F5]/15 px-1.5 py-0.5 text-[10px] text-[#7BAEFF]">
                              E2EE
                            </span>
                          ) : null}
                          {f.shareBlocked ? (
                            <span className="ml-1.5 rounded bg-[#FF5C5C]/15 px-1.5 py-0.5 text-[10px] text-[#FF9B9B]">
                              Blocked
                            </span>
                          ) : null}
                        </p>
                        <p className="text-[11px] text-[var(--color-muted)] tabular-nums">
                          {formatSize(f.size)} · {f.status}
                        </p>
                      </div>
                      <div className="shrink-0 flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleKillSwitchFile(f.id, !f.shareBlocked)}
                          className="rounded-[8px] border border-[var(--color-border-subtle)] px-2 py-1 text-[11px] text-[var(--color-ink)] hover:bg-[#24242A] cursor-pointer disabled:opacity-45"
                        >
                          {f.shareBlocked ? "Unblock" : "Block"}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {modal ? <PromptModal state={modal} onClose={() => setModal(null)} /> : null}
    </div>
  );
}
