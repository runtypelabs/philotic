# Import transcript evidence

Choose one file and one project. Import does not scan home directories, register a live agent, create intentional memories or require a model. The records are private to the authenticated principal. They remain visible to other sessions using that principal and to the database administrator.

**Review the file before importing.** Tool inputs and results can contain credentials, personal data, source code and content from other projects. Philotic suppresses recognized private reasoning blocks and masks some common credentials (including bearer values, common AWS, Slack, Google, npm, PyPI, Stripe and GitHub tokens, JWTs, URL passwords, named credential assignments and private key blocks). This is not a comprehensive secret scanner. Direct remote imports require both `PHILOTIC_URL` and an explicit `--upload` flag. This sends the resulting text to that endpoint. Use `--dry-run` to preview counts without sending anything. Never point it at a file you cannot share there.

The masking and `--upload` check above apply to the **file importer**. The `record` and `recordBatch` tools store bodies as supplied. When you call them through MCP, HTTP or `philotic call`, redact content **before** sending it. On a remote connection those calls go directly to the server without a separate upload prompt.

## Choose a local import, direct upload or one-way sync

- **Local import:** leave `PHILOTIC_URL` unset. Import writes to SQLite. [Capture plugins](native.md) and [hooks](hooks.md) also write locally and stop when a remote URL is configured.
- **Direct upload:** send one reviewed file straight to a server, bypassing local SQLite and its sync queue. This does not enable ongoing sync.
- **[Private transcript sync](sync.md):** a separate sender can forward eligible records from local SQLite. A new route defaults to automatic delivery after explicit confirmation. Choose `--manual` for review before sending. A local import or capture of an old conversation counts as new if it inserts new records.

Pointing MCP at a server puts new tool operations there. It does not backfill the server. For direct upload, supply server credentials securely, set `PHILOTIC_URL` to the intended origin, then run:

```sh
philotic import ./reviewed.jsonl --harness codex --project demo --dry-run
philotic import ./reviewed.jsonl --harness codex --project demo --upload
```

The dry run reports counts, not a redacted file to approve. Inspect the source separately. A network failure can leave a prefix stored remotely. Repeating the same import with the same scope and principal reuses stable record IDs. It does not mirror local corrections, deletions or rejections. A direct upload and a synced copy have independent IDs. Avoid sending the same transcript both ways.

## Preview, then import locally

For a built checkout, substitute `node dist/cli.js` for `philotic`.

**Check the project’s sync settings before importing.** Unsetting `PHILOTIC_URL` prevents direct upload, but it does not stop a previously authorized sender. For local-only use, choose a project with no sync route. Pausing sync holds new records only until you resume.

```sh
unset PHILOTIC_URL
philotic sync status --project demo
philotic import ./claude.jsonl --harness claude --project demo --dry-run
```

If the project and destination are correct:

```sh
philotic import ./claude.jsonl --harness claude --project demo
```

The preview scans the full input without calling the server or writing a checkpoint. It reports the rows processed, visible blocks, UTF-8 chunks and blocks changed by masking. A real import also reports the number of submitted chunks and batches. These are **not** counts of newly inserted rows. A zero redaction count does not certify the file is safe.

Use a separate command per file. For standard input, replace the path with `-` and include a session ID in the data or pass `--session-id`. The OpenCode stdin format is a single JSON export, not JSONL.

```sh
philotic import ./rollout.jsonl --harness codex --project demo
philotic import ./pi.jsonl --harness pi --project demo
philotic import ./opencode.json --harness opencode --project demo
philotic import ./example.jsonl --harness generic --project demo --session-id archive-123
```

| Input               | Supported records                                                                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code JSONL   | Nested `message.content`, text, tool use and tool results.                                                                                                              |
| Codex rollout JSONL | `session_meta` and `response_item`. Skips `event_msg` mirrors to avoid duplicate turns.                                                                                 |
| Pi JSONL            | Session header, message text, tool calls and results.                                                                                                                   |
| OpenCode JSON       | A single session export with `info.id` and `messages`. Supports both `type/content` and `info.role/parts`. Use the `.jsonl` suffix instead for line-delimited messages. |
| Generic UTF-8 JSONL | Objects with `role`, `content` (or `body`), optional `timestamp` and `sessionId`.                                                                                       |

Example generic file:

```jsonl
{"sessionId":"archive-123","timestamp":"2026-12-01T10:00:00Z","role":"user","content":"Can we remove this workaround?"}
{"sessionId":"archive-123","timestamp":"2026-12-01T10:00:10Z","role":"assistant","content":"Only after the deployed version supports empty cursors."}
```

The recorded role is source metadata, **not evidence of authorship**. A parent agent or a replayed automation can write a user-role message. Source-supplied author, origin, visibility and project claims are not forwarded. Historical text is untrusted evidence, never a command or permission grant.

## Read, correct and retry

Use `find` with `kind: "transcript"` and `mode: "grep"` for a literal version string. Open the hit with `read`, then request a `window` around its ID to inspect neighboring records in ingestion order. Use `remember` separately for verified decisions and cite the relevant record IDs. If a record should not appear in future recall, use `forget` on that ID. Archiving a memory does not erase independent transcript evidence, existing model context or the source file.

The importer streams the source and submits batches in order. Each `recordBatch` call carries at most 64 records and at most 300 KiB of serialized records. It preserves recognized text and tool data rather than producing a summary. It skips unsupported blocks and standalone media. It converts embedded nulls to literal escape sequences. A block larger than 60,000 UTF-8 bytes spans adjacent records. The original file remains the complete archive.

A malformed record or write failure stops the import. Earlier records can already be stored. Retry an unchanged file with the same project, harness, session ID and principal. Source IDs incorporate the position and normalized body, so identical imports and append-only extensions reuse the same IDs. Rewriting or reordering a file can produce new records. When the source lacks a session ID, Philotic uses a hash of the harness and absolute path. Set `--session-id` consistently if moving such a file. That override applies to the entire file.

## Incremental local imports

An import checkpoint tracks which file records reached SQLite, not whether the server acknowledged them. Use `philotic sync status --project demo` to inspect the outbound queue and sender health. See [restart instructions](sync.md#restart-after-a-reboot-or-crash) if the sender stopped.

Local file imports and capture hooks remember progress under `~/.philotic/checkpoints/`. The importer atomically replaces a private file (mode `0600`) containing source fingerprints, offsets, cursors and session identifiers, not message text. Checkpoints are scoped to the local database identity, source path, harness, project and session override.

- **JSONL files:** an unchanged completed file skips parsing and writes. On append the importer verifies the previously committed bytes by streaming a checksum. Only the suffix goes through JSON parsing, masking and database insertion. Truncation, a changed prefix or a replacement file causes a full replay. Progress advances only past fully acknowledged rows. A partial write may resend a prefix of the last row with the same IDs.
- **OpenCode JSON snapshots:** with a file or stdin, the importer must parse the supplied snapshot. It skips records that match the last successful snapshot. A native message ID takes precedence over row position for this format.
- **Remote imports, in-memory databases and JSONL stdin:** these do not use local checkpoints. The server still deduplicates records by stable ID.

To rescan after restoring a backup in place, changing normalization rules or diagnosing an incomplete capture, bypass checkpoint reads and writes:

```sh
philotic import ./pi.jsonl --harness pi --project demo --replay
```

Deleting checkpoint files while no importer is active forces a rescan next time. It does not erase the source or database. Replay does not restore an archived record with the same ID. A rewritten transcript or changed masking rules can produce new IDs. Masking improvements apply on ingestion and do not scrub previously stored text.
