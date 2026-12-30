# Local Engram snapshot benchmark

This is an isolated load and retrieval test, not a migration. It does not import anything into a running Philotic installation. For the cutover checklist, see [Moving from Engram](engram-migration.md).

## Repeat it on a private copy

Start with a consistent SQLite backup as described in the migration guide. Never use a live database, symlink to it or copy a live WAL database with `cp`. The benchmark assumes an offline snapshot and rejects a writable file or a nonempty journal. Keep the copy and temporary files on a private encrypted volume, outside any checkout or sync folder.

With dependencies already installed, use a POSIX shell and Node 24 from the checkout:

```sh
umask 077
PILOT="$(mktemp -d "$HOME/engram-benchmark.XXXXXXXX")"
mkdir "$PILOT/sources"
# BACKUP points to the private, standalone backup from the migration guide.
install -m 400 "$BACKUP/engram.db" "$PILOT/sources/engram.db"
TMPDIR="$PILOT" TSX_DISABLE_CACHE=1 node --import tsx scripts/bench-engram.mjs "$PILOT"
```

The script creates a fresh scratch database inside the pilot directory. It opens the backup read-only and immutable. It calls local TypeScript modules with no model providers or server connection, and prints aggregate metrics only. A normal exit or caught failure removes the scratch database. Afterward, remove the private pilot directory including its copy of the backup. An interrupted process can leave plaintext scratch files there.

## What the test measures

- The projection streams eligible observations in source order into the local storage adapter in 100-row transactions. IDs, project keys and session keys are pseudonymized. Stored titles and content are **not redacted**. All records are private, origin unknown, basis unverified. Historical summaries and passive rows occupy the transcript lane. Other rows occupy the memory lane for measurement only. This is not approval to promote them to verified facts.
- The load excludes deleted, superseded and expired records. It does not reconstruct topic conflicts, source histories, relations, prompts or session identities. Throughput includes source reads, projection, writes and FTS trigger maintenance, not networking, UI or a production import path.
- Each lane supplies up to 50 evenly spaced known targets. The query is up to four words from the middle of the body, including intervening punctuation. A wordless body falls back to the title. Empty and overlong probes are omitted. The local API searches the same project and lane, alternating mode order. A hit requires the exact original ID, not just matching text. This checks known-phrase lookup, **not** semantic recall or human relevance. Common phrases can identify many rows.
- The script verifies the same probe cannot expose private evidence to another principal or project, including via archive reads. It corrects one observed fact, rejects a stale second correction, retires a dependent note and forgets another observed fact. Replaying every eligible source row must neither add rows nor resurrect retired facts. Explicit audit reads must still work.
- Query times measure a sequential in-process workload after loading, without clearing caches. Percentiles use nearest ranks. Peak RSS covers the whole Node process. Database size is measured after checkpointing the WAL and before the correction tests.
