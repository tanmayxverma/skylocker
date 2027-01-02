import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent } from "react";
import gsap from "gsap";
import { RollText } from "./ui/RollText";
import { LoadingDots } from "./ui/LoadingDots";
import { CountryPicker } from "./ui/CountryPicker";
import { GITHUB_REPO_URL, GitHubIcon } from "./ui/GitHubLink";
import { CLOUD_ENABLED, GOOGLE_CLIENT_ID, SUPPORT_UPI_ID, SUPPORT_UPI_URL } from "./config.ts";
import { QrCode } from "./ui/QrCode.tsx";
import { fetchGoogleNonce, type AuthResult } from "./api.ts";

type StorageMode = "telegram" | "cloud";
type PromptKind = "code" | "password" | "email" | "emailCode";

interface LoginProps {
  onBackToLanding: () => void;
  onCloudLogin: (email: string, password: string) => Promise<AuthResult>;
  onCloudSignup: (
    email: string,
    password: string,
    inviteCode: string,
    acceptedTerms: boolean,
  ) => Promise<AuthResult>;
  onVerifyEmailOtp: (email: string, code: string) => Promise<void>;
  onResendEmailOtp: (email: string) => Promise<void>;
  onGoogleLogin?: (idToken: string) => Promise<void>;
  onResumeTelegram: () => Promise<boolean>;
  onTelegramSignedIn: () => void;
  initialStorageMode?: StorageMode;
}

const LOGIN_ROWS = [
  {
    cls: "sl-login-row-1",
    items: [
      { label: "Photos", bg: "bg-[#0A66F5]/90 text-[#F2F2F2]" },
      { label: "Invoices.pdf", bg: "bg-[#CFC6FF]/90 text-[#0B0B0B]" },
      { label: "Backups", bg: "bg-[#FF7DA8]/90 text-[#0B0B0B]" },
      { label: "Archive.zip", bg: "bg-[#FF8A2A]/90 text-[#0B0B0B]" },
    ],
  },
  {
    cls: "sl-login-row-2",
    items: [
      { label: "Demo.mp4", bg: "bg-[#FFD59A]/90 text-[#0B0B0B]" },
      { label: "Projects", bg: "bg-[#0B0B0B]/80 text-[#F2F2F2]" },
      { label: "Audio", bg: "bg-[#FF7DA8]/90 text-[#0B0B0B]" },
      { label: "Notes", bg: "bg-[#CFC6FF]/90 text-[#0B0B0B]" },
    ],
  },
  {
    cls: "sl-login-row-3",
    items: [
      { label: "Share link", bg: "bg-[#FF7DA8]/90 text-[#0B0B0B]" },
      { label: "Vault", bg: "bg-[#CFC6FF]/90 text-[#0B0B0B]" },
      { label: "SkyLocker Drive", bg: "bg-[#FFD59A]/90 text-[#0B0B0B]" },
      { label: "Password lock", bg: "bg-[#0A66F5]/90 text-[#F2F2F2]" },
    ],
  },
];

