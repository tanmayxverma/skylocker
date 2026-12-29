import { lazy, Suspense, useEffect, useState } from "react";
import {
  fetchCurrentUser,
  logIn,
  logOut,
  resendEmailOtp,
  signUpWithInvite,
  verifyEmailOtp,
  type AuthResult,
  type UserProfile,
} from "./api.ts";
import Drive from "./Drive.tsx";
import Admin from "./Admin.tsx";
import SharePage from "./SharePage.tsx";
import Login from "./Login.tsx";
import PersonalDrive from "./PersonalDrive.tsx";
import LegalPage, { type LegalDoc } from "./LegalPage.tsx";
import { LockerOpening } from "./ui/LockerOpening.tsx";
import { LoadingDots } from "./ui/LoadingDots.tsx";
import { CLOUD_ENABLED, EMAIL_MAINTENANCE, EMAIL_MAINTENANCE_MESSAGE } from "./config.ts";

const Landing = lazy(() => import("./Landing.tsx"));

type View = "landing" | "login" | "cloud-drive" | "personal-drive";
type LoginTab = "telegram" | "cloud";

const LAST_VIEW_KEY = "skylocker_last_view";

function saveLastView(v: "cloud-drive" | "personal-drive" | null) {
  try {
    if (v) localStorage.setItem(LAST_VIEW_KEY, v);
    else localStorage.removeItem(LAST_VIEW_KEY);
  } catch {
    // ignore storage errors
  }
}

function readLastView(): "cloud-drive" | "personal-drive" | null {
  try {
    const raw = localStorage.getItem(LAST_VIEW_KEY);
    return raw === "cloud-drive" || raw === "personal-drive" ? raw : null;
  } catch {
    return null;
  }
}

export default function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function navigate(nextPath: "/" | "/privacy" | "/terms") {
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, "", nextPath);
      setPathname(nextPath);
      window.scrollTo(0, 0);
    }
  }

  const shareMatch = /^\/s\/([A-Za-z0-9_-]{32,})$/.exec(pathname);
  if (shareMatch) {
    return <SharePage token={shareMatch[1]} />;
  }

  if (pathname === "/privacy" || pathname === "/terms") {
    const doc: LegalDoc = pathname === "/privacy" ? "privacy" : "terms";
    return <LegalPage doc={doc} onNavigate={navigate} />;
  }

  return <MainApp onNavigate={navigate} />;
}

