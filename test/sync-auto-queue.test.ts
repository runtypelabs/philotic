import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { listMigrations } from "../src/schema.js";
import { openDb } from "../src/storage.js";
import { SyncQueue } from "../src/sync-queue.js";

const url = "https://sync.example";
const identity = {
  version: 1,
  serverId: "c".repeat(32),
  principal: "fixture",
} as const;
const ttl = 30_000;
const off = {
  running: false,
  lastError: null,
  lastSuccessAt: null,
  nextRetryAt: null,
};
const capture = `INSERT INTO docs(project,id,kind,author,role,body,createdAt,updatedAt)
  VALUES('fixture',?,'transcript','local','user','example','2026-12-01','2026-12-01')`;
const lease = (route: { enrollment: string }) => ({
  owner: crypto.randomUUID(),
  enrollment: route.enrollment,
});

function file(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "philotic-auto-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "db.sqlite");
}

function fixture(t: TestContext, path = ":memory:") {
  const db = openDb(path);
  t.after(() => db.close());
  const queue = new SyncQueue(db, "fixture");
  const route = async () => {
    const value = await queue.route();
    assert.ok(value);
    return value;
  };
  const enable = async (backfill = false) => {
    await queue.enable(url, identity, backfill, "auto");
    return route();
  };
  const record = async (id = "a") => db.all(capture, id.repeat(64));
  return { db, queue, route, record, enable };
}

test("migration keeps old routes and their pending uploads strictly manual", async (t) => {
  const path = file(t);
  const old = new DatabaseSync(path);
  try {
    for (const name of listMigrations().slice(0, 8))
      old.exec(
        readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"),
      );
    old.exec("PRAGMA user_version=8");
    old
      .prepare(
        "INSERT INTO sync_routes(project,version,url,serverId,principal,state) VALUES('fixture',1,?,?,?,'enabled')",
      )
      .run(url, identity.serverId, identity.principal);
    old.prepare(capture).run("a".repeat(64));
  } finally {
    old.close();
  }
  const { queue, route, enable } = fixture(t, path);
  const manual = await route();
  assert.equal(manual.mode, "manual");
  assert.match(manual.enrollment, /^[a-f0-9]{32}$/);
  assert.equal(await queue.claim(lease(manual), ttl), false);
  await assert.rejects(enable(), /--backfill/);
  assert.deepEqual(await route(), manual);
  const batch = await queue.pending(manual, 1);
  assert.equal(batch.length, 1);
  await queue.markAttempt(manual, batch);
  await assert.rejects(enable(), /--backfill/);
  await queue.acknowledge(manual, batch);
  const auto = await enable();
  assert.equal(auto.mode, "auto");
  assert.notEqual(auto.enrollment, manual.enrollment);
  assert.equal((await queue.status()).pending, 0);
});

test("explicit backfill grants manual backlog, but auto reenrollment keeps its own backlog and invalidates the old worker", async (t) => {
  const { queue, record, enable } = fixture(t);
  await record();
  await queue.enable(url, identity, false);
  await record("b");
  await assert.rejects(enable(), /--backfill/);
  const first = await enable(true);
  const worker = lease(first);
  assert.equal(await queue.claim(worker, ttl), true);
  const batch = await queue.pending(first, 10);
  assert.equal(batch.length, 2);
  await queue.markAttempt(first, batch, worker);
  const fresh = await enable();
  assert.equal(first.deviceId, fresh.deviceId);
  assert.notEqual(first.enrollment, fresh.enrollment);
  assert.deepEqual(await queue.pending(fresh, 10), batch);
  assert.deepEqual(await queue.workerStatus(), off);
  assert.equal(await queue.renew(worker, ttl), false);
  await assert.rejects(queue.markAttempt(fresh, batch, worker));
  assert.equal(await queue.claim(lease(fresh), ttl), true);
  await queue.acknowledge(first, batch);
  assert.equal((await queue.status()).pending, 2);
});

test("confirming a mode change and backfill does not resume a paused project", async (t) => {
  const { queue, record, enable, route } = fixture(t);
  await record();
  await queue.enable(url, identity, false, "manual");
  await queue.pause();
  const paused = await enable(true);
  assert.equal(paused.mode, "auto");
  assert.equal(paused.state, "paused");
  assert.equal((await queue.status()).pending, 1);
  assert.deepEqual(await queue.pending(paused, 1), []);
  await queue.resume();
  assert.equal((await queue.pending(await route(), 1)).length, 1);
});

