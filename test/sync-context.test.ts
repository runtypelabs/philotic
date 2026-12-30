import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { hybrid } from "../src/hybrid.js";
import { writeRecords } from "../src/records.js";
import { Corpus } from "../src/repository.js";
import { openDb } from "../src/storage.js";
import { receiveSync, syncIdentity } from "../src/sync-receiver.js";

const project = "demo";
const author = "alice";
const deviceA = "a".repeat(32);
const deviceB = "b".repeat(32);

async function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const store = new Corpus(db, project, author);
  const identity = await syncIdentity(db, author);
  const sync = (deviceId: string, turn: 1 | 2) =>
    receiveSync(db, author, {
      ...identity,
      deviceId,
      project,
      batchId: crypto.randomUUID(),
      events: [
        {
          op: "put",
          id: String(turn).repeat(64),
          ...block(deviceId[0], turn),
        },
      ],
    });
  function block(name: string, turn: 1 | 2) {
    return {
      sessionId: "history",
      harness: "pi",
      sourceId: "piece-" + turn,
      role: turn === 1 ? ("user" as const) : ("assistant" as const),
      body: name + (turn === 1 ? " question" : " answer"),
      createdAt: "2026-12-01T00:00:00.000Z",
    };
  }
  for (const turn of [1, 2] as const) {
    await sync(deviceA, turn);
    await sync(deviceB, turn);
    await writeRecords(store, block("native", turn), new Date().toISOString());
  }
  return store;
}

test("window isolates native and replicated transcripts sharing a session ID", async (t) => {
  const store = await fixture(t);
  const docs = await store.search({
    kind: "transcript",
    sessionId: "history",
    query: "answer",
  });
  assert.equal(docs.length, 3);
  for (const doc of docs) {
    const name = doc.body.split(" ")[0];
    const rows = await store.window(doc.id, 5);
    assert.deepEqual(
      rows.map((r) => r.body),
      [name + " question", name + " answer"],
    );
    const source = name === "a" ? deviceA : name === "b" ? deviceB : undefined;
    assert.equal(doc.syncDeviceId, source);
    assert.equal((await store.read(doc.id)).syncDeviceId, source);
    assert.ok(rows.every((row) => row.syncDeviceId === source));
    assert.deepEqual(await store.window(rows[0].id, 1), rows);
  }
  await assert.rejects(
    new Corpus(store.db, project, "bob").window(docs[0].id, 5),
  );
});

test("a decision model sees only the preceding turn from the same device or native session", async (t) => {
  const store = await fixture(t);
  const hits = await hybrid(
    "decision",
    "answer",
    await store.semanticWindow({ kind: "transcript" }),
    {
      generate: async (prompt) => {
        const targets = prompt
          .split("\n")
          .filter((line) => line.startsWith('{"index":'))
          .map((line) => JSON.parse(line));
        const answers = targets.filter(
          (item) => item.target.role === "assistant",
        );
        assert.equal(answers.length, 3);
        for (const item of answers)
          assert.equal(
            item.prior?.text,
            item.target.text.replace("answer", "question"),
          );
        return JSON.stringify({
          matches: answers.map(({ index }) => ({ index, quote: "answer" })),
        });
      },
    },
    3,
  );
  assert.equal(hits.length, 3);
});
