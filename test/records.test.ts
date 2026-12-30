import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createApi } from "../src/api.js";
import { memoryBus } from "../src/bus.js";
import { Corpus } from "../src/repository.js";
import { openDb } from "../src/storage.js";
import type { Args, Db, Doc } from "../src/types.js";

function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const batches: number[][] = [];
  const observed: Db = {
    all: db.all,
    batch(statements) {
      batches.push(statements.map((s) => s.length - 1));
      return db.batch(statements);
    },
  };
  const client = (author = "alice") =>
    createApi({ db: observed, author, models: {}, bus: memoryBus() });
  const api = client();
  const batch = async (records: Args[]) =>
    (await api.call("recordBatch", { records })) as { ids: string[] };
  return { db, client, api, batch, batches };
}

function block(i: number, role = "assistant") {
  return {
    harness: "codex",
    sessionId: "replay",
    sourceId: String(i),
    role,
    body: "event " + i,
    createdAt: "2026-01-02T04:04:05+01:00",
  };
}

test("64 blocks use one bounded transaction and preserve ingestion order on replay", async (t) => {
  const { db, api, batch, batches } = fixture(t);
  const records = Array.from({ length: 64 }, (_, i) => block(i));
  const { ids } = await batch(records);
  assert.equal(batches.length, 1);
  assert.ok(batches[0].every((params) => params <= 100));
  assert.equal(new Set(ids).size, 64);
  const rows = () => db.all<Doc>("SELECT * FROM docs ORDER BY seq");
  const first = await rows();
  assert.deepEqual(
    first.map((d) => d.id),
    ids,
  );
  assert.deepEqual(
    first.map((d) => d.body),
    records.map((r) => r.body),
  );
  assert.ok(first.every((d) => d.createdAt === "2026-01-02T03:04:05.000Z"));
  assert.deepEqual(await batch(records.slice().reverse()), {
    ids: ids.slice().reverse(),
  });
  assert.deepEqual(await rows(), first);
  await api.call("forget", { id: ids[0] });
  assert.deepEqual(await batch([block(0), block(0)]), {
    ids: [ids[0], ids[0]],
  });
  assert.deepEqual(await api.call("record", block(0)), {
    id: ids[0],
    state: "archived",
  });
  await assert.rejects(api.call("read", { id: ids[0] }));
  assert.equal((await rows()).length, 64);
});

test("reusing a source for different content rejects the entire batch, including FTS", async (t) => {
  const { db, api, batch } = fixture(t);
  const existing = block(20);
  await api.call("record", existing);
  const prefix = Array.from({ length: 19 }, (_, i) => block(i));
  for (const change of [{ body: "changed" }, { role: "tool_result" }]) {
    await assert.rejects(
      batch([...prefix, { ...existing, ...change }]),
      /sourceId/,
    );
    await assert.rejects(
      batch([...prefix, { ...prefix[0], ...change }]),
      /sourceId/,
    );
    await assert.rejects(
      api.call("record", { ...existing, ...change }),
      /sourceId/,
    );
    const rows = await db.all("SELECT body FROM docs");
    assert.deepEqual(
      rows.map((d) => d.body),
      [existing.body],
    );
    assert.deepEqual(
      await db.all("SELECT rowid FROM docs_fts WHERE docs_fts MATCH '0'"),
      [],
    );
  }
});

test("concurrent conflicting batches commit only the winning prefix", async (t) => {
  const { db, batch } = fixture(t);
  const results = await Promise.allSettled([
    batch([block(1), block(3)]),
    batch([block(2), block(3, "tool_call")]),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rows = await db.all("SELECT sourceId FROM docs ORDER BY seq");
  assert.deepEqual(
    rows.map((d) => d.sourceId),
    [results[0].status === "fulfilled" ? "1" : "2", "3"],
  );
});

test("strict per-block schema and UTF-8 byte limits reject oversized input before writing", async (t) => {
  const { batch, batches } = fixture(t);
  await assert.rejects(batch([]));
  await assert.rejects(batch(Array.from({ length: 65 }, (_, i) => block(i))));
  for (const override of [
    { project: "elsewhere" },
    { origin: "human" },
    { visibility: "shared" },
    { basis: "direct_human" },
    { body: "" },
  ])
    await assert.rejects(batch([block(1), { ...block(2), ...override }]));
  const records = Array.from({ length: 6 }, (_, i) => ({
    ...block(i),
    body: "é".repeat(25000),
  }));
  const remaining = 300 * 1024 - Buffer.byteLength(JSON.stringify(records));
  records[0].body += "x".repeat(remaining) + "y";
  await assert.rejects(batch(records), /300 KiB/);
  assert.equal(batches.length, 0);
  records[0].body = records[0].body.slice(0, -1);
  assert.equal((await batch(records)).ids.length, 6);
});

test("batch imports stay private and unverified even via a human principal", async (t) => {
  const { api, client, db } = fixture(t);
  const records = [
    "assistant",
    "tool_call",
    "tool_result",
    "tool",
    "user",
    "system",
  ].map((role, i) => block(i, role));
  await client("human:alice").call("recordBatch", { records });
  const rows = await db.all<Doc>("SELECT * FROM docs ORDER BY seq");
  assert.deepEqual(
    rows.map((d) => d.origin),
    ["agent", "agent", "tool", "tool", "unknown", "unknown"],
  );
  assert.ok(
    rows.every(
      (d) =>
        d.basis === "unverified" &&
        d.visibility === "private" &&
        d.author === "alice",
    ),
  );
  const id = rows[0].id;
  const other = client("bob");
  await assert.rejects(other.call("read", { id, archived: true }));
  await assert.rejects(
    api.call("read", { id, project: "other", archived: true }),
  );
  const changed = { ...records[0], body: "independent" };
  await other.call("recordBatch", { records: [changed] });
  await api.call("recordBatch", { project: "other", records: [changed] });
  await api.call("recordBatch", {
    records: [
      { ...changed, sessionId: "other" },
      { ...changed, harness: "other" },
    ],
  });
  assert.equal(
    (await db.all("SELECT id FROM docs")).length,
    records.length + 4,
  );
});

test("optional undefined fields allow SQLite defaults instead of binding undefined", async (t) => {
  const { db } = fixture(t);
  const store = new Corpus(db, "demo", "alice");
  const doc = await store.insert(
    {
      kind: "memory",
      origin: "agent",
      body: "notes",
      topic: undefined,
      visibility: undefined,
    },
    "2026-01-02T03:04:05.000Z",
  );
  assert.equal(doc.topic, "");
  assert.equal(doc.visibility, "private");
});

test("upgrading existing transcripts corrects tool calls without attesting users or restoring tombstones", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const apply = (version: string) =>
    db.exec(
      readFileSync(
        new URL(`../migrations/${version}.sql`, import.meta.url),
        "utf8",
      ),
    );
  apply("0001");
  apply("0002");
  db.exec(`INSERT INTO docs (id, kind, project, author, role, state, createdAt, updatedAt) VALUES
    ('a','transcript','demo','alice','tool_call','archived','past','past'),
    ('b','transcript','demo','alice','user','active','past','past')`);
  apply("0003");
  const rows = db
    .prepare("SELECT origin,basis,state FROM docs ORDER BY seq")
    .all();
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      { origin: "agent", basis: "unverified", state: "archived" },
      { origin: "unknown", basis: "unverified", state: "active" },
    ],
  );
});
