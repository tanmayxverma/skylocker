<div align="center">

<img src="docs/logo.svg" alt="SkyLocker logo" width="72" height="72" />

# Your files. In your locker.

**Free storage in your own Telegram, in a Google Drive–style web app.**

<a href="https://skylocker.pages.dev"><img src="https://img.shields.io/badge/Open%20SkyLocker%20%E2%86%92-0A66F5?style=for-the-badge&logo=cloudflare&logoColor=F2F2F2" alt="Open SkyLocker" /></a>
<a href="https://github.com/tanmayxverma/skylocker"><img src="https://img.shields.io/badge/Star%20on%20GitHub-161616?style=for-the-badge&logo=github&logoColor=F2F2F2" alt="Star on GitHub" /></a>

<img src="https://img.shields.io/badge/React%2019-0A66F5?style=flat-square&logo=react&logoColor=white" alt="React 19" /> <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /> <img src="https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js" /> <img src="https://img.shields.io/badge/Telegram%20API-26A5E4?style=flat-square&logo=telegram&logoColor=white" alt="Telegram API" /> <img src="https://img.shields.io/badge/Cloudflare%20Pages-F38020?style=flat-square&logo=cloudflarepages&logoColor=white" alt="Cloudflare Pages" />

<a href="https://skylocker.pages.dev"><img src="docs/hero.jpg" alt="SkyLocker landing page" width="100%" /></a>

[Modes](#two-ways-to-store) · [Features](#features) · [Quick start](#quick-start) · [Deploy](#deploy) · [Support](#support)

</div>

## 💡 What is SkyLocker?

SkyLocker turns Telegram into a drive you can actually browse. Telegram keeps the files; SkyLocker adds folders, previews, search and a clean interface.

- 📦 **No storage bill.** Your files sit in a private channel in your own account.
- 🔒 **No middleman.** In the live mode, files go straight from your browser to Telegram.
- 🧭 **Easy to find things.** Folders, previews and search instead of scrolling a chat.

## ⚙️ How it works

```mermaid
flowchart LR
  A[Your browser] -->|Your own Telegram| B[Your private channel]
  A -->|SkyLocker Cloud| C[SkyLocker server] --> D[Main + backup channels]
```

<a id="two-ways-to-store"></a>

## 🗂️ Two ways to store

One drive, two storage sources. **Switch** between them without logging out.

| | **Your own Telegram** · Live | **SkyLocker Cloud** · In development, VPS-ready |
|---|---|---|
| Files live in | A private `SkyLocker Drive` channel in your account | The owner's two private channels (main + backup) |
| Sign in | QR code, or phone → code → 2FA | Email, password, invite code |
| Server | None. Browser talks straight to Telegram | Express + SQLite |
| Encryption | Optional Vault and encrypted folders | Server AES-256-GCM, plus optional browser encryption |
| Large uploads | Up to 8 GB, split into 1.9 GB parts | Up to 8 GB, rolling 1.9 GB buffer |
| Sharing | Download, forward, or send to SkyCloud | File and folder links |

> The live site runs **Your own Telegram** only. Files over 1.9 GB are split and rejoined automatically. With Vault encryption on, the limit is 1.9 GB.

<a id="features"></a>

## ✨ Features

### 📁 Your drive
Everything in one place, sorted for you.
- Illustrated folder cards, pinned favourites, list and grid views
- Auto-folders for photos, videos, documents and music
- Right-click menus, drag and drop, bulk actions, `/` to search
- Storage overview with 7-day uploads

### 👀 Preview and write
Open most files without downloading them.
- Image thumbnails, video posters, ZIP, Markdown and code viewers
- Video player with speed control, subtitles and Picture-in-Picture
- Built-in notes, saved as `.md` files

### 🔗 Share *(Cloud)*
Send one file or folder without exposing the rest of your drive.
- Links for files or whole folders
- Expiry, download limits, passwords, preview and download toggles
- One dashboard to search and revoke links

### 🛡️ Privacy and safety
You choose how locked your locker is.
- Vault and encrypted folders, with a 12-word and `.json` recovery kit
- Links auto-disable after 5 unique reporters *(Cloud)*
- Retry-safe deletes across both channels *(Cloud)*

> **Keep your recovery kit.** Without it and your passphrase, encrypted files cannot be opened. In Cloud mode the server holds its own key, so the owner can access files that were not also encrypted in your browser.

<a id="quick-start"></a>

## 🚀 Quick start

You need **Node.js 22.5+** and API credentials from [my.telegram.org](https://my.telegram.org).

```bash
cd server && npm install
cd ../web && npm install
```

### Your own Telegram

Create `web/.env.local` (never commit it):

```env
VITE_API_ID=your_api_id
VITE_API_HASH=your_api_hash
```

```bash
cd web && npm run dev
```

### SkyLocker Cloud

Copy `.env.example` to `.env` and fill it in:

| Variable | Value |
|---|---|
| `API_ID`, `API_HASH` | From my.telegram.org |
| `BOT_TOKEN` | From `@BotFather` |
| `MAIN_CHANNEL_ID`, `BACKUP_CHANNEL_ID` | Private channels where the bot can post and delete |
| `SESSION_SECRET`, `DB_BACKUP_KEY` | Two different random 32-byte hex strings |
| `OWNER_EMAIL` *(optional)* | Pins the owner role to this email |
| `FILE_ENC_KEY` *(optional)* | Separate file encryption key |

```bash
cd server && npm run invite:create
cd ../web && VITE_CLOUD_ENABLED=true npm run build
cd ../server && npm run build && npm start
```

Open `http://localhost:3000`. In PowerShell, run `$env:VITE_CLOUD_ENABLED="true"` first, then the build.

<a id="scripts"></a>

## 🧰 Scripts

Run inside `server/`.

| Command | Does |
|---|---|
| `npm run test:security` | Runs the security suites |
| `npm run test:transfer -- --size-mb 100 --cleanup` | Verifies an upload and download round trip |
| `npm run invite:create` | Creates a one-time invite |
| `npm run backup:now` | Sends an encrypted database backup to Telegram |
| `npm run backup:restore -- --message-id <id>` | Restores to a separate file for checking |

<a id="layout"></a>

## 🧱 Project layout

```text
skylocker/
├── server/     Express 5 · TypeScript · node:sqlite · teleproto
├── web/        React 19 · Vite 8 · Tailwind 4 · GSAP · Lenis
├── deploy/     systemd service, update script, VPS guide
├── docs/       README assets
└── Caddyfile   HTTPS reverse proxy
```

<a id="deploy"></a>

## ☁️ Deploy

**Static site (live now):** Cloudflare Pages, root `web`, build `npm run build`, output `dist`. Leave `VITE_CLOUD_ENABLED` unset.

**Cloud on a VPS:** follow [`deploy/VPS_SETUP.md`](deploy/VPS_SETUP.md).

<a id="support"></a>

## 💙 Support

A solo indie project, built on a small budget.

- **Contribute:** help with Cloud hosting and testing. See [CONTRIBUTING.md](CONTRIBUTING.md).
- **Optional UPI support (India):** `xtanmay@fam`
- **Licence:** [MIT](LICENSE) · Copyright (c) 2026 Tanmay Verma

<div align="center">
<br />
<sub>Uses the Telegram API. Not affiliated with, endorsed by, or sponsored by Telegram.</sub>
</div>