function MainApp({ onNavigate }: { onNavigate: (path: "/" | "/privacy" | "/terms") => void }) {
  const [view, setView] = useState<View>("landing");
  const [loginTab, setLoginTab] = useState<LoginTab>(EMAIL_MAINTENANCE ? "telegram" : "cloud");
  const [user, setUser] = useState<UserProfile | null>(null);
  const [telegramSignedIn, setTelegramSignedIn] = useState(false);
  const [showWorkspacePicker, setShowWorkspacePicker] = useState(false);
  const [checkingSession, setCheckingSession] = useState(true);
  const [showAdmin, setShowAdmin] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [showOpening, setShowOpening] = useState(false);

  // On startup: check BOTH Cloud session and saved browser-only Telegram session independently.
  // Never force-log-out one when the other exists; reopen the last active workspace.
  useEffect(() => {
    let active = true;

    async function checkSessions() {
      let foundCloudUser: UserProfile | null = null;
      let foundTelegram = false;

      if (CLOUD_ENABLED && !EMAIL_MAINTENANCE) {
        try {
          foundCloudUser = await fetchCurrentUser();
        } catch {
          foundCloudUser = null;
        }
      }

      try {
        const clientMod = await import("./telegram/client.ts");
        clientMod.clearLegacyBrowserCreds();
        if (clientMod.hasStoredBrowserSession()) {
          const authMod = await import("./telegram/auth.ts");
          const creds = authMod.getBundledApiCreds();
          if (creds) {
            await authMod.resumeBrowserSession(creds);
            foundTelegram = true;
          } else {
            clientMod.clearBrowserSessionStorage();
          }
        }
      } catch {
        try {
          const clientMod = await import("./telegram/client.ts");
          clientMod.clearBrowserSessionStorage();
        } catch {
          // ignore
        }
        foundTelegram = false;
      }

      if (!active) return;
      setUser(foundCloudUser);
      setTelegramSignedIn(foundTelegram);

      const last = readLastView();
      if (last === "personal-drive" && foundTelegram) {
        setView("personal-drive");
      } else if (last === "cloud-drive" && foundCloudUser && !EMAIL_MAINTENANCE) {
        setView("cloud-drive");
      } else if (foundTelegram && !foundCloudUser) {
        setView("personal-drive");
        saveLastView("personal-drive");
      } else if (foundCloudUser && !EMAIL_MAINTENANCE) {
        setView("cloud-drive");
        saveLastView("cloud-drive");
      } else {
        setView("landing");
      }

      setCheckingSession(false);
    }

    void checkSessions();
    // Safety: never trap people on "Opening your locker" if a session check hangs.
    const safety = window.setTimeout(() => {
      if (active) setCheckingSession(false);
    }, 6000);
    return () => {
      active = false;
      window.clearTimeout(safety);
    };
  }, []);

  // Resume a previously saved browser-only Telegram session without asking for OTP again.
  async function tryResumePersonalSession(): Promise<boolean> {
    try {
      const clientMod = await import("./telegram/client.ts");
      clientMod.clearLegacyBrowserCreds();
      if (clientMod.getActiveClient()) {
        setTelegramSignedIn(true);
        setShowAdmin(false);
        setView("personal-drive");
        saveLastView("personal-drive");
        return true;
      }
      if (clientMod.hasStoredBrowserSession()) {
        const authMod = await import("./telegram/auth.ts");
        const creds = authMod.getBundledApiCreds();
        if (creds) {
          await authMod.resumeBrowserSession(creds);
          setTelegramSignedIn(true);
          setShowAdmin(false);
          setView("personal-drive");
          saveLastView("personal-drive");
          return true;
        }
      }
      setTelegramSignedIn(false);
      return false;
    } catch {
      try {
        const clientMod = await import("./telegram/client.ts");
        clientMod.clearBrowserSessionStorage();
      } catch {
        // ignore
      }
      setTelegramSignedIn(false);
      return false;
    }
  }

  async function handleSelectTelegram() {
    setShowWorkspacePicker(false);
    setShowAdmin(false);
    const resumed = await tryResumePersonalSession();
    if (!resumed) {
      setLoginTab("telegram");
      setView("login");
    }
  }

  function handleSelectCloud() {
    if (EMAIL_MAINTENANCE) {
      void handleSelectTelegram();
      return;
    }
    setShowWorkspacePicker(false);
    setShowAdmin(false);
    if (user && CLOUD_ENABLED) {
      setView("cloud-drive");
      saveLastView("cloud-drive");
    } else {
      setLoginTab("cloud");
      setView("login");
    }
  }

  function handleGoHome() {
    setShowWorkspacePicker(false);
    setShowAdmin(false);
    setView("landing");
  }

  function handleOpenFromLanding() {
    // If either workspace is already signed in, ask which one to open.
    if (telegramSignedIn || user) {
      setShowWorkspacePicker(true);
      return;
    }
    setLoginTab(EMAIL_MAINTENANCE ? "telegram" : "cloud");
    setView("login");
  }

  async function handleCloudLogin(email: string, password: string): Promise<AuthResult> {
    const result = await logIn({ email, password });
    if (result.requiresOtp) {
      return result;
    }
    setShowOpening(true);
    setUser(result.user);
    setShowAdmin(false);
    setView("cloud-drive");
    saveLastView("cloud-drive");
    return result;
  }

  async function handleCloudSignup(
    email: string,
    password: string,
    inviteCode: string,
    acceptedTerms: boolean,
  ): Promise<AuthResult> {
    const result = await signUpWithInvite({ email, password, inviteCode, acceptedTerms });
    if (result.requiresOtp) {
      return result;
    }
    setShowOpening(true);
    setUser(result.user);
    setShowAdmin(false);
    setView("cloud-drive");
    saveLastView("cloud-drive");
    return result;
  }

  async function handleVerifyEmailOtp(email: string, code: string) {
    const signedInUser = await verifyEmailOtp(email, code);
    setShowOpening(true);
    setUser(signedInUser);
    setShowAdmin(false);
    setView("cloud-drive");
    saveLastView("cloud-drive");
  }

  // Logs out ONLY SkyLocker Cloud; keeps Telegram session stored locally untouched.
  async function handleCloudLogout() {
    setLoggingOut(true);
    try {
      if (CLOUD_ENABLED) {
        await logOut();
      }
    } finally {
      setUser(null);
      setShowAdmin(false);
      saveLastView(telegramSignedIn ? "personal-drive" : null);
      setView("landing");
      setLoggingOut(false);
    }
  }

  // Called after PersonalDrive logs out Telegram ONLY; keeps Cloud session untouched.
  function handleTelegramLoggedOut() {
    setTelegramSignedIn(false);
    saveLastView(user ? "cloud-drive" : null);
    setView("landing");
  }

  if (checkingSession) {
    return (
      <div className="min-h-screen bg-[var(--color-page)] text-[var(--color-muted)] flex flex-col items-center justify-center px-5 gap-4">
        {EMAIL_MAINTENANCE ? (
          <div className="w-full max-w-md rounded-[16px] border border-[#FFB020]/40 bg-[#FFB020]/10 text-[#FFD59A] text-center text-sm font-medium px-4 py-3" role="status">
            {EMAIL_MAINTENANCE_MESSAGE}
          </div>
        ) : null}
        <p className="text-sm inline-flex items-center gap-2">
          <span>Opening your locker</span>
          <LoadingDots label="Opening your locker" className="text-[#0A66F5]" />
        </p>
      </div>
    );
  }

  if (view === "personal-drive") {
    return (
      <>
        <PersonalDrive
          cloudSignedIn={Boolean(user)}
          onLoggedOut={handleTelegramLoggedOut}
          onSwitchToCloud={handleSelectCloud}
          onGoHome={handleGoHome}
        />
        {showOpening ? <LockerOpening onDone={() => setShowOpening(false)} /> : null}
      </>
    );
  }

  if (EMAIL_MAINTENANCE && view === "cloud-drive") {
    return (
      <div className="min-h-screen bg-[var(--color-page)] text-[#F2F2F2] flex items-center justify-center px-5">
        <div className="w-full max-w-md rounded-[24px] border border-[#FFB020]/40 bg-[#161616] p-6 space-y-4 text-center">
          <h1 className="font-display font-semibold text-xl">Site maintenance (heavy load)</h1>
          <p className="text-sm text-[#9A9A9A] leading-relaxed">
            Email mode will be back soon. Your account and files are safe.
            Please use the Telegram (Self Host) method till then.
          </p>
          <button type="button" onClick={() => void handleSelectTelegram()} className="w-full rounded-[12px] bg-[#0A66F5] px-4 py-3 text-sm font-semibold cursor-pointer">
            Use Telegram (Self Host)
          </button>
          <button type="button" onClick={handleGoHome} className="w-full rounded-[12px] border border-[var(--color-border-subtle)] px-4 py-2 text-xs text-[#9A9A9A] cursor-pointer">
            Back to home
          </button>
        </div>
      </div>
    );
  }

  if (view === "cloud-drive" && user) {
    if (showAdmin && user.role === "owner") {
      return (
        <Admin
          onBack={() => setShowAdmin(false)}
          onLogout={handleCloudLogout}
          loggingOut={loggingOut}
        />
      );
    }
    return (
      <>
        <Drive
          user={user}
          telegramSignedIn={telegramSignedIn}
          onLogout={handleCloudLogout}
          onSwitchToTelegram={() => void handleSelectTelegram()}
          onGoHome={handleGoHome}
          onOpenAdmin={user.role === "owner" ? () => setShowAdmin(true) : undefined}
          loggingOut={loggingOut}
        />
        {showOpening ? <LockerOpening onDone={() => setShowOpening(false)} /> : null}
      </>
    );
  }

  if (view === "landing") {
    return (
      <>
        {EMAIL_MAINTENANCE ? (
          <div className="fixed top-0 inset-x-0 z-[60] bg-[#FFB020] text-[#0B0B0B] text-center text-xs sm:text-sm font-medium px-4 py-2" role="status">
            {EMAIL_MAINTENANCE_MESSAGE}
          </div>
        ) : null}
        <Suspense
          fallback={
            <div className="min-h-screen bg-[var(--color-page)] text-[var(--color-muted)] flex items-center justify-center px-5">
              <p className="text-sm inline-flex items-center gap-2">
                <span>Opening your locker</span>
                <LoadingDots label="Opening your locker" className="text-[#0A66F5]" />
              </p>
            </div>
          }
        >
          <Landing
            onOpenLogin={handleOpenFromLanding}
            onOpenLegal={(doc) => onNavigate(doc === "privacy" ? "/privacy" : "/terms")}
          />
        </Suspense>

        {showWorkspacePicker ? (
          <div
            className="fixed inset-0 z-50 bg-[#0B0B0B]/80 backdrop-blur-xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Choose workspace"
            onClick={() => setShowWorkspacePicker(false)}
          >
            <div
              className="w-full max-w-sm rounded-[24px] border border-[var(--color-border-subtle)] bg-[#161616] p-6 space-y-4 shadow-2xl sl-slide-in"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="space-y-1">
                <h2 className="font-display font-semibold text-xl text-[#F2F2F2]">
                  Choose workspace
                </h2>
                <p className="text-xs text-[#9A9A9A]">
                  Switch anytime without logging out of either account.
                </p>
              </div>

              <div className="space-y-2.5">
                <button
                  type="button"
                  onClick={handleSelectCloud}
                  className="w-full rounded-[16px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] hover:border-[#0A66F5]/60 px-4 py-3.5 text-left flex items-center justify-between gap-3 transition-colors cursor-pointer"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-[#F2F2F2]">Email</p>
                    <p className="text-xs text-[#9A9A9A]">
                      {EMAIL_MAINTENANCE
                        ? "Maintenance (heavy load) — back soon, use Telegram till then"
                        : !CLOUD_ENABLED
                        ? "Under development"
                        : user
                          ? user.email
                          : "Sign in with email & password"}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-medium ${
                      !CLOUD_ENABLED
                        ? "bg-[#FFB020]/15 text-[#FFD59A]"
                        : user
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-[#242424] text-[#9A9A9A]"
                    }`}
                  >
                    {EMAIL_MAINTENANCE ? "Maintenance" : !CLOUD_ENABLED ? "Soon" : user ? "Open" : "Sign in"}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleSelectTelegram()}
                  className="w-full rounded-[16px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] hover:border-[#3B82F6]/60 px-4 py-3.5 text-left flex items-center justify-between gap-3 transition-colors cursor-pointer"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-[#F2F2F2]">Self Host</p>
                    <p className="text-xs text-[#9A9A9A]">
                      {telegramSignedIn ? "Saved session ready" : "Connect your own Telegram"}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-medium ${
                      telegramSignedIn
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-[#242424] text-[#9A9A9A]"
                    }`}
                  >
                    {telegramSignedIn ? "Open" : "Sign in"}
                  </span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => setShowWorkspacePicker(false)}
                className="w-full rounded-[12px] border border-[var(--color-border-subtle)] px-4 py-2 text-xs font-medium text-[#9A9A9A] hover:text-[#F2F2F2] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
      </>
    );
  }

  return (
    <Login
      key={loginTab}
      initialStorageMode={loginTab}
      onBackToLanding={handleGoHome}
      onCloudLogin={handleCloudLogin}
      onCloudSignup={handleCloudSignup}
      onVerifyEmailOtp={handleVerifyEmailOtp}
      onResendEmailOtp={resendEmailOtp}
      onResumeTelegram={tryResumePersonalSession}
      onTelegramSignedIn={() => {
        setTelegramSignedIn(true);
        setShowOpening(true);
        setView("personal-drive");
        saveLastView("personal-drive");
      }}
    />
  );
}
