# External Channels & Teldrive Read-Only Guide (Self Host)

**Mount your existing Teldrive or Telegram channel inside SkyLocker in strict read-only mode — preview and download legacy files without re-uploading a byte or touching your original setup.**

All new uploads always go to your dedicated `SkyLocker Drive` channel.

---

## Which project is this for?

- **Teldrive (`tgdrive/teldrive`):** Full support — read-only channel mounting, PostgreSQL-to-JSON metadata import (real filenames, folder paths, multi-part stitching), and optional in-memory encryption key entry.
- **Any other Telegram channel (including TeleDrive / `mgilangjanuar/teledrive`):** Read-only channel mounting works out of the box (Phase 1 below). Only the SQL export queries in Phase 2 are specific to `tgdrive/teldrive`'s `teldrive.files` schema.

---

## Safety guarantees

- **Strict read-only lock:** External items are tagged `readOnly` inside SkyLocker. Rename, Move, Delete, and **Wipe channel** are disabled on external messages.
- **Zero writes to source channels:** SkyLocker never posts, edits, or deletes anything inside an external or Teldrive channel.
- **Client-side only:** Your Telegram session stays inside your browser over MTProto WebSockets.

---

## Phase 1 — Connect your existing channel

Use this first if your files are unencrypted (Teldrive's default).

1. Open SkyLocker and switch to **Self Host**.
2. Go to **Settings → Advanced settings → External channels (read-only)**.
3. Click **Choose existing channel**.
4. Find your Teldrive (or legacy Telegram) channel and click **Add**.
5. Scanned files from that channel appear immediately for **preview and download**.

---

## Phase 2 — Export & import your Teldrive index (JSON)

Teldrive stores real filenames, folder hierarchies, and multi-part chunk order inside **PostgreSQL** (`teldrive.files`) instead of Telegram message captions. Exporting a small JSON index lets SkyLocker restore real names, folders, and multi-part downloads without re-uploading anything.

### Option A: Simple export (real filenames + multi-part stitching)

Run against your Teldrive Postgres database:

```bash
psql "$DATABASE_URL" -At -c "
SELECT COALESCE(json_agg(t), '[]'::json) FROM (
  SELECT
    name,
    '' AS path,
    channel_id::text AS channel_id,
    size,
    mime_type,
    encrypted,
    parts
  FROM teldrive.files
  WHERE type = 'file'
    AND status = 'active'
    AND channel_id IS NOT NULL
    AND parts IS NOT NULL
) t;
" > teldrive-export.json
```

### Option B: Full export with nested folder paths

Use this recursive query if you want SkyLocker to recreate your folder tree from Teldrive's `parent_id` links:

```bash
psql "$DATABASE_URL" -At -c "
WITH RECURSIVE tree AS (
  SELECT id, parent_id, name, type, channel_id, size, mime_type, encrypted, parts, status,
         ''::text AS folder_path
  FROM teldrive.files
  WHERE parent_id IS NULL
  UNION ALL
  SELECT f.id, f.parent_id, f.name, f.type, f.channel_id, f.size, f.mime_type, f.encrypted, f.parts, f.status,
         CASE
           WHEN t.type = 'folder' THEN
             CASE WHEN t.folder_path = '' THEN t.name ELSE t.folder_path || '/' || t.name END
           ELSE t.folder_path
         END
  FROM teldrive.files f
  JOIN tree t ON f.parent_id = t.id
)
SELECT COALESCE(json_agg(x), '[]'::json) FROM (
  SELECT
    name,
    folder_path AS path,
    channel_id::text AS channel_id,
    size,
    mime_type,
    encrypted,
    parts
  FROM tree
  WHERE type = 'file'
    AND status = 'active'
    AND channel_id IS NOT NULL
    AND parts IS NOT NULL
) x;
" > teldrive-export.json
```

### Running the export inside Docker

If Postgres runs in a Docker container, prefix `psql` with `docker exec`:

```bash
docker exec -i <postgres_container> psql -U <db_user> -d <db_name> -At -c "<SQL_QUERY_ABOVE>" > teldrive-export.json
```

*(Replace `<postgres_container>`, `<db_user>`, and `<db_name>` with values from your Teldrive `docker-compose.yml` or `.env`.)*

### Supported JSON shape

SkyLocker accepts a raw JSON array, `{ "items": [...] }`, or `{ "files": [...] }`:

```json
[
  {
    "name": "vacation.mp4",
    "path": "Photos/2025",
    "channel_id": "-1001234567890",
    "size": 104857600,
    "mime_type": "video/mp4",
    "encrypted": false,
    "key_version": 1,
    "parts": [
      { "id": 101 },
      { "id": 102 }
    ]
  }
]
```

**Accepted field variations:**
- `channel_id` or `channelId` (leading `-100` is normalized automatically)
- `mime_type` or `mimeType` (optional)
- `key_version` or `keyVersion` (optional)
- `parts`: array of `{ "id": 101 }`, `{ "message_id": 101 }`, `{ "id": 101, "salt": "..." }`, or raw integer IDs (`[101, 102]`)
- `path`: forward-slash folder path (optional; `..` segments are automatically stripped)

### Import into SkyLocker

1. Go to **Settings → Advanced settings → External channels (read-only)**.
2. Click **Import Teldrive JSON** and select `teldrive-export.json`.
3. SkyLocker matches part message IDs against the scanned channel, restores filenames and folder paths, and stitches multi-part files into single downloadable items.
4. Use **Clear** in the same panel anytime to remove the imported metadata from your browser.

---

## Phase 3 — Optional encryption keys (in-memory only)

Teldrive does **not** encrypt files by default (`active-key-version: 0`, `uploads.encryption-required: false`).

If you manually enabled encryption in Teldrive (`encryption.keys` in `config.toml` or `TELDRIVE_ENCRYPTION_KEYS`), enter the matching **key version** (e.g. `1`) and **secret** under **Settings → Advanced settings → External channels (read-only)**.

- Keys are stored **strictly in browser tab memory (RAM)**.
- They are **never** written to `localStorage`, `sessionStorage`, cookies, or sent to any server.
- Closing or refreshing the browser tab clears them immediately.

---

## Troubleshooting

| Issue | Fix |
| --- | --- |
| `teldrive-export.json` is empty (`[]`) | Confirm your table schema is `teldrive.files` and rows have `status = 'active'`, `channel_id IS NOT NULL`, and `parts IS NOT NULL`. |
| Files appear without real names | Ensure you completed Phase 1 (added the matching channel) **and** imported the JSON containing that same `channel_id`. |
| Multi-part file won't stitch | Check that every part's message ID exists inside the connected channel and that `parts` is in the original upload order. |
| Rename / Delete / Wipe is disabled | Expected behavior — external channels are strictly read-only to protect your original Teldrive data. |
| Schema error on `teldrive.files` | If you run a custom schema name or `TeleDrive` (`mgilangjanuar/teledrive`), adjust the table/column names in the query to match the JSON shape above. |
