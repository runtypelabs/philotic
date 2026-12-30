import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { listMigrations, migrate } from "../src/schema.js";

const dir = new URL("../migrations/", import.meta.url);
const scripts = readdirSync(dir)
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => readFileSync(new URL(file, dir), "utf8"));

function schema(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    )
    .all();
}

test("new and upgraded local databases match the full ordered D1 migration set", (t) => {
  const target = new DatabaseSync(":memory:");
  t.after(() => target.close());
  for (const sql of scripts) target.exec(sql);
  const expected = schema(target);
  assert.deepEqual(
    listMigrations(),
    scripts.map((_, i) => String(i + 1).padStart(4, "0") + ".sql"),
  );
  for (let n = 0; n <= scripts.length; n++) {
    const db = new DatabaseSync(":memory:");
    try {
      for (const sql of scripts.slice(0, n)) db.exec(sql);
      db.exec(`PRAGMA user_version=${n}`);
      if (n > 0)
        db.exec(
          `INSERT INTO docs (id,project,kind,author,body,createdAt,updatedAt) VALUES ('old','fixture','memory','test','sentinel','2026-01-01','2026-01-01')`,
        );
      migrate(db);
      migrate(db);
      assert.equal(
        db.prepare("PRAGMA user_version").get()?.user_version,
        scripts.length,
      );
      assert.deepEqual(schema(db), expected, `upgrade from migration ${n}`);
      if (n > 0)
        assert.equal(
          db
            .prepare(
              "SELECT count(*) AS hits FROM docs_fts WHERE docs_fts MATCH 'sentinel'",
            )
            .get()?.hits,
          1,
        );
    } finally {
      db.close();
    }
  }
});

test("an older installation refuses to downgrade a newer database without locking it", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`PRAGMA user_version=${scripts.length + 1}`);
  assert.throws(() => migrate(db), /newer/);
  db.exec("BEGIN IMMEDIATE; COMMIT");
  assert.equal(
    db.prepare("PRAGMA user_version").get()?.user_version,
    scripts.length + 1,
  );
  assert.deepEqual(schema(db), []);
});

test("a failed migration rolls back all pending changes and version bookkeeping", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE rejections(id INTEGER)");
  const snapshot = schema(db);
  assert.throws(() => migrate(db), /rejections already exists/);
  assert.deepEqual(schema(db), snapshot);
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 0);
});
