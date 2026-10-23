# Contributor instructions

Keep credentials, deployment configuration, databases, exports, vendor bundles and captures outside Git. Tests must use synthetic data.

Do not run live authentication, synchronization, file downloads or outgoing operations as part of ordinary development tests. Use explicit operator authorization for live checks. Never retry an uncertain outgoing send automatically.

Read docs/api-map.md before changing protocol or synchronization behavior. Preserve paged thread discovery; experimental delta discovery is not proven complete.

Preserve CLI contracts: distinguish absent selectors, empty input and empty results; reject ambiguous names and unsupported flags. Keep JSON and JSONL parseable, including errors and piped output.

Run npm test and npm run format:check for code changes. Keep the concise skill and public documentation consistent with the CLI. Edit the project skill source, not installed copies.
