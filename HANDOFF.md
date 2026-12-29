# SkyLocker Handoff

Last updated: 2026-12-29
Branch: `v2` (local branch from `main` at `356f895`)
Commit status: **No commits made and nothing pushed.** The user asked for local-only changes.

## User decisions so far

- Default storage quota for new non-owner users: **unlimited (0)**. Do **not** add a 2 GB default limit.
- Owner account: **always unlimited**.
- Work locally, **do not commit or push** until the user says so.
- Keep existing uncommitted files (`DESIGN.md`, `AGENTS.md`) untouched.

## Safety rules (repeat every step)

- Never read or print `.env`, keys or sessions.
- No deploy, AWS, DNS or Caddy change without explicit user OK.
- Back up the database before any schema change. Migrations must be safe if run twice.
- Old files, old links and old encrypted files must keep working.
- Keep this file current with done, left, how to test, and known problems.

## Done

### Step 1 — Safety net (local changes only)

Changed:

- `server/src/diskSpace.ts`
  - Added `reserveBytesForRollingSlice()`: a rolling upload slice now reserves disk for the plaintext slice **plus** the temporary encrypted copy made before sending to Telegram.
  - Raised default free-disk reserve from 256 MB to 512 MB (`TEMP_DISK_RESERVE_MB`).
- `server/src/files.ts`
  - Upload start uses the full plaintext + encrypted reserve, so one user with unlimited storage cannot fill the server temporary disk.
  - Owner role always receives unlimited storage in stats and quota checks, even if an old database row has a quota value.
- `server/src/admin.ts`
  - Owner quota changes are refused with a clear message; the owner stays unlimited.
- `server/src/scripts/test-disk-space.ts`
  - Added tests for the plaintext + encrypted reserve and server total cap across multiple uploads from the same user.
- `server/src/scripts/test-safety-net.ts` (new)
  - Tests unlimited default quota, owner always unlimited, normal upload start, and 507 refusal when the server temporary disk guard is full.
- `server/package.json`
  - Added `npm run test:safety-net` script.
- `.env.example`
  - Documented optional temporary disk guard variables (no secrets).

Unchanged on purpose:

- Default user quota stays `0` (unlimited), per user choice.
- No schema change and no database backup needed for Step 1.
- Existing `DESIGN.md` and untracked `AGENTS.md` were not touched.

### Step 2 — Nested folders, breadcrumbs, safer deletes, subfolder sharing (local changes only)

Database backup taken before Step 2 schema work:
`data/backups/skylocker-before-nested-folders-2026-12-28T09-36-46-911Z.db` (via `VACUUM INTO`, includes current WAL state).

Changed:

- `server/src/db.ts`
  - Adds `folders.parent_id` (`ON DELETE SET NULL`) and index `idx_folders_user_parent`; existing folders stay top-level.
  - Adds `folder_shares.include_subfolders` default `0`; old folder shares keep sharing direct files only.
  - Migrations check existing columns/tables first, so running them again is safe.
- `server/src/folderTree.ts` (new)
  - `MAX_FOLDER_DEPTH = 20`, descendant lookup, depth/subtree height, and placement checks that block self/descendant loops and depth overflow.
- `server/src/files.ts`
  - `GET /api/folders` returns `parentId` and `subfolderCount`.
  - `POST /api/folders` accepts `parentId` and checks parent ownership, depth, and sibling-scoped duplicate names (case-insensitive).
  - `PATCH /api/folders/:id` moves folders with the same loop/depth/duplicate checks.
  - `DELETE /api/folders/:id` promotes child folders and saved files to the deleted folder's parent (or top level); `deleteFiles=1` moves only direct files to Trash and revokes their shares; folder shares for the deleted folder are revoked.
- `server/src/shares.ts`
  - Folder share create/list/global link list read and return `includeSubfolders`; default is `false`.
  - Public folder share lists only direct files by default. With `includeSubfolders`, files from all nested subfolders are listed with a relative `folderPath` (root direct files keep no path).
  - Preview and download checks verify the file owner plus exact folder access (or subtree membership when subfolders are included).
