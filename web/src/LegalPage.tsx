import { RollText } from "./ui/RollText";

export type LegalDoc = "privacy" | "terms";

interface LegalPageProps {
  doc: LegalDoc;
  onNavigate: (path: "/" | "/privacy" | "/terms") => void;
}

export default function LegalPage({ doc, onNavigate }: LegalPageProps) {
  const isPrivacy = doc === "privacy";

  return (
    <div className="min-h-screen bg-[var(--color-page)] text-[var(--color-ink)] px-4 sm:px-6 py-6 sm:py-10 flex flex-col">
      <div className="max-w-3xl w-full mx-auto flex-1 space-y-8">
        <header className="flex items-center justify-between gap-4">
          <button
            type="button"
            onClick={() => onNavigate("/")}
            className="inline-flex items-center gap-2 font-display font-semibold text-base tracking-tight text-[var(--color-ink)] hover:opacity-80 transition-opacity cursor-pointer"
          >
            <span
              className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#0A66F5] text-[#F2F2F2]"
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
            onClick={() => onNavigate("/")}
            className="rounded-full border border-[var(--color-border-subtle)] bg-[var(--color-panel)] px-4 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[#222222] transition-colors cursor-pointer"
          >
            <RollText>Back home</RollText>
          </button>
        </header>

        <nav
          aria-label="Legal documents"
          className="inline-flex rounded-[14px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-1"
        >
          <button
            type="button"
            onClick={() => onNavigate("/privacy")}
            className={`rounded-[10px] px-4 py-2 text-xs font-medium transition-colors cursor-pointer ${
              isPrivacy
                ? "bg-[#0A66F5] text-[#F2F2F2]"
                : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
            }`}
          >
            Privacy Policy
          </button>
          <button
            type="button"
            onClick={() => onNavigate("/terms")}
            className={`rounded-[10px] px-4 py-2 text-xs font-medium transition-colors cursor-pointer ${
              !isPrivacy
                ? "bg-[#0A66F5] text-[#F2F2F2]"
                : "text-[var(--color-muted)] hover:text-[var(--color-ink)]"
            }`}
          >
            Terms of Service
          </button>
        </nav>

        <article className="rounded-[24px] border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-7 sm:p-10 space-y-7 leading-relaxed">
          {isPrivacy ? (
            <>
              <div className="space-y-2 border-b border-[var(--color-border-subtle)] pb-6">
                <h1 className="font-display font-semibold text-3xl sm:text-5xl text-[var(--color-ink)]">
                  Privacy Policy
                </h1>
                <p className="text-xs text-[var(--color-muted)]">
                  Last updated: December 30, 2026 · Plain language, no fine print.
                </p>
              </div>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[#CFC6FF]">
                  1. No ads, no analytics, no tracking
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  SkyLocker does not load ads, behavioral analytics, tracking cookies, or third-party
                  ad scripts, and we never sell or rent your data. Fonts and assets are served from the
                  same origin.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[#FFD59A]">
                  2. Self Host mode (Your own Telegram)
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  When you use <strong>Self Host</strong>, your browser connects straight to Telegram
                  over MTProto WebSockets. Your phone number, login code, 2FA password, and session
                  stay on your device and are never sent to our server.
                </p>
                <p className="text-sm text-[var(--color-ink)]/85">
                  Files are stored directly inside a private <strong>SkyLocker Drive</strong> channel
                  in your own Telegram account. Folder metadata and display names are stored in that
                  channel and cached locally in your browser.
                </p>
                <p className="text-sm text-[var(--color-ink)]/85">
                  If you enable optional <strong>Vault</strong> or <strong>Encrypted folders</strong>,
                  file names, MIME types, and contents are encrypted in your browser with{" "}
                  <code className="font-mono text-xs">AES-256-GCM</code> before upload. Folder
                  passphrases stay strictly in memory and are never written to disk or sent to our
                  server. If you lose your passphrase and recovery kit, those files cannot be opened
                  again.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[#6BA5FF]">
                  3. Email mode (SkyLocker Cloud)
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  When you create an account in <strong>Email</strong> mode, we store your email
                  address, a salted password hash (<code className="font-mono text-xs">scrypt</code>),
                  a timestamp recording when you accepted our Terms &amp; Privacy Policy, a SHA-256-hashed
                  session token (<code className="font-mono text-xs">HttpOnly</code> cookie), folder
                  and file metadata (name, size, checksum, detected type), share links, and a basic
                  activity log.
                </p>
                <p className="text-sm text-[var(--color-ink)]/85">
                  To verify new accounts, we send a single-use 6-digit OTP email through{" "}
                  <strong>Resend</strong>. Only a SHA-256 hash of the code is stored temporarily
                  (expires in 10 minutes and deleted after use).
                </p>
                <p className="text-sm text-[var(--color-ink)]/85">
                  Files uploaded in Email mode are encrypted server-side using chunked{" "}
                  <code className="font-mono text-xs">AES-256-GCM</code> and copied across two
                  private Telegram channels. This protects against accidental deletion or a single
                  channel wipe, <strong>not</strong> against Telegram account bans or Telegram
                  service outages (both channels share Telegram as the same storage provider). We do
                  not browse your files; access occurs only when strictly required to investigate
                  abuse reports, prevent illegal activity, or comply with valid legal obligations.
                  For zero-knowledge privacy where even the server owner cannot read your files, use{" "}
                  <strong>Encrypted folders</strong> / browser encryption or{" "}
                  <strong>Self Host</strong> mode.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  4. Google Sign-In
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  When you click <strong>Continue with Google</strong>, SkyLocker verifies your
                  Google ID token on the server using only your verified email address. If an Email
                  mode account already exists with that exact email, you are signed into that same
                  account — no duplicate account is created.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  5. Access keys, API, WebDAV &amp; SFTP
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  In Email mode, you can create scoped access keys (<strong>Read-only</strong> or{" "}
                  <strong>Read &amp; write</strong>) under <strong>Settings → Connected apps</strong>{" "}
                  for the HTTP API (<code className="font-mono text-xs">/api/v1</code>), WebDAV (
                  <code className="font-mono text-xs">/dav</code>), rclone, and the built-in SFTP
                  server (port <code className="font-mono text-xs">2222</code>). Keys are shown once,
                  stored only as SHA-256 hashes, never logged, and automatically revoked when you
                  change your password or delete your account. Browser-encrypted files and folders
                  are hidden from external protocols.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  6. Data export, deletion &amp; abuse reporting
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  You can export your account metadata (<code className="font-mono text-xs">.json</code>)
                  or a downloadable archive (<code className="font-mono text-xs">.zip</code> of
                  metadata and saved non-browser-encrypted files up to 100 MB) from{" "}
                  <strong>Settings → Storage</strong>. Non-owner Email accounts can permanently
                  delete their account and all stored files from both Telegram channels inside{" "}
                  <strong>Settings</strong>. Self Host users can clear SkyLocker-tagged files from
                  their private <code className="font-mono text-xs">SkyLocker Drive</code> channel
                  inside <strong>Settings</strong>. Logging out clears your session cookie (Email
                  mode) or local browser session storage (Self Host mode). For abuse reports on
                  share links, we store only a keyed HMAC hash of the reporter&rsquo;s IP address.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  7. Third-party infrastructure &amp; Google API Limited Use
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  SkyLocker uses the Telegram API for underlying file storage, Cloudflare Pages to
                  serve the web app and proxy API requests, AWS EC2 to host the Email mode API,
                  Resend to deliver OTP verification emails, and Google APIs for optional Google
                  Sign-In and Google Drive Import. Data processed by those services is also subject
                  to their respective privacy policies. SkyLocker is not affiliated with Telegram.
                </p>
                <p className="text-sm text-[var(--color-ink)]/85">
                  SkyLocker&rsquo;s use and transfer of information received from Google APIs adheres
                  to the Google API Services User Data Policy, including the Limited Use
                  requirements. Files imported from Google Drive are read once in your browser using
                  the <code className="font-mono text-xs">drive.file</code> scope and copied only to
                  your chosen SkyLocker destination.
                </p>
              </section>
            </>
          ) : (
            <>
              <div className="space-y-2 border-b border-[var(--color-border-subtle)] pb-6">
                <h1 className="font-display font-semibold text-3xl sm:text-5xl text-[var(--color-ink)]">
                  Terms of Service
                </h1>
                <p className="text-xs text-[var(--color-muted)]">
                  Last updated: December 30, 2026 · Plain language, strict zero-tolerance policy for illegal use.
                </p>
              </div>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  1. Agreement to terms
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  By creating an account or using SkyLocker (in <strong>Email</strong> mode or{" "}
                  <strong>Self Host</strong> mode), you agree to these Terms of Service and our{" "}
                  <strong>Privacy Policy</strong>. If you do not agree, do not create an account or
                  use the service.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[#FF8A8A]">
                  2. Strictly prohibited &amp; illegal use (local, regional &amp; international law)
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  You are solely responsible for everything you upload, store, encrypt, or share
                  through SkyLocker. You agree that you will <strong>never</strong> use SkyLocker for
                  anything illegal under applicable <strong>local, state, regional, national, or
                  international law</strong> — including the laws of your own jurisdiction and
                  applicable Indian laws (such as the Information Technology Act and Bharatiya Nyaya
                  Sanhita). Prohibited content and activity include, without limitation:
                </p>
                <ul className="list-disc pl-5 space-y-1.5 text-sm text-[var(--color-ink)]/85">
                  <li>
                    Child sexual abuse material (CSAM) or child exploitation of any kind (zero
                    tolerance — immediate permanent ban and reporting to relevant authorities where
                    required by law).
                  </li>
                  <li>
                    Malware, ransomware, viruses, spyware, phishing kits, credential stealers, or
                    cyberattack tools.
                  </li>
                  <li>
                    Non-consensual intimate imagery, doxxing, harassment, extortion, threats, or
                    impersonation/fraud.
                  </li>
                  <li>
                    Terrorism, violent extremism, incitement to violence, or content facilitating
                    illegal weapons, explosives, or controlled substances.
                  </li>
                  <li>
                    Pirated software, media, or any copyrighted/stolen material you do not have the
                    legal right to store or distribute.
                  </li>
                  <li>
                    Spam, abusive automated scraping, attempts to bypass security/rate limits, or
                    anything violating Telegram&rsquo;s Terms of Service.
                  </li>
                </ul>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[#FFB020]">
                  3. Enforcement, reports &amp; takedowns
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  Share links include a <strong>Report this file</strong> option. Links that reach{" "}
                  <strong>5 unique reports</strong> are automatically disabled pending owner review.
                  We reserve the right to revoke share links, delete offending files, and suspend or
                  permanently terminate any Email-mode account suspected of violating these Terms or
                  applicable regional/national laws — with or without prior notice. Where legally
                  compelled by a valid court order or law enforcement request, we may preserve and
                  disclose available account metadata (and non-client-encrypted content).
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  4. Encryption &amp; recovery responsibility
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  If you use browser-side encryption (Vault, encrypted files, or encrypted folders),
                  you are solely responsible for safeguarding your passphrase and recovery kit. We
                  cannot reset or recover lost passphrases or decrypt client-encrypted files.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  5. External access (API, WebDAV, SFTP) &amp; Google Drive Import
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  You are responsible for keeping any access keys you create private and revoking
                  them if exposed. Automated access via HTTP API, WebDAV, rclone, or SFTP is
                  subject to the same acceptable-use rules and rate limits as the web app. Deletes
                  performed over API, WebDAV, or SFTP move files to Trash rather than permanently
                  deleting them. When using Google Drive Import or Send to My Telegram, transfers
                  are copy-only and use your own internet bandwidth; you must have the legal right
                  to copy any file you import.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  6. Availability, limits &amp; no warranty
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  SkyLocker is an independent open-source project provided <strong>&ldquo;as is&rdquo;</strong>{" "}
                  and <strong>&ldquo;as available&rdquo;</strong> with no uptime guarantee or
                  warranty. Underlying storage depends on Telegram&rsquo;s API, limits, and
                  policies. Main and backup Telegram channels share Telegram as the same storage
                  provider, so they help against accidental deletion — not account bans or Telegram
                  outages. Always maintain your own offline backup of important files.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-display font-semibold text-xl text-[var(--color-ink)]">
                  7. Changes &amp; affiliation
                </h2>
                <p className="text-sm text-[var(--color-ink)]/85">
                  We may update these Terms or the Privacy Policy as the service evolves; continued
                  use after updates means you accept the revised terms. SkyLocker uses the Telegram
                  API and is not affiliated with, endorsed by, or sponsored by Telegram.
                </p>
              </section>
            </>
          )}
        </article>
      </div>

      <footer className="max-w-3xl w-full mx-auto pt-8 text-center text-xs text-[var(--color-muted)] space-y-2">
        <div className="flex items-center justify-center gap-5">
          <button
            type="button"
            onClick={() => onNavigate("/privacy")}
            className="hover:text-[var(--color-ink)] hover:underline cursor-pointer"
          >
            Privacy
          </button>
          <button
            type="button"
            onClick={() => onNavigate("/terms")}
            className="hover:text-[var(--color-ink)] hover:underline cursor-pointer"
          >
            Terms
          </button>
          <button
            type="button"
            onClick={() => onNavigate("/")}
            className="hover:text-[var(--color-ink)] hover:underline cursor-pointer"
          >
            Home
          </button>
        </div>
        <p>Uses the Telegram API. Not affiliated with Telegram.</p>
      </footer>
    </div>
  );
}
