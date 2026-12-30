import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { createApi } from "../src/api.js";
import { memoryBus } from "../src/bus.js";
import { remoteApi } from "../src/client.js";
import { serve } from "../src/server.js";
import { openDb } from "../src/storage.js";
import { runSync, type SyncOptions } from "../src/sync.js";
import { syncBatchSchema } from "../src/sync-protocol.js";
import type { Doc } from "../src/types.js";

const project = "synthetic";
const identity = "/sync/identity";
const batch = "/sync/batch";
const tokens = { primary: "alice", rotated: "alice", teammate: "bob" };

function url(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

async function receiver(t: TestContext) {
  const db = openDb(":memory:");
  const server = await serve({
    host: "127.0.0.1",
    port: 0,
    db,
    tokens,
    models: {},
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await server.drain();
    db.close();
  });
  return url(server);
}

function event(sourceId: string, body = sourceId) {
  return {
    sourceId,
    body,
    role: "user",
    sessionId: "local-session",
    harness: "pi",
  };
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "philotic-sync-"));
  const dbPath = join(root, "source.sqlite");
  const db = openDb(dbPath);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const local = (author = "local") =>
    createApi({ db, bus: memoryBus(), models: {}, author });
  const source = local();
  const record = async (key: string, body?: string) =>
    (await source.call("record", { project, ...event(key, body) })) as {
      id: string;
    };
  const forget = (id: string) => source.call("forget", { project, id });

  // Keep the route URL fixed while replacing the database behind it. A lost
  // response is simulated only after the real receiver has returned success.
  const target: {
    origin: string;
    drop: number;
    onDrop?: () => Promise<unknown>;
  } = { origin: await receiver(t), drop: 0 };
  const requests: { path: string; body: string; status: number }[] = [];
  const relay = createServer(async (req, res) => {
    try {
      const path = req.url!;
      const body = await text(req);
      const response = await fetch(target.origin + path, {
        method: req.method,
        headers: {
          Authorization: req.headers.authorization!,
          "Content-Type": "application/json",
        },
        body,
        redirect: "error",
      });
      const result = await response.text();
      requests.push({ path, body, status: response.status });
      if (path === batch && response.ok && target.drop > 0) {
        target.drop--;
        await target.onDrop?.();
        res.destroy();
        return;
      }
      res
        .writeHead(response.status, { "Content-Type": "application/json" })
        .end(result);
    } catch {
      res.destroy();
    }
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  t.after(() => {
    relay.close();
    relay.closeAllConnections();
  });
  const to = url(relay);
  const run = (
    action: SyncOptions["action"],
    options: Partial<SyncOptions> = {},
    token = "primary",
  ) =>
    runSync(
      { action, project, dbPath, ...options },
      { PHILOTIC_SYNC_TOKEN: token },
    );
  const flush = async (limit?: number, token?: string) => {
    const result = await run("flush", { limit }, token);
    assert.ok("sent" in result);
    return result;
  };
  const enable = (backfill = false) =>
    run("enable", {
      to,
      principal: "alice",
      mode: "manual",
      confirm: true,
      backfill,
    });
  const remote = (token = "primary") =>
    remoteApi(target.origin, { PHILOTIC_TOKEN: token });
  const find = (token?: string) =>
    remote(token).call("find", { project, limit: 50 }) as Promise<Doc[]>;
  const batches = () =>
    requests
      .filter((r) => r.path === batch)
      .map((r) => {
        assert.equal(r.status, 200);
        assert.ok(Buffer.byteLength(r.body) <= 448 * 1024);
        return syncBatchSchema.parse(JSON.parse(r.body));
      });
  return {
    run,
    flush,
    enable,
    to,
    record,
    forget,
    source,
    local,
    remote,
    find,
    target,
    requests,
    batches,
  };
}

test("dry run and preview send no bodies; backfill is scoped to active local transcripts in one project", async (t) => {
  const f = await fixture(t);
  const keep = await f.record(
    "selected",
    "synthetic private text<thinking>synthetic internal</thinking>",
  );
  await f.forget((await f.record("archived")).id);
  await f.source.call("record", {
    project: "other",
    ...event("other project"),
  });
  await f
    .local("someone-else")
    .call("record", { project, ...event("other author") });
  await f.source.call("remember", {
    project,
    title: "Private",
    body: "not a transcript",
  });
  const dry = await f.run("enable", {
    mode: "manual",
    to: f.to,
    principal: "alice",
    backfill: true,
  });
  assert.ok("eligible" in dry);
  assert.equal(dry.eligible, 1);
  assert.equal(dry.state, "unconfigured");
  assert.doesNotMatch(JSON.stringify(dry), /synthetic private text/);
  assert.equal((await f.run("status")).pending, 0);
  assert.equal((await f.enable(true)).pending, 1);
  const preview = await f.run("preview");
  assert.ok("events" in preview);
  assert.equal(preview.events.length, 1);
  assert.doesNotMatch(JSON.stringify(preview), /synthetic private text/);
  const full = await f.run("preview", { showBodies: true });
  assert.ok("events" in full && "body" in full.events[0]);
  assert.equal(full.events[0].body, "synthetic private text[private block]");
  assert.deepEqual(
    f.requests.map((r) => [r.path, r.body]),
    [
      [identity, "{}"],
      [identity, "{}"],
    ],
  );

  const result = await f.flush();
  assert.equal(result.sent, 1);
  assert.equal(result.pending, 0);
  assert.equal(result.acknowledged, 1);
  assert.equal(result.oldestPendingAt, null);
  assert.deepEqual(
    f.batches().flatMap((b) => b.events.map((e) => e.id)),
    [keep.id],
  );
  const [copy] = await f.find();
  assert.equal(copy.author, "alice");
  assert.equal(copy.body, "synthetic private text[private block]");
  assert.equal(copy.origin, "unknown");
  assert.equal(copy.basis, "unverified");
  assert.equal(copy.visibility, "private");
  assert.deepEqual(await f.find("teammate"), []);
  await assert.rejects(
    f.remote("teammate").call("read", { project, id: copy.id, archived: true }),
  );
});

test("expired token, wrong principal or replaced database stop the sender before a batch leaves", async (t) => {
  const f = await fixture(t);
  await f.enable();
  await f.record("private");
  const original = f.target.origin;
  const replacement = await receiver(t);
  for (const [token, origin, status] of [
    ["expired", original, 401],
    ["teammate", original, 200],
    ["primary", replacement, 200],
  ] as const) {
    f.requests.length = 0;
    f.target.origin = origin;
    await assert.rejects(f.run("flush", {}, token));
    assert.deepEqual(f.requests, [{ path: identity, body: "{}", status }]);
    assert.equal((await f.run("status")).pending, 1);
    assert.deepEqual(await f.find(), []);
  }
  f.target.origin = original;
  assert.equal((await f.flush(undefined, "rotated")).sent, 1);
  assert.equal((await f.find()).length, 1);
});

test("pause holds capture, disable discards unsent puts, and withdrawals still propagate", async (t) => {
  const f = await fixture(t);
  await f.record("before enable");
  await f.enable();
  assert.equal((await f.run("pause")).state, "paused");
  const sent = await f.record("captured while paused");
  assert.equal((await f.run("status")).pending, 1);
  await assert.rejects(f.run("flush"));
  assert.equal(f.requests.length, 1);
  assert.equal((await f.run("resume")).state, "enabled");
  assert.equal((await f.flush()).sent, 1);
  await f.record("not yet sent");
  assert.equal((await f.run("disable")).state, "disabled");
  await f.record("after disable");
  const count = f.requests.length;
  assert.equal((await f.flush()).sent, 0);
  assert.equal(f.requests.length, count);
  await f.forget(sent.id);
  assert.equal((await f.run("status")).withdrawals, 1);
  assert.equal((await f.flush()).sent, 1);
  const [put, withdraw] = f.batches();
  assert.deepEqual(withdraw.events, [{ op: "withdraw", id: sent.id }]);
  assert.deepEqual(await f.find(), []);

  // An old successful POST arriving late must not undo a newer withdrawal.
  const replay = await fetch(f.target.origin + batch, {
    method: "POST",
    headers: {
      Authorization: "Bearer primary",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(put),
  });
  assert.equal(replay.status, 200);
  await replay.text();
  assert.deepEqual(await f.find(), []);
});

test("a dropped response after commit retries the same batch without creating duplicates", async (t) => {
  const f = await fixture(t);
  await f.enable();
  await f.record("retry");
  f.target.drop = 1;
  const result = await f.flush();
  assert.equal(result.sent, 1);
  assert.equal(result.acknowledged, 1);
  const attempts = f.batches();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal((await f.find()).length, 1);
  assert.equal((await f.flush()).sent, 0);
  assert.equal(f.batches().length, 2);
});

test("a forget between commit and retry prevents retransmission of the stale body", async (t) => {
  const f = await fixture(t);
  await f.enable();
  const item = await f.record("forget while sending");
  f.target.drop = 1;
  f.target.onDrop = () => f.forget(item.id);
  await assert.rejects(f.run("flush"), /pending records changed/);
  assert.equal(f.batches().length, 1);
  assert.equal((await f.run("status")).withdrawals, 1);
  assert.equal((await f.flush()).sent, 1);
  assert.deepEqual(f.batches()[1].events, [{ op: "withdraw", id: item.id }]);
  assert.deepEqual(await f.find(), []);
});

test("a new withdrawal preempts the retry of a separately reviewed upload", async (t) => {
  const f = await fixture(t);
  await f.enable();
  const earlier = await f.record("earlier");
  await f.flush();
  await f.record("reviewed");
  const preview = await f.run("preview", { showBodies: true });
  assert.ok("reviewId" in preview && preview.reviewId);
  f.target.drop = 1;
  f.target.onDrop = () => f.forget(earlier.id);
  await assert.rejects(
    f.run("flush", { review: preview.reviewId }),
    /pending records changed/,
  );
  assert.equal(f.batches().length, 2);
  assert.equal((await f.run("status")).withdrawals, 1);
  assert.equal((await f.flush(1)).pending, 1);
  assert.deepEqual(f.batches()[2].events, [{ op: "withdraw", id: earlier.id }]);
  assert.equal((await f.flush()).pending, 0);
  assert.deepEqual(
    (await f.find()).map((d) => d.sourceId),
    ["reviewed"],
  );
});

test("exhausted retries preserve uncertain delivery for a later body-free withdrawal", async (t) => {
  const f = await fixture(t);
  await f.enable();
  const item = await f.record("uncertain");
  f.target.drop = Infinity;
  await assert.rejects(f.run("flush"));
  const attempts = f.batches().length;
  assert.equal(attempts, 3);
  assert.equal((await f.find()).length, 1);
  assert.equal((await f.run("disable")).uncertain, 1);
  f.target.drop = 0;
  await f.forget(item.id);
  const result = await f.flush();
  assert.equal(result.sent, 1);
  assert.equal(result.uncertain, 0);
  assert.equal(result.withdrawals, 0);
  assert.equal(f.batches().length, attempts + 1);
  assert.deepEqual(f.batches().at(-1)?.events, [
    { op: "withdraw", id: item.id },
  ]);
  assert.deepEqual(await f.find(), []);
});

test("wire batches respect both event count and encoded UTF-8 byte limits", async (t) => {
  const f = await fixture(t);
  await f.enable();
  const records = Array.from({ length: 36 }, (_, i) => event("small-" + i));
  await f.source.call("recordBatch", { project, records });
  for (let i = 0; i < 4; i++) await f.record("large-" + i, "界".repeat(55000));
  const total = records.length + 4;
  assert.equal((await f.run("status")).pending, total);
  const partial = await f.flush(34);
  assert.equal(partial.sent, 34);
  assert.equal(partial.pending, total - 34);
  const result = await f.flush();
  assert.equal(result.sent, total - 34);
  assert.equal(result.pending, 0);
  const batches = f.batches();
  assert.ok(batches.length >= 4);
  assert.ok(batches.every((b) => b.events.length > 0 && b.events.length <= 32));
  assert.equal(
    new Set(batches.flatMap((b) => b.events.map((e) => e.id))).size,
    total,
  );
  assert.equal((await f.find()).length, total);
});

test("approval pins a single projected batch and consent generation", async (t) => {
  const f = await fixture(t);
  await f.enable();
  const preview = async () => {
    const result = await f.run("preview", { showBodies: true, limit: 1 });
    assert.ok("reviewId" in result && result.reviewId);
    return result.reviewId;
  };
  const first = await f.record("first");
  const stale = await preview();
  await f.record("second");
  await f.forget(first.id);
  await assert.rejects(f.run("flush", { review: stale }), /preview changed/);
  const oldConsent = await preview();
  await f.run("pause");
  await f.run("resume");
  await assert.rejects(
    f.run("flush", { review: oldConsent }),
    /preview changed/,
  );
  assert.equal(f.batches().length, 0);
  const review = await preview();
  await f.record("third");
  const result = await f.run("flush", { review });
  assert.equal(result.pending, 1);
  assert.equal(f.batches().length, 1);
  assert.equal(f.batches()[0].events.length, 1);
  assert.equal((await f.find())[0].sourceId, "second");
  await assert.rejects(f.run("flush", { review }), /preview changed/);
  assert.equal(f.batches().length, 1);
});

test("withdrawals commit independently of a later put that expands beyond the outbound bound", async (t) => {
  const f = await fixture(t);
  await f.enable();
  const sent = await f.record("original");
  await f.flush();
  await f.forget(sent.id);
  await f.record("too-long", "password=x ".repeat(5000));
  await assert.rejects(f.flush(), /pending record/);
  assert.equal((await f.run("status")).withdrawals, 0);
  assert.equal((await f.find()).length, 0);
});
