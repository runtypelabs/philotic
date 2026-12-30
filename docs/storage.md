# Keep local SQLite and D1 schemas in sync

Both backends use the SQL files in `migrations/`. Append a new file in
consecutive, zero-padded order (`0001.sql`, `0002.sql`, …). Do not rename,
edit or delete applied files. Keep each migration compatible with both
engines. Do not include transaction control statements in these files.

- Local SQLite uses `PRAGMA user_version` to count applied files. Opening the
  database runs the pending suffix inside one transaction. Failure rolls
  back the suffix. Missing files in the sequence or an older client opening
  a newer database fail before serving requests. The counter cannot detect
  an edit to a previously deployed file.
- [Alchemy](alchemy.md) manages the same directory for D1 using its own
  migration history. Do not point a second migration runner at the same
  cloud database. Back up the data before upgrades.

## Check the schema

From the repository root after installing dependencies:

```sh
node --import tsx --test test/schema.test.ts test/storage.test.ts
pnpm exec tsx scripts/check-d1-schema.mjs
```

The tests exercise fresh SQLite initialization, upgrades from every prior
version, reopens, preservation of indexed records and rollback on error.
The second command runs Wrangler **locally** against an empty, isolated D1
database. It compares table, view, index and trigger definitions with the
SQLite schema, ignoring engine bookkeeping. This checks the SQL itself,
not cloud permissions or production migration history.

## Measure retrieval without a real transcript archive

```sh
pnpm exec tsx scripts/bench-storage.mjs
```

The benchmark uses only an in-memory SQLite database. It runs actual
`Corpus` queries with and without two indexes, checks that result IDs and
order are unchanged, and prints `EXPLAIN QUERY PLAN` details. It creates
30,000 short synthetic transcript rows under one project. To stress session
isolation, 100 owners and two harnesses reuse a session ID. This is a
collision-heavy workload, not an estimate of a typical archive.

One local run on Node 24.22.3, SQLite 3.54.1, produced these median times
over nine warm reads:

| Operation                         |  Without |     With | Plan change                                                              |
| --------------------------------- | -------: | -------: | ------------------------------------------------------------------------ |
| Latest 12 visible records         | 7.145 ms | 0.621 ms | `docs_by_project_updated` removes the temporary sort.                    |
| Four neighboring records per side | 0.592 ms | 0.249 ms | `docs_transcript_window` narrows both range scans by author and harness. |
| FTS keyword with seven matches    | 0.162 ms | 0.192 ms | None. FTS5 still supplies ranked hits.                                   |

In this fixture the indexed database used 11,800,576 bytes of allocated
pages, excluding free pages, versus 9,564,160 without the two indexes.
Account for index space and write overhead when sizing a deployment.
Times vary by load and runtime. The benchmark does not measure D1 latency,
network calls or inference.
