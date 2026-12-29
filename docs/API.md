# SkyLocker HTTP API, WebDAV & rclone

> Email mode only. Self Host has no server, so API/WebDAV cannot work there.  
> Always connect directly to your EC2 HTTPS hostname (e.g. `https://api.bookiejee.cv` or `https://65-0-105-58.sslip.io`), **not** through the Cloudflare Pages proxy (`/api/v1` is intentionally blocked on `skylocker.pages.dev`).

## 1. Create an Access Key

1. Open SkyLocker → **Settings → Connected apps (API & WebDAV)**.
2. Enter a name (e.g. `rclone laptop`) and pick:
   - **Read-only** *(default)* — list and download only
   - **Read & write** — create folders, rename, move, move to Trash
3. Copy the key immediately (`sl_...`). It is shown **once** and stored only as a SHA-256 hash.
4. Changing your password or blocking an account revokes **all** keys immediately.

Access keys **never** work on login, password change, admin, sharing, or key management endpoints. Browser-encrypted files and folders are strictly hidden from `/api/v1` and `/dav`.

---

## 2. HTTP API (`/api/v1`)

Header: `Authorization: Bearer YOUR_KEY`

### Read endpoints (`read` or `read_write`)
```bash
# List files (paged)
curl -H "Authorization: Bearer YOUR_KEY" "https://api.bookiejee.cv/api/v1/files?page=1&limit=50"

# List folders (paged)
curl -H "Authorization: Bearer YOUR_KEY" "https://api.bookiejee.cv/api/v1/folders?page=1&limit=50"

# File details
curl -H "Authorization: Bearer YOUR_KEY" "https://api.bookiejee.cv/api/v1/files/12"

# Download (supports HTTP Range)
curl -L -H "Authorization: Bearer YOUR_KEY" -o file.bin "https://api.bookiejee.cv/api/v1/files/12/download"
```

### Write endpoints (`read_write` only — no permanent delete)
```bash
# Create folder
curl -X POST -H "Authorization: Bearer YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Backups","parentId":null}' \
  "https://api.bookiejee.cv/api/v1/folders"

# Rename / move file
curl -X PATCH -H "Authorization: Bearer YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"name":"renamed.txt","folderId":3}' \
  "https://api.bookiejee.cv/api/v1/files/12"

# Move file or folder tree to Trash (safe — never permanently deletes)
curl -X DELETE -H "Authorization: Bearer YOUR_KEY" "https://api.bookiejee.cv/api/v1/files/12"
curl -X DELETE -H "Authorization: Bearer YOUR_KEY" "https://api.bookiejee.cv/api/v1/folders/3"
```

---

## 3. WebDAV & rclone (`/dav`)

Auth: **HTTP Basic** over HTTPS only:
- **Username:** your account email
- **Password:** your **access key** (`sl_...`) — *never* your account password

Supported methods:
- **Read:** `OPTIONS`, `PROPFIND` (Depth `0` / `1`), `GET`, `HEAD` (with HTTP `Range`)
- **Write (`read_write` only):** `MKCOL`, `MOVE`, `DELETE` (moves to Trash), `LOCK`/`UNLOCK` stubs for Windows File Explorer

### rclone setup
1. Run `rclone config`
2. New remote → name `skylocker` → type `webdav`
3. URL: `https://api.bookiejee.cv/dav`
4. Vendor: `other`
5. User: `you@example.com`
6. Pass: `YOUR_ACCESS_KEY`

```bash
rclone ls skylocker:
rclone copy skylocker:Photos ./Photos
```

> Use `copy` while testing. `sync` can move destination files to Trash.

### Windows File Explorer
**This PC → Map network drive →** `https://api.bookiejee.cv/dav`  
Use `rclone` for large files (Windows has a small default WebDAV file-size limit).

---

## 5. Built-in SFTP Server (`sftp://`, default port `2222`)

SkyLocker includes a **built-in SFTP server** (powered by `ssh2`) running side-by-side with HTTP/WebDAV — no forked `rclone` binary required!

- **Host / Port:** `localhost:2222` locally (configurable via `SFTP_PORT` and `SFTP_ENABLED=false`).
- **Username:** your account email
- **Password:** your **`sl_...` access key** *(never your account password)*
- **Safety:** `read` keys are strictly read-only; `read_write` keys allow `mkdir`, upload, rename, and `rm` (**moves to Trash**, never permanently deletes). Browser-encrypted items are hidden.

### Windows PowerShell / Terminal
```powershell
sftp -P 2222 you@example.com@localhost
# Enter your sl_... access key when prompted for Password
ls
get hello.txt
mkdir Backups
put myfile.zip Backups/myfile.zip
```

### rclone over SFTP
```text
rclone config -> new remote -> type: sftp
host: localhost (or api.bookiejee.cv)
port: 2222
user: you@example.com
pass: YOUR_ACCESS_KEY
```

---

## 4. Direct API Hostname (`api.bookiejee.cv`) — Beginner Steps (Not Applied Yet)

1. **AWS EC2 Elastic IP (free while attached to a running instance):**
   - AWS Console → Region **`ap-south-1`** → EC2 → **Elastic IPs → Allocate Elastic IP address**.
   - Select it → **Actions → Associate Elastic IP address** → pick your running EC2 instance (`i-047e3fe85339cef6c`).
2. **DNS Record:**
   - In your DNS panel for `bookiejee.cv`, add an **`A` record**:
     - Name: `api`
     - Value: your Elastic IP
     - Proxy status: **DNS only (grey cloud)** if using Cloudflare, so WebDAV `PROPFIND`/`MKCOL`/`MOVE` go straight to Caddy.
3. **Caddy config (when you approve deploying it):**
   - Replace `65-0-105-58.sslip.io` with `api.bookiejee.cv` and raise `request_body { max_size ... }` **only** inside a `@dav path /dav/*` handle block (keeping `/api/*` at `32MB`).
