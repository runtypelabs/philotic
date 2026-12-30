import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createApi } from "../src/api.js";
import { memoryBus } from "../src/bus.js";
import { openDb } from "../src/storage.js";
import { SyncQueue } from "../src/sync-queue.js";
import { receiveSync, syncIdentity } from "../src/sync-receiver.js";

const url = "https://sync.example";
const identity = {
  version: 1,
  serverId: "a".repeat(32),
  principal: "owner",
} as const;
const event = (sourceId: string, role = "user") => ({
  sourceId,
  role,
  harness: "pi",
  sessionId: "local-session",
  body: "fixture " + sourceId,
});
function setup(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const project = "test";
  const queue = new SyncQueue(db, project);
  const api = (author: string) =>
    createApi({ db, bus: memoryBus(), models: {}, author });
  const { call } = api("local");
  const record = async (sourceId: string, role = "user") =>
    (
      (await call("record", { project, ...event(sourceId, role) })) as {
        id: string;
      }
    ).id;
  const route = async () => {
    const value = await queue.route();
    assert.ok(value);
    return value;
  };
  const pending = async () => queue.pending(await route(), 32);
  const enable = (backfill = false) => queue.enable(url, identity, backfill);
  return { db, project, queue, record, route, pending, enable, call, api };
}

test("future-only, explicit backfill, no private reasoning, memory, cross-author or project leak", async (t) => {
  const { db, project, queue, record, pending, enable, call, api, route } =
    setup(t);
  assert.equal((await queue.status()).state, "unconfigured");
  const old = await record("old");
  await record("old-reasoning", "reasoning");
  await enable();
  await record("old");
  await record("private-reasoning", "reasoning");
  await record("system", "system");
  await call("remember", { project, title: "x", body: "y" });
  await api("other").call("record", { project, ...event("theirs") });
  await call("record", { project: "elsewhere", ...event("theirs") });
  assert.deepEqual(await pending(), []);
  const now = await record("new");
  assert.deepEqual(
    (await pending()).map((e) => e.id),
    [now],
  );
  await enable(true);
  await enable(true);
  assert.deepEqual(
    (await pending()).map((e) => e.id),
    [old, now],
  );
  assert.match((await route()).deviceId, /^[a-f0-9]{32}$/);
  assert.ok((await queue.status()).oldestPendingAt);
  assert.ok(
    !JSON.stringify(await db.all("SELECT * FROM sync_outbox")).includes(
      "fixture",
    ),
  );
});

test("pause retains backlog, rejects stale preflights and blocks even withdrawals", async (t) => {
  const { queue, record, pending, enable, route, project, call } = setup(t);
  await enable();
  const original = await route();
  const sent = await record("sent");
  const batch = await pending();
  await queue.markAttempt(original, batch);
  await queue.acknowledge(original, batch);
  const queued = await record("queued");
  const stale = await pending();
  await queue.pause();
  const paused = await record("paused");
  await call("forget", { project, id: sent });
  assert.deepEqual(await pending(), []);
  assert.deepEqual(await queue.pending(original, 10), []);
  await assert.rejects(queue.markAttempt(original, stale));
  assert.equal((await queue.status()).pending, 2);
  assert.equal((await queue.status()).withdrawals, 1);
  await queue.resume();
  await assert.rejects(queue.markAttempt(original, stale));
  assert.deepEqual(
    (await pending()).map((e) => e.id),
    [sent, queued, paused],
  );
});

test("a stale, altered or rejected batch exposes no subset and a late ACK cannot undo withdrawal", async (t) => {
  const { queue, record, pending, enable, route, project, call } = setup(t);
  await enable();
  const current = await route();
  const first = await record("first");
  const second = await record("second");
  const preview = await pending();
  await assert.rejects(
    queue.markAttempt(
      current,
      preview.map((e) => ({ ...e, body: "altered" })),
    ),
  );
  await call("forget", { id: first, project });
  await assert.rejects(queue.markAttempt(current, preview));
  await call("forget", { id: second, project });
  assert.equal((await queue.status()).withdrawals, 0);
  const third = await record("third");
  const batch = await pending();
  for (let i = 0; i < 3; i++) await queue.markAttempt(current, batch);
  await call("forget", { id: third, project });
  await queue.acknowledge(current, batch);
  assert.deepEqual(await pending(), [{ op: "withdraw", id: third }]);
  const tombstone = await pending();
  await queue.markAttempt(current, tombstone);
  await queue.acknowledge(current, tombstone);
  await queue.acknowledge(current, batch);
  assert.deepEqual(await pending(), []);
  assert.equal((await queue.status()).oldestPendingAt, null);
});