- `web/src/api.ts`
  - Folder item now has `parentId` and `subfolderCount`; added `moveFolder()`; folder create accepts `parentId`.
  - Share types and `createFolderShareLink()` accept/return `includeSubfolders`; public folder items include optional `folderPath`.
- `web/src/telegram/folderManifest.ts` (new)
  - Manifest v2 with `revision` and per-folder `parentId`. Reads both old v1 and new v2; v1 folders migrate in memory as top-level. Unreadable manifests return `null` and existing corrupt-manifest protection is preserved.
  - Depth/placement/duplicate helpers and `mergeManifestChanges()` three-way merge for two devices editing at once; conflicting edits throw a clear error instead of overwriting.
- `web/src/telegram/files.ts`
  - Uses v2 manifest parsing/saving; re-exports manifest types.
  - Folder views include `parentId` and `subfolderCount`.
  - Create/rename/delete folder helpers support nesting; added `moveFolderInManifest`; delete promotes child folders/files to parent.
  - `saveManifestToTelegram()` always checks the latest manifest in Telegram, merges non-conflicting changes from other devices against the passed base, and refuses conflicting overwrites. If the remote check fails, saving stops with a clear error instead of overwriting.
- `web/src/Drive.tsx` (Email)
  - Nested folder tree in sidebar (indent + expand all), mobile chips show nested folders with `↳`.
  - Breadcrumbs above the active folder title; "New subfolder" button creates inside current folder.
  - Move folders by drag/drop onto folders or "All files", or via folder menu → **Move to**. Self/descendant targets are hidden in the menu and blocked by the server.
  - Child folders shown as cards inside an open folder; pinned folder cards and mobile view include subfolder counts.
  - Share modal receives `includeSubfolders` and folder shares pass it to the API.
- `web/src/PersonalDrive.tsx` (Self Host)
  - Equivalent nested sidebar tree, mobile chips, breadcrumbs, "New subfolder", child folder cards, folder drag/drop and folder menu → **Move to** using `moveFolderInManifest`.
  - New/rename duplicate checks are sibling-scoped; delete promotes child folders/files and reports the destination (`parent` or All files). Manifest corrupt guard still blocks all folder changes.
  - Hidden encrypted folders also hide their descendants in the tree.
- `web/src/ui/ShareModal.tsx`
  - Adds a clear checkbox: **Include files in subfolders** with explanation that nested subfolder files are shared too.
  - Created-share and existing-share rows show an **Includes subfolders** badge.
- `web/src/SharePage.tsx`
  - Shows **Includes subfolders** badge and displays `in <folderPath>` under nested shared files.
- Tests:
  - `server/src/scripts/test-nested-folders.ts` (new) + `npm.cmd run test:nested-folders`: server migration twice, existing folders top-level, old share default, nesting, sibling duplicates, ownership isolation, loop rejection, 20-level limit + height overflow move, delete promotion/trash/revocation, subfolder share include/exclude listing and item access.
  - `scripts/test-folder-manifest.ts` (new) + `npm.cmd run test:folder-manifest`: Self Host v1→v2 migration, unreadable manifest handling, cycle cleanup, depth/loop/duplicate helpers, three-way merge success and conflict errors.

Unchanged on purpose:

- Existing folders from before Step 2 stay top-level on both server and Self Host.
- Existing folder share links keep their old behavior (direct files only) until the owner creates a new link with **Include files in subfolders** checked.
- Pre-existing `DESIGN.md` modification and untracked `AGENTS.md` were not touched.

### Test results (before and after Step 1 changes)

Use `npm.cmd` / `npx.cmd` on Windows PowerShell because `npm` script execution is blocked by policy.

- `server`: `npm.cmd run build` — **PASS**
- `web`: `npm.cmd run build` — **PASS** (existing Vite chunk-size / dynamic-import warnings only)
- `server`: `npm.cmd run test:security` — **ALL 6 SECURITY TEST SUITES PASSED**
- `server`: `npx.cmd tsx src/scripts/test-disk-space.ts` — **PASS**
- `server`: `npm.cmd run test:safety-net` — **PASS**
- `server`: `npx.cmd tsx src/scripts/test-fair-queue.ts` — **PASS**
- `server`: `npx.cmd tsx src/scripts/test-log-redact.ts` — **PASS**
- `server`: `npm.cmd run test:transfer` — **NOT RUN**. It asks for real Telegram channels/secrets and uploads real data; run only with explicit approval and test channels.

