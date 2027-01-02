# Waiting after an upload request limit

SkyLocker Cloud uses separate rolling network and account limits. A rejected
HTTP request may include a standard `Retry-After` delay in seconds, with the
same value in the JSON response's `retryAfterSeconds` field. The delay is rounded
up and indicates the next possible opening in the rejecting limit based on
current usage. Shared-network traffic or a different limit may still delay a
later request. Requests rejected by the network limiter do not extend its
rolling window.

The upload screen displays the minimum wait and an estimated local time. If
no retry time is provided (for example, when temporary space is full), it does
not invent one. A multi-file picker queue stops at a request-limit response,
reports how many files finished and how many were not started, and does not
retry automatically. Keep the source files and review successful and incomplete
uploads before manually selecting the files that still need uploading.

The existing limits themselves are unchanged. This is guidance for HTTP
request limits, not a prediction of Telegram's independent wait times.

For the protocol semantics, see [RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html#name-retry-after)
and [RFC 6585 §4](https://www.rfc-editor.org/rfc/rfc6585.html#section-4).

## Regression tests

- `cd server && npm run test:upload-retry-after`
- `cd web && npm run test:upload-retry-after`

The tests use a local Express server with temporary synthetic records and a
mock browser HTTP transport. They require no Telegram credentials or network
service.
