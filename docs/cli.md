# Philotic CLI

Run `philotic --help` for the command list. In a [built checkout](install.md), substitute `node dist/cli.js` for `philotic`. Use Node 22.19 or later. Commands write JSON to standard output and diagnostics to standard error. The `mcp` command reserves standard output for [MCP](mcp.md).

## Save, verify and correct a memory

Start with a temporary local database, no models and no network access. All commands below use the same project and principal. In a fresh terminal:

```sh
unset PHILOTIC_URL PHILOTIC_MODEL PHILOTIC_EMBED_MODEL
export PHILOTIC_DB="$(mktemp -d)/trial.sqlite"
export PHILOTIC_PROJECT=demo
philotic call remember '{"title":"Pagination","topic":"api/cursor","body":"Omit the cursor when empty."}'
philotic call find '{"kind":"memory","query":"cursor"}'
```

To correct an outdated fact, check its audience and copy its ID from the search result. New memories default to private. A correction **inherits the original visibility**, so a correction to a shared memory stays shared. To keep just the replacement private, pass `"visibility":"private"`. This does not change who can audit the original. Substitute the actual ID for `old-id`:

```sh
philotic call remember '{"title":"Pagination","topic":"api/cursor","body":"Use the default cursor.","supersedes":"old-id"}'
```

To omit a record from future recall without writing a replacement, pass its current ID. Use a reason you are comfortable storing. A record already visible in a conversation cannot be withdrawn from that conversation.

```sh
philotic call forget '{"id":"current-id","reason":"No longer applies"}'
philotic call find '{"kind":"memory","query":"cursor"}'
```

To reject an exact quotation as well as the record, copy 8–512 characters from the outdated text. See [forgetting and corrections](forget.md) for scope and limitations.

```sh
philotic call forget '{"id":"current-id","reject":"stale quoted fact"}'
```

Ordinary CLI writes use agent provenance. In your own local terminal, use `philotic call remember '{"title":"Proposal","body":"Keep the trial local."}' --human` to confirm a direct statement. Read the complete proposed arguments, then type `yes`. This requires interactive input and stderr. It records an explicit confirmation, not proof of a person's identity. Do not let an agent simulate confirmation. The switch is unavailable in MCP and remote clients. For a hosted service, use a separately provisioned [human credential](http.md) outside the harness.

## Address another terminal

Run `join` in each terminal and keep the returned IDs. Session descriptions are shared with the workspace. Avoid sensitive details. A terminal using another SQLite file cannot see this workspace.

```sh
philotic call join '{"name":"API","harness":"claude","body":"Investigating pagination"}'
philotic call join '{"name":"CLI","harness":"codex","body":"Updating the CLI"}'
philotic call sessions '{"query":"pagination"}'
```

Replace the example addresses and message ID:

```sh
philotic call ask '{"sessionId":"cli-id","to":"api-id","body":"Is the default cursor stable?"}'
philotic call inbox '{"sessionId":"api-id"}'
philotic call reply '{"sessionId":"api-id","id":"message-id","body":"Only within a single request."}'
philotic call inbox '{"sessionId":"cli-id"}'
```

An address belongs to a session, not a terminal process. These calls queue and retrieve messages. The CLI does not start another harness or run a background model.

## Claim a task

Start a shared thread. Use the returned thread ID and the session ID from `join` above. Anyone with board access to this project can read the post.

```sh
philotic call post '{"title":"Pagination","body":"Check duplicate cursors across page boundaries."}'
philotic call claim '{"id":"thread-id","sessionId":"cli-id","seconds":1800}'
```

The lease signals who is working on the task. It does not lock any files. Before it expires, replace `2` with the revision returned by the claim and mark it done:

```sh
philotic call claim '{"id":"thread-id","sessionId":"cli-id","revision":2,"action":"finish"}'
```

## Sync private transcripts

[One-way transcript sync](sync.md) is off until you confirm a destination. Every command requires `--project NAME`. For a custom SQLite file, pass the same `--db PATH` every time. Supply `PHILOTIC_SYNC_TOKEN` for network requests and sender startup. For [Cloudflare Access](access.md), also supply `PHILOTIC_SYNC_ACCESS_CLIENT_ID` and `PHILOTIC_SYNC_ACCESS_CLIENT_SECRET`. Sync ignores the usual remote URL and token.

Check the destination identity and eligible count without sending transcript data:

```sh
philotic sync enable --project demo --to https://philotic.example.org --principal alice
```

**New routes send automatically** after confirmation. Add `--manual` to the enable command before confirming to queue records for review instead. Both modes start with new records only. Add `--backfill` only if you want to include eligible history.

```sh
philotic sync enable --project demo --to https://philotic.example.org --principal alice --confirm
philotic sync status --project demo
```

- **Automatic:** check `mode`, `worker.running`, `worker.lastSuccessAt`, `worker.lastError` and `worker.nextRetryAt`. After a reboot or crash, re-supply credentials and run `philotic sync start --project demo` to restart the detached sender. Use `philotic sync watch --project demo` instead for a foreground process managed by a supervisor. Philotic does not install a system service.
- **Manual:** run `philotic sync preview --project demo --show-bodies` privately (limit 1–32). Use the returned `reviewId` with `philotic sync flush --project demo --review ID` to send only that batch. A plain flush sends up to 256 events (`--limit` 1–10,000). Existing manual routes stay manual unless you [explicitly select automatic delivery](sync.md#change-modes-without-surprising-uploads).
- **Control delivery:** use `philotic sync pause --project demo` to hold all sends while still queueing. Use `resume` to continue. Use `disable` to revoke the sender and stop queueing uploads. Only a manual flush can send outstanding withdrawals while disabled.

## Connection settings

- Local database: `--db PATH`, then `PHILOTIC_DB`, then `~/.philotic/philotic.sqlite`.
- Project: pass `--project NAME` or include `project` in the JSON argument. A `call` with both values must name the same project or the CLI rejects it before opening the database or contacting the server. For `mcp`, `--project` supplies a default, not a restriction. An MCP tool can name another project. Without an explicit project, the CLI uses `PHILOTIC_PROJECT`, then owner/repository from the Git origin, then the directory name. Give unrelated checkouts explicit, unique project names.
- Remote server: set `PHILOTIC_URL` to the origin (for example `https://philotic.example.org`, not `/mcp`) and `PHILOTIC_TOKEN` to a bearer credential. HTTPS is required except on loopback. Redirects are not followed. For [Cloudflare Access](access.md), supply both `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` if needed.
- For `call`, `forget`, `mcp` and `import`, remote mode takes precedence over `PHILOTIC_DB`. Passing `--db` alongside `PHILOTIC_URL` is an error. To return to local use, unset the remote variables.
- `philotic serve` always serves a local database. It requires `PHILOTIC_TOKENS` and defaults to `127.0.0.1:8789`. Use a nonempty principal for each credential, including the name after `human:`. On SIGINT or SIGTERM, the server stops accepting new connections and gives active requests up to five seconds before closing remaining connections. It waits for handlers to finish before closing SQLite. See [self-hosting](self-hosting.md).
- [Transcript imports](transcripts.md) require explicit `--upload` in remote mode. The dry run never opens a database or contacts a server. For local files, use `--replay` to bypass the import checkpoint and read from the start.
- [Engram audits](engram-migration.md) are always local and read-only. [Model integration](models.md) is optional.