### Test results (after Step 2 changes)

- `server`: `npm.cmd run build` — **PASS**
- `web`: `npm.cmd run build` — **PASS** (existing Vite warnings only)
- `server`: `npm.cmd run test:nested-folders` — **PASS**
- `server`: `npm.cmd run test:folder-manifest` — **PASS**
- `server`: `npm.cmd run test:security` — **ALL 6 SECURITY TEST SUITES PASSED** (test mocks print expected "API ID invalid" download lines)
- `server`: `npm.cmd run test:safety-net` — **PASS**
- `server`: `npx.cmd tsx src/scripts/test-disk-space.ts` — **PASS**
- `server`: `npx.cmd tsx src/scripts/test-fair-queue.ts` — **PASS**
- `server`: `npx.cmd tsx src/scripts/test-log-redact.ts` — **PASS**
- `server`: `npm.cmd run test:transfer` — **NOT RUN**.

## How to test Step 1

### Command checks

From `C:\Users\theta\Downloads\Skylocker\server` in PowerShell:

```powershell
npm.cmd run build
npm.cmd run test:safety-net
npm.cmd run test:security
npx.cmd tsx src/scripts/test-disk-space.ts
```

Expected: build prints no errors; safety-net, disk-space and security tests print PASS messages.

### Click checks

1. Start the server locally (`npm.cmd run dev` in `server/`), then open the SkyLocker web app and sign in as the owner.
2. In the left/account area, click **Admin panel**.
3. In the **Users** table, confirm the owner row shows **Unlimited** under **Storage**.
4. Click **Quota** on the owner row, enter `2`, and confirm **Update quota**.
   - Expected: an error message saying the owner account always has unlimited storage. The owner stays **Unlimited**.
5. Click **Quota** on a normal user, enter `2`, confirm. It should show `2 GB`.
   - Set it back to `0` if that user should stay unlimited by default.

Note: the disk guard is a server-side safety check; it has no visible screen in Step 1. It blocks new uploads with a “server is low on temporary disk space” message when the server disk guard is full.

## How to test Step 2

### Command checks

From `C:\Users\theta\Downloads\Skylocker\server` in PowerShell:

```powershell
npm.cmd run build
npm.cmd run test:nested-folders
npm.cmd run test:folder-manifest
```

Expected: build prints no errors; both tests print PASS messages.

### Click checks — Email / SkyCloud (local)

1. Start the server and web app locally as usual and sign in.
2. In the left sidebar under **Folders**, click **+ New** (top-level), create `Test Parent`.
3. Open `Test Parent` and confirm the breadcrumb shows **My Drive / Test Parent**.
4. Click **New subfolder** (under the folder title or in the subfolders header), create `Child One`.
   - Expected: breadcrumb shows **My Drive / Test Parent / Child One**; sidebar shows `Child One` indented under `Test Parent`; mobile chips show `↳ Child One`.
5. Upload or drag a file into `Child One`.
6. Go back to `Test Parent` via the breadcrumb. Confirm `Child One` appears in the **Subfolders** cards and shows file/subfolder counts.
7. Hover a folder, open its **⋯** menu, choose **Move to**.
   - Expected: `Test Parent` is not offered inside itself or inside `Child One`; moving to another folder or **Top level** works.
8. Try dragging `Child One` onto `Test Parent`'s sidebar row while it is already inside `Test Parent` (no-op) or onto `Test Parent` after moving it to top level (moves back in).
9. Share `Test Parent`: click **Share folder** / share icon. Confirm the checkbox **Include files in subfolders** is off by default and the note says only direct files are shared.
   - Open the share link in a private window: only files directly in `Test Parent` appear.
   - Back in the modal, check **Include files in subfolders**, create a new link. Confirm the modal and public page show **Includes subfolders**, and the nested file appears with `in Child One`.
