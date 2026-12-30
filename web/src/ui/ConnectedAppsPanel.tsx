import { useEffect, useRef, useState } from "react";
import gsap from "gsap";
import { createApiKey, fetchApiKeys, revokeApiKey, type ApiKeyInfo } from "../api.ts";

type ConnectTab = "webdav" | "sftp" | "api";

function getEndpoints(): { davUrl: string; sftpHost: string; sftpPort: string; apiUrl: string } {
  if (typeof window === "undefined") {
    return { davUrl: "/dav", sftpHost: "localhost", sftpPort: "2222", apiUrl: "/api/v1" };
  }
  const { hostname, port, origin } = window.location;
  // In local Vite dev (:5173), backend API/WebDAV runs on :3000 and SFTP on :2222.
  if ((hostname === "localhost" || hostname === "127.0.0.1") && port === "5173") {
    return {
      davUrl: `http://${hostname}:3000/dav`,
      sftpHost: hostname,
      sftpPort: "2222",
      apiUrl: `http://${hostname}:3000/api/v1`,
    };
  }
  // Cloudflare Pages cannot proxy raw TCP :2222 (SFTP). Point hosted pages.dev builds
  // at the direct backend host (or VITE_SFTP_HOST if configured).
  const envSftpHost = (import.meta.env.VITE_SFTP_HOST as string | undefined)?.trim();
  const sftpHost =
    envSftpHost ||
    (hostname.endsWith(".pages.dev") ? "15.206.189.20" : hostname);
  return {
    davUrl: `${origin}/dav`,
    sftpHost,
    sftpPort: "2222",
    apiUrl: `${origin}/api/v1`,
  };
}

