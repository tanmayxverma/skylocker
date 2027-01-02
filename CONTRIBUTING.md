# Contributing to SkyLocker

Thanks for checking out SkyLocker! It is a solo indie project built on a small budget, and help is genuinely welcome.

## Help wanted

Right now, two areas need the most help:

1. **Share links** — Designing and building safe, reliable file sharing (expiring links, download limits, passwords, abuse reporting, and a clean UX for both modes).
2. **Cloud hosting** — Making **SkyLocker Cloud** practical and affordable to self-host or deploy with persistent storage (SQLite + bot session backups, Docker/Compose, clear hosting guides, monitoring, and malware/abuse scanning hooks).

Other helpful contributions:
- Large-file upload/download testing (especially on mobile browsers for **Your own Telegram** mode)
- Bug fixes, accessibility improvements, and responsive layout polish
- Clear documentation and setup guides

## How to contribute

1. **Open an issue first** for larger changes so we can agree on the approach before you spend time coding.
2. **Fork & branch** from `main` (for example `feat/share-links-ux` or `docs/docker-guide`).
3. **Keep changes focused** and follow the existing design tokens and rules in `DESIGN.md`.
4. **Verify before opening a PR:**
   - Install locked dependencies: `(cd server && npm ci)` and `(cd web && npm ci)`.
   - Backend: `(cd server && npm run build)`.
   - Frontend: `(cd web && VITE_CLOUD_ENABLED=false npm run build)` and `(cd web && VITE_CLOUD_ENABLED=true npm run build)`.
   - Run `node scripts/run-offline-tests.mjs` from the repository root. Its explicit test allowlist uses only synthetic data and numeric loopback connections, not live Telegram transfers. Classify every new test before adding it.
   - The static React startup smoke test checks the landing renders without any network requests. Synthetic DOM tests supplement, not replace, real browser and assistive-technology verification.
   - CI runs these checks on Node 22 and 24. The baseline `test-transfer.ts` uses live Telegram, `test-security.ts` attempts a non-loopback connection, and `test-safety-net.ts` needs 20 GiB of available temporary space. These are explicitly excluded from the offline runner until their fixtures are suitable. Their source and existing npm commands are unchanged.
   - `test-disk-space.ts` needs 8 GiB of free temporary space for its reservation assertions. If your default temporary filesystem is too small, set `TMPDIR` to an existing directory with enough free space before running the suite; otherwise that test reports an explicit capacity skip.

## Hard rules

- **Never commit secrets** (`.env`, `web/.env.local`, `data/`, `*.db`, Telegram API keys, bot tokens, session strings, or phone numbers).
- **No third-party scripts, trackers, analytics, or external CDNs.** Bundle fonts and dependencies locally.
- **Keep `teleproto` isolated** inside `web/src/telegram/` and lazy-loaded so the initial landing page stays fast.
- **Stay honest in copy** — never claim "unlimited" storage, never call Cloud mode "zero knowledge" (the server holds the Cloud encryption key), and keep the line: *"Uses the Telegram API. Not affiliated with Telegram."*
- **No `/api/public-config`** — static **Your own Telegram** mode reads only `VITE_API_ID` and `VITE_API_HASH` from `web/.env.local` or build environment variables.

## Licence

SkyLocker is released under the [AGPL-3.0-or-later](LICENSE).

## Optional support

SkyLocker is free and built solo on a small budget. If you'd like to support hosting/development costs optionally via UPI (India): `xtanmay@fam`.
