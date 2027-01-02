# Uploading multiple files to SkyLocker Cloud

When selecting or dropping several files, the Drive uploads them in sequence.

- The batch summary distinguishes saved, failed, skipped, canceled and not-started files. Empty or oversized files are reported rather than silently excluded.
- Filename conflicts within a batch use the existing **keep both** mode. Single-file duplicate prompts remain unchanged.
- **Stop after current** lets the active file finish and prevents any more queued files from starting. The active file's actual result still appears in the summary. It does not discard or delete the file.
- Retry-later responses (a sign-in or permission failure, rate limit, temporarily busy service or exhausted server storage) stop further attempts and leave unstarted files listed.
- **Download upload report** creates a local JSON report with every selected filename, its size, outcome and any failure reason. Keep this file private if the filenames are sensitive; SkyLocker does not upload the report automatically.

"Saved" means the existing upload API reported success, not that an independent restore or mirror verification has taken place.

## Local regression tests

With the web project's dependencies installed, run from `web/` using Node.js 22 or later:

```sh
node scripts/test-cloud-upload-queue.ts
node scripts/test-cloud-upload-api.ts
npm run build
```

The optional React integration test uses a synthetic DOM and mocked upload responses. It does not require a SkyLocker account or Telegram session. Install `happy-dom@21.0.4` in a separate test-only directory and point `SKYLOCKER_DOM_TEST_DEPS` at that directory (containing a `package.json` and `node_modules/`):

```sh
SKYLOCKER_DOM_TEST_DEPS=/path/to/test-dependencies node scripts/test-cloud-queue-dom.cjs
```

These tests cover queue outcome accounting, retry-later stops, status propagation, the stop-after-current control and leaving Drive during a queue. They do not replace verification in a real browser.
