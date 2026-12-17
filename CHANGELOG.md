# Changelog

## 0.2.0 — 2026-12-17

- Add approved text edits, deletion, thread creation and reaction removal.
- Add an optional loopback HTTP API and Node.js adapter.
- Allow deployment-specific User-Agent for HTTPS, WebSocket and media requests.
- Add configurable QR app/device metadata and browser-compatible auth headers.
- Add explicit macOS ONYX Keychain session import with server/key-pair validation.
- Wire formats were inspected in ONYX 3.64.47; own-message edits/deletion, reactions and threads were verified through HTTP on an authorized deployment. Independent QR onboarding was verified using a configured web profile and matching auth headers.

## 0.1.0

Initial independent public release: local SQLite history and search, resumable synchronization, explicit thread scans, profile name resolution, compact JSON/JSONL, targeted reaction refresh and approved outgoing drafts. Deployment settings and registration package ID are configurable. Includes an optional agent skill and synthetic tests.
