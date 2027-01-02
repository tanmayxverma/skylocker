<div align="center">

<img src="docs/logo.svg" alt="SkyLocker" width="76" height="76" />

# SkyLocker

**A fast, encrypted cloud drive backed by Telegram.**  
Use it directly in your browser with your own Telegram account, sign in with Email or Google, or self-host the entire stack in one Docker command.

<p>
  <a href="https://skylocker.pages.dev"><img src="https://img.shields.io/badge/Open%20SkyLocker%20%E2%86%92-0A66F5?style=for-the-badge&logo=cloudflare&logoColor=F2F2F2" alt="Open SkyLocker" /></a>
  <a href="https://github.com/tanmayxverma/skylocker"><img src="https://img.shields.io/badge/Star%20on%20GitHub-161616?style=for-the-badge&logo=github&logoColor=F2F2F2" alt="Star on GitHub" /></a>
  <a href="https://tanmayupi.lovable.app/"><img src="https://img.shields.io/badge/Support%20via%20UPI-FF8A2A?style=for-the-badge" alt="Support via UPI" /></a>
</p>

<p>
  <img src="https://img.shields.io/badge/React%2019-0A66F5?style=flat-square&logo=react&logoColor=white" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js%2022.5%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22.5+" />
  <img src="https://img.shields.io/badge/SQLite%20WAL-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite WAL" />
  <img src="https://img.shields.io/badge/AES--256--GCM-0A66F5?style=flat-square&logo=letsencrypt&logoColor=white" alt="AES-256-GCM" />
  <img src="https://img.shields.io/badge/WebDAV%20%2B%20SFTP-222222?style=flat-square&logo=gnubash&logoColor=white" alt="WebDAV + SFTP" />
  <img src="https://img.shields.io/badge/Docker-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker" />
  <img src="https://img.shields.io/badge/License-AGPL--3.0--or--later-4F46E5?style=flat-square" alt="AGPL-3.0-or-later" />
</p>

<a href="https://skylocker.pages.dev"><img src="docs/hero.jpg" alt="SkyLocker interface" width="100%" /></a>

