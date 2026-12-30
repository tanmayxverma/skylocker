# Security policy

## Reporting a problem

Please don't open a public issue, pull request, or discussion for a security vulnerability. Report it privately instead:

**[Report a vulnerability](https://github.com/tanmayxverma/skylocker/security/advisories/new)**

Only you and the maintainer can see the report. To help us investigate quickly, please include:

- **Mode affected:** Email / Cloud (`skylocker.pages.dev` or self-hosted server), Self Host (browser-only MTProto), HTTP API (`/api/v1`), WebDAV (`/dav`), or SFTP (`:2222`).
- **Environment:** Commit or deployment version, browser/OS, or Docker/Node.js version.
- **Impact & steps to reproduce:** What can go wrong and the minimal steps or proof of concept.

**Please leave out real user data, Telegram chats/sessions, bot tokens, `sl_...` access keys, `SESSION_SECRET`, `DB_BACKUP_KEY`, or `SLB2` passphrases.** Made-up test data is enough.

Please give us reasonable time to investigate and release a fix before publishing details.

## Scope

Security reports are welcome for:

- Authentication, session handling, Google Sign-In linking, and OTP verification.
- Access control, share-link isolation, password protection, and rate/download caps.
- Encryption implementation (`SLB2`/`SLB1` browser E2EE, server chunked `AES-256-GCM`, SQLite backups).
- External protocol boundaries (`/api/v1`, `/dav`, built-in SFTP path traversal and key scoping).
- Self Host read-only enforcement on external/Teldrive channels.

Issues in Telegram's own infrastructure or third-party hosting providers are outside this repository's scope.

## Supported versions

Security fixes are applied to the latest commit on `main` (and deployed to the hosted instance). Please update to the latest version before reporting, in case the issue has already been fixed.

| Version | Supported |
| --- | --- |
| Latest (`main`) | Yes |
| Older commits / forks | No |
