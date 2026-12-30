# Moving from Engram without losing the archive

**Philotic offers a local inventory, not a bulk writer.** The steps below use Engram 3.7.0 direct JSON format `0.2.0`. Keep Engram authoritative during the trial. Do not pass this JSON to the transcript importer. An Engram observation, a session summary and a transcript turn have different meanings.

Rehearse with an isolated [Engram snapshot](engram-benchmark.md) or [transcript catalog](transcript-benchmark.md). Keep the originals read-only. Check for missing partitions and unprojected history before considering a cutover.

## 1. Make a consistent, private backup

First inventory all writers: MCP processes, native plugins, hooks, the local daemon, cloud sync and other machines. Check which store is authoritative for each project. If a remote replica has unmerged changes, reconcile those separately before cutover. Save the installed version, plugin configuration and restore instructions privately.

Use a private encrypted volume outside any repository, watched folder or cloud-synced directory. Use a fresh destination for every run. The [Engram export command](https://github.com/Gentleman-Programming/engram/blob/v3.7.0/cmd/engram/main.go#L2164-L2218) writes a plaintext file. A restrictive umask matters.

The following POSIX example backs up the **whole local database**, including other projects, but exports only the selected pilot project. Do not use the full backup as a team dataset. It uses Python's SQLite backup API rather than copying a live database and missing recent WAL writes.

```sh
set -eu
umask 077
PROJECT='replace-with-your-project'
BACKUP="$(mktemp -d "$HOME/engram-private.XXXXXXXX")"
SOURCE="${ENGRAM_DATA_DIR:-$HOME/.engram}/engram.db"
python3 - "$SOURCE" "$BACKUP" <<'PY'
import sqlite3, sys
from pathlib import Path
source, destination = map(Path, sys.argv[1:])
with sqlite3.connect(source.resolve(strict=True).as_uri() + "?mode=ro", uri=True) as src, \
     sqlite3.connect(destination / "engram.db") as dst:
    src.backup(dst)
    if dst.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise SystemExit("Backup failed SQLite checks; stop here")
    print("Historical versions:", dst.execute("SELECT count(*) FROM observation_versions").fetchone()[0])
PY

mkdir "$BACKUP/work"
cp "$BACKUP/engram.db" "$BACKUP/work/engram.db"
env -i PATH="$PATH" HOME="$BACKUP" ENGRAM_DATA_DIR="$BACKUP/work" \
  engram export "$BACKUP/pilot.json" --project "$PROJECT"
philotic audit-engram "$BACKUP/pilot.json"
```

Use a disconnected environment if network silence is required: the Engram binary may check for updates. The audit runs locally without models, calls to a Philotic server or database writes. It parses the file in memory. Use project-specific exports for large stores. Retain a second protected backup, record checksums and verify restoration in a disposable, isolated directory before changing any client.

## 2. Review the inventory

`audit-engram` prints counts, not content, names or IDs. Flags overlap. A row can be both deleted and superseded. Topic collisions count extra active records per project, scope, organization and topic. They are not permission to merge. Resolve missing projects, conflicting project assignments, missing sessions, ambiguous identities, dangling links and duplicate sync IDs privately. A project export may omit cross-project links, so check the snapshot too. A clean inventory does not establish authorship or prove the export is complete.

The [export schema](https://github.com/Gentleman-Programming/engram/blob/v3.7.0/internal/store/store.go#L766-L795) carries no separate version-history collection. The [project selection logic](https://github.com/Gentleman-Programming/engram/blob/v3.7.0/internal/store/store.go#L6959-L7100) can include a session because one observation belongs to the project. Do not infer that the entire session is suitable to share.

## 3. Map the data in a staging copy

The following is a **migration design**, not an instruction to write directly into the live database. For a pilot today, re-record only reviewed, current conclusions in a private project. Keep legacy IDs in a private crosswalk and do not claim that an imported conclusion was human-approved. Leave the rest in Engram until a bulk adapter implements the checks below.

| Source                                     | Proposed treatment                                                                                                                                                                                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sessions                                   | Store as historical references. Keep legacy IDs, timestamps, project and ownership metadata. Do not register a live recipient. Never treat a directory or session ID as user identity.                                                                         |
| Intentional observations                   | Preserve original title, body, time, scope, topic, org, type, tool, pins and review metadata. Stage at private visibility, with unknown origin unless corroborated. Review before activation.                                                                  |
| Personal, global and unassigned records    | Quarantine privately. A shared project name or org does not grant access. Require explicit permission before creating a separate team-visible version.                                                                                                         |
| Session summaries and passive observations | Retain as historical evidence, not default facts. Never choose a single handoff by legacy ID alone. One legacy ID can represent unrelated writes.                                                                                                              |
| Captured prompts                           | Exclude by default. Even a user-role prompt may be a delegated task or copied tool result. If opted in, retain the role and source inbox separately from the importing principal. Never infer human endorsement.                                               |
| Relations                                  | Preserve endpoints by sync ID, judgment, who or what marked it, confidence, evidence and supersession. Keep unresolved or unauthorized links out of normal recall.                                                                                             |
| Version history                            | Read `observation_versions` from the snapshot, joined to `observations.id`. Preserve available versions, not just `revision_count`. Keep history outside current facts. Missing historical text cannot be reconstructed from a count.                          |
| Deletions and corrections                  | Apply prompt tombstones, observation deletions, supersession and the snapshot's retained deletion ledger before activation. Keep newer Philotic forget decisions authoritative on replays. Never restore a forgotten fact because an older prompt mentions it. |

Use a stable source-store identifier across repeated snapshots. Key the crosswalk by original record type and sync ID within that source. Preserve the original integer ID as an alias. Match replicas only after verifying their common lineage. If no sync ID exists, quarantine until the source-local ID is unambiguous. Index one reviewed current value per topic; never collapse observations solely by title, text or topic. Keep a ledger of imported, quarantined, skipped and tombstoned records. Replaying an identical snapshot must create zero additional records.

## 4. Compare recall and cut over one project

1. Reconcile every source row against the ledger. Check histories, relation endpoints, timestamps and revisions separately. Do not compare just total search results.
2. Compare both systems on known decisions, exact version strings, prior errors, opposing evidence and recent handoffs. Test the same questions from another user. Private data and stale conclusions must not appear in current context, including optional semantic search and operator answers.
3. Forget one synthetic fact, then replay its old export. Check that default context stays clean. A current session may still contain a previous response; start a fresh conversation when checking future retrieval.
4. Pause all Engram writers and replication for the cutover. Take a second snapshot, reconcile new records **and removals**, and replay the final changes. Do not switch while any discrepancy remains unexplained.
5. Disable the old project's capture hooks, native plugins and MCP writes together. Enable one Philotic writer path per harness. Keep a private log of post-cutover changes and the frozen Engram backup. Do not start shipping private history to a remote deployment as a side effect.

**Rollback:** Stop Philotic writes and preserve its new records and removals. Reconcile the change log, especially forget requests, into an isolated copy of the old store. Verify with the original Engram version before restoring old configuration or resuming sync. Never overwrite the only good copy or reconnect a stale replica that could reintroduce revoked facts.
