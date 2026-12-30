# Sync private transcripts to one server

Capture a session on your laptop and search its transcript from another machine signed in to the same server account. **Sync is off until you confirm a project and destination.** Once confirmed, a new route sends eligible records automatically. Choose `--manual` if you want to review each batch before sending.

Sync is one-way. It copies private transcript records and withdrawals, not memories, handoffs, board threads, mail or original files. It never pulls records into another SQLite database. For a single reviewed file, use [import with `--upload`](transcripts.md) instead.

## Before you enable sync

- **Check the source.** Use the same local SQLite database for capture and sync. Every sync command needs an explicit `--project NAME`, even if you set `PHILOTIC_PROJECT`. For a custom database add `--db /absolute/path/to/file.sqlite` to every example, including restart commands. You can't sync `:memory:`. In a built checkout, substitute `node dist/cli.js` for `philotic`.
- **Check what qualifies.** Only active, private transcripts owned by the local principal with role `user`, `assistant`, `tool_call`, `tool_result` or `tool` qualify. Masking runs again before dispatch, but commands, source IDs, arguments and output may still contain sensitive data.
- **Check who can read the data.** Private records are visible to clients using the same principal and to the server administrator. They are not end-to-end encrypted. Use separate accounts for separate users. Replica reads include `syncDeviceId` to distinguish records from different devices. A transcript role never proves [human authorship](design.md).
- **Provide credentials outside the harness.** In a trusted terminal, inject `PHILOTIC_SYNC_TOKEN` from your secret manager. Use a dedicated [server bearer](http.md) for the intended principal, never a `human:` token. For [Cloudflare Access](access.md) also set both `PHILOTIC_SYNC_ACCESS_CLIENT_ID` and `PHILOTIC_SYNC_ACCESS_CLIENT_SECRET`. Sync ignores the ordinary `PHILOTIC_URL` and `PHILOTIC_TOKEN`.

