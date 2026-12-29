<div align="center">

<img src="docs/logo.svg" alt="SkyLocker logo" width="76" height="76" />

# SkyLocker

**Your files. Your rules. In a real cloud drive backed by Telegram.**

Run it **zero-server** straight from your browser, sign in with **Email / Google** (no Telegram account needed), or self-host the entire stack — including **HTTP API**, **WebDAV**, **built-in SFTP**, and a **multi-bot pool** — in **one Docker command with zero Postgres.**

<p>
  <a href="https://skylocker.pages.dev"><img src="https://img.shields.io/badge/Open%20SkyLocker%20%E2%86%92-0A66F5?style=for-the-badge&logo=cloudflare&logoColor=F2F2F2" alt="Open SkyLocker" /></a>
  <a href="https://github.com/tanmayxverma/skylocker"><img src="https://img.shields.io/badge/Star%20on%20GitHub-161616?style=for-the-badge&logo=github&logoColor=F2F2F2" alt="Star on GitHub" /></a>
  <a href="https://bookieupi.lovable.app"><img src="https://img.shields.io/badge/Support%20via%20UPI-FF8A2A?style=for-the-badge" alt="Support via UPI" /></a>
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

<a href="https://skylocker.pages.dev"><img src="docs/hero.jpg" alt="SkyLocker landing page" width="100%" /></a>

