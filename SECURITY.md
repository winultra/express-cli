# Data and security boundaries

Never commit sessions, tokens, cookies, QR artifacts, archive keys, message exports, databases, attachments, production identifiers, capture logs or deployment configuration. Tests use synthetic data and generate cryptographic keys at runtime.

Sensitive data belongs outside the checkout. SQLite search projections and downloaded files are readable plaintext protected by filesystem permissions; they are not full-disk encrypted. Full protocol originals containing wrapped keys are encrypted using a separate archive key. Backups and JSONL exports contain private content even when secret fields are excluded.

TLS certificate and hostname verification remain enabled. System trust is the default; a public CA can be selected explicitly in external configuration. Credentials are never forwarded through redirects. File downloads accept only the configured session server and known media paths.

The read-only socket allowlist rejects message/reaction/deletion operations. HTTP write methods used during login register and finish an explicitly requested device login; the profile query also uses a read-only POST endpoint. The explicit approved outbox sends text/replies, edits own text, requests message deletion, starts threads and adds/removes reactions through a separate opt-in writer. The server decides deletion permissions. There are no vote, group-edit or server-administration commands. Draft content and approval hashes are private local data. Approval reflects explicit user intent; CLI approval itself does not authenticate a human. Ambiguous outcomes are not retried automatically.

Cancellation releases a normal process lock. After a crash, verify the previous owner is stopped before removing a stale lock. Do not copy only the main file of an active WAL database; use the backup command.

No scanner can prove absence of every possible secret. Before publication, review the exact Git tree and package inventory, scan reachable history with a secret scanner, and inspect suspicious literals without printing their contents. Keep audit reports containing matches outside version control. Do not submit credentials or private messages in issues.

The optional HTTP API binds to loopback and requires a separate bearer token; remote requests cannot select local credential paths or invoke Keychain import. Explicit macOS ONYX import reads only the two named auth entries, verifies server/key binding and shares the existing device registration. Normal QR login creates its own device session.

Report suspected vulnerabilities privately to the repository maintainer through GitHub private vulnerability reporting when available. Never include real credentials or message content in public issues.