test("disabled route forgets untouched data and only sends tombstones after lost receipts", async (t) => {
  const { queue, record, pending, enable, route, project, call } = setup(t);
  await enable();
  const sent = await record("sent");
  const delivered = await pending();
  await queue.markAttempt(await route(), delivered);
  await queue.acknowledge(await route(), delivered);
  const unknown = await record("unknown");
  await queue.markAttempt(await route(), await pending());
  const queued = await record("queued");
  const status = await queue.disable();
  assert.equal(status.pending, 0);
  assert.equal(status.acknowledged, 1);
  assert.equal(status.uncertain, 1);
  await assert.rejects(queue.resume());
  const after = await record("after");
  assert.deepEqual(await pending(), []);
  await call("forget", { id: sent, project });
  await call("forget", { id: unknown, project });
  const withdrawals = await pending();
  assert.deepEqual(withdrawals, [
    { op: "withdraw", id: sent },
    { op: "withdraw", id: unknown },
  ]);
  await queue.markAttempt(await route(), withdrawals);
  await queue.acknowledge(await route(), withdrawals);
  await enable();
  assert.deepEqual(await pending(), []);
  await enable(true);
  assert.deepEqual(
    (await pending()).map((e) => e.id),
    [queued, after],
  );
});

test("consent is pinned to one destination and principal after an attempt", async (t) => {
  const { queue, record, pending, enable, route } = setup(t);
  await assert.rejects(
    queue.enable("https://user:pass@example.com", identity, false),
  );
  await enable();
  await queue.disable();
  await queue.enable("https://second.example", identity, false);
  const current = await route();
  await record("submitted");
  const batch = await pending();
  await assert.rejects(queue.markAttempt({ ...current, url }, batch));
  await queue.markAttempt(current, batch);
  await queue.disable();
  await assert.rejects(enable(true), /locked/);
  for (const change of [
    { principal: "elsewhere" },
    { serverId: "b".repeat(32) },
  ])
    await assert.rejects(
      queue.enable(current.url, { ...identity, ...change }, true),
      /locked/,
    );
  await queue.enable(current.url, identity, false);
  assert.deepEqual(await pending(), []);
  await queue.enable(current.url, identity, true);
  assert.deepEqual(await pending(), batch);
});

test("remote inserts do not echo, and quote rejection withdraws existing but suppresses future echoes", async (t) => {
  const { db, queue, record, pending, enable, route, project, call } = setup(t);
  await enable();
  const remote = await syncIdentity(db, "local");
  const incoming = {
    ...remote,
    project,
    batchId: crypto.randomUUID(),
    deviceId: "e".repeat(32),
  };
  const id = "f".repeat(64);
  await receiveSync(db, "local", {
    ...incoming,
    events: [
      {
        op: "put",
        id,
        ...event("received"),
        role: "user",
        createdAt: new Date().toISOString(),
      },
    ],
  });
  await enable(true);
  assert.deepEqual(await pending(), []);
  await receiveSync(db, "local", {
    ...incoming,
    events: [{ op: "withdraw", id }],
  });
  assert.deepEqual(await pending(), []);
  const quote = "fixture rejected";
  const note = (await call("remember", {
    project,
    title: "note",
    body: quote,
  })) as { id: string };
  const sent = await record("rejected");
  await queue.markAttempt(await route(), await pending());
  await call("forget", { project, id: note.id, reject: quote });
  await record("rejected again");
  await enable(true);
  assert.deepEqual(await pending(), [{ op: "withdraw", id: sent }]);
});

test("failed capture rolls back references; large offline batches stay ordered", async (t) => {
  const { queue, record, pending, enable, project, call } = setup(t);
  await enable();
  await record("conflict");
  await assert.rejects(
    call("recordBatch", {
      project,
      records: [
        event("rolled-back"),
        { ...event("conflict"), body: "changed" },
      ],
    }),
  );
  assert.equal((await pending()).length, 1);
  for (let i = 0; i < 60; i++) await record(String(i));
  assert.equal((await queue.status()).pending, 61);
  assert.equal((await pending()).length, 32);
});