function EyeIcon({ open }: { open: boolean }) {
  if (open) {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4" aria-hidden="true">
        <path d="M3 3l18 18" strokeLinecap="round" />
        <path d="M10.58 10.58a2 2 0 0 0 2.83 2.83" strokeLinecap="round" />
        <path d="M9.88 5.09A10.94 10.94 0 0 1 12 4.8c5.5 0 9.5 4.2 10.5 7.2a11.7 11.7 0 0 1-3.1 4.65" strokeLinecap="round" />
        <path d="M6.61 6.61A11.7 11.7 0 0 0 1.5 12c1 3 5 7.2 10.5 7.2 1.72 0 3.31-.41 4.74-1.12" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4" aria-hidden="true">
      <path d="M1.5 12C2.5 9 6.5 4.8 12 4.8S21.5 9 22.5 12c-1 3-5 7.2-10.5 7.2S2.5 15 1.5 12Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

const CODE_BOX_COUNT = 6;

export default function Login({
  onBackToLanding,
  onCloudLogin,
  onCloudSignup,
  onVerifyEmailOtp,
  onResendEmailOtp,
  onGoogleLogin,
  onResumeTelegram,
  onTelegramSignedIn,
  initialStorageMode = "telegram",
}: LoginProps) {
  const bundledApiId = Number(import.meta.env.VITE_API_ID);
  const bundledApiHash = (import.meta.env.VITE_API_HASH ?? "").trim();
  const hasBundledKeys =
    Number.isInteger(bundledApiId) && bundledApiId > 0 && Boolean(bundledApiHash);

  const [storageMode, setStorageMode] = useState<StorageMode>(
    CLOUD_ENABLED ? initialStorageMode : "telegram",
  );

  // Unified Cloud form state (Sign in up front; invite code expands for new users)
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [isNewUser, setIsNewUser] = useState(false);
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // Email OTP verification state
  const [otpEmail, setOtpEmail] = useState<string | null>(null);
  const [otpDigits, setOtpDigits] = useState<string[]>(Array(CODE_BOX_COUNT).fill(""));
  const [otpCooldown, setOtpCooldown] = useState(0);
  const [otpResending, setOtpResending] = useState(false);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const otpRefs = useRef<Array<HTMLInputElement | null>>([]);

  // Telegram form state — env keys only (VITE_API_ID / VITE_API_HASH in web/.env.local)
  const [countryCode, setCountryCode] = useState("+91");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [staySignedIn, setStaySignedIn] = useState(true);
  const [resumingTg, setResumingTg] = useState(false);
  const [tgMethod, setTgMethod] = useState<"phone" | "qr">("phone");
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [qrBusy, setQrBusy] = useState(false);
  const [qrElapsedSec, setQrElapsedSec] = useState(0);
  const [qrSessionId, setQrSessionId] = useState(0);
  const qrAbortRef = useRef<AbortController | null>(null);
  const QR_RETRY_DELAY_SEC = 45;

  // Telegram multi-step prompt state (stays inside the same card)
  const [promptKind, setPromptKind] = useState<PromptKind | null>(null);
  const [promptHint, setPromptHint] = useState("");
  const [promptValue, setPromptValue] = useState("");
  const [showTgPassword, setShowTgPassword] = useState(false);
  const [codeDigits, setCodeDigits] = useState<string[]>(Array(CODE_BOX_COUNT).fill(""));
  const codeRefs = useRef<Array<HTMLInputElement | null>>([]);
  const resolverRef = useRef<((value: string) => void) | null>(null);

  // Shared UI state
  const [submitting, setSubmitting] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleAttempt, setGoogleAttempt] = useState(0);
  const googleBtnRef = useRef<HTMLDivElement | null>(null);
  const googleWrapRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState(0);
  const [upiCopied, setUpiCopied] = useState(false);

  async function handleCopyUpi() {
    try {
      await navigator.clipboard.writeText(SUPPORT_UPI_ID);
      setUpiCopied(true);
      window.setTimeout(() => setUpiCopied(false), 2000);
    } catch {
      // ID stays visible to copy manually.
    }
  }

  // Scrub deprecated custom API-keys entry from earlier builds.
  useEffect(() => {
    try {
      localStorage.removeItem("skylocker_browser_creds");
    } catch {
      // Ignore storage access errors.
    }
  }, []);

  function showError(msg: string) {
    setError(msg);
    setErrorKey((k) => k + 1);
  }

  function switchStorageMode(next: StorageMode) {
    setStorageMode(next);
    setError(null);
    if (next === "telegram" && !promptKind && hasBundledKeys) {
      setResumingTg(true);
      onResumeTelegram()
        .catch(() => false)
        .finally(() => setResumingTg(false));
    }
  }

  useEffect(() => {
    if (!otpEmail || otpCooldown <= 0) return;
    const id = window.setInterval(() => {
      setOtpCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [otpEmail, otpCooldown]);

  // Render Google's official Sign-In button so Brave/Chrome always open a real popup
  // (unlike One Tap prompt(), which browsers silently suppress).
  useEffect(() => {
    if (storageMode !== "cloud" || otpEmail || !onGoogleLogin || !GOOGLE_CLIENT_ID) return;
    let cancelled = false;

    const mount = async () => {
      if (cancelled || !googleBtnRef.current) return;
      const google = (window as any).google;
      if (!google?.accounts?.id) return;
      let nonce: string | undefined;
      try {
        nonce = await fetchGoogleNonce();
      } catch {
        // Server unavailable or misconfigured; let the button surface error on click.
      }
      if (cancelled || !googleBtnRef.current) return;
      google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        ...(nonce ? { nonce } : {}),
        callback: async (resp: { credential?: string }) => {
          if (!resp?.credential) return;
          if (isNewUser && !acceptedTerms) {
            showError("Please accept the Terms of Service and Privacy Policy first.");
            return;
          }
          setError(null);
          setGoogleBusy(true);
          try {
            await onGoogleLogin(resp.credential);
          } catch (err) {
            showError(err instanceof Error ? err.message : "Google Sign-In failed.");
            setGoogleAttempt((n) => n + 1);
          } finally {
            setGoogleBusy(false);
          }
        },
      });
      googleBtnRef.current.innerHTML = "";
      const btnWidth = Math.min(400, Math.max(280, googleBtnRef.current.offsetWidth || 380));
      google.accounts.id.renderButton(googleBtnRef.current, {
        theme: "filled_black",
        size: "large",
        shape: "pill",
        text: "continue_with",
        width: btnWidth,
      });
      if (
        googleWrapRef.current &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ) {
        gsap.fromTo(
          googleWrapRef.current,
          { opacity: 0, y: 6 },
          { opacity: 1, y: 0, duration: 0.35, ease: "power3.out", clearProps: "transform" },
        );
      }
    };

    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://accounts.google.com/gsi/client"]',
    );
    if (existing) {
      if ((window as any).google?.accounts?.id) mount();
      else existing.addEventListener("load", mount, { once: true });
    } else {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.defer = true;
      s.onload = mount;
      document.head.appendChild(s);
    }

    return () => {
      cancelled = true;
    };
  }, [storageMode, otpEmail, isNewUser, acceptedTerms, onGoogleLogin, googleAttempt]);

  async function handleCloudSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setOtpNotice(null);
    if (isNewUser && !acceptedTerms) {
      showError("Please accept the Terms of Service and Privacy Policy to create an account.");
      return;
    }
    setSubmitting(true);
    try {
      const result = isNewUser
        ? await onCloudSignup(email, password, inviteCode.trim(), acceptedTerms)
        : await onCloudLogin(email, password);
      if (result.requiresOtp) {
        setOtpEmail(result.email);
        setOtpDigits(Array(CODE_BOX_COUNT).fill(""));
        setOtpCooldown(45);
        setOtpNotice(`We sent a 6-digit code to ${result.email}.`);
        return;
      }
      setPassword("");
      setInviteCode("");
    } catch (err) {
      showError(err instanceof Error ? err.message : "Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  function handleOtpChange(idx: number, raw: string) {
    const digits = raw.replace(/\D/g, "");
    if (!digits) {
      const next = [...otpDigits];
      next[idx] = "";
      setOtpDigits(next);
      return;
    }
    const next = [...otpDigits];
    if (digits.length > 1) {
      for (let i = 0; i < digits.length && idx + i < CODE_BOX_COUNT; i += 1) {
        next[idx + i] = digits[i];
      }
      setOtpDigits(next);
      const focusIdx = Math.min(idx + digits.length, CODE_BOX_COUNT - 1);
      otpRefs.current[focusIdx]?.focus();
      return;
    }
    next[idx] = digits;
    setOtpDigits(next);
    if (idx < CODE_BOX_COUNT - 1) {
      otpRefs.current[idx + 1]?.focus();
    }
  }

  function handleOtpKeyDown(idx: number, e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Backspace" && !otpDigits[idx] && idx > 0) {
      otpRefs.current[idx - 1]?.focus();
    }
  }

  function handleOtpPaste(e: ClipboardEvent<HTMLInputElement>) {
    const pasted = e.clipboardData.getData("text").replace(/\D/g, "");
    if (!pasted) return;
    e.preventDefault();
    const next = Array(CODE_BOX_COUNT).fill("");
    for (let i = 0; i < Math.min(pasted.length, CODE_BOX_COUNT); i += 1) {
      next[i] = pasted[i];
    }
    setOtpDigits(next);
    const focusIdx = Math.min(pasted.length, CODE_BOX_COUNT) - 1;
    if (focusIdx >= 0) otpRefs.current[focusIdx]?.focus();
  }

  async function handleOtpSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!otpEmail) return;
    const code = otpDigits.join("").trim();
    if (code.length !== CODE_BOX_COUNT) {
      showError("Enter all 6 digits from your email.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await onVerifyEmailOtp(otpEmail, code);
      setPassword("");
      setInviteCode("");
      setOtpEmail(null);
      setOtpDigits(Array(CODE_BOX_COUNT).fill(""));
    } catch (err) {
      showError(err instanceof Error ? err.message : "Invalid or expired code.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleOtpResend() {
    if (!otpEmail || otpCooldown > 0 || otpResending) return;
    setError(null);
    setOtpResending(true);
    try {
      await onResendEmailOtp(otpEmail);
      setOtpCooldown(45);
      setOtpDigits(Array(CODE_BOX_COUNT).fill(""));
      setOtpNotice(`A fresh 6-digit code was sent to ${otpEmail}.`);
      otpRefs.current[0]?.focus();
    } catch (err) {
      showError(err instanceof Error ? err.message : "Could not resend code. Please wait a moment.");
    } finally {
      setOtpResending(false);
    }
  }

  function ask(kind: PromptKind, hint = ""): Promise<string> {
    setPromptKind(kind);
    setPromptHint(hint);
    setPromptValue("");
    setCodeDigits(Array(CODE_BOX_COUNT).fill(""));
    return new Promise<string>((resolve) => {
      resolverRef.current = resolve;
    });
  }

  function stopQr() {
    qrAbortRef.current?.abort();
    qrAbortRef.current = null;
    setQrUrl(null);
    setQrBusy(false);
    setQrElapsedSec(0);
  }

  useEffect(() => {
    return () => {
      qrAbortRef.current?.abort();
    };
  }, []);

  // Track how long the current QR attempt has been active (so auto-rotated QR codes
  // do not reset the 45-second Retry countdown).
  useEffect(() => {
    if (tgMethod !== "qr" || qrSessionId === 0) {
      setQrElapsedSec(0);
      return;
    }
    setQrElapsedSec(0);
    const id = window.setInterval(() => {
      setQrElapsedSec((prev) => (prev < QR_RETRY_DELAY_SEC ? prev + 1 : prev));
    }, 1000);
    return () => window.clearInterval(id);
  }, [tgMethod, qrSessionId]);

  async function startQrLogin() {
    if (!hasBundledKeys) return;
    stopQr();
    setError(null);
    setQrBusy(true);
    setTgMethod("qr");
    setQrSessionId((n) => n + 1);
    const controller = new AbortController();
    qrAbortRef.current = controller;

    try {
      const { signInBrowserWithQr } = await import("./telegram/auth.ts");
      await signInBrowserWithQr({
        apiId: bundledApiId,
        apiHash: bundledApiHash,
        staySignedIn,
        abortSignal: controller.signal,
        onQrUrl: (url) => {
          if (!controller.signal.aborted) {
            setQrUrl(url);
            setQrBusy(false);
          }
        },
        password: (hint) => ask("password", hint),
      });
      if (!controller.signal.aborted) {
        onTelegramSignedIn();
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const raw = err instanceof Error ? err.message : String(err);
      showError(raw || "QR sign-in failed. Try again or use your phone number.");
      setQrBusy(false);
    } finally {
      if (qrAbortRef.current === controller) {
        qrAbortRef.current = null;
      }
    }
  }

  function submitPrompt(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const resolve = resolverRef.current;
    if (!resolve) return;
    const value = promptKind === "code" ? codeDigits.join("").trim() : promptValue.trim();
    if (!value) {
      showError(promptKind === "code" ? "Enter the verification code." : "This field is required.");
      return;
    }
    setError(null);
    resolverRef.current = null;
    setPromptKind(null);
    resolve(value);
  }

  function handleCodeChange(idx: number, raw: string) {
    const digits = raw.replace(/\D/g, "");
    if (!digits) {
      const next = [...codeDigits];
      next[idx] = "";
      setCodeDigits(next);
      return;
    }
    const next = [...codeDigits];
    if (digits.length > 1) {
      for (let i = 0; i < digits.length && idx + i < CODE_BOX_COUNT; i += 1) {
        next[idx + i] = digits[i];
      }
      setCodeDigits(next);
      const focusIdx = Math.min(idx + digits.length, CODE_BOX_COUNT - 1);
      codeRefs.current[focusIdx]?.focus();
      return;
    }
    next[idx] = digits;
    setCodeDigits(next);
    if (idx < CODE_BOX_COUNT - 1) {
      codeRefs.current[idx + 1]?.focus();
    }
  }

  function handleCodeKeyDown(idx: number, e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Backspace" && !codeDigits[idx] && idx > 0) {
      codeRefs.current[idx - 1]?.focus();
    }
  }

  function handleCodePaste(e: ClipboardEvent<HTMLInputElement>) {
    const pasted = e.clipboardData.getData("text").replace(/\D/g, "");
    if (!pasted) return;
    e.preventDefault();
    const next = Array(CODE_BOX_COUNT).fill("");
    for (let i = 0; i < Math.min(pasted.length, CODE_BOX_COUNT); i += 1) {
      next[i] = pasted[i];
    }
    setCodeDigits(next);
    const focusIdx = Math.min(pasted.length, CODE_BOX_COUNT) - 1;
    if (focusIdx >= 0) codeRefs.current[focusIdx]?.focus();
  }

  async function startTelegramLogin(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);

    if (!hasBundledKeys) {
      showError(
        "Setup error: Telegram API keys are missing. Add VITE_API_ID and VITE_API_HASH to web/.env.local and rebuild.",
      );
      return;
    }

    const rawPhone = phoneNumber.trim();
    if (!rawPhone) {
      showError("Enter your phone number to receive a Telegram code.");
      return;
    }
    const cleanedPhone = rawPhone.startsWith("+")
      ? rawPhone.replace(/[\s()-]/g, "")
      : `${countryCode}${rawPhone.replace(/[\s()-]/g, "")}`.replace(/^\+\+/, "+");
    if (!/^\+\d{6,16}$/.test(cleanedPhone)) {
      showError("Enter a valid phone number including country code (e.g. +15551234567).");
      return;
    }

    setSubmitting(true);
    try {
      const auth = await import("./telegram/auth.ts");
      await auth.signInBrowser({
        apiId: bundledApiId,
        apiHash: bundledApiHash,
        staySignedIn,
        callbacks: {
          phoneNumber: () => Promise.resolve(cleanedPhone),
          phoneCode: (delivery) =>
            ask(
              "code",
              delivery
                ? `Enter the login code sent via ${delivery}.`
                : "Enter the login code sent by Telegram.",
            ),
          password: (hint) =>
            ask(
              "password",
              hint
                ? `Two-step verification password (hint: ${hint}).`
                : "Enter your Telegram two-step verification (2FA) password.",
            ),
          emailAddress: () => ask("email", "Telegram requested a login email address."),
          emailVerification: () =>
            ask("emailCode", "Enter the verification code sent to your email."),
        },
      });
      onTelegramSignedIn();
    } catch (err) {
      setPromptKind(null);
      resolverRef.current = null;
      showError(
        err instanceof Error
          ? err.message
          : "Could not sign in to Telegram. Please check your details and try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const hasThirdStep = promptKind === "password" || promptKind === "email";
  const tgSteps = hasThirdStep
    ? ["1. Phone", "2. OTP code", "3. 2FA"]
    : ["1. Phone", "2. OTP code"];
  const tgStepIndex =
    promptKind === "code" || promptKind === "emailCode"
      ? 2
      : hasThirdStep
        ? 3
        : 1;

  return (
    <div className="min-h-screen bg-[var(--color-page)] text-[var(--color-ink)] grid grid-cols-1 lg:grid-cols-[1.08fr_1fr]">
      {/* Left split: drifting gradient panel + rolling file rows (short header on phone) */}
      <aside className="relative overflow-hidden sl-hero-gradient px-6 py-8 sm:px-10 sm:py-10 lg:m-4 lg:rounded-[32px] flex flex-col justify-between min-h-[180px] lg:min-h-[calc(100vh-2rem)]">
        <div
          className="sl-drift-layer sl-hero-glow absolute -inset-10 pointer-events-none opacity-80"
          aria-hidden="true"
        />
        <div className="sl-grain absolute inset-0 pointer-events-none opacity-80" aria-hidden="true" />

        <div className="relative z-10 flex items-center justify-between gap-4">
          <button
            type="button"
            onClick={onBackToLanding}
            className="inline-flex items-center gap-2 text-[#F2F2F2] font-display font-semibold text-base tracking-tight hover:opacity-85 transition-opacity cursor-pointer"
          >
            <span
              className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#0B0B0B]/80 text-[#F2F2F2]"
              aria-hidden="true"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5">
                <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
              </svg>
            </span>
            <span>SkyLocker</span>
          </button>
          <button
            type="button"
            onClick={onBackToLanding}
            className="rounded-full bg-[#0B0B0B]/55 backdrop-blur-xs px-3.5 py-1.5 text-xs font-medium text-[#F2F2F2] hover:bg-[#0B0B0B]/80 transition-colors cursor-pointer"
          >
            <RollText>Back home</RollText>
          </button>
        </div>

        <div className="relative z-10 pt-8 lg:pt-0 space-y-3">
          <h1
            className="font-display font-semibold text-[#F2F2F2] leading-[0.98] tracking-[-0.04em]"
            style={{ fontSize: "clamp(32px, 5vw, 68px)" }}
          >
            Your files.
            <br />
            In your locker.
          </h1>
          <p className="text-sm sm:text-base text-[#F2F2F2]/85 max-w-md leading-relaxed">
            {CLOUD_ENABLED
              ? "Sign in with Email to use SkyLocker Cloud, or connect Self Host directly from this browser."
              : "Connect Self Host straight from this browser. No server required."}
          </p>
        </div>

        {/* Three slow rolling file rows (desktop only for clean phone focus) */}
        <div className="relative z-10 hidden lg:block space-y-3 pt-10 -mx-10 overflow-hidden" aria-hidden="true">
          {LOGIN_ROWS.map((row) => (
            <div key={row.cls} className="overflow-hidden">
              <div className={`${row.cls} flex items-center gap-3 w-max will-change-transform`}>
                {[...row.items, ...row.items].map((item, i) => (
                  <span
                    key={`${item.label}-${i}`}
                    className={`rounded-[14px] px-4 py-2 text-sm font-display font-semibold whitespace-nowrap ${item.bg}`}
                  >
                    {item.label}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </aside>

      {/* Right split: dark form panel */}
      <main className="flex flex-col justify-center items-center px-5 py-10 sm:px-10 lg:px-14">
        <div className="w-full max-w-[440px] space-y-6">
          {/* Storage mode sliding pill switch — Email first (default), Self Host second */}
          <div
            role="tablist"
            aria-label="Storage mode"
            className="relative grid grid-cols-2 rounded-[16px] bg-[var(--color-panel)] border border-[var(--color-border-subtle)] p-1"
          >
            <span
              aria-hidden="true"
              className="absolute top-1 bottom-1 left-1 w-[calc(50%-0.25rem)] rounded-[12px] bg-[#0A66F5] transition-transform duration-300 ease-out"
              style={{
                transform: storageMode === "telegram" ? "translateX(100%)" : "translateX(0%)",
              }}
            />
            <button
              type="button"
              role="tab"
              aria-selected={storageMode === "cloud"}
              onClick={() => switchStorageMode("cloud")}
              className={`relative z-10 rounded-[12px] py-2.5 text-sm font-medium transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#CFC6FF]/70 ${
                storageMode === "cloud"
                  ? "text-[#F2F2F2]"
                  : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
              }`}
            >
              Email
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={storageMode === "telegram"}
              onClick={() => switchStorageMode("telegram")}
              className={`relative z-10 rounded-[12px] py-2.5 text-sm font-medium transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#CFC6FF]/70 ${
                storageMode === "telegram"
                  ? "text-[#F2F2F2]"
                  : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
              }`}
            >
              Self Host
            </button>
          </div>

          {storageMode === "telegram" ? (
            <section className="space-y-5 sl-slide-in" key="telegram-panel">
              <div className="rounded-[14px] border border-[#0A66F5]/35 bg-[#0A66F5]/10 px-4 py-3 text-xs text-[#F2F2F2]/90 leading-relaxed space-y-1">
                <p className="font-semibold text-[#CFC6FF]">
                  Straight from your browser to Telegram
                </p>
                <p className="text-[var(--color-muted)]">
                  Your phone number, code, 2FA password, and session never touch our server.
                  Files are stored in a private SkyLocker Drive channel in your Telegram account.
                </p>
              </div>

              {!hasBundledKeys ? (
                <div
                  role="alert"
                  className="rounded-[14px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-4 py-3 text-xs text-[#FF9B9B] leading-relaxed"
                >
                  <strong>Setup error:</strong> Telegram API keys are missing. Add{" "}
                  <code className="font-mono text-[#F2F2F2]">VITE_API_ID</code> and{" "}
                  <code className="font-mono text-[#F2F2F2]">VITE_API_HASH</code> to{" "}
                  <code className="font-mono text-[#F2F2F2]">web/.env.local</code> and rebuild.
                </div>
              ) : null}

              {resumingTg ? (
                <div className="flex items-center justify-center gap-3 py-8 text-sm text-[var(--color-muted)]">
                  <span>Checking saved session</span>
                  <LoadingDots label="Checking saved session" className="text-[#0A66F5]" />
                </div>
              ) : promptKind ? (
                <form
                  key={promptKind}
                  onSubmit={submitPrompt}
                  className="space-y-4 sl-slide-in"
                >
                  {/* Dynamic step indicator (adds 3. 2FA only if Telegram asks for it) */}
                  <div className="space-y-1.5" aria-label={`Step ${tgStepIndex} of ${tgSteps.length}`}>
                    <div className="flex items-center gap-2">
                      {tgSteps.map((label, idx) => (
                        <span
                          key={label}
                          className={`h-1.5 flex-1 rounded-full transition-colors ${
                            idx + 1 <= tgStepIndex ? "bg-[#0A66F5]" : "bg-[#2A2A2A]"
                          }`}
                        />
                      ))}
                    </div>
                    <div className="flex justify-between text-[11px] text-[var(--color-muted)]">
                      {tgSteps.map((label, idx) => (
                        <span
                          key={label}
                          className={
                            idx + 1 === tgStepIndex
                              ? "text-[var(--color-ink)] font-medium"
                              : undefined
                          }
                        >
                          {label}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="tg-prompt" className="block text-sm font-medium text-[var(--color-ink)]">
                      {promptKind === "code"
                        ? "Telegram login code"
                        : promptKind === "password"
                          ? "2FA password"
                          : promptKind === "email"
                            ? "Login email"
                            : "Email code"}
                    </label>
                    {promptHint ? (
                      <p className="text-xs text-[var(--color-muted)]">{promptHint}</p>
                    ) : null}
                  </div>

                  {promptKind === "code" ? (
                    <div className="flex items-center justify-between gap-2.5">
                      {codeDigits.map((digit, idx) => (
                        <input
                          key={idx}
                          ref={(el) => {
                            codeRefs.current[idx] = el;
                          }}
                          type="text"
                          inputMode="numeric"
                          autoComplete={idx === 0 ? "one-time-code" : "off"}
                          autoFocus={idx === 0}
                          maxLength={CODE_BOX_COUNT}
                          aria-label={`Code digit ${idx + 1}`}
                          value={digit}
                          onChange={(e) => handleCodeChange(idx, e.target.value)}
                          onKeyDown={(e) => handleCodeKeyDown(idx, e)}
                          onPaste={handleCodePaste}
                          className="h-14 w-full rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] text-center text-2xl font-display font-semibold text-[var(--color-ink)] focus:border-[#0A66F5] focus:outline-none transition-colors"
                        />
                      ))}
                    </div>
                  ) : promptKind === "password" ? (
                    <div className="relative">
                      <input
                        id="tg-prompt"
                        type={showTgPassword ? "text" : "password"}
                        autoFocus
                        required
                        autoComplete="off"
                        value={promptValue}
                        onChange={(e) => setPromptValue(e.target.value)}
                        className="w-full rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] pl-4 pr-12 py-3 text-base text-[var(--color-ink)] focus:border-[#0A66F5] focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setShowTgPassword((v) => !v)}
                        aria-label={showTgPassword ? "Hide password" : "Show password"}
                        className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-[var(--color-muted)] hover:text-[var(--color-ink)] cursor-pointer"
                      >
                        <EyeIcon open={showTgPassword} />
                      </button>
                    </div>
                  ) : (
                    <input
                      id="tg-prompt"
                      type={promptKind === "email" ? "email" : "text"}
                      autoFocus
                      required
                      autoComplete="off"
                      value={promptValue}
                      onChange={(e) => setPromptValue(e.target.value)}
                      className="w-full rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-4 py-3 text-base text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none"
                    />
                  )}

                  {error ? (
                    <div
                      key={errorKey}
                      role="alert"
                      className="sl-shake rounded-[14px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-4 py-3 text-sm text-[#FF9B9B]"
                    >
                      {error}
                    </div>
                  ) : null}

                  <button
                    type="submit"
                    className="w-full rounded-[14px] bg-[#F2F2F2] text-[#0B0B0B] px-5 py-3.5 text-base font-medium hover:bg-[#CFC6FF] transition-colors cursor-pointer"
                  >
                    <RollText>Continue</RollText>
                  </button>
                </form>
              ) : (
                <form onSubmit={(e) => void startTelegramLogin(e)} className="space-y-4">
                  <div className="flex items-center justify-between gap-2 pb-1">
                    <span className="text-xs text-[var(--color-muted)]">Sign in method</span>
                    <div className="inline-flex rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          stopQr();
                          setTgMethod("phone");
                          setError(null);
                        }}
                        className={`rounded-[8px] px-2.5 py-1 font-medium cursor-pointer transition-colors ${
                          tgMethod === "phone"
                            ? "bg-[#242424] text-[#F2F2F2]"
                            : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                        }`}
                      >
                        Phone
                      </button>
                      <button
                        type="button"
                        disabled={!hasBundledKeys}
                        onClick={() => void startQrLogin()}
                        className={`rounded-[8px] px-2.5 py-1 font-medium cursor-pointer transition-colors disabled:opacity-45 ${
                          tgMethod === "qr"
                            ? "bg-[#242424] text-[#F2F2F2]"
                            : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                        }`}
                      >
                        QR code
                      </button>
                    </div>
                  </div>

                  {tgMethod === "qr" ? (
                    <div className="rounded-[18px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-5 flex flex-col items-center text-center gap-4">
                      {qrUrl ? (
                        <QrCode value={qrUrl} size={192} label="Telegram QR login code" />
                      ) : (
                        <div className="h-[204px] w-[204px] rounded-[16px] bg-[#0B0B0B] border border-[var(--color-border-subtle)] flex items-center justify-center text-xs text-[var(--color-muted)] gap-2">
                          {qrBusy ? (
                            <>
                              <span>Generating QR</span>
                              <LoadingDots label="Generating QR" className="text-[#0A66F5]" />
                            </>
                          ) : (
                            <span>Click refresh below</span>
                          )}
                        </div>
                      )}
                      <div className="space-y-1">
                        <p className="text-sm font-medium text-[var(--color-ink)]">
                          Scan with Telegram
                        </p>
                        <p className="text-xs text-[var(--color-muted)] max-w-xs leading-relaxed">
                          Open Telegram on your phone &rarr; <strong>Settings &rarr; Devices &rarr; Link Desktop Device</strong>.
                        </p>
                      </div>
                      {qrUrl ? (
                        <div className="w-full rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)]/80 px-3.5 py-2.5 text-left space-y-2">
                          <p className="text-[11px] leading-relaxed text-[var(--color-muted)]">
                            Already scanned? Please wait about <strong className="text-[var(--color-ink)] font-medium">15 seconds</strong> for it to finish loading.
                            {qrElapsedSec < QR_RETRY_DELAY_SEC
                              ? ` If nothing happens, you can retry in ${QR_RETRY_DELAY_SEC - qrElapsedSec}s.`
                              : " Taking too long? Tap Retry below to get a fresh code."}
                          </p>
                          <div className="h-1 w-full overflow-hidden rounded-full bg-[#222222]" aria-hidden="true">
                            <div
                              className={`h-full rounded-full transition-all duration-1000 ease-linear ${
                                qrElapsedSec >= QR_RETRY_DELAY_SEC ? "bg-[#0A66F5]" : "bg-[#0A66F5]/65"
                              }`}
                              style={{
                                width: `${Math.min(100, Math.round((qrElapsedSec / QR_RETRY_DELAY_SEC) * 100))}%`,
                              }}
                            />
                          </div>
                        </div>
                      ) : null}
                      {error ? (
                        <div
                          key={errorKey}
                          role="alert"
                          className="w-full sl-shake rounded-[12px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-3.5 py-2.5 text-xs text-[#FF9B9B]"
                        >
                          {error}
                        </div>
                      ) : null}
                      <div className="flex items-center gap-2 w-full">
                        {(() => {
                          const canRetry = Boolean(error) || !qrUrl || qrElapsedSec >= QR_RETRY_DELAY_SEC;
                          const remaining = Math.max(0, QR_RETRY_DELAY_SEC - qrElapsedSec);
                          return (
                            <button
                              type="button"
                              disabled={qrBusy || !canRetry}
                              onClick={() => void startQrLogin()}
                              className="flex-1 rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-3 py-2 text-xs font-medium text-[var(--color-ink)] hover:bg-[#222222] disabled:opacity-45 disabled:hover:bg-[var(--color-page)] disabled:cursor-not-allowed cursor-pointer transition-colors"
                            >
                              {qrBusy ? "Generating..." : !qrUrl ? "Refresh QR" : canRetry ? "Retry" : `Retry (${remaining}s)`}
                            </button>
                          );
                        })()}
                        <button
                          type="button"
                          onClick={() => {
                            stopQr();
                            setTgMethod("phone");
                            setError(null);
                          }}
                          className="flex-1 rounded-[12px] bg-[#F2F2F2] text-[#0B0B0B] px-3 py-2 text-xs font-medium hover:bg-[#CFC6FF] cursor-pointer"
                        >
                          Use phone
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="space-y-1.5" aria-label="Step 1 of 2">
                        <div className="flex items-center gap-2">
                          <span className="h-1.5 flex-1 rounded-full bg-[#0A66F5]" />
                          <span className="h-1.5 flex-1 rounded-full bg-[#2A2A2A]" />
                        </div>
                        <div className="flex justify-between text-[11px] text-[var(--color-muted)]">
                          <span className="text-[var(--color-ink)] font-medium">1. Phone</span>
                          <span>2. OTP code</span>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <label htmlFor="tg-phone" className="block text-sm font-medium text-[var(--color-ink)]">
                          Phone number
                        </label>
                        <div className="flex items-stretch gap-2">
                          <CountryPicker value={countryCode} onChange={setCountryCode} />
                          <input
                            id="tg-phone"
                            name="phone"
                            type="tel"
                            inputMode="tel"
                            required
                            autoComplete="tel-national"
                            value={phoneNumber}
                            onChange={(e) => setPhoneNumber(e.target.value)}
                            placeholder={countryCode === "+" ? "+44 7700 900077" : "98765 43210"}
                            className="w-full min-w-0 rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-4 py-3 text-base text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none transition-colors"
                          />
                        </div>
                        <p className="text-xs text-[var(--color-muted)]">
                          Works worldwide. Pick a country code or type a full <span className="font-mono">+</span> number.
                        </p>
                      </div>

                      <label className="flex items-start gap-2.5 text-xs text-[var(--color-muted)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={staySignedIn}
                          onChange={(e) => setStaySignedIn(e.target.checked)}
                          className="mt-0.5 accent-[#0A66F5]"
                        />
                        <span>
                          <strong className="text-[var(--color-ink)] font-medium">Stay signed in</strong>{" "}
                          on this device (uncheck on shared computers).
                        </span>
                      </label>

                      {error ? (
                        <div
                          key={errorKey}
                          role="alert"
                          className="sl-shake rounded-[14px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-4 py-3 text-sm text-[#FF9B9B]"
                        >
                          {error}
                        </div>
                      ) : null}

                      <button
                        type="submit"
                        disabled={submitting || !hasBundledKeys}
                        className="w-full rounded-[14px] bg-[#F2F2F2] text-[#0B0B0B] px-5 py-3.5 text-base font-medium hover:bg-[#CFC6FF] disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer inline-flex items-center justify-center gap-2.5"
                      >
                        {submitting ? (
                          <>
                            <span>Sending code</span>
                            <LoadingDots label="Sending Telegram code" />
                          </>
                        ) : (
                          <RollText>Send code</RollText>
                        )}
                      </button>
                    </>
                  )}
                </form>
              )}
            </section>
          ) : !CLOUD_ENABLED ? (
            <section className="space-y-4 sl-slide-in" key="cloud-soon-panel">
              <div className="relative rounded-[20px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] overflow-hidden p-5 space-y-4">
                <div
                  aria-hidden="true"
                  className="absolute inset-0 opacity-15 pointer-events-none"
                  style={{
                    background:
                      "linear-gradient(135deg, #0A66F5 0%, #CFC6FF 55%, #FF7DA8 100%)",
                  }}
                />
                <div className="relative z-10 flex items-center justify-between gap-2">
                  <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                    SkyLocker Cloud
                  </h2>
                  <span className="shrink-0 rounded-full border border-[#FFB020]/35 bg-[#FFB020]/10 px-2.5 py-1 text-[11px] font-medium text-[#FFD59A]">
                    Under development
                  </span>
                </div>

                <p className="relative z-10 text-sm text-[var(--color-ink)]/90 leading-relaxed">
                  Free cloud storage with shareable links in a Google Drive–style UI, backed by Telegram but no Telegram account needed.
                </p>

                <ul className="relative z-10 space-y-2 text-xs text-[var(--color-muted)] leading-relaxed">
                  <li className="flex items-start gap-2">
                    <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[#CFC6FF] shrink-0" />
                    <span>Free cloud storage with simple email login</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[#CFC6FF] shrink-0" />
                    <span>Shareable links with passwords, expiry & download limits</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[#CFC6FF] shrink-0" />
                    <span>Folders, previews, Trash & Restore, and multi-select</span>
                  </li>
                </ul>

                <div className="relative z-10 rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-page)]/90 p-3.5 space-y-3">
                  <p className="text-xs text-[var(--color-muted)] leading-relaxed">
                    Currently <strong className="text-[#FFD59A]">under development</strong> due to server costs. Solo indie project on a small budget — optional support helps cover hosting so we can bring this live ASAP.
                  </p>
                  <div className="space-y-2">
                    <p className="text-[11px] font-medium text-[#CFC6FF]">
                      Optional support via UPI
                    </p>
                    <div className="flex items-center justify-between gap-2 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-2">
                      <code className="font-mono text-xs text-[var(--color-ink)] select-all truncate">
                        {SUPPORT_UPI_ID}
                      </code>
                      <button
                        type="button"
                        onClick={() => void handleCopyUpi()}
                        className="shrink-0 rounded-[8px] border border-[var(--color-border-subtle)] bg-[var(--color-page)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-ink)] hover:bg-[#242424] transition-colors cursor-pointer"
                      >
                        {upiCopied ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <div className="flex items-center gap-2">
                      <a
                        href={SUPPORT_UPI_URL}
                        className="flex-1 inline-flex items-center justify-center rounded-[10px] bg-[#0A66F5] px-3 py-2 text-xs font-semibold text-[#F2F2F2] hover:bg-[#2577F7] transition-colors"
                      >
                        Open UPI app
                      </a>
                      <a
                        href={GITHUB_REPO_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-[10px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-3 py-2 text-xs font-medium text-[var(--color-ink)] hover:bg-[#242424] transition-colors"
                      >
                        <GitHubIcon className="h-3.5 w-3.5" />
                        <span>Contribute</span>
                      </a>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => switchStorageMode("telegram")}
                  className="relative z-10 w-full rounded-[12px] bg-[#F2F2F2] text-[#0B0B0B] px-4 py-2.5 text-sm font-medium hover:bg-[#CFC6FF] transition-colors cursor-pointer"
                >
                  <RollText>Use Self Host now</RollText>
                </button>
              </div>
            </section>
          ) : otpEmail ? (
            <section className="space-y-5 sl-slide-in" key="cloud-otp-panel">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                    Verify your email
                  </h2>
                  <span className="rounded-full border border-[#0A66F5]/35 bg-[#0A66F5]/12 px-2.5 py-1 text-[11px] font-medium text-[#7BAEFF]">
                    6-digit code
                  </span>
                </div>
                <p className="text-xs text-[var(--color-muted)] leading-relaxed">
                  {otpNotice ?? `We sent a 6-digit verification code to ${otpEmail}.`} Check your spam folder if you don&apos;t see it.
                </p>
              </div>

              <form onSubmit={(e) => void handleOtpSubmit(e)} className="space-y-4">
                <div className="flex items-center justify-between gap-2.5">
                  {otpDigits.map((digit, idx) => (
                    <input
                      key={idx}
                      ref={(el) => {
                        otpRefs.current[idx] = el;
                      }}
                      type="text"
                      inputMode="numeric"
                      autoComplete={idx === 0 ? "one-time-code" : "off"}
                      autoFocus={idx === 0}
                      maxLength={CODE_BOX_COUNT}
                      aria-label={`Email code digit ${idx + 1}`}
                      value={digit}
                      onChange={(e) => handleOtpChange(idx, e.target.value)}
                      onKeyDown={(e) => handleOtpKeyDown(idx, e)}
                      onPaste={handleOtpPaste}
                      className="h-14 w-full rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] text-center text-2xl font-display font-semibold text-[var(--color-ink)] focus:border-[#0A66F5] focus:outline-none transition-colors"
                    />
                  ))}
                </div>

                {error ? (
                  <div
                    key={errorKey}
                    role="alert"
                    className="sl-shake rounded-[14px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-4 py-3 text-sm text-[#FF9B9B]"
                  >
                    {error}
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full rounded-[14px] bg-[#0A66F5] text-[#F2F2F2] px-5 py-3.5 text-base font-medium hover:bg-[#2577F7] disabled:opacity-50 transition-colors cursor-pointer inline-flex items-center justify-center gap-2.5"
                >
                  {submitting ? (
                    <>
                      <span>Verifying</span>
                      <LoadingDots label="Verifying code" />
                    </>
                  ) : (
                    <RollText>Verify &amp; sign in</RollText>
                  )}
                </button>

                <div className="flex items-center justify-between gap-2 pt-1 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setOtpEmail(null);
                      setOtpDigits(Array(CODE_BOX_COUNT).fill(""));
                      setError(null);
                      setOtpNotice(null);
                    }}
                    className="text-[var(--color-muted)] hover:text-[var(--color-ink)] transition-colors cursor-pointer"
                  >
                    &larr; Back
                  </button>
                  <button
                    type="button"
                    disabled={otpCooldown > 0 || otpResending}
                    onClick={() => void handleOtpResend()}
                    className="text-[#7BAEFF] hover:text-[#9EC5FF] disabled:text-[var(--color-muted)] disabled:cursor-not-allowed transition-colors cursor-pointer"
                  >
                    {otpResending
                      ? "Sending..."
                      : otpCooldown > 0
                        ? `Resend code (${otpCooldown}s)`
                        : "Resend code"}
                  </button>
                </div>
              </form>
            </section>
          ) : (
            <section className="space-y-5 sl-slide-in" key="cloud-panel">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  {isNewUser ? "Create account" : "Sign in"}
                </h2>
                <span className="rounded-full border border-[#0A66F5]/35 bg-[#0A66F5]/12 px-2.5 py-1 text-[11px] font-medium text-[#7BAEFF]">
                  Free Cloud
                </span>
              </div>

              <form onSubmit={(e) => void handleCloudSubmit(e)} className="space-y-4">
                <div className="space-y-1.5">
                  <label htmlFor="sl-email" className="block text-sm font-medium text-[var(--color-ink)]">
                    Email
                  </label>
                  <input
                    id="sl-email"
                    name="email"
                    type="email"
                    required
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    className="w-full rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-4 py-3 text-base text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none transition-colors"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="sl-password" className="block text-sm font-medium text-[var(--color-ink)]">
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id="sl-password"
                      name="password"
                      type={showPassword ? "text" : "password"}
                      required
                      minLength={isNewUser ? 10 : 1}
                      autoComplete={isNewUser ? "new-password" : "current-password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={isNewUser ? "At least 10 characters" : "Your password"}
                      className="w-full rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] pl-4 pr-12 py-3 text-base text-[var(--color-ink)] placeholder:text-[var(--color-muted)]/70 focus:border-[#0A66F5] focus:outline-none transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-[var(--color-muted)] hover:text-[var(--color-ink)] cursor-pointer"
                    >
                      <EyeIcon open={showPassword} />
                    </button>
                  </div>
                </div>

                {isNewUser ? (
                  <label className="flex items-start gap-2.5 text-xs text-[var(--color-muted)] leading-relaxed cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={acceptedTerms}
                      onChange={(e) => {
                        setAcceptedTerms(e.target.checked);
                        if (e.target.checked && error?.includes("Terms of Service")) {
                          setError(null);
                        }
                      }}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--color-border-subtle)] bg-[var(--color-panel)] accent-[#0A66F5] cursor-pointer"
                    />
                    <span>
                      I agree to the{" "}
                      <a
                        href="/terms"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[#7BAEFF] hover:text-[#9EC5FF] underline underline-offset-2"
                      >
                        Terms of Service
                      </a>{" "}
                      and{" "}
                      <a
                        href="/privacy"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[#7BAEFF] hover:text-[#9EC5FF] underline underline-offset-2"
                      >
                        Privacy Policy
                      </a>
                      , and I will not use SkyLocker for any illegal content or activity under local, regional, or international law.
                    </span>
                  </label>
                ) : null}

                {error ? (
                  <div
                    key={errorKey}
                    role="alert"
                    className="sl-shake rounded-[14px] border border-[#FF5C5C]/40 bg-[#FF5C5C]/10 px-4 py-3 text-sm text-[#FF9B9B]"
                  >
                    {error}
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={submitting || (isNewUser && !acceptedTerms)}
                  className="w-full rounded-[14px] bg-[#F2F2F2] text-[#0B0B0B] px-5 py-3.5 text-base font-medium hover:bg-[#CFC6FF] disabled:opacity-45 disabled:hover:bg-[#F2F2F2] disabled:cursor-not-allowed transition-colors cursor-pointer inline-flex items-center justify-center gap-2.5"
                >
                  {submitting ? (
                    <>
                      <span>{isNewUser ? "Creating" : "Signing in"}</span>
                      <LoadingDots label="Submitting" />
                    </>
                  ) : (
                    <RollText>{isNewUser ? "Create account" : "Sign in"}</RollText>
                  )}
                </button>

                {onGoogleLogin && GOOGLE_CLIENT_ID ? (
                  <div ref={googleWrapRef} className="space-y-3 pt-1">
                    <div className="flex items-center gap-3 text-[11px] text-[var(--color-muted)]">
                      <span className="h-px flex-1 bg-[var(--color-border-subtle)]" />
                      <span>or</span>
                      <span className="h-px flex-1 bg-[var(--color-border-subtle)]" />
                    </div>
                    <div
                      onMouseEnter={(e) => {
                        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
                        gsap.to(e.currentTarget, { y: -1, scale: 1.008, duration: 0.18, ease: "power2.out" });
                      }}
                      onMouseLeave={(e) => {
                        gsap.to(e.currentTarget, { y: 0, scale: 1, duration: 0.2, ease: "power2.out" });
                      }}
                      onMouseDown={(e) => {
                        gsap.to(e.currentTarget, { scale: 0.985, duration: 0.1, ease: "power2.out" });
                      }}
                      onMouseUp={(e) => {
                        gsap.to(e.currentTarget, { scale: 1.008, duration: 0.12, ease: "power2.out" });
                      }}
                      className={`relative w-full h-[50px] rounded-[14px] border border-[var(--color-border-subtle)] bg-[#141418] hover:border-[#3A3A44] hover:bg-[#1B1B22] transition-colors flex items-center justify-center gap-2.5 overflow-hidden cursor-pointer ${
                        googleBusy || (isNewUser && !acceptedTerms) ? "opacity-45 pointer-events-none" : ""
                      }`}
                    >
                      <svg viewBox="0 0 24 24" className="h-4.5 w-4.5 shrink-0" aria-hidden="true">
                        <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09Z" />
                        <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z" />
                        <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84Z" />
                        <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53Z" />
                      </svg>
                      <span className="text-sm font-medium text-[#F2F2F2]">
                        {googleBusy ? "Signing in with Google…" : "Continue with Google"}
                      </span>
                      {/* Invisible official Google button overlay keeps Brave/Chrome popup 100% reliable */}
                      <div
                        ref={googleBtnRef}
                        className="absolute inset-0 flex items-center justify-center opacity-0 cursor-pointer [&>div]:w-full [&_iframe]:w-full [&_iframe]:h-full"
                      />
                    </div>
                    {isNewUser && !acceptedTerms ? (
                      <p className="text-center text-[11px] text-[var(--color-muted)]">
                        Check the Terms &amp; Privacy box above to continue with Google.
                      </p>
                    ) : (
                      <p className="text-center text-[11px] text-[var(--color-muted)]">
                        By continuing, you agree to our{" "}
                        <a href="/terms" className="underline hover:text-[var(--color-ink)]">Terms</a>
                        {" & "}
                        <a href="/privacy" className="underline hover:text-[var(--color-ink)]">Privacy Policy</a>.
                      </p>
                    )}
                  </div>
                ) : null}

                <button
                  type="button"
                  onClick={() => {
                    setIsNewUser((v) => !v);
                    setError(null);
                  }}
                  className="w-full text-center text-xs text-[var(--color-muted)] hover:text-[var(--color-ink)] py-1 transition-colors cursor-pointer"
                >
                  {isNewUser
                    ? "Already have an account? Sign in"
                    : "New here? Create an account"}
                </button>
              </form>
            </section>
          )}

          {storageMode === "telegram" ? (
            <p className="text-center text-xs text-[var(--color-muted)] leading-relaxed">
              Built on the official Telegram API and open source on{" "}
              <a
                href={GITHUB_REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-[#3B82F6] hover:text-[#60A5FA] underline underline-offset-2 transition-colors"
              >
                GitHub
              </a>
              .
            </p>
          ) : null}

          <p className="text-center text-xs text-[var(--color-muted)]">
            Uses the Telegram API. Not affiliated with Telegram.
          </p>
        </div>
      </main>
    </div>
  );
}