**[Overview](#overview)** · **[Modes](#two-modes)** · **[Features](#features)** · **[Protocols](#protocols)** · **[Teldrive Import](#teldrive-import)** · **[Quick start](#quick-start)** · **[Architecture](#architecture)** · **[Security](#security)** · **[Testing](#testing)** · **[Support](#support)**

</div>

---

<a id="overview"></a>

## Overview

SkyLocker turns private Telegram channels into an organized, searchable drive with folders, instant previews, video streaming, Markdown notes, shareable links, and standard file-transfer protocols (**HTTP API**, **WebDAV**, **SFTP**).

- **No storage bills.** Encrypted file payloads live in private Telegram channels.
- **No database setup.** The backend runs on Node's built-in `node:sqlite` (WAL mode) with zero external services.
- **Two independent encryption layers.** Server-side chunked `AES-256-GCM` for Email mode, plus optional client-side zero-knowledge encryption (`SLB2`) before data leaves the browser.
- **Works everywhere.** Use it in any browser, mount it with **stock `rclone`**, connect via **FileZilla / WinSCP / `sftp`**, or run it locally with Docker.

<a id="why-this-exists"></a>

## Why this exists

We saw this post on X and decided to actually build the drive.

<div align="center">
  <img src="docs/tg-meme.png" alt="Parody tweet about using Telegram as free storage" width="520" />
  <br />
  <p align="center"><sub><a href="https://x.com/telegram/status/2136470771820093480">Source: the post on X</a></sub></p>
</div>

<a id="two-modes"></a>

## Two storage modes

One interface, two completely independent backends. Switch anytime without signing out.

| | **Email** | **Self Host** |
|---|---|---|
| **Storage target** | Managed private Telegram channels (primary + background mirror) | A private `SkyLocker Drive` channel in your own Telegram account |
| **Authentication** | Email + password + 6-digit OTP, or **Continue with Google** | Telegram QR code, or phone → code → 2FA |
| **Server** | Express 5 + `node:sqlite` (hosted or self-hosted via Docker) | None — browser connects directly over MTProto WebSockets |
| **Encryption** | Server chunked `AES-256-GCM` + optional browser `SLB2` E2EE | Optional browser Vault & encrypted folders (`SLB2` / `SLB1`) |
| **File size limit** | Up to **8 GB** (rolling `1,900 MiB` server slice) | Up to **8 GB** (auto-split into `1,900 MiB` parts) |
| **External tools** | HTTP API (`/api/v1`), WebDAV (`/dav`), built-in SFTP (`:2222`) | Available when self-hosted with Docker |
| **Sharing** | File & folder links with expiry, password, and download caps | Download, forward, or copy to Email drive |

<a id="features"></a>

## Features

- **Organization:** Nested folders (up to 20 levels), breadcrumbs, drag-and-drop moves, **Move to ▸**, pinned favorites, whole-tree Trash & Restore, **Replace / Keep both / Skip** duplicate handling, Windows-safe filenames, multi-select bulk actions, and `/` search.
- **Media & Previews:** Built-in **`pdf.js` reader** (lazy `Range` streaming, zoom, page jump, Find, last-page memory), progressive thumbnails, video player (`0.75×`–`2×`, `.srt`/`.vtt` subtitles, PiP), ZIP archive inspector, Markdown/code viewers, and a **Notes** workspace (`Write | Preview`).
- **Sharing *(Email mode)*:** File and folder share links with optional subfolder inclusion, custom titles, `Hours | Days | Date | Never` expiry, password protection, download caps, and a **Links** dashboard with search and bulk revoke.
- **Cross-mode Transfers:** Batch **Send to My Telegram** for selected files or entire folders, streaming one file at a time straight through the browser with progress, cancel, retry failed, and duplicate skipping.
- **External Channels & Teldrive Import *(Self Host)*:** Connect existing Telegram or Teldrive channels in strict read-only mode to view, preview, and download files without modifying the source channel — plus JSON metadata import to restore real filenames, folder paths, and multi-part stitching ([`docs/TELDRIVE_IMPORT.md`](docs/TELDRIVE_IMPORT.md)).
- **Takeout capture dates *(Cloud)*:** Explicitly import original photos/videos alongside matched Google Photos Takeout sidecars, distinguish capture and upload dates, and review unknown matches and transfer outcomes ([`docs/TAKEOUT_DATES.md`](docs/TAKEOUT_DATES.md)).
- **Portability & Control:** Export metadata (`.json`), export a downloadable `.zip` archive (metadata + saved non-E2EE files up to 100 MB), self-service Email account deletion, and Self Host channel wipe.
- **Admin Dashboard:** 30-day upload chart, SVG category donut, live bot pool health + `Test bots (getMe)`, unique reporter badges, recent uploads (`View all`), per-user metadata inspection, share kill-switch, and in-app warnings.

<a id="protocols"></a>

## HTTP API, WebDAV, SFTP & rclone

**Mount SkyLocker as a normal disk or connect any script using standard protocols — no proprietary desktop client required.**

Generate scoped access keys (`sl_...`) under **Settings → Connected apps**. Keys are read-only by default (`read` or `read_write`), shown once, stored as SHA-256 hashes, and revoked immediately on password change or account block. Full reference: **[`docs/API.md`](docs/API.md)**.

```powershell
# Built-in SFTP (default port 2222; password = your sl_... access key)
sftp -P 2222 you@email.com@YOUR_HOST
```

```bash
# Stock rclone over WebDAV (URL: https://YOUR_HOST/dav, vendor: other, user: email, pass: sl_... key)
rclone ls skylocker:
rclone copy skylocker:Photos ./Photos
```

```bash
# HTTP API (paged JSON + Range downloads)
curl -H "Authorization: Bearer sl_YOUR_KEY" "https://YOUR_HOST/api/v1/files?page=1&limit=50"
```

<a id="teldrive-import"></a>

## External channels & Teldrive import

**Already have files in another Telegram channel or Teldrive? Mount it read-only inside SkyLocker in seconds — zero re-uploads, zero risk to your original setup.**

Inside **Self Host**, SkyLocker keeps new uploads isolated inside your dedicated `SkyLocker Drive` channel while letting you attach existing Telegram or Teldrive channels as **strictly read-only sources**. You can preview and download legacy files side-by-side with your new files without touching a single message in the original channel.

```mermaid
flowchart LR
  SRC["Existing Channel<br/>(Teldrive / Telegram)"] -->|"Read-only MTProto"| MERGE["SkyLocker<br/>Client View"]
  META["Exported JSON<br/>(names · paths · parts)"] -.->|"Optional hydration"| MERGE
  KEY["Encryption Key<br/>(RAM-only)"] -.->|"Optional"| MERGE
  NEW["SkyLocker Drive<br/>(Dedicated Channel)"] <-->|"All new uploads"| MERGE
```

- **Hard read-only isolation:** External items are tagged `readOnly` at the client layer (`externalChannels.ts` + `files.ts`). Rename, move, delete, and **Wipe channel** refuse to touch external message IDs so your existing Teldrive deployment stays 100% untouched.
- **Metadata & multi-part hydration:** Because Teldrive stores filenames, folder trees, and part ordering inside PostgreSQL rather than Telegram captions, SkyLocker accepts exported JSON (raw array, `{ "items": [...] }`, or `{ "files": [...] }`). It normalizes `-100` channel IDs, sanitizes paths, and stitches ordered multi-part chunks back into single downloadable files.
- **Zero-persistence key handling:** Teldrive ships unencrypted by default (`active-key-version: 0`), so most users see files immediately. If you manually enabled versioned encryption keys in Teldrive, enter them under **Settings → Advanced settings → External channels** — keys live strictly in tab memory and wipe on refresh or close (never written to `localStorage`, cookies, or any server).

Step-by-step setup: **[`docs/TELDRIVE_IMPORT.md`](docs/TELDRIVE_IMPORT.md)**.

<a id="quick-start"></a>

## Quick start

Requires **Node.js 22.5+** (built-in `node:sqlite`) and Telegram API credentials from [my.telegram.org](https://my.telegram.org).

```bash
git clone https://github.com/tanmayxverma/skylocker.git
cd skylocker
cd server && npm install
cd ../web && npm install
```

### Browser-only (`Self Host`)
Create `web/.env.local` (gitignored):
```env
VITE_API_ID=your_api_id
VITE_API_HASH=your_api_hash
```
```bash
cd web && npm run dev
```

### Full stack (Docker — recommended for self-hosting)
```bash
cp .env.example .env   # fill in Telegram credentials and two 32-byte hex secrets
docker compose up -d --build
```
See [`docs/SELF_HOST_DOCKER.md`](docs/SELF_HOST_DOCKER.md) for persistent volume layout and upgrades.

### Full stack (manual)
```bash
cd web && VITE_CLOUD_ENABLED=true npm run build
cd ../server && npm run build && npm start
```
Serves HTTP/WebDAV on `http://localhost:3000` and SFTP on `sftp://localhost:2222`. On PowerShell, set `$env:VITE_CLOUD_ENABLED="true"` before building `web/`.

### Environment variables

| Variable | Required | Description |
|---|---|---|
| `API_ID`, `API_HASH` | Yes | Telegram app credentials from [my.telegram.org](https://my.telegram.org) |
| `BOT_TOKEN` | Yes | Primary bot token from `@BotFather` |
| `BOT_TOKENS` | No | Comma-separated additional bot tokens for parallel routing & failover ([`docs/MULTI_BOT.md`](docs/MULTI_BOT.md)) |
| `MAIN_CHANNEL_ID`, `BACKUP_CHANNEL_ID` | Yes | Private Telegram channels where all bots have post & delete rights |
| `SESSION_SECRET`, `DB_BACKUP_KEY` | Yes | Two distinct 32-byte hex secrets (`openssl rand -hex 32`) |
| `OWNER_EMAIL` | No | Pins the Admin/Owner role to an exact email |
| `FILE_ENC_KEY` | No | Dedicated 32-byte hex master key for server-side file encryption |
| `RESEND_API_KEY`, `EMAIL_FROM` | No | Enables 6-digit Email OTP verification via Resend |
| `GOOGLE_CLIENT_ID` | No | Enables Google Sign-In verification (`VITE_GOOGLE_CLIENT_ID` in `web/.env.local`) |
| `SFTP_ENABLED`, `SFTP_PORT` | No | Controls the built-in SFTP server (defaults: `true`, `2222`) |
| `UPLOAD_QUEUE_CONCURRENCY` | No | Max concurrent server-side Telegram uploads (default: `4`) |
| `DOWNLOAD_PREFETCH_PARALLEL` | No | Parallel encrypted chunk prefetch window on reads (default: `3`) |
| `TEMP_DISK_MAX_GB`, `TEMP_DISK_RESERVE_MB` | No | Temp upload disk cap and OS free-space guard (defaults: `16`, `512`) |

---

<a id="architecture"></a>

## Technical architecture

**A lightweight browser frontend talks straight to Telegram in Self Host mode, or through a single Node + SQLite server that pools bots, encrypts chunks, mirrors backups, and speaks standard file protocols.**

```mermaid
flowchart LR
  subgraph Clients
    B["Web App<br/>React 19 + Vite 8"]
    R["rclone / WebDAV"]
    S["SFTP Clients"]
    C["HTTP Clients"]
  end

  B -->|"MTProto WSS"| TG_OWN["SkyLocker Drive<br/>(Read / Write)"]
  B -.->|"Read-only + JSON"| TG_EXT["External / Teldrive<br/>(Read-Only)"]
  B -->|"Email / Google"| CF["Cloudflare Pages<br/>/api/* Proxy"]
  CF --> SRV["Express 5<br/>node:sqlite (WAL)"]
  R -->|"/dav (Basic)"| SRV
  S -->|":2222 (ssh2)"| SRV
  C -->|"/api/v1 (Bearer)"| SRV

  SRV -->|"OTP"| RS["Resend Email"]
  SRV -->|"BotPool"| MAIN["Main Channel<br/>(Primary)"]
  SRV -.->|"Async mirror"| BAK["Backup Channel<br/>(Mirror)"]
```

### Storage & streaming pipeline

**Large files slice cleanly inside a bounded temp buffer, encrypt per chunk with `AES-256-GCM`, and stream back in parallel without holding whole files in memory.**

```mermaid
flowchart LR
  subgraph Write ["Upload Path"]
    U1["File / Stream"] --> U2["Optional SLB2<br/>Browser E2EE"]
    U2 --> U3["FairQueue +<br/>Disk Guard"]
    U3 --> U4["1,900 MiB Slice<br/>+ AES-256-GCM"]
    U4 --> U5["BotPool<br/>(Least-busy)"]
    U5 --> U6["Main Channel<br/>(Instant commit)"]
    U6 -.-> U7["Backup Channel<br/>(Async mirror)"]
  end

  subgraph Read ["Range Download Path"]
    D1["HTTP / DAV /<br/>SFTP Range"] --> D2["LRU Cache<br/>(96 x 1 MiB)"]
    D2 -->|"Miss"| D3["Parallel Prefetch<br/>(Window: 3)"]
    D3 --> D4["Chunk Decrypt<br/>& Stitch"]
    D4 --> D5["Ordered Byte<br/>Stream"]
  end
```

- **Multipart slicing:** Files above `1,900 MiB` (below Telegram's 2,000 MiB bot limit) are written through a rolling temp buffer and split into sequential parts. Peak temp disk usage stays bounded to a single slice even for 8 GB uploads, and cross-part HTTP `Range` requests stitch seamlessly on download.
- **Server-side chunked `AES-256-GCM`:** Each file part uses an `HKDF`-derived key with a fixed header + per-chunk authentication tag. Random-access byte ranges compute the exact encrypted chunk offsets (`encryptedChunkRange`) and decrypt only the intersecting 1 MiB slices.
- **Bounded LRU & parallel prefetch:** Decrypted chunks (96 × 1 MiB max), parsed encryption headers (256), and Telegram message handles (256, scoped per bot with a 3-minute TTL) stay in bounded LRU caches. Uncached multi-chunk ranges fan out across `prefetchOrderedChunks` (default window: 3) over healthy pooled bots while preserving strict stream order.
- **Multi-bot pool & failover:** `BotPool` maintains one warm MTProto `TelegramClient` per token and routes each operation to the least-busy healthy peer. On `FLOOD_WAIT`, only the affected bot enters cooldown for Telegram's stated duration while peers immediately take over.
- **Asynchronous backup mirror:** Parts commit as `status = 'saved'` with `mirror_status = 'pending'` immediately after `MAIN_CHANNEL_ID` acknowledges the write. A background worker (`resumePendingMirrors`) copies pending parts to `BACKUP_CHANNEL_ID` asynchronously and resumes on server startup and hourly ticks.
- **Fair scheduling & disk guard:** `FairQueue` bounds global concurrency and per-user active slots so one heavy uploader cannot starve other users. Every upload reserves disk for both the plaintext slice and the encrypted staging copy while preserving `TEMP_DISK_RESERVE_MB` for the OS.
- **Three-way folder manifest sync (`Self Host`):** Nested folders serialize to a versioned v2 manifest inside the user's Telegram channel. Concurrent edits merge via three-way diff against the base revision, refusing destructive overwrites on conflict or unreadable payloads.

### `SLB2` client-side encryption format

**Lock files or whole folders with your own passphrase before a single byte leaves the browser — the server only ever sees ciphertext.**

- Key derivation: `PBKDF2-SHA256` (200,000 iterations) with a random 16-byte salt per file.
- Framing: 1 MiB plaintext chunks encrypted independently under `AES-256-GCM` with a fresh random nonce per chunk.
- Tamper binding: Each chunk's AAD binds `(magic, chunkIndex, isFinal)`, detecting bit flips, truncation, reordering, missing chunks, or trailing injection before plaintext is accepted.
- Compatibility: Legacy `SLB1` single-envelope files remain readable alongside `SLB2`.
- Encrypted folders verify passphrases locally against an encrypted sentinel and keep keys strictly in memory (never written to `localStorage` or transmitted to the server).

<a id="security"></a>

## Security & reliability model

**Defense in depth from auth tokens to byte ranges — and honest boundaries about what Telegram replication does and doesn't protect against.**

- **Authentication:** Passwords hashed with `scrypt` (`N=16384`) and verified via `timingSafeEqual`. Sessions are random tokens stored as SHA-256 hashes in SQLite and delivered via 7-day `HttpOnly; SameSite=Lax; Secure` cookies.
- **Google Sign-In:** Verifies Google ID tokens server-side (`aud` match + `email_verified`) and links matching lowercase email addresses to a single account record.
- **Share isolation:** Folder shares expose only HMAC-sealed file IDs scoped to the specific share token; raw database IDs never leak. Share passwords exchange for short-lived signed `HttpOnly` cookies (never placed in URLs).
- **Atomic limits & moderation:** Download caps enforce inside `BEGIN IMMEDIATE` SQLite transactions (including `Range` requests). Share links auto-disable after 5 unique HMAC-hashed reporter IPs.
- **External protocol boundaries:** `/api/v1`, `/dav`, and SFTP enforce strict path normalization (blocking `..`, backslashes, and control characters), hide client-encrypted items, redact tokens/keys from logs, and convert deletes into Trash moves.
- **Database backups:** Daily SQLite snapshots are encrypted with `AES-256-GCM` (`DB_BACKUP_KEY`) and uploaded to `BACKUP_CHANNEL_ID`. The server checks for a due backup one minute after startup and hourly afterward; a confirmed successful backup is recorded in the existing data directory so restarts do not reset the 24-hour schedule. A failed upload is eligible at the next check. The marker (`last-db-backup.json`) is scoped to the backup destination/key; it is scheduling information, not proof of a restorable backup. Scheduled jobs do not overlap within a server process. A separately invoked `backup:now` always attempts a backup.
- **Reliability scope:** Primary and backup Telegram channels protect against accidental deletion or single-channel loss. Both reside on Telegram's infrastructure, so neither replaces an independent offline backup for irreplaceable data.

<a id="testing"></a>

## Verification & CLI scripts

Run inside `server/`:

| Command | Coverage |
|---|---|
| `npm run test:security` | Range caps, 5-reporter threshold, two-account isolation, retry-safe delete, password shares/Trash, chunked AES-256-GCM |
| `npm run test:safety-net` | Unlimited defaults, owner quota guard, temp disk reservation enforcement |
| `npm run test:nested-folders` | Schema migration idempotency, nesting depth/loop guards, delete promotion, subfolder share scoping |
| `npm run test:step3` | Windows-safe filename sanitization, whole-tree Trash/Restore, safe replace conflict handling |
| `npm run test:api-webdav` | Scoped key lifecycle, `/api/v1` read/write, `/dav` methods, traversal rejection |
| `npm run test:tier1` | Admin metrics, share kill-switch, user warnings, account cascade deletion |
| `npx tsx src/scripts/test-sftp.ts` | Built-in SFTP auth, read-only enforcement, upload/read, Trash-only removal |
| `npx tsx src/scripts/test-batch2.ts` | Background mirror retry state machine, unmirrored delete, PKZIP header/CRC32 |
| `npx tsx src/scripts/test-teldrive-pool.ts` | Multi-bot `FLOOD_WAIT` failover, token redaction, ordered parallel prefetch |
| `npm run test:bot-cooldown` | Offline extended cooldown, long timer and cancellation regressions |
| `npx tsx ../scripts/test-slb2-e2ee.ts` | `SLB2` round-trip, wrong passphrase, bit flip, truncation, swap, drop, `SLB1` compat |
| `npx tsx ../scripts/test-teldrive-import.ts` | Teldrive JSON metadata parsing, path sanitization, multi-part stitching, in-memory key store |
| `npm run invite:create` | Generates a one-time invite code (SHA-256 hash stored only) |
| `npm run test:backup-schedule` | Offline restart-aware backup scheduling tests |
| `npm run backup:now` | Creates and uploads an encrypted SQLite backup and records its acknowledged success |
| `npm run backup:restore -- --message-id <id>` | Downloads, decrypts, and verifies a backup snapshot |

## Repository layout

```text
skylocker/
├── server/          Express 5 · TypeScript · node:sqlite · teleproto · ssh2 (SFTP)
│   └── src/         apiKeys, apiV1, webdav, sftp, botPool, mirrorBackup, zipStream, streamPrefetch
├── web/             React 19 · Vite 8 · Tailwind 4 · GSAP · Lenis · pdf.js
│   └── src/
│       ├── telegram/   MTProto client, SLB2/SLB1 E2EE, v2 folder manifest, recovery kits
│       └── ui/         ConnectedAppsPanel, PdfReader, SendToTelegramModal, ShareModal, NotesView
├── docs/            API.md · MULTI_BOT.md · SELF_HOST_DOCKER.md · TELDRIVE_IMPORT.md · media assets
├── deploy/          systemd unit, update.sh, VPS_SETUP.md
├── Dockerfile       Single-container production image
├── docker-compose.yml
└── Caddyfile        Auto-HTTPS reverse proxy (2GB on /dav/*, 32MB on /api/*)
```

<a id="support"></a>

## Support SkyLocker

> [!TIP]
> ### Support hosting & development via UPI (India)
> SkyLocker is an independent open-source project kept free to use. Optional support helps cover ongoing hosting, domain, and email delivery costs.
>
> **UPI ID:** `xtanmay@fam`
>
> <a href="https://tanmayupi.lovable.app/"><img src="https://img.shields.io/badge/Support%20via%20UPI-FF8A2A?style=for-the-badge" alt="Support via UPI" /></a>

- **Sponsor:** Use the **Sponsor** button at the top of this repository.
- **Contribute:** Issues, PRs, and testing are welcome — see **[CONTRIBUTING.md](CONTRIBUTING.md)**.
- **License:** **[AGPL-3.0-or-later](LICENSE)** · Copyright (c) 2026 Tanmay Verma

<div align="center">
<br />
<sub>Uses the Telegram API. Not affiliated with, endorsed by, or sponsored by Telegram.</sub>
</div>
