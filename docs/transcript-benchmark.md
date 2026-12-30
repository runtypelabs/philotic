# Benchmark transcript import and retrieval

Use this optional local benchmark to measure ingestion, replay, retrieval and isolation against a compatible catalog. It does not import into your active workspace. For a synthetic fixture instead, see [storage](storage.md).

## Reproduce on a frozen copy

Use a private local directory on encrypted storage outside any checkout or sync folder. Set both the directory and its `sources` subdirectory to mode 0700. Use a consistent, offline SQLite backup of each file from the same point in time. Do not point at live databases or copy a live database without its WAL. Place only the catalog and available segments in `sources`, mode 0400:

- `catalog.db`: `sessions(id, agent, n, min_doc)` and `segments`.
- `seg-NNNN.db`: `docs(id, session_id, ts, role)` and `bodies(id, z)`. Integer timestamps are Unix seconds. Roles 0, 1, 3 and 4 map to user, assistant, tool call and tool result. Bodies use zlib or a leading zero byte followed by UTF-8.

With dependencies already installed, run from the checkout. Set `PILOT` to the absolute, physical path of the directory containing `sources`. The last two parameters cap record and probe counts. The command below measures all eligible rows in this snapshot.

```sh
umask 077
TMPDIR="$PILOT" TSX_DISABLE_CACHE=1 NODE_DISABLE_COMPILE_CACHE=1 \
  node --import tsx scripts/bench-transcripts.mjs "$PILOT" 5000000 30
```

The script opens snapshots read-only and immutable, rejecting nonempty journals and writable inputs. It uses a fresh SQLite database under the pilot directory. **Scratch bodies are not redacted** and may include tool outputs or credentials. The script removes scratch files after success or a caught error. After interruption check for leftover files. Remove the pilot directory and source copies when no longer needed.
