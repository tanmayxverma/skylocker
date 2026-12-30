# Teldrive Read-Only Integration (Self Host)

SkyLocker `Self Host` lets existing **Teldrive** users view, preview, and download their files directly from their own Telegram channel — **without modifying or deleting anything in Teldrive**.

All new uploads always go to your separate `SkyLocker Drive` channel.

---

## Phase 1 — Connect your existing Teldrive channel (default / unencrypted)
1. Open SkyLocker → **Self Host** → **Settings → Advanced settings → External channels (read-only)**.
2. Click **Choose existing channel** and click **Add** next to your Teldrive channel.
3. All unencrypted files stored in that channel immediately appear for **preview and download**.
4. Rename, Move, Delete, and Wipe Channel are strictly **disabled** on external channel items.

---

## Phase 2 — Import real filenames, folders & multi-part files (JSON)
Teldrive stores real filenames, folder paths, and multi-part chunk order in PostgreSQL (not in Telegram captions).

Export your metadata as JSON using either shape:
```json
[
  {
    "name": "vacation.mp4",
    "path": "Photos/2025",
    "channel_id": "-1001234567890",
    "size": 104857600,
    "encrypted": false,
    "key_version": 1,
    "parts": [
      { "id": 101 },
      { "id": 102 }
    ]
  }
]
```
*(Wrapped `{ "items": [...] }` and `{ "files": [...] }` shapes are also supported.)*

Click **Import Teldrive JSON** inside **Settings → Advanced settings → External channels (read-only)**. SkyLocker restores real filenames, folder paths, and multi-part download stitching without re-uploading a single byte.

---

## Phase 3 — Optional encryption keys (in-memory only)
Teldrive does **not** encrypt files by default (`active-key-version: 0`). If you manually enabled `encryption.keys` in your Teldrive `config.toml` / `TELDRIVE_ENCRYPTION_KEYS`, enter the key version and secret in **Settings → Advanced settings → External channels (read-only)**.

- Keys are held **strictly in browser memory** (never saved to `localStorage`, cookies, or sent to any server).
- Keys clear automatically when you refresh or close the tab.
