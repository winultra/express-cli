# Architecture

One finite CLI process owns a network session. Local queries use SQLite/FTS5 without opening a network connection. No listener, daemon, MCP server or browser automation is required for CLI use. An optional loopback HTTP gateway (`api-server.mjs`) exposes commands and approved drafts using the same CLI.

- `net/`: QR authorization, private session persistence, HTTPS/Phoenix read transport, codecs and signature checks. Deployment settings are loaded from external local configuration. QR device registration is explicit. A separate writer opts into message_new, reactions, event_edit, delete_events and thread_new; ordinary readers retain their read allowlist.
- `storage/`: account-bound SQLite, immutable encrypted originals, current projections, revisions, gaps, cursors, media links, drafts and FTS indexing. Source encryption uses AES-256-GCM with a separate key and contextual authenticated data.
- `sync.mjs` and `reconcile.mjs`: resumable history, overlap refresh, threads, reactions, profiles, server edits and deletion tombstones. Late historical pages cannot resurrect deleted messages or overwrite newer edits.
- `assets.mjs`, `files.mjs`, `stickers.mjs`, `polls.mjs`: explicit bounded read operations and media integrity checks. Access restrictions are recorded rather than bypassed.
- `cli.mjs` and `export.mjs`: structured local interface and JSONL projections.

A history page, its original response, records, gaps, asset discovery and cursor commit together. Search indexing is separately recoverable. Every stream retains its own bounds, cursor, observation times and failure state; a catalogue entry does not imply its history has been read.

One database belongs to one account and one archive key. SQLite WAL supports concurrent local readers. Backup is consistent; media relocation first verifies all destination hashes. Outgoing requests use outbox.mjs: hash-bound approval, read-only preflight, an atomic sending claim, encrypted request/receipt storage, and no automatic retry after an ambiguous result. A persistent message ID supports read-only delivery checks. Local approval records human intent but is not an authentication boundary.

Session lock is shared with container clients. Never auto-remove a lock based only on PID: PID namespaces differ. Wait/timeout/cancel preserve the current owner. Any manual stale-lock recovery must verify both host and container ownership. Future owner metadata should include host/namespace and a unique acquisition ID.


Version 0.3 separates time parsing (`period.mjs`), query presentation
(`queries.mjs`), scope resolution (`sync-scope.mjs`) and refresh coordination
(`refresh.mjs`). Query presentation caches repeated entity lookups per result.

Interrupted refreshes retain their older cursor in `refresh`. A separate
`refresh_latest` stream covers the interval from the current head to the saved
head of the earlier range. Its target is persistent and is matched by event ID,
not by mere presence in the cache: pages from an interrupted attempt must not
be mistaken for completed coverage. Latest-range errors restart from the head
with the same target; bounded latest ranges resume. Completing a resumed latest
range triggers a head check. Each range has its own page budget. Parent catalogue
checkpoints cannot advance until both ranges succeed. Existing databases need
no schema migration; anchors and targets live in metadata.

Outbox archive is a local visibility flag, independent of delivery status.
Archiving never unfreezes uncertain/sending requests or asserts delivery.

`client.mjs` is a shell-free Node.js adapter: each call runs a finite CLI process with fixed session/database paths, timeout and output limits. `api.mjs` adds bearer-authenticated HTTP on loopback; clients cannot override local paths or run interactive login/file export commands. Outgoing requests retain the exact draft → hash approval → send sequence. No automatic retries occur. `COMMAND_TIMEOUT` may mean a send is still unresolved; inspect/check the existing draft.

`net/onyx-import.mjs` supports an explicit macOS Keychain import. It reads only
ONYX's auth.user/auth.encryptionKeys records, checks server binding and both crypto
key pairs, and uses the existing device token/key IDs without changing the source.
It never refreshes that token or registers keys. This import is CLI-only, refuses
existing destination sessions, and does not give independent device revocation.

Independent QR onboarding has been verified using a configured web registration
profile (authDevice, appVersion and userAgent) and browser-compatible auth headers.
A new device/signing key was created, followed by authenticated reads and outgoing
message/thread operations. The imported session is not needed for this path.
Keep deployment profiles outside Git; acceptance of every arbitrary profile has
not been established by this single deployment check.