export function ConnectedAppsPanel() {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<ConnectTab>("sftp");
  const [keys, setKeys] = useState<ApiKeyInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [showRevoked, setShowRevoked] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"read" | "read_write">("read");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newRawKey, setNewRawKey] = useState<{ id: number; value: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const tabContentRef = useRef<HTMLDivElement>(null);
  const newKeyRef = useRef<HTMLDivElement>(null);

  const { davUrl, sftpHost, sftpPort, apiUrl } = getEndpoints();
  const displayAddr =
    tab === "webdav" ? davUrl : tab === "sftp" ? `${sftpHost}:${sftpPort}` : `${apiUrl}/files`;
  const displayCmd =
    tab === "webdav"
      ? "rclone ls skylocker:"
      : tab === "sftp"
        ? `sftp -P ${sftpPort} you@email.com@${sftpHost}`
        : `curl -H "Authorization: Bearer sl_..." ${apiUrl}/files`;

  async function load() {
    setLoading(true);
    setError(null);
    try {
      setKeys(await fetchApiKeys());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load access keys.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (open) void load();
  }, [open]);

  // Smooth GSAP reveal when expanding the Connected apps section.
  useEffect(() => {
    if (!open || !panelRef.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    gsap.fromTo(
      panelRef.current,
      { opacity: 0, y: -8 },
      { opacity: 1, y: 0, duration: 0.28, ease: "power3.out", clearProps: "transform" },
    );
  }, [open]);

  // Subtle GSAP transition when switching WebDAV / SFTP / API.
  useEffect(() => {
    if (!open || !tabContentRef.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    gsap.fromTo(
      tabContentRef.current,
      { opacity: 0, y: 4 },
      { opacity: 1, y: 0, duration: 0.2, ease: "power2.out", clearProps: "transform" },
    );
  }, [tab, open]);

  // Highlight newly created key smoothly.
  useEffect(() => {
    if (!newRawKey || !newKeyRef.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    gsap.fromTo(
      newKeyRef.current,
      { opacity: 0, scale: 0.98, y: -4 },
      { opacity: 1, scale: 1, y: 0, duration: 0.26, ease: "power3.out", clearProps: "transform" },
    );
  }, [newRawKey]);

  async function handleCreate() {
    const clean = name.trim();
    if (!clean) {
      setError("Enter a name for this key.");
      return;
    }
    setBusy(true);
    setError(null);
    setNewRawKey(null);
    try {
      const created = await createApiKey(clean, scope);
      setNewRawKey({ id: created.info.id, value: created.key });
      setCopiedKey(false);
      setName("");
      setKeys((prev) => [created.info, ...prev]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create access key.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(id: number) {
    setBusy(true);
    setError(null);
    try {
      await revokeApiKey(id);
      setKeys((prev) => prev.map((k) => (k.id === id ? { ...k, revoked: true } : k)));
      setNewRawKey((prev) => (prev && prev.id === id ? null : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke key.");
    } finally {
      setBusy(false);
    }
  }

  const activeKeys = keys.filter((k) => !k.revoked);
  const revokedKeys = keys.filter((k) => k.revoked);
  const visibleKeys = showRevoked ? keys : activeKeys;

  return (
    <div className="pt-3 border-t border-[var(--color-border-subtle)]/60">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          setError(null);
        }}
        aria-expanded={open}
        className="w-full py-1.5 flex items-center justify-between gap-2 text-left text-sm font-medium text-[var(--color-ink)] hover:text-white transition-colors cursor-pointer"
      >
        <span>Connected apps</span>
        <span className="text-xs font-normal text-[var(--color-muted)] inline-flex items-center gap-1.5">
          <span>{activeKeys.length > 0 ? `${activeKeys.length} active` : "SFTP · WebDAV · API"}</span>
          <span>{open ? "▴" : "▾"}</span>
        </span>
      </button>

      {open ? (
        <div ref={panelRef} className="space-y-3.5 pt-2.5 pb-1">
          <p className="text-xs text-[var(--color-muted)] leading-relaxed">
            Create an access key for SFTP, WebDAV, rclone, or scripts. Keys are shown once and
            stored only as hashes.
          </p>

          {/* Create key form */}
          <div className="space-y-2">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCreate();
              }}
              placeholder="Key name (e.g. laptop)"
              maxLength={60}
              className="w-full rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/65 focus:border-[#0A66F5] focus:outline-none transition-colors"
            />
            <div className="grid grid-cols-[1fr_auto] gap-2">
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value === "read_write" ? "read_write" : "read")}
                className="min-w-0 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs text-[var(--color-ink)] focus:border-[#0A66F5] focus:outline-none transition-colors"
              >
                <option value="read">Read-only</option>
                <option value="read_write">Read &amp; write</option>
              </select>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCreate()}
                className="rounded-[10px] bg-[#0A66F5] px-4 py-2 text-xs font-medium text-white hover:bg-[#2577F7] disabled:opacity-50 cursor-pointer whitespace-nowrap transition-colors"
              >
                Create key
              </button>
            </div>
          </div>

          {newRawKey ? (
            <div
              ref={newKeyRef}
              className="rounded-[12px] border border-emerald-500/35 bg-emerald-500/10 p-3 space-y-2"
            >
              <p className="text-xs font-medium text-emerald-300">
                Copy this key now — it won&apos;t be shown again.
              </p>
              <div className="flex items-center gap-2 rounded-[8px] bg-[#0B0B0B]/60 px-2.5 py-2">
                <code className="flex-1 min-w-0 truncate font-mono text-xs text-[#F2F2F2] select-all">
                  {newRawKey.value}
                </code>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(newRawKey.value).catch(() => {});
                    setCopiedKey(true);
                    setTimeout(() => setCopiedKey(false), 2000);
                  }}
                  className="shrink-0 rounded-[7px] border border-emerald-400/40 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/20 cursor-pointer transition-colors"
                >
                  {copiedKey ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-xs text-[#FF9B9B]">
              {error}
            </p>
          ) : null}

          {/* Clean tabbed connection guide */}
          <div className="rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] p-3 space-y-3">
            <div
              role="tablist"
              aria-label="Connection protocol"
              className="grid grid-cols-3 gap-1 rounded-[9px] bg-[var(--color-panel)] p-1 border border-[var(--color-border-subtle)]/60"
            >
              {(
                [
                  { id: "sftp", label: "SFTP" },
                  { id: "webdav", label: "WebDAV" },
                  { id: "api", label: "API" },
                ] as const
              ).map((item) => {
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => {
                      setTab(item.id);
                      setCopiedAddr(false);
                    }}
                    className={`rounded-[7px] py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? "bg-[#0A66F5] text-white"
                        : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            <div ref={tabContentRef} className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 rounded-[9px] border border-[var(--color-border-subtle)]/70 bg-[var(--color-panel)] px-2.5 py-2">
                <code className="min-w-0 truncate font-mono text-xs text-[#7BAEFF] select-all">
                  {displayAddr}
                </code>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(displayAddr).catch(() => {});
                    setCopiedAddr(true);
                    setTimeout(() => setCopiedAddr(false), 2000);
                  }}
                  className="shrink-0 text-[11px] font-medium text-[var(--color-muted)] hover:text-[var(--color-ink)] cursor-pointer transition-colors"
                >
                  {copiedAddr ? "Copied" : "Copy"}
                </button>
              </div>

              <div className="grid grid-cols-[52px_1fr] gap-x-2 gap-y-1 text-xs">
                <span className="text-[var(--color-muted)]">User</span>
                <span className="text-[var(--color-ink)]">
                  {tab === "api" ? "Bearer header" : "Your email"}
                </span>
                <span className="text-[var(--color-muted)]">Pass</span>
                <span className="text-[var(--color-ink)]">Your access key (not password)</span>
              </div>

              <code className="block rounded-[9px] bg-[var(--color-panel)] px-2.5 py-2 font-mono text-[11px] text-[var(--color-muted)] whitespace-nowrap overflow-x-auto [scrollbar-width:thin]">
                {displayCmd}
              </code>

              {tab === "sftp" ? (
                <p className="text-[11px] text-[var(--color-muted)] leading-relaxed">
                  Works in FileZilla, WinSCP, and rclone. In PowerShell, right-click to paste your
                  key at the password prompt.
                </p>
              ) : null}
            </div>
          </div>

          {/* Keys list */}
          {loading ? (
            <p className="text-xs text-[var(--color-muted)]">Loading keys…</p>
          ) : visibleKeys.length === 0 ? (
            <p className="text-xs text-[var(--color-muted)]">No active access keys.</p>
          ) : (
            <ul className="divide-y divide-[var(--color-border-subtle)]/70 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] max-h-44 overflow-y-auto [scrollbar-width:thin]">
              {visibleKeys.map((k) => (
                <li key={k.id} className="flex items-center justify-between gap-2 px-3 py-2.5">
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-xs font-medium text-[var(--color-ink)] truncate">{k.name}</p>
                    <p className="text-[11px] text-[var(--color-muted)] tabular-nums">
                      {k.scope === "read_write" ? "Read & write" : "Read-only"}
                      {k.revoked ? " · Revoked" : ""}
                    </p>
                  </div>
                  {!k.revoked ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRevoke(k.id)}
                      className="shrink-0 rounded-[8px] border border-[#FF5C5C]/30 bg-[#FF5C5C]/10 px-2.5 py-1 text-[11px] font-medium text-[#FF9B9B] hover:bg-[#FF5C5C]/20 cursor-pointer transition-colors"
                    >
                      Revoke
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}

          {revokedKeys.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowRevoked((v) => !v)}
              className="text-xs text-[var(--color-muted)] hover:text-[var(--color-ink)] cursor-pointer transition-colors"
            >
              {showRevoked ? "Hide" : "Show"} revoked ({revokedKeys.length})
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
