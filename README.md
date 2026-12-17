# eXpress CLI

Private extension maintained in `winultra/express-cli`, based on [yanwork/express-cli](https://github.com/yanwork/express-cli). The upstream MIT license and attribution are preserved. Version 0.2.0 adds approved edits/deletion, thread creation, reaction removal, a local HTTP API and independent QR onboarding.

Unofficial, local-first command-line client for the **eXpress messenger**. Sync messages to SQLite, search chats and threads, inspect reactions, and return JSON or JSONL for scripts and AI agents.

This is an independent client, not an official eXpress product and not a tool for the Express.js web framework. Protocol compatibility has been investigated against eXpress web 3.70.53 and Electron 3.60.30; other deployments may differ.

## How it works

1. Configure your deployment's RTS, CTS and web origin.
2. Register a device by confirming a QR code in your mobile client.
3. Explicitly synchronize the chats you need into a local SQLite database.
4. Read and search the cache without connecting to the server.

Thread discovery is opt-in. Attachments are metadata until you explicitly download them. Text messages and reactions use a separate draft → inspect → approve → send workflow.

## Install

Requires Node.js 24 or newer and npm. Synthetic CI runs on Linux; live QR, read and message/thread operations have also been checked on macOS against an authorized deployment.

```sh
git clone https://github.com/winultra/express-cli.git
cd express-cli
npm ci --ignore-scripts
node cli.mjs --help
npm test
npm link
express-cli --version
```

The npm package is not published. `npm link` registers this checkout's executable locally.

## Configure and log in

Create `~/.config/express-cli/config.json` (or `$XDG_CONFIG_HOME/express-cli/config.json`):

```json
{
  "rts": "https://rts.example.test",
  "cts": "https://cts.example.test",
  "webOrigin": "https://web.example.test"
}
```

These are placeholders. Obtain the actual addresses from your deployment administrator. `EXPRESS_CONFIG` selects a different config file. `EXPRESS_RTS_URL`, `EXPRESS_CTS_URL`, `EXPRESS_WEB_ORIGIN` and `EXPRESS_CA_FILE` override their config fields. Optional `caFile` selects a deployment CA; TLS verification stays enabled.

Optional `userAgent` (or `EXPRESS_USER_AGENT`) sets the HTTP, WebSocket and attachment request User-Agent. Some deployments reject the default CLI identifier before login; configure an accepted value for your deployment. TLS verification remains enabled.

Optional `platformPackageId` (or `EXPRESS_PLATFORM_PACKAGE_ID`) overrides the registration package identifier. The compatibility default is `ru.perspective.onyx`; it is a protocol parameter, not a claim of affiliation. Changing it may affect device registration. Set `appVersion` (or `EXPRESS_APP_VERSION`) to your deployment client version; `auth login --app-version` overrides it. The legacy fallback is 3.70.53. Optional `authDevice` configures registration labels (`device`, `deviceSoftware`, `manufacturer`, `platform`). Some deployments require an accepted web client profile and User-Agent. QR registration sends browser-compatible Accept/Referer headers when webOrigin is configured.

```sh
express-cli auth login --qr-file /tmp/express-login.png
express-cli auth status
```

Confirm the QR in your mobile client. The QR file is removed after the login attempt. Tokens and keys are stored locally, never supplied as CLI arguments. Use `auth resume` if device setup was interrupted after confirmation. Server policies may prohibit independent clients.

## Import an existing ONYX session on macOS

If explicitly desired, import the logged-in ONYX desktop session from macOS Keychain:

```sh
express-cli auth import-onyx --session /private/path/session.json
express-cli auth-check --session /private/path/session.json
```

Configure the expected CTS (and RTS) first. The importer reads only `auth.user` and
`auth.encryptionKeys` from the `Onyx desktop` Keychain service, verifies both key
pairs and server binding, and creates a private CLI session. It never overwrites an
existing session, copies history, refreshes the source token, or registers new keys.
MacOS may request Keychain access. Token and key values are never printed.
This shares ONYX's existing device registration: it cannot be revoked independently.
It is a temporary alternative to independent QR login. After token expiry a fresh
explicit import into a new session path may be necessary. The HTTP API cannot invoke
this import.

## Common tasks

```sh
# Load the chat catalogue, then select a chat by name or ID.
express-cli sync --catalog-only --mode incremental
express-cli chats
express-cli sync --chat "Project Alpha" --mode incremental
express-cli messages --chat "Project Alpha" --last 1d
express-cli search "release" --chat "Project Alpha" --last 7d

# Read a recent summary input; --refresh explicitly updates chat histories.
express-cli recent --last 10h --refresh

# Comments are a separate opt-in operation.
express-cli sync --chat "Project Alpha" --mode incremental --threads-only
express-cli messages --chat "Project Alpha" --last 7d --threads

# User discovery scans the entire local profile catalogue before paging.
express-cli profiles "Smith"
express-cli messages --author "Alex Smith" --last 1d
express-cli messages --mentioned "Alex Smith" --last 1d --count

# Refresh reaction counters for one specific message.
express-cli reactions --chat "Project Alpha" --id MESSAGE_ID --refresh
```

Names resolve as ID → exact name → unique substring. Ambiguous names return candidates without choosing one. An empty selector is an error; an empty result never expands to all chats. Explicit UUID filters work even without cached profile metadata.

`recent --refresh` updates chat histories; add `--threads` to also scan comments, or use a scoped `sync --threads-only`. `backfill` loads older history with resumable cursors. A bounded sync is incomplete, even when its partial data was saved. See [command reference](docs/commands.md) and `express-cli --help` for details.

## Output for scripts and agents

```sh
express-cli messages --last 1d | jq '.result.rows[] | .text'
express-cli messages --last 1d --format jsonl | head -n 10
express-cli messages --last 1d --show-actions
```

- Default: compact JSON, schema version 3. `--verbose` adds diagnostic details without extra network calls.
- JSONL: one complete JSON object per line. Lists have `meta`, `message` or `item`, and a final `page`. A truncated stream without its final page does not establish completeness.
- `page.hasMore` and `page.next` describe pagination. `--count` counts the complete local selection without fetching message rows.
- `cache` reports freshness, which is distinct from history completeness. Mixed or unknown freshness does not itself require an update.
- `--show-actions` adds optional navigation commands; it does not execute them.
- Structured errors go to stdout; progress goes to stderr. Exit codes: 0 success, 2 failure, 3 incomplete operation. Broken pipes from `head` are handled quietly.

## Outgoing operations

Create and inspect a draft, then explicitly approve its displayed hash and send it. Approval is a local safety mechanism, not authentication of a human operator.

```sh
express-cli draft create --chat CHAT_ID --body-file /path/to/message.txt
express-cli draft show --id DRAFT_ID
express-cli draft approve --id DRAFT_ID --hash DISPLAYED_HASH
express-cli draft send --id DRAFT_ID
```

For editing, deletion and starting a discussion, use `draft create --action edit|delete|thread --chat CHAT_ID --target MESSAGE_ID` (edit also needs `--body-file`). Use `--action remove-reaction` with target and emoji to remove a reaction. All actions keep the approval workflow; the server decides deletion permissions. Text editing is currently limited to your own text messages. See [extended commands](docs/commands.md#редактирование-удаление-и-создание-обсуждений).

For a reaction, create a draft with `--chat CHAT_ID --target MESSAGE_ID --emoji '👍'`, then use the same review and approval steps. Rewriting invalidates approval. After an uncertain send, use `draft check`; do not create a duplicate or blindly retry.

## HTTP API and Node.js

An optional authenticated loopback HTTP API and a Node.js adapter are available. They retain SQLite and the approved outbox; existing CLI commands remain available. See [API setup and examples](docs/api.md). These are local extensions, not a Telegram Bot API compatibility layer.

## Local data and security

- Database: `${XDG_DATA_HOME:-~/.local/share}/express-client/history.sqlite` (`--db`).
- Session: `${XDG_STATE_HOME:-~/.local/state}/express-client/session.json` (`--session`).
- Archive key: `archive.key` next to the session (`--vault-key`).
- Downloaded media: `media/` next to the database (`--media-dir`).

There is no automatic migration or access to another CLI's local data. Files use restrictive permissions. Protocol originals are encrypted with the archive key; searchable SQLite projections and downloaded files are **not encrypted at rest**. Protect them accordingly. Never commit sessions, databases, exports, QR codes, captures or configuration. Use `backup` for a consistent SQLite backup.

Read [SECURITY.md](SECURITY.md) before collecting real data. No attachment downloads or outgoing operations are needed to run the synthetic tests.

## Agent skill (optional)

A concise skill is provided in [skills/express-cli/SKILL.md](skills/express-cli/SKILL.md). Copy it into your agent's skill directory, or install it for BB:

```sh
npm run skill:install
# Install into a different skills root:
npm run skill:install -- --dir /path/to/skills
```

BB is optional; the CLI itself does not depend on it.

## Development

```sh
npm test
npm run format:check
npm pack --dry-run --ignore-scripts
```

See [architecture](docs/architecture.md) and [protocol notes](docs/api-map.md). Protocol notes describe observed behavior, not a supported vendor API contract. Thread delta discovery is disabled because completeness has not been established; production uses paged discovery. Live protocol changes require explicit testing against an authorized deployment.

## License

MIT. See [LICENSE](LICENSE).

Deployment while preserving existing session/data paths: [deployment notes](docs/deployment.md).
