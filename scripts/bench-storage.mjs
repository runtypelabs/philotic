import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { Corpus } from "../src/repository.ts";
import { migrate } from "../src/schema.ts";

// Run with pnpm exec tsx scripts/bench-storage.mjs. No local corpus or model.
const db = new DatabaseSync(":memory:");
migrate(db);
const indexes = db
  .prepare(
    "SELECT sql FROM sqlite_schema WHERE type='index' AND name IN ('docs_by_project_updated', 'docs_transcript_window')",
  )
  .all();
assert.equal(indexes.length, 2);
db.exec(
  "DROP INDEX docs_by_project_updated; DROP INDEX docs_transcript_window;",
);
const bytes = () =>
  db
    .prepare(
      "SELECT (page_count - freelist_count) * page_size AS size FROM pragma_page_count, pragma_freelist_count, pragma_page_size",
    )
    .get().size;
db.exec(`
  WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<30000)
  INSERT INTO docs (id, kind, body, project, sessionId, author, harness, createdAt, updatedAt)
  SELECT printf('row-%d', n), 'transcript',
    CASE WHEN n%4000=0 THEN 'rarekeyword' ELSE 'routine update' END,
    'demo', 'shared-id', printf('owner-%d',n%100),
    CASE WHEN n%200<100 THEN 'pi' ELSE 'codex' END,
    datetime(1700000000+n/10,'unixepoch'), datetime(1700000000+n/10,'unixepoch')
  FROM rows`);
const statements = new Map();
const plans = new Set();
const corpus = new Corpus(
  {
    async all(sql, ...values) {
      if (!statements.has(sql)) {
        statements.set(sql, db.prepare(sql));
        for (const row of db
          .prepare("EXPLAIN QUERY PLAN " + sql)
          .all(...values)) {
          if (/^(SEARCH d |SCAN docs_fts|USE TEMP)/.test(row.detail))
            plans.add(row.detail);
        }
      }
      return statements.get(sql).all(...values);
    },
  },
  "demo",
  "owner-0",
);

async function run() {
  const report = {};
  for (const [name, operation] of [
    ["recent", () => corpus.search({ limit: 12 })],
    ["window", () => corpus.window("row-15000", 4)],
    ["keyword", () => corpus.search({ query: "rarekeyword" })],
  ]) {
    statements.clear();
    plans.clear();
    const records = await operation();
    const timings = [];
    for (let i = 0; i < 9; i++) {
      const start = performance.now();
      await operation();
      timings.push(performance.now() - start);
    }
    const median = timings.sort((a, b) => a - b)[4];
    console.log(
      `${name}: ${records.length} results, median ${median.toFixed(3)} ms`,
    );
    for (const step of plans) console.log(" ", step);
    report[name] = records.map((row) => row.id);
  }
  return report;
}

try {
  console.log("Without indexes:", bytes(), "bytes");
  const before = await run();
  for (const { sql } of indexes) db.exec(sql);
  console.log("With indexes:", bytes(), "bytes");
  const after = await run();
  assert.deepEqual(after, before);
  assert.equal(after.recent.length, 12);
  assert.equal(after.window.length, 9);
  assert.equal(after.keyword.length, 7);
} finally {
  db.close();
}