test("pause holds the lease but prevents delivery, disable revokes it across reenrollment", async (t) => {
  const { queue, route, record, enable } = fixture(t);
  const first = await enable();
  await record();
  const batch = await queue.pending(first, 10);
  const worker = lease(first);
  await queue.pause();
  assert.equal((await route()).enrollment, first.enrollment);
  assert.equal(await queue.claim(worker, ttl), true);
  await assert.rejects(queue.markAttempt(first, batch, worker));
  await assert.rejects(queue.markAttempt(await route(), batch, worker));
  await queue.resume();
  assert.equal((await route()).enrollment, first.enrollment);
  assert.equal(await queue.renew(worker, ttl), true);
  await queue.markAttempt(await route(), batch, worker);
  await queue.disable();
  const disabled = await route();
  assert.notEqual(disabled.enrollment, first.enrollment);
  assert.equal(await queue.claim(lease(disabled), ttl), false);
  assert.equal(await queue.renew(worker, ttl), false);
  assert.equal((await queue.status()).uncertain, 1);
  const fresh = await enable();
  assert.notEqual(fresh.enrollment, disabled.enrollment);
  assert.equal(await queue.claim(worker, ttl), false);
  assert.equal((await queue.status()).pending, 0);
  await queue.disable();
  await assert.rejects(
    queue.enable("https://other.example", identity, false, "auto"),
    /locked/,
  );
});

test("two SQLite connections compete for one lease; expired and replaced owners cannot dispatch, renew, release or report", async (t) => {
  const path = file(t);
  const { db, queue, enable, record } = fixture(t, path);
  const peer = fixture(t, path).queue;
  const current = await enable();
  const first = lease(current),
    second = lease(current);
  await record();
  const batch = await queue.pending(current, 10);
  assert.deepEqual(
    await Promise.all([queue.claim(first, ttl), peer.claim(second, ttl)]),
    [true, false],
  );
  await assert.rejects(peer.markAttempt(current, batch, second));
  await db.all("UPDATE sync_worker SET expiresAt=1 WHERE project='fixture'");
  assert.equal(await queue.renew(first, ttl), false);
  assert.equal((await queue.workerStatus()).running, false);
  await assert.rejects(queue.markAttempt(current, batch, first));
  assert.equal(await peer.claim(second, ttl), true);
  await queue.release(first);
  await queue.report(first, { sent: 2 });
  assert.deepEqual(await peer.workerStatus(), { ...off, running: true });
  await assert.rejects(queue.markAttempt(current, batch, first));
  assert.equal(await peer.renew(second, ttl), true);
  await peer.markAttempt(current, batch, second);
  await peer.release(second);
  assert.equal(await queue.claim(lease(current), ttl), true);
});

test("worker status records only safe categories and successful sends, never raw diagnostic text", async (t) => {
  const { db, queue, enable } = fixture(t);
  const worker = lease(await enable());
  assert.deepEqual(await queue.workerStatus(), off);
  await queue.claim(worker, ttl);
  const retryAt = "2027-01-01T00:00:00.000Z";
  await queue.report(worker, { error: "credentials", retryAt });
  assert.deepEqual(await queue.workerStatus(), {
    ...off,
    running: true,
    lastError: "credentials",
    nextRetryAt: retryAt,
  });
  await queue.report(worker, { error: "identity", retryAt: null });
  assert.deepEqual(await queue.workerStatus(), {
    ...off,
    running: true,
    lastError: "identity",
  });
  await queue.report(worker, {
    error: "unexpected private diagnostic",
    retryAt,
  });
  assert.equal((await queue.workerStatus()).lastError, "unknown");
  assert.doesNotMatch(
    JSON.stringify(await db.all("SELECT * FROM sync_worker")),
    /diagnostic/,
  );
  await queue.report(worker, { sent: 0 });
  assert.equal((await queue.workerStatus()).lastSuccessAt, null);
  await queue.report(worker, { sent: 2 });
  const status = await queue.workerStatus();
  assert.ok(status.lastSuccessAt && Date.parse(status.lastSuccessAt));
  assert.equal(status.nextRetryAt, null);
  assert.equal(status.lastError, null);
  await queue.release(worker);
  assert.deepEqual(await queue.workerStatus(), { ...status, running: false });
});

test("a stale identity response cannot overwrite a concurrent creation, pause, disable, resume or mode change, or queue its backfill", async (t) => {
  const path = file(t);
  const { queue, record, route } = fixture(t, path);
  const peer = fixture(t, path).queue;
  const guard = (generation: string | null) => ({
    generation,
    enrollment: crypto.randomUUID().replaceAll("-", ""),
  });
  await record();
  const stale = async (generation: string | null) => {
    const before = await route();
    await assert.rejects(
      queue.enable(url, identity, true, "auto", guard(generation)),
      /Sync enrollment changed/,
    );
    assert.deepEqual(await route(), before);
    assert.equal((await queue.status()).pending, 0);
  };
  const fresh = guard(null);
  await peer.enable(url, identity, false, "auto", fresh);
  assert.equal((await route()).enrollment, fresh.enrollment);
  await stale(null);
  for (const transition of [
    () => peer.pause(),
    () => peer.resume(),
    () => peer.enable(url, identity, false, "manual"),
    () => peer.disable(),
  ]) {
    const { generation } = await route();
    await transition();
    await stale(generation);
  }
  const grant = guard((await route()).generation);
  await queue.enable(url, identity, true, "auto", grant);
  assert.equal((await route()).enrollment, grant.enrollment);
  assert.equal((await queue.status()).pending, 1);
});