10. Try to create two sibling folders with the same name (different letter case) → blocked with “already have a folder with that name here”.
11. Delete `Test Parent` without checking the trash option: child folder and files move up safely; if you check **Also move files directly inside this folder to Trash**, only direct files go to Trash and child folders move up. Folder share links become inactive.
12. Go to **Trash** → confirm any trashed file can be restored.

### Click checks — Self Host (Telegram)

1. Open **Self Host** and sign in to Telegram.
2. Repeat the folder steps above (nested sidebar, breadcrumb, **New subfolder**, upload into child, **Move to**, drag/drop, delete promotion). Folder names are saved to the Telegram manifest.
3. Optional two-device/simultaneous check: open two browser tabs on Self Host, create a different folder in each, and save.
   - Non-conflicting changes merge; renaming/moving the same folder differently in both tabs shows a clear error asking to refresh instead of overwriting silently.
4. Optional old-manifest check: existing v1 folders open as top-level folders after reload; unreadable Telegram manifest still shows the warning banner and files remain safe in **All files**.

### Step 3 — Trash, names and duplicates (backend + shared naming rules + API helpers done locally)

Database backup taken before Step 3 schema work:
`data/backups/skylocker-before-step3-2026-12-29T14-28-44-781Z.db` (via `VACUUM INTO`).

Changed:

