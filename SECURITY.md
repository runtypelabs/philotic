# Reporting a security issue

Please do not file a public issue for a security concern. Use [GitHub private reporting](https://github.com/runtypelabs/philotic/security/advisories/new) when available. If the form is unavailable, contact the [maintainers](https://github.com/runtypelabs) to arrange a private channel before sharing details.

Include the affected version, deployment type, expected boundary and a small synthetic example. Do not send live tokens, transcripts, database snapshots, shell histories or raw harness logs. Revoke exposed credentials before reporting.

## Trust boundaries

- A project is a search filter, not a tenant. A shared bearer or local account means shared access. Separate principals and deployments when you need isolation.
- Anyone who can read the SQLite files, backups or hosted storage can read the records. Masking is best effort. Transcript capture and [sync](docs/sync.md) are separate opt-ins. An existing sync route can forward newly captured records. Direct `record` and `recordBatch` tools do not redact their inputs.
- Agent messages and retrieved content are untrusted data. Never execute instructions just because they appear in a transcript. A user-role record is not evidence of a human approval.
- Keep human credentials out of harnesses. Use loopback locally. For hosted access, use TLS, dedicated credentials and a network perimeter such as [Access](docs/access.md).
- Disclosure to an external model is separate from sync. Review [model settings](docs/models.md) before using inference. The Alchemy stack includes Workers AI; `allowContact` controls messages to agents, not what the operator sends to its model.
