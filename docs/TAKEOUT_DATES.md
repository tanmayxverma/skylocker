# Import Google Photos Takeout capture dates (Email / Cloud drive)

The Cloud drive distinguishes **upload time**, **reported source modification time**, and an optional **reported capture time**. This explicit importer preserves original media bytes; it does not rewrite EXIF, video containers, or other embedded metadata.

## Import

1. Download a Google Photos archive using [Google Takeout](https://support.google.com/photos/answer/3024190) and extract it locally. Keep the media and its JSON sidecars together.
2. Open an active unencrypted Cloud folder, or select the top-level view. Select **Import Takeout dates**; choose media and sidecars from **one extracted directory** at a time. This importer pins the displayed account and destination, without category auto-routing or recreating the album tree.
3. Review the recognized media, matched and unknown capture dates, omitted non-media selections, and skipped files. The explicit importer currently supports nonempty files up to 1,900 MiB (or your server's smaller limit). Larger files are reported as skipped; ordinary uploads retain their own limits.
4. Confirm **Import media** (or **Import, leaving unknown dates**). Only selected recognized media is transferred; the JSON files themselves are not uploaded or deleted. Name conflicts preserve both uploads and existing files. No content deduplication is performed.
5. Check the per-file report, including saved, skipped, unconfirmed, and not-started outcomes. Download the JSON report if needed. If the queue stops, check pending uploads before retrying. **Stop waiting** aborts the browser request, but a server-side upload may still be processing; it does not promise to cancel or delete remote data.

A sidecar match requires one exact media pathname plus either `filename.ext.json` or `filename.ext.supplemental-metadata.json`, the sidecar's exact `title`, and an integer-seconds `photoTakenTime.timestamp` string within the supported calendar range. Relative paths are used if available; use one directory per selection when only filenames are available. Multiple matching sidecars, duplicate media names/paths, malformed or oversized sidecars, truncated names, and missing dates remain unknown rather than guessing. A validated, user-selected sidecar timestamp is not independent proof of the actual capture date. Google may use other sidecar naming schemes that this conservative release does not match.

## Dates and privacy

- **Uploaded:** the SkyLocker upload time, unchanged.
- **Source modified (reported):** the browser's reported `File.lastModified`. This can reflect extraction/download or the current time when unknown; it is **not** a capture-time substitute.
- **Capture (Takeout):** the matched timestamp as Unix milliseconds, with `captureSource: "google_takeout"`. Capture-date sort leaves unknown dates last, in both directions. Display uses device locale; list date tooltips and import report contain UTC values.

Legacy rows remain unknown (nullable fields). Private metadata export and the archive manifest include the three new nullable fields; no filesystem date or image/video metadata is rewritten when exporting. Capture and source dates are not supplied for ordinary uploads or stored as plaintext metadata for client-side end-to-end encrypted files. The explicit importer refuses encrypted, missing, or trashed destinations and encrypted folder ancestors. GPS, descriptions, and other fields from JSON sidecars are not sent separately; original media may itself contain embedded metadata, which remains unchanged. These reported dates are stored as normal private Cloud metadata; use this importer only where that is acceptable.

Each explicit import uses a new transfer and never uses the ordinary upload-resume cache. The server must acknowledge the exact selected dates, account and folder before the browser sends media bytes, and again for the same file when reporting saved. An older or incompatible server stops the import rather than silently losing the dates; it may have created a pending row before failing the acknowledgment. A matching saved acknowledgment is **not an independent restore test or proof of mirror completion**. Keep originals until you verify your backup.

Reference: [Google export metadata guidance](https://support.google.com/accounts/answer/3024190), [W3C File API](https://www.w3.org/TR/FileAPI/).

## Offline regression tests (Node 22 or 24)

After installing each package's locked dependencies:

```sh
cd server
npm run build
node --import tsx src/scripts/test-file-source-metadata.ts
cd ../web
npm run build
node scripts/test-takeout-source-metadata.ts
node scripts/test-takeout-upload-api.ts
```

The server regression uses a temporary SQLite database, authenticates to local routes, checks unchanged bytes in the temporary upload buffer, and simulates final save without Telegram. The browser tests use synthetic media, sidecars, and a mocked upload API. For an additional local React DOM interaction regression, install `happy-dom@21.0.4` in a separate test directory and run `SKYLOCKER_DOM_TEST_DEPS=/path/to/testdeps node scripts/test-takeout-dialog-dom.cjs` from `web/`. That test does not replace real-browser accessibility verification.