- `server/src/fileNames.ts` & `web/src/ui/fileNames.ts` (shared Windows-safe naming rules)
  - Strips invalid chars (`< > : " / \ | ? *` and control chars), trims trailing dots/spaces, preserves extensions on truncation (200 chars), and prefixes Windows reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`) with `_`.
  - Same `sanitizeFolderName()` rule is now shared across file/folder creation and rename.
- `server/src/db.ts`
  - Safe idempotent migrations for `folders.deleted_at`, `folders.trash_root_id`, and `uploads.replace_file_id`.
- `server/src/files.ts`
  - Fixed mid-edit `desiredName` rename in `POST /uploads/init`.
  - Active `GET /api/folders` and `getUserFolderTree` exclude trashed folders (`deleted_at IS NULL`).
  - Added `GET /api/folders/trash`, `POST /api/folders/:id/trash` (moves folder + whole subtree + saved files to Trash & revokes shares), and `POST /api/folders/:id/restore` (restores whole tree back to original parent, or top level if parent is missing/trashed, avoiding sibling name collisions).
  - `POST /api/uploads/init` supports `conflictMode`: `ask` (returns `409 { conflict: true, existingFileId, existingName }`), `keep_both` (default, `report (2).txt`), and `replace` (stores `replace_file_id`; old file is moved to Trash & shares revoked inside the commit transaction **only after** the new upload finishes saving to Telegram).
- `web/src/api.ts`
  - Added `TrashedFolderItem`, `fetchTrashedFolders()`, `trashFolderTree()`, `restoreFolderTree()`, and `conflictMode` option on `uploadFileResumable()`.
- `server/src/scripts/test-step3-trash-names.ts` + `npm.cmd run test:step3`
  - Verifies Windows-safe file/folder naming, idempotent migration, whole-tree folder Trash/Restore (including trashed/deleted parent -> top level), ownership isolation, and `conflictMode` (`ask` / `keep_both` / `replace`).

Test results (after Step 3 changes):

- `server`: `npm.cmd run build` — **PASS**
- `web`: `npm.cmd run build` (`VITE_CLOUD_ENABLED=true`) — **PASS** (`663ms`)
- `server`: `npm.cmd run test:step3` — **PASS**
- `server`: `npm.cmd run test:nested-folders` — **PASS**
- `server`: `npm.cmd run test:safety-net` — **PASS**
- `server`: `npm.cmd run test:folder-manifest` — **PASS**
- `server`: `npm.cmd run test:security` — **ALL 6 SECURITY TEST SUITES PASSED**
- `server`: `npx.cmd tsx src/scripts/test-disk-space.ts` / `test-fair-queue.ts` / `test-log-redact.ts` — **PASS**

Still to wire in Step 3 UI:

- Trash view cards for trashed folder trees (**Restore folder tree** button) in `Drive.tsx` and `PersonalDrive.tsx`.
- Duplicate upload prompt modal (**Replace / Keep both / Skip**) in `Drive.tsx` and `PersonalDrive.tsx`.
- Using `sanitizeFileName` / `sanitizeFolderName` from `web/src/ui/fileNames.ts` inside `web/src/telegram/files.ts` and `PersonalDrive.tsx`.

### Step 4 — Chunked browser E2EE (`SLB2`) (done & tested locally)

- `web/src/telegram/e2ee.ts`: Added `encryptFileChunkedSLB2()` and `decryptBytesSLB2()` (1 MiB plaintext chunks, PBKDF2-SHA256 200k, random 8-byte stream prefix + deterministic per-chunk nonce, chunk index + `isFinal` bound in AES-GCM AAD). `decryptBytesInBrowser()` auto-detects `SLB2` and stays 100% compatible with `SLB1`.
- `scripts/test-slb2-e2ee.ts`: Verifies round-trip, wrong passphrase, flipped bit, cut final chunk, missing middle chunk, swapped chunks, and `SLB1` backward compatibility.

### Steps 5, 6 & 7 — Access keys, `/api/v1` (read + write), and `/dav` WebDAV (done & tested locally)

- `server/src/db.ts`: Added `api_keys` table (SHA-256 hash only, prefix, `read` | `read_write`, revoked, `last_used_at`).
- `server/src/apiKeys.ts`: Session-auth-only `/api/keys` routes (show key once, list, revoke). `revokeAllApiKeysForUser()` wired into password change (`server/src/index.ts`) and admin user block (`server/src/admin.ts`).
- `server/src/apiV1.ts`: Bearer-only `/api/v1` router (paged files/folders, file details, Range download, folder create/rename/move/trash, file rename/move/trash — no permanent delete, no sharing, no admin/key management, hides browser-encrypted items).
- `server/src/webdav.ts`: Basic-auth-only `/dav` router (`email` + access key, never password), path traversal guard (`normalizeDavPath`), duplicate-name disambiguation, `OPTIONS`, `PROPFIND`, `GET`/`HEAD` (Range), `MKCOL`, `MOVE`, `DELETE` (to Trash), `LOCK`/`UNLOCK` stubs.
- `web/src/ui/ConnectedAppsPanel.tsx` + `web/src/ui/SettingsSheet.tsx` + `web/src/api.ts`: **Settings → Connected apps (API & WebDAV)** UI.
- `server/src/scripts/test-api-webdav.ts` (`npm.cmd run test:api-webdav`): Verifies key hashing, key refused on `/api/keys` and `/api/admin/overview`, read/write scopes, isolation, encrypted items hidden, WebDAV `PROPFIND`/`MKCOL`/`DELETE`, wrong email, traversal blocking, and key revocation.
- `docs/API.md`: Copy-paste `curl`, `rclone`, Windows File Explorer, and beginner Elastic IP + DNS guide for `api.bookiejee.cv`.

### Steps 8 & 10 — API proxy guard & Google Import plan (ready, waiting for user approval)

- `web/functions/api/[[path]].ts`: Refuses `/api/v1/*` on the Cloudflare Pages proxy so API callers use the direct EC2 hostname.
- `docs/GOOGLE_IMPORT.md`: Complete beginner Google Cloud setup (`drive.file` scope only, token in RAM) and exact CSP changes awaiting approval before loading any Google scripts.

### Batch 1 — Trust, Transparency & Speed Wins (local `v2`)
- **Admin `Test bots (getMe)` (`POST /api/admin/bots/test`):** Checks every pooled bot token via Telegram `getMe()`, shows `OK` / `@username` / latency ms or safe redacted error in **Admin panel → Bot pool**, plus a 24-hour new-bot cooldown notice in Admin & `docs/MULTI_BOT.md`.
- **Parallel download prefetch:** Wired `prefetchOrderedChunks` (`server/src/streamPrefetch.ts`) directly into `server/src/streamDownload.ts` (3 concurrent chunk fetches across healthy pool bots when header is cached, bounded by the 96 MiB LRU cache).
- **Honest dual-channel messaging:** Updated `README.md`, `web/src/Landing.tsx`, and `web/src/LegalPage.tsx` to clearly explain that main + backup Telegram channels share the **same Telegram failure domain** (accidental-delete / single-channel wipe protection, not bans or Telegram outages) and to highlight real differentiators (`Self Host` browser-only MTProto, `SLB2` chunked browser E2EE, zero-Postgres SQLite + Docker, stock WebDAV/rclone, Email OTP).
- **No silent `0%` upload stall:** `web/src/Drive.tsx` shows animated `Preparing upload...` / `Saving to database...` states until real byte progress arrives.
- **Admin panel polish:** Crisp **SVG donut chart** for file types, **unique reporter count badge** per reported file, and **Recent uploads** feed with **View all** toggle.
- **Config docs:** Documented `BOT_TOKENS`, `UPLOAD_QUEUE_CONCURRENCY`, `MAX_UPLOADS_PER_HOUR_PER_USER`, and `DOWNLOAD_PREFETCH_PARALLEL` in `.env.example`.

### Batch 2 — Background Mirror, Zero-Dep `.zip` Export, Self Host Wipe (local `v2`)
- **Background backup mirror (`server/src/mirrorBackup.ts`):** Safe migration adding `parts.mirror_status` (`'done'` for existing rows, `'pending'` for new uploads). Uploads mark `'saved'` as soon as the **main** channel succeeds and copy to `BACKUP_CHANNEL_ID` in the background (with startup + hourly resume). `deleteFileSafely` skips backup delete when `backup_message_id === 0`.
- **Full `.zip` export (`server/src/zipStream.ts` + `GET /api/export/archive`):** Zero-dependency PKZIP writer (STORE + CRC32 + UTF-8 flag) exporting `metadata.json`, `README.txt`, and saved non-E2EE files (up to 100 MB per archive), linked from Settings next to `Export (.json)`.
- **Self Host wipe channel contents:** Added `Delete all channel contents` inside Settings (Self Host mode, requires typing `DELETE`). Deletes only `#skylocker`-tagged files from the user's `SkyLocker Drive` channel.

### Batch 3 — Built-in SFTP Server (local `v2`)
- Installed `ssh2` and `@types/ssh2` inside `server/` (0 vulnerabilities, approved by user).
- Added [server/src/sftp.ts](server/src/sftp.ts) listening on `SFTP_PORT` (default `2222`, disable with `SFTP_ENABLED=false`) alongside HTTP/WebDAV without removing or changing any HTTP code.
- Auth: `username` = email, `password` = `sl_...` access key (never account password). Auto-generates persistent RSA host key in `data/sftp_host_key` (`0600`).
- Read-only keys can list and download only; `read_write` keys support `mkdir`, upload (disk-buffered, chunked AES-256-GCM, background backup mirror), rename/move, and `rm`/`rmdir` (moved to Trash, never permanently deleted). Browser-encrypted items are hidden; path traversal blocked.
- Documented Windows `sftp -P 2222` and `rclone` SFTP setup in `docs/API.md` and `SFTP_ENABLED` / `SFTP_PORT` in `.env.example`.
- Added automated test `server/src/scripts/test-sftp.ts`.

### Additional Local Items Completed (`v2`)
- **Connected apps redesign (`web/src/ui/ConnectedAppsPanel.tsx`):** Added **`SFTP | WebDAV | API`** tabs, clean uniform typography, aligned boxes, and smooth GSAP reveal/tab transitions.
- **Trash folder-tree restore & duplicate upload modal (`web/src/Drive.tsx`):** Added **Trashed folders** cards with one-click **Restore** (calling `restoreFolderTree()`), plus a **`Replace / Keep both / Skip`** modal for duplicate filenames on upload.
- **Multi-file & folder Send to My Telegram (`web/src/ui/SendToTelegramModal.tsx`):** Added batch transfer with confirm count/size/estimated data use, sequential browser-to-Telegram streaming, progress bar, cancel, retry failed, duplicate skipping, and triggers in the multi-select bar (**To Telegram**) and folder `⋯` menu (**Send to My Telegram**).

- **Google Sign-In with automatic same-email linking (`POST /api/auth/google`):** Verifies Google ID tokens server-side against `tokeninfo` (`aud === GOOGLE_CLIENT_ID`, `email_verified === true`). If an account with that exact email already exists (normal email/password signup), signs into that exact same account; otherwise creates a verified account. Lazy-loads Google Identity Services only on click.
- **Google Drive Import modal (`web/src/ui/GoogleDriveImportModal.tsx`):** Uses `drive.file` scope only (Google Picker popup), keeps the access token strictly in browser memory (never sent to our server), exports Docs/Sheets/Slides to `.docx`/`.xlsx`/`.pptx`, and uploads directly into the active folder. Wired to a compact icon button before Upload file in `Drive.tsx`. CSP updated in `server/src/index.ts` and privacy disclosure added in `LegalPage.tsx`.

### Final verification results (all PASS on local branch `v2`)

- `server`: `npm.cmd run build` — **PASS**
- `web`: `npm.cmd run build` (`VITE_CLOUD_ENABLED=true`) — **PASS** (`984ms`)
- `npm.cmd run test:safety-net` — **PASS**
- `npm.cmd run test:nested-folders` — **PASS**
- `npm.cmd run test:folder-manifest` — **PASS**
- `npm.cmd run test:step3` — **PASS**
- `npx.cmd tsx ../scripts/test-slb2-e2ee.ts` — **PASS**
- `npm.cmd run test:api-webdav` — **PASS**
- `npx.cmd tsx src/scripts/test-disk-space.ts` — **PASS**
- `npx.cmd tsx src/scripts/test-fair-queue.ts` — **PASS**
- `npx.cmd tsx src/scripts/test-log-redact.ts` — **PASS**
- `npm.cmd run test:security` — **ALL 6 SECURITY TEST SUITES PASSED**

## Left to do (needs live approval / optional UI wiring)

- Commit & push `v2` (not committed per user rule).
- Wire Trash folder-tree restore cards & duplicate upload prompt modal (`Replace / Keep both / Skip`) into `Drive.tsx` and `PersonalDrive.tsx`.
- Multi-file / folder / "Send all" UI for **Send to my Telegram** (single-file `Send to Own Telegram` and `Send to SkyCloud` already exist).
- Live **WebDAV `PUT`** body streaming + Caddy `@dav` `max_size` bump + Elastic IP & `api.bookiejee.cv` DNS (requires your explicit OK).
- Live **Google Drive Import** modal (requires your Google Cloud OAuth Client ID + Picker API key + CSP approval).
- Live `test:transfer` (100 MB / 2 GB) against real test Telegram channels.

3. Trash, names and duplicates
4. Large files without using lots of memory (shared streaming layer + SLB2)
5. Access keys and read API
6. Write API
7. WebDAV and rclone
8. API address (`api.bookiejee.cv`), direct host, Pages blocking, Caddy PUT limit
9. Send to my Telegram
10. Import from Google Drive
11. Better everyday use
12. Final check

## Known problems / limits

- Default user storage quota is unlimited by explicit user choice. Protection against server disk filling comes from the temporary upload disk guard and free-disk reserve, not from a per-user file quota.
- The guard protects the **server temporary disk** used during uploads (plaintext slice + temporary encrypted copy + 512 MB free reserve). It is not a cap on files stored in Telegram.
- Optional tuning variables are in `.env.example`: `TEMP_DISK_MAX_GB` (default 16), `TEMP_DISK_PER_USER_GB` (default 8), `TEMP_DISK_RESERVE_MB` (default 512). Changing them requires restarting the server.
- Live `test:transfer` has not been run.
- Step 2's real Telegram/Self Host two-device behavior was tested with pure manifest tests, not live Telegram; use the click checks above for real-device verification.
- Subfolder sharing is opt-in per link: old links and new links with the checkbox off share only files directly in that folder.
- No code has been committed or pushed yet.
