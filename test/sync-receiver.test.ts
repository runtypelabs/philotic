import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Corpus, InputError } from "../src/repository.js";
import { openDb } from "../src/storage.js";
import {
  receiveSync,
  SyncConflict,
  syncIdentity,
} from "../src/sync-receiver.js";
import type { SyncBatch, SyncEvent } from "../src/sync-protocol.js";
import type { Db, Doc } from "../src/types.js";

const project = "demo";
const author = "local";
const deviceId = "a".repeat(32);

type Put = Extract<SyncEvent, { op: "put" }>;

function put(n: number, role: Put["role"] = "user") {
  return {
    op: "put" as const,
    id: n.toString(16).padStart(64, "0"),
    harness: "pi",
    sessionId: "history",
    sourceId: "block-" + n,
    role,
    body: "private transcript " + n,
    createdAt: "2026-12-01T01:02:03.004Z",
  };
}
const withdraw = (n: number) => ({ op: "withdraw" as const, id: put(n).id });

async function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const identity = await syncIdentity(db, author);
  const batch = (events: SyncEvent[]): SyncBatch => ({
    ...identity,
    project,
    deviceId,
    batchId: crypto.randomUUID(),
    events,
  });
  const send = (...events: SyncEvent[]) =>
    receiveSync(db, author, batch(events));
  const docs = () => db.all<Doc>("SELECT * FROM docs ORDER BY seq");
  return { db, batch, send, docs, identity };
}

test("sync pins one server identity across principals and database reopen", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "philotic-receiver-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "synthetic.db");
  const first = openDb(file);
  const local = await syncIdentity(first, author);
  first.close();
  const reopened = openDb(file);
  t.after(() => reopened.close());
  assert.deepEqual(await syncIdentity(reopened, author), local);
  assert.deepEqual(await syncIdentity(reopened, "alice"), {
    ...local,
    principal: "alice",
  });
  assert.notEqual((await fixture(t)).identity.serverId, local.serverId);
  for (const invalid of ["", " alice", "alice ", "human:alice", "alice\n"]) {
    await assert.rejects(syncIdentity(reopened, invalid), InputError);
  }
});

test("mismatched pins, malformed envelopes and untrusted claims never write", async (t) => {
  const { db, batch } = await fixture(t);
  const request = batch([put(1)]);
  await assert.rejects(receiveSync(db, "alice", request), SyncConflict);
  await assert.rejects(
    receiveSync(db, author, { ...request, serverId: "0".repeat(32) }),
    SyncConflict,
  );
  for (const change of [
    { project: " " },
    { deviceId: "laptop" },
    { events: [put(1), withdraw(1)] },
    { events: [{ ...put(1), origin: "human" }] },
    { events: [{ ...put(1), role: "human" }] },
    { events: [{ ...withdraw(1), quote: "secret" }] },
    { events: [{ ...put(1), project: "other" }] },
    { events: Array.from({ length: 33 }, (_, n) => put(n)) },
    {
      events: Array.from({ length: 8 }, (_, n) => ({
        ...put(n),
        body: "é".repeat(30000),
      })),
    },
  ]) {
    await assert.rejects(
      receiveSync(db, author, { ...request, ...change } as SyncBatch),
      InputError,
    );
  }
  assert.deepEqual(await db.all("SELECT * FROM sync_received"), []);
});

test("a lost receipt can replay ordered puts without changing metadata, provenance or the local outbox", async (t) => {
  const { db, batch, docs, identity } = await fixture(t);
  await db.batch([
    [
      "INSERT INTO sync_routes(project,version,url,serverId,principal,state) VALUES (?,1,'https://example.org',?,'bob','enabled')",
      project,
      "f".repeat(32),
    ],
  ]);
  const roles: Put["role"][] = [
    "user",
    "assistant",
    "tool_call",
    "tool_result",
    "tool",
  ];
  const events = roles.map((role, n) => put(n, role));
  const request = batch(events);
  const receipt = await receiveSync(db, author, request);
  assert.deepEqual(receipt, {
    ...identity,
    project,
    deviceId,
    batchId: request.batchId,
    accepted: events.length,
  });
  const initial = await docs();
  assert.deepEqual(await receiveSync(db, author, request), receipt);
  await receiveSync(db, author, batch(events.slice().reverse()));
  assert.deepEqual(await docs(), initial);
  assert.deepEqual(
    initial.map((d) => d.origin),
    ["unknown", "agent", "agent", "tool", "tool"],
  );
  for (const [i, doc] of initial.entries()) {
    const { op, id, ...fields } = events[i];
    assert.notEqual(doc.id, id);
    assert.equal(doc.kind, "transcript");
    assert.equal(doc.visibility, "private");
    assert.equal(doc.basis, "unverified");
    for (const [key, value] of Object.entries(fields))
      assert.equal(doc[key as keyof Doc], value);
  }
  assert.deepEqual(await db.all("SELECT * FROM sync_outbox"), []);
  assert.deepEqual(await db.all("SELECT * FROM sync_exportable"), []);
});

