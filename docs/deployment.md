# Updating code while preserving an existing session

Version 0.2.0 is a code update, not a request to register another production device.
Deployment configuration, sessions, databases, archive keys and media stay outside
Git and outside any checkout replaced during an update. Local `.runtime/` data is
not a production deployment payload.

Before producing environment-specific deployment commands, inspect the existing
service definition, Node version, executable path, environment variables and the
actual config/session/database/vault/media paths. Preserve their owners and
permissions. Do not assume the default paths match a running service.

Retain the existing `EXPRESS_CONFIG` and explicit `--session`, `--db`, `--vault-key`
and `--media-dir` settings. Reuse an existing compatible ready session. Do not run
`auth login` or `auth import-onyx` as an installation/update hook, replace its token,
register new keys or delete a session lock. Both auth commands refuse an existing
session destination; that guard is not a substitute for checking deployment paths.

Prepare a separate versioned code checkout and dependencies, validate using the
actual supported Node version, then switch the service to it using the target
service manager. Keep the prior code version for rollback. Review the existing
service's active processes before restarting to avoid concurrent writers.

Use the CLI `backup` operation for a consistent SQLite backup; copying only the
main file of an active WAL database is unsafe. Preserve the matching archive key.
An update must not remove data, database WAL/SHM files or another process's lock.

After the controlled update, check `--version`, `auth status`, an explicitly
requested `auth-check`, and local cache access. Live outgoing checks require an
approved test destination and content. Do not log credential contents.

Exact production commands are intentionally prepared after inspecting the real
installation. No production service was modified while publishing this repository.
