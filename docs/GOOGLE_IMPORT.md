# Google Sign-In & Import from Google Drive — Setup Guide

> Both features are built locally on branch `v2` and activate automatically once you add your Google Cloud keys.

## How it works
- **Google Sign-In:** Users can click **Continue with Google**. If their Google email matches an existing email/password account, SkyLocker signs them into **that exact same account**.
- **Google Drive Import:** Opens Google's own **Picker** popup so each user picks files from **their own** Google Drive.
  - Uses **only** the `https://www.googleapis.com/auth/drive.file` scope — SkyLocker sees **only** the files they click.
  - The temporary Google access token stays **in browser memory only** (never saved to `localStorage`, cookies, or sent to your server).
  - Copy-only: never edits or deletes anything in Google Drive.
  - Google Docs / Sheets / Slides auto-export to `.docx`, `.xlsx`, `.pptx` (reports any file over Google's 10 MB export limit).

---

## Step-by-step Google Cloud Setup (New Console UI)

### 1. Create a project & enable APIs
1. Open [console.cloud.google.com](https://console.cloud.google.com) → **New Project** → name it `SkyLocker`.
2. Go to **APIs & Services → Library** and enable:
   - **Google Drive API**
   - **Google Picker API**

### 2. Configure the OAuth consent screen
1. Go to **APIs & Services → OAuth consent screen** (or **Google Auth platform**).
2. Choose **External**.
3. Fill in:
   - App name: `SkyLocker`
   - Support email & Developer email: your email
4. Under **Scopes / Data access**, add:
   - `https://www.googleapis.com/auth/drive.file`
   - `email` and `profile` *(for Google Sign-In)*
5. Under **Test users**, add your own Google email while testing.

### 3. Create the OAuth 2.0 Client ID
1. Go to **APIs & Services → Credentials → + Create credentials → OAuth client ID**.
2. Application type: **Web application**
3. Name: `SkyLocker`
4. Under **Authorized JavaScript origins**, add:
   - `https://skylocker.pages.dev`
   - `http://localhost:5173`
5. Click **Create** and copy the **Client ID** (`...apps.googleusercontent.com`).

### 4. Create the API Key (for Google Picker)
1. Go to **APIs & Services → Credentials → + Create credentials → API key**.
2. Name: `SkyLocker`
3. Under **APIs that can be accessed using this key → Select API restrictions**:
   - Check **`Google Picker API`** *(that shows `1 API` — you do not need Drive API here, because file downloads use the user's OAuth token).*
4. Under **Application restrictions** *(just below `Selected APIs`)*:
   - Switch from **`None`** to **`Websites`** *(this replaced the old "HTTP referrers" label)*.
   - Click **Add** and enter both:
     - `https://skylocker.pages.dev/*`
     - `http://localhost:5173/*`
5. Click **Create** and copy your **API key**.

---

## 5. Paste the keys into SkyLocker

### Root `.env` (backend — Google Sign-In verification)
```env
GOOGLE_CLIENT_ID=your_oauth_client_id.apps.googleusercontent.com
```

### `web/.env.local` (frontend — and Cloudflare Pages env vars when deploying)
```env
VITE_GOOGLE_CLIENT_ID=your_oauth_client_id.apps.googleusercontent.com
VITE_GOOGLE_API_KEY=your_picker_api_key
```

Restart the local server and refresh `http://localhost:5173` — both **Continue with Google** and the **Google Drive** import button activate immediately.

---

## CSP Origins (already applied locally in `server/src/index.ts`)
- `script-src`: `https://accounts.google.com https://apis.google.com`
- `style-src`: `https://accounts.google.com`
- `img-src`: `https://*.googleusercontent.com`
- `connect-src`: `https://accounts.google.com https://www.googleapis.com https://content.googleapis.com`
- `frame-src`: `https://accounts.google.com https://docs.google.com https://drive.google.com`

**Isolation:** Google's scripts load **only** when a user clicks **Continue with Google** or **Import from Google Drive** — never on the main Telegram `Self Host` screen.