test("a changed body or metadata rejects the whole transaction, including sibling tombstones", async (t) => {
  const { db, send, docs } = await fixture(t);
  await send(put(1), put(2));
  const before = await docs();
  for (const change of [
    { body: "different" },
    { role: "assistant" as const },
    { harness: "codex" },
    { sourceId: "new" },
    { sessionId: "elsewhere" },
    { createdAt: "2026-12-02T01:02:03Z" },
  ]) {
    await assert.rejects(
      send(withdraw(1), put(3), { ...put(2), ...change }),
      SyncConflict,
    );
  }
  assert.deepEqual(await docs(), before);
  assert.deepEqual(await db.all("SELECT * FROM feedback"), []);
  assert.equal(
    (await db.all("SELECT * FROM sync_received WHERE withdrawn=0")).length,
    2,
  );
});

test("withdrawals win before and after puts without broadcasting rejection text", async (t) => {
  const { db, send, docs } = await fixture(t);
  const corpus = new Corpus(db, project, author);
  await send(put(1));
  const [saved] = await docs();
  const dependent = await corpus.insert(
    { kind: "memory", origin: "agent", body: "derived", evidence: [saved.id] },
    saved.createdAt,
  );
  await send(withdraw(1), withdraw(2));
  await send(withdraw(1), withdraw(2));
  await send(put(1), put(2));
  await assert.rejects(corpus.read(saved.id));
  await assert.rejects(corpus.read(dependent.id));
  assert.equal((await corpus.read(saved.id, true)).state, "archived");
  assert.equal((await docs()).length, 2);
  const feedback = await db.all("SELECT * FROM feedback");
  assert.equal(feedback.length, 2);
  assert.ok(
    feedback.every(
      (row) =>
        row.reason === "" &&
        row.basis === "unverified" &&
        row.origin === "unknown",
    ),
  );
  assert.deepEqual(await db.all("SELECT * FROM rejections"), []);
  assert.doesNotMatch(
    JSON.stringify(await db.all("SELECT * FROM sync_received")),
    /private transcript/,
  );
  await db.all("DELETE FROM docs WHERE id=?", saved.id);
  await send(put(1));
  await assert.rejects(corpus.read(saved.id, true));
});

test("source IDs, documents and withdrawals are scoped to project, device and owner", async (t) => {
  const { db, batch, send, docs } = await fixture(t);
  const original = batch([put(1)]);
  const alternate = batch([{ ...put(1), body: "independent copy" }]);
  await receiveSync(db, author, original);
  await receiveSync(db, author, { ...alternate, project: "other" });
  await receiveSync(db, author, { ...alternate, deviceId: "c".repeat(32) });
  await receiveSync(db, "alice", { ...alternate, principal: "alice" });
  await send(withdraw(1));
  const rows = await docs();
  assert.equal(new Set(rows.map((row) => row.id)).size, 4);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["archived", "active", "active", "active"],
  );
  await assert.rejects(new Corpus(db, project, "alice").read(rows[0].id, true));
});

test("max batches use one transaction within D1 bind limits; a late failure rolls back every write", async (t) => {
  const { db, batch, docs } = await fixture(t);
  let transactions = 0;
  const checked: Db = {
    all: db.all,
    batch(statements) {
      transactions++;
      assert.ok(
        statements.every(
          ([sql, ...args]) => args.length <= 100 && sql.length < 100000,
        ),
      );
      return db.batch(statements);
    },
  };
  const events = Array.from({ length: 32 }, (_, i) => put(i));
  await db.batch([
    [
      `CREATE TRIGGER fail_late BEFORE INSERT ON docs WHEN new.sourceId='block-31'
     BEGIN SELECT RAISE(ABORT, 'simulated storage fault'); END`,
    ],
  ]);
  await assert.rejects(
    receiveSync(checked, author, batch(events)),
    /simulated storage fault/,
  );
  assert.deepEqual(await docs(), []);
  assert.deepEqual(await db.all("SELECT * FROM sync_received"), []);
  await db.batch([["DROP TRIGGER fail_late"]]);
  await receiveSync(checked, author, batch(events));
  await receiveSync(checked, author, batch(events.map((_, i) => withdraw(i))));
  assert.equal(transactions, 3);
  assert.equal(
    (await docs()).filter((row) => row.state === "archived").length,
    32,
  );
});
