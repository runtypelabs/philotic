import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/storage.js";
import type { Db, Statement } from "../src/types.js";

function put(
  id: string,
  kind: string = "memory",
  topic = "",
  author = "alice",
): Statement {
  return [
    "INSERT INTO docs(id, project, kind, title, body, author, topic, recipient, createdAt, updatedAt) VALUES (?, 'demo', ?, 'Delta', ?, ?, ?, 'inbox', '2026-12-20', '2026-12-20')",
    id,
    kind,
    "citation " + id,
    author,
    topic,
  ];
}
async function matches(db: Db, query: string) {
  const rows = await db.all<{ id: string }>(
    "SELECT d.id FROM docs_fts JOIN docs d ON docs_fts.rowid=d.seq WHERE docs_fts MATCH ? ORDER BY d.seq",
    query,
  );
  return rows.map((row) => row.id);
}

test("local WAL survives reopen; full text follows edits and deletion", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "philotic-"));
  const file = join(root, "nested", "test.db");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = openDb(file);
  try {
    if (process.platform !== "win32")
      assert.equal(statSync(file).mode & 0o077, 0);
    assert.equal((await db.all("PRAGMA journal_mode"))[0].journal_mode, "wal");
    await db.batch([put("alpha"), put("beta")]);
    assert.deepEqual(await matches(db, "delta AND citation"), [
      "alpha",
      "beta",
    ]);
    const [row] = await db.all(
      "UPDATE docs SET title='Edited', body='Revised' WHERE id = ? RETURNING id, origin, basis, visibility, evidence, revision",
      "alpha",
    );
    assert.deepEqual(
      { ...row },
      {
        id: "alpha",
        origin: "unknown",
        basis: "unverified",
        visibility: "private",
        evidence: "[]",
        revision: 1,
      },
    );
  } finally {
    db.close();
  }
  const reopened = openDb(file);
  try {
    assert.deepEqual(await matches(reopened, "delta OR citation"), ["beta"]);
    assert.deepEqual(await matches(reopened, "edited AND revised"), ["alpha"]);
    await reopened.all("DELETE FROM docs WHERE id = ?", "alpha");
    assert.deepEqual(await matches(reopened, "edited OR revised"), []);
    await reopened.all(
      "INSERT INTO docs_fts(docs_fts,rank) VALUES('integrity-check',1)",
    );
  } finally {
    reopened.close();
  }
});

test("batch failure rolls back documents, FTS and message notifications", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  await db.batch([]);
  await assert.rejects(
    db.batch([put("oops", "message"), put("oops", "reply")]),
    /UNIQUE/,
  );
  assert.deepEqual(await matches(db, "citation"), []);
  assert.deepEqual(await db.all("SELECT * FROM events"), []);
  await db.batch([
    put("first", "message"),
    put("other", "post"),
    put("answer", "reply"),
  ]);
  await db.all("UPDATE docs SET state = 'read' WHERE id = 'first'");
  const events = await db.all("SELECT * FROM events ORDER BY seq");
  assert.deepEqual(
    events.map((row) => [row.project, row.recipient, row.docId]),
    [
      ["demo", "inbox", "first"],
      ["demo", "inbox", "answer"],
    ],
  );
});

test("one active topic per author, project and kind; retired facts remain in archive", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  await db.batch([
    put("first", "memory", "contract"),
    put("second", "handoff", "contract"),
    put("third", "memory", "contract", "bob"),
  ]);
  await assert.rejects(db.batch([put("new", "memory", "contract")]), /UNIQUE/);
  await db.batch([
    ["UPDATE docs SET state = 'archived' WHERE id = 'first'"],
    put("new", "memory", "contract"),
  ]);
  assert.deepEqual(await matches(db, "citation"), [
    "first",
    "second",
    "third",
    "new",
  ]);
});