**[Why](#why-this-exists)** · **[How it works](#how-it-works)** · **[Compare](#why-skylocker)** · **[Modes](#two-ways-to-store)** · **[Security](#security)** · **[API / WebDAV / SFTP](#protocols)** · **[Features](#features)** · **[Quick start](#quick-start)** · **[Docker](#docker)** · **[Support](#support)**

</div>

---

## What makes SkyLocker different

Most Telegram drives force you into **Postgres/Supabase**, **custom forked `rclone` binaries**, and **zero client-side encryption**. SkyLocker was built from day one to be simpler to deploy, harder to break, and genuinely usable by both beginners and power users:

- **Zero-server browser-only mode (`Self Host`).** Talks straight to Telegram over MTProto WebSockets — no backend, no database, no server ever touching your session or files.
- **Chunked zero-knowledge browser E2EE (`SLB2`).** Encrypts files in 1 MiB chunks inside your browser with a fresh nonce per chunk and AES-GCM AAD binding (`chunkIndex` + `isFinal`) to catch cut, swapped, or missing chunks before bytes ever leave your device.
- **Stock WebDAV, built-in SFTP (`:2222`), and HTTP API (`/api/v1`).** Mount or sync with **standard `rclone`**, FileZilla, WinSCP, or `curl` — **no forked `rclone` binary required.**
- **Zero-Postgres architecture.** Runs on Node's built-in `node:sqlite` (WAL mode) with a **1-command Docker Compose** setup — no external database server needed.
- **Multi-bot pool + background mirroring.** Routes uploads/downloads across least-busy healthy bots (`BOT_TOKENS`), pauses only the throttled bot on `FLOOD_WAIT`, prefetches parallel chunks on reads, and mirrors to the backup channel in the background so uploads feel fast.
- **Real everyday onboarding.** Verified **Email OTP** and **Google Sign-In** (automatically links to existing accounts with the same email) — no Telegram account needed to start.

> [!NOTE]
> **Honest failure-domain note:** Email mode stores encrypted copies in both a `MAIN_CHANNEL_ID` and a `BACKUP_CHANNEL_ID` on Telegram. That protects against **accidental deletion or a single-channel wipe** — it does **not** protect against Telegram account bans or Telegram service outages, because both channels share the same Telegram failure domain. Always keep an offline backup of irreplaceable data.

<a id="why-this-exists"></a>

## Why this exists

We saw this meme floating around on X. **So we took it literally and built a whole drive.**

<div align="center">
  <img src="docs/tg-meme.png" alt="Parody tweet meme joking about Telegram being free storage" width="520" />
  <br />
  <p align="center"><sub><a href="https://x.com/telegram/status/2136470771820093480">Source: the post on X</a></sub></p>
</div>

<a id="how-it-works"></a>

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    B["Web App (React 19)"]
    R["rclone / Explorer"]
    S["FileZilla / WinSCP / sftp"]
    C["Scripts (curl)"]
  end

  B -->|"Self Host (MTProto WSS)"| TG_OWN["User's private\nSkyLocker Drive channel"]
  B -->|"Email / Google (HTTPS)"| CF["Cloudflare Pages\n/api/* proxy"]
  CF --> SRV["Express 5 + node:sqlite\n(AWS EC2 or Docker)"]
  R -->|"WebDAV /dav"| SRV
  S -->|"Built-in SFTP :2222"| SRV
  C -->|"HTTP API /api/v1"| SRV

  SRV -->|"6-digit OTP"| RS["Resend"]
  SRV -->|"Multi-bot pool\nAES-256-GCM chunks"| MAIN["MAIN_CHANNEL_ID"]
  SRV -.->|"Background mirror"| BAK["BACKUP_CHANNEL_ID"]
```

<a id="why-skylocker"></a>

## SkyLocker vs. typical Telegram drives

| Capability | SkyLocker `v2` | Typical self-hosted TG drives |
|---|---|---|
| **Browser-only mode (no server)** | **Yes** (`Self Host`, MTProto WSS) | No (server required) |
| **Database required** | **None** (built-in `node:sqlite` WAL) | Postgres / Supabase |
| **One-command Docker self-host** | **Yes** (`docker compose up -d`) | Multi-service setup |
| **Chunked browser-side E2EE** | **Yes** (`SLB2`, tamper-evident per-chunk AAD) | Usually server-side only |
| **Built-in SFTP server** | **Yes** (`:2222` via `ssh2`) | Requires forked `rclone serve sftp` |
| **WebDAV / rclone** | **Stock `rclone`** (no fork) | Often custom fork |
| **Multi-bot pool & `FLOOD_WAIT` failover** | **Yes** (`BOT_TOKENS` + Admin `getMe` test) | Supported in some (e.g. Teldrive) |
| **Email OTP & Google Sign-In** | **Yes** (same-email account linking) | Telegram login only |
| **Cross-mode transfer** | **Multi-file / folder Send to My Telegram** | N/A |
| **Data export & account deletion** | **`.json` + `.zip` archive & self-delete** | Varies |

*Credit where due: mature Go projects like Teldrive are fast and well-built. SkyLocker isn't claiming Node beats Go in raw single-stream benchmarks — it wins on **zero-Postgres simplicity, browser-only mode, chunked zero-knowledge E2EE, stock protocol compatibility, and real user onboarding.***

<a id="two-ways-to-store"></a>

## Two ways to store

One clean interface, two completely independent storage engines. Switch between them anytime without logging out.

| | **Email** · *Live* | **Self Host** · *Live* |
|---|---|---|
| **Storage location** | Encrypted chunks in `MAIN_CHANNEL_ID` + background copy in `BACKUP_CHANNEL_ID` | A private `SkyLocker Drive` channel in **your own** Telegram |
| **Sign in** | Email + password + **6-digit OTP**, or **Continue with Google** | QR code, or phone → code → 2FA |
| **Server** | Express 5 + `node:sqlite` (EC2 or your own Docker) | **None.** Browser talks straight to Telegram |
| **Encryption** | Server chunked `AES-256-GCM` **+** optional browser `SLB2` E2EE | Optional browser Vault & Encrypted folders (`SLB2` / `SLB1`) |
| **Large files** | Up to **8 GB**, rolling `1,900 MiB` server slice | Up to **8 GB**, auto-split into `1,900 MiB` parts |
| **External access** | **HTTP API**, **WebDAV (`rclone`)**, **built-in SFTP (`:2222`)** | Run our Docker image to attach `rclone`/SFTP to your own bots |
| **Sharing** | File & folder links (expiry, password, download caps, subfolder toggle) | Copy/send to Email drive, or download directly |

<a id="security"></a>

## Security model

| Layer | Implementation |
|---|---|
| **Client E2EE (`SLB2`)** | `PBKDF2-SHA256` (200,000 iterations) + random salt + `AES-256-GCM` in **1 MiB chunks** with a fresh nonce per chunk and `(chunkIndex, isFinal)` bound in AAD. Catches cut, swapped, or missing chunks. Backward-compatible with legacy `SLB1`. |
| **Encrypted folders** | Independent in-memory passphrase map verified against an encrypted sentinel. Passphrases never touch `localStorage` or the server. Optional stealth toggle hides encrypted folders and their files everywhere. |
| **Server encryption** | Chunked `AES-256-GCM` with `HKDF`-derived per-file keys so HTTP `Range` video seeking decrypts only the requested byte slice in memory. |
| **Access keys** | Scoped (`read` default, or `read_write`), shown **once**, stored strictly as **SHA-256 hashes**. Password changes and account blocks revoke all keys instantly. Keys never work on login, admin, sharing, or key management. Browser-encrypted items are hidden from API, WebDAV, and SFTP. |
| **Auth & sessions** | `scrypt` (`N=16384`) + `timingSafeEqual`, SHA-256-hashed 7-day `HttpOnly; SameSite=Lax; Secure` cookies, verified Google ID tokens (same-email linking), Resend 6-digit OTP (hashed, 10m expiry, 5-attempt lockout), and required Terms & Privacy acceptance. |
| **Disk & abuse guards** | `FairQueue` per-user upload fairness, hourly upload caps, rolling-slice disk reservation (+512 MB OS reserve), path traversal guards (`..`, backslashes, control chars), Trash-only delete over external protocols, and 5-unique-reporter auto-block on share links. |

> **Keep your recovery kit.** Without your passphrase (and `.json` recovery kit / 12-word phrase), browser-encrypted files and folders **cannot** be decrypted — not even by the server owner.

<a id="protocols"></a>

## HTTP API, WebDAV, SFTP & rclone

Create a scoped access key (`sl_...`) inside **Settings → Connected apps** — it includes a live tabbed guide for **SFTP**, **WebDAV**, and **API**. Full documentation: **[`docs/API.md`](docs/API.md)**.

### Built-in SFTP (default port `2222`)
```powershell
sftp -P 2222 you@email.com@YOUR_HOST
# Password = your sl_... access key (never your account password)
# Tip: in Windows PowerShell, right-click to paste at the password prompt — or use FileZilla / WinSCP.
```

### rclone (stock — no custom fork)
```bash
# WebDAV remote: URL = https://YOUR_HOST/dav, vendor = other, user = email, pass = sl_... key
rclone ls skylocker:
rclone copy skylocker:Photos ./Photos
```

### HTTP API (`/api/v1`)
```bash
curl -H "Authorization: Bearer sl_YOUR_KEY" "https://YOUR_HOST/api/v1/files?page=1&limit=50"
```

<a id="features"></a>

## Features

- **Drive & Organization:** Nested folders (up to 20 levels), breadcrumbs, drag-and-drop moves, **Move to ▸**, pinned favorites, **Trash folder-tree restore**, **Replace / Keep both / Skip** duplicate prompt, Windows-safe filenames, multi-select bulk bar, and `/` search.
- **Previews, Media & Notes:** Built-in **`pdf.js` reader** (lazy `Range` streaming, zoom, page jump, Find, remembers last page), progressive image thumbnails, smart video player (`0.75×`–`2×`, `.srt`/`.vtt` subtitles, PiP), ZIP viewer, Markdown/code viewers, and built-in **Notes** tab (`Write | Preview`).
- **Sharing *(Email mode)*:** File & folder share links with optional subfolder inclusion, custom labels, `Hours | Days | Date | Never` expiry, password lock, download limits, and **Links** management dashboard with bulk revoke.
- **Cross-mode Transfer:** Multi-file, folder, and **Send to My Telegram** modal with confirm count/size/estimated data use, sequential browser streaming, cancel, retry failed, and duplicate skipping.
- **Data Ownership:** Export metadata (`.json`), export downloadable archive (`.zip` with `metadata.json` + `README.txt` + saved non-E2EE files up to 100 MB), permanent Email account deletion, and Self Host `SkyLocker Drive` channel wipe.
- **Admin Dashboard:** 30-day upload chart, **SVG donut** category breakdown, **Bot pool** live status + **`Test bots (getMe)`**, unique reporter badges, **Recent uploads** (`View all`), per-user file inspection (metadata only), share kill-switch, and in-app warnings.

<a id="quick-start"></a>

## Quick start (local)

Requires **Node.js 22.5+** (built-in `node:sqlite`) and Telegram credentials from [my.telegram.org](https://my.telegram.org).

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

### Full stack (`Email` + API + WebDAV + SFTP)
Copy `.env.example` to `.env` in the repo root:

| Variable | Purpose |
|---|---|
| `API_ID`, `API_HASH` | From [my.telegram.org](https://my.telegram.org) |
| `BOT_TOKEN` | Primary bot from `@BotFather` |
| `BOT_TOKENS` *(optional)* | Comma-separated extra bots for parallel speed & failover ([`docs/MULTI_BOT.md`](docs/MULTI_BOT.md)) |
| `MAIN_CHANNEL_ID`, `BACKUP_CHANNEL_ID` | Private channels where all bots are admins (post + delete) |
| `SESSION_SECRET`, `DB_BACKUP_KEY` | Two different random 32-byte hex strings (`openssl rand -hex 32`) |
| `OWNER_EMAIL` *(optional)* | Pins the owner/Admin role to this email |
| `FILE_ENC_KEY` *(optional)* | Dedicated 32-byte hex key for server-side file encryption |
| `RESEND_API_KEY`, `EMAIL_FROM` *(optional)* | Enables 6-digit Email OTP verification via Resend |
| `GOOGLE_CLIENT_ID` *(optional)* | Enables Google Sign-In (`VITE_GOOGLE_CLIENT_ID` in `web/.env.local`) |
| `SFTP_ENABLED`, `SFTP_PORT` *(optional)* | Built-in SFTP toggle (default `true`) and port (default `2222`) |
| `UPLOAD_QUEUE_CONCURRENCY`, `DOWNLOAD_PREFETCH_PARALLEL` *(optional)* | Queue & parallel read tuning |

```bash
cd web && VITE_CLOUD_ENABLED=true npm run build
cd ../server && npm run build && npm start
```

Open `http://localhost:3000` (API/WebDAV) and `sftp://localhost:2222` (SFTP). On Windows PowerShell, set `$env:VITE_CLOUD_ENABLED="true"` before building `web/`.

<a id="docker"></a>

## One-command Docker self-host

Perfect for running SkyLocker on your own PC, NAS, or VPS with `rclone` and SFTP:

```bash
cp .env.example .env   # fill in your Telegram credentials & secrets
docker compose up -d --build
```

Full guide: **[`docs/SELF_HOST_DOCKER.md`](docs/SELF_HOST_DOCKER.md)**.  
VPS setup guide (`systemd` + Caddy): **[`deploy/VPS_SETUP.md`](deploy/VPS_SETUP.md)**.

<a id="scripts"></a>

## Test suites & CLI scripts

Run inside `server/`:

| Command | Purpose |
|---|---|
| `npm run test:security` | 6 security suites (Range limits, 5-reporter threshold, two-account isolation, retry-safe delete, password shares/Trash, chunked AES-256-GCM) |
| `npm run test:safety-net` | Unlimited defaults, owner unlimited guard, temp disk guard |
| `npm run test:nested-folders` | Nested folder tree, loop/depth blocking, delete promotion, subfolder shares |
| `npm run test:step3` | Windows-safe names, whole-tree Trash/Restore, `Replace/Keep both/Skip` |
| `npm run test:api-webdav` | Access keys, `/api/v1` read/write, `/dav` WebDAV & traversal blocks |
| `npm run test:tier1` | Admin stats, kill-switch, warnings, account cascade deletion |
| `npx tsx src/scripts/test-sftp.ts` | Built-in SFTP auth, read-only enforcement, upload/read/Trash |
| `npx tsx src/scripts/test-batch2.ts` | Background mirror fail+retry, unmirrored delete, PKZIP archive |
| `npx tsx src/scripts/test-teldrive-pool.ts` | Multi-bot `FLOOD_WAIT` failover & bounded parallel chunk prefetch |
| `npx tsx ../scripts/test-slb2-e2ee.ts` | `SLB2` chunked E2EE tamper tests (flip/cut/missing/swapped + `SLB1`) |
| `npm run invite:create` | Generates a one-time invite code (hash stored only) |
| `npm run backup:now` | Uploads an encrypted SQLite snapshot to `BACKUP_CHANNEL_ID` |
| `npm run backup:restore -- --message-id <id>` | Downloads, decrypts, and verifies a backup |

<a id="layout"></a>

## Project layout

```text
skylocker/
├── server/          Express 5 · TypeScript · node:sqlite · teleproto · ssh2 (SFTP)
│   └── src/         apiKeys, apiV1, webdav, sftp, botPool, mirrorBackup, zipStream, streamPrefetch
├── web/             React 19 · Vite 8 · Tailwind 4 · GSAP · Lenis · pdf.js
│   └── src/
│       ├── telegram/   Lazy MTProto client, SLB2/SLB1 E2EE, v2 folder manifest, recovery kits
│       └── ui/         ConnectedAppsPanel, PdfReader, SendToTelegramModal, ShareModal, NotesView
├── docs/            API.md · MULTI_BOT.md · SELF_HOST_DOCKER.md · assets
├── deploy/          systemd unit, update.sh, VPS_SETUP.md
├── Dockerfile       Single-container production build
├── docker-compose.yml
└── Caddyfile        Auto-HTTPS reverse proxy (2GB on /dav/*, 32MB on /api/*)
```

<a id="support"></a>

## Support SkyLocker

> [!TIP]
> ### Support hosting & development via UPI (India)
> SkyLocker is a **solo indie project** — both **Email** and **Self Host** modes are live and free to use. Optional support helps cover ongoing server, domain, and email costs so SkyLocker stays online and fast for everyone.
>
> **UPI ID:** `xtanmay@fam`
>
> <a href="https://bookieupi.lovable.app"><img src="https://img.shields.io/badge/Support%20via%20UPI-FF8A2A?style=for-the-badge" alt="Support via UPI" /></a>

- **Sponsor:** Click the **Sponsor** button at the top of this repo (`.github/FUNDING.yml`).
- **Contribute:** Bug reports, PRs, and testing welcome — see **[CONTRIBUTING.md](CONTRIBUTING.md)**.
- **Licence:** **[AGPL-3.0-or-later](LICENSE)** · Copyright (c) 2026 Tanmay Verma

<div align="center">
<br />
<sub>Uses the Telegram API. Not affiliated with, endorsed by, or sponsored by Telegram.</sub>
</div>