**New means newly inserted into SQLite.** Importing an old file or capturing a long-running session for the first time can send earlier turns. If you can't share the entire project's eligible history going forward, choose [manual review](#review-each-batch-manually) before collecting anything.

## Enable automatic delivery

Pass the HTTPS origin without a path. HTTP is allowed only on loopback. The principal must match the server account for your token. First inspect the destination:

```sh
philotic sync enable --project demo --to https://philotic.example.org --principal alice
```

Without `--confirm`, this authenticates and reports the target, mode and local `eligible` count. It does not save a route or send transcript content. The count covers eligible history, not the number of records that will upload.

To start sending **new records automatically** on a fresh project:

```sh
philotic sync enable --project demo --to https://philotic.example.org --principal alice --confirm
philotic sync status --project demo
```

Check for `mode: "auto"`, `state: "enabled"` and `worker.running: true`. A detached local sender drains the project's SQLite queue. It receives the dedicated credentials in memory over a private process channel. Philotic does not save them in its database or a config file. It does not install a login item or an OS service.

- **Include history:** add `--backfill` to both enable commands only if you want eligible records already in SQLite. In automatic mode, sending can start immediately after confirmation. Backfill does not scan files or forward received replicas.
- **Collect new records:** [import locally](transcripts.md) or install [Claude Code and Codex hooks](hooks.md) or [Pi and OpenCode plugins](native.md) with `--capture`. Launch the harness with `PHILOTIC_CAPTURE=1` and no `PHILOTIC_URL`. Capture writes locally; the sender handles the network separately. Enabling sync does not enable capture.
- **Verify the destination:** the route pins the origin, server database identity and principal. Before the first upload attempt you can disable the route and choose a different destination. After an attempt, even with a lost receipt, disabling does not unlock that destination.

## Review each batch manually

To queue new records without a background sender, choose this **instead of** automatic delivery:

```sh
philotic sync enable --project demo --to https://philotic.example.org --principal alice --manual --confirm
philotic sync preview --project demo
philotic sync preview --project demo --show-bodies --limit 4
```

Preview is local. By default it shows IDs, operations and byte counts. Use `--show-bodies` only in a private terminal. Inspect the actual text and metadata. Preview covers one batch of up to 448 KiB and 32 events. Use `--limit` from 1 to 32 to inspect fewer events.

Copy the `reviewId` from a nonempty body preview into `REVIEW_ID`. Send just that batch:

```sh
philotic sync flush --project demo --review "$REVIEW_ID"
philotic sync status --project demo
```

The review ID binds the masked content, order, destination and current consent settings. If the batch or settings change, preview again. Later captures stay queued. A review ID is a consistency check, not a credential. Preview alone cannot hold back an automatic sender.

An unrestricted `philotic sync flush --project demo` sends up to 256 events, potentially more than one preview. Use `--limit` from 1 to 10,000 instead of `--review` to cap throughput. Withdrawals go first in separate batches. If a new withdrawal takes priority while a manual flush prepares or retries an upload, the flush stops. Preview again to review the withdrawal first.

### Change modes without surprising uploads

Existing manual routes stay manual after upgrading or confirming the same route again without a mode flag. To opt into automatic delivery, first review and flush pending manual uploads, or disable to discard unattempted uploads. Philotic refuses the transition with pending manual uploads unless you explicitly approve `--backfill`. That approves **all eligible history**, not just the pending batch.

```sh
philotic sync enable --project demo --to https://philotic.example.org --principal alice --auto --confirm
```

To switch back, confirm the same route with `--manual`. A mode change cannot recall a request already sent.

## Restart after a reboot or crash

SQLite keeps the route and backlog. The sender's credentials do not survive a restart. Inject them again, check status, and restart an automatic route that has no live sender:

```sh
philotic sync status --project demo
philotic sync start --project demo
```

`start` launches a detached sender. A live worker lease prevents a second sender for the same project and database. If a crashed process still holds a lease, wait for it to expire rather than starting more processes.

For unattended restarts, run `philotic sync watch --project demo` **instead of** `start` under your own supervisor. Run it as the user who owns the SQLite file. Configure the supervisor to inject fresh credentials on restart. For example, with an authorized [1Password CLI](https://developer.1password.com/docs/cli/reference/commands/run), this foreground command uses a secret reference, not the token itself:

```sh
PHILOTIC_SYNC_TOKEN='op://Engineering/Philotic/token' \
  op run -- philotic sync watch --project demo --db "$HOME/.philotic/philotic.sqlite"
```

Replace the reference and database path with yours. For Access, inject the two dedicated Access variables the same way. Use a stable executable path in your supervisor. Do not run both a supervisor and a detached sender.

## Pause, resume or stop

| Command                                | What happens                                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `philotic sync pause --project demo`   | Keep queueing, but hold all sends, including withdrawals.                                           |
| `philotic sync resume --project demo`  | Let the active sender drain the backlog in auto mode. Manual mode still requires a flush.           |
| `philotic sync disable --project demo` | Revoke the sender and stop queueing new uploads. No further automatic sends, including withdrawals. |

While paused, `preview` has nothing dispatchable even if `status` shows queued records. Repeating `enable --confirm` to rotate credentials, switch modes or backfill keeps the route paused. A running automatic sender waits for `resume`. After resuming an automatic route, check `worker.running` and use `start` if needed.

Disabling drops unattempted uploads and sets aside uploads with uncertain receipts. It does not stop local capture or withdraw records already sent. To restart a disabled route, repeat `enable --confirm` for the same destination. Without `--backfill`, this skips the disabled interval and does not retry uncertain uploads.

## Withdraw a record

Use [forget](forget.md) with the **local transcript ID**. A remote copy has a different ID. With `PHILOTIC_URL` unset:

```sh
philotic forget LOCAL_TRANSCRIPT_ID --project demo
philotic sync status --project demo
```

Forgetting an unattempted record drops its upload. If the server may already have a copy, Philotic queues an ID-only withdrawal. An active automatic sender delivers it. In manual mode, review and flush it. To send only withdrawals with no more bodies, disable first, then run `philotic sync flush --project demo`. Check that `withdrawals` is zero before revoking credentials.

The server retains a marker so retries cannot restore a withdrawn record to ordinary retrieval. Withdrawal is not physical erasure. It cannot edit an existing context window, a backup or a copy imported separately. Retiring a memory does not withdraw independent transcript evidence.

## Check delivery and recover

`sync status --project demo` reports the route, `mode`, and `worker` health: `running`, `lastSuccessAt`, `lastError` and `nextRetryAt`. A running sender alone does not prove delivery. Check `pending`, `withdrawals`, `acknowledged`, `uncertain` and `oldestPendingAt`.

- **Network interruption:** the sender backs off and checks the queue again. In manual mode, retry on the same route. Stable event IDs prevent duplicate copies after lost receipts. Do not reimport a file to retry delivery.
- **Token rotation:** inject the new credential for the same principal and repeat the confirmed enable command with the original project, URL, principal and mode. This replaces the sender's credentials. Do not add `--backfill` just to rotate a token.
- **Account mismatch or rejected credentials:** the sender stops without discarding pending uploads. Check the destination and use the same principal when restarting. An expired sender lease can take up to 30 seconds to clear.
- **Rejected content or event conflict:** verify the destination database, account and local database. The sender waits for a changed queue or a pause and resume rather than continuously sending the rejected batch. Do not clear sync state to force an upload. See the [HTTP contract](http.md#transcript-sync).

## Separate idea: workflow metrics

There is no metrics export in transcript sync. A future, independently consented report might count repeated setup failures without sending commands or messages. The goal would be to improve a shared workflow, not rank developers. See [how teams use AI](https://www.cxo.dev/blog/how-your-team-is-using-ai) and [operating models](https://www.cxo.dev/blog/throw-out-your-old-playbook).
