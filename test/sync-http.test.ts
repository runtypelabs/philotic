import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { handler } from "../src/http.js";
import { serve } from "../src/server.js";
import { openDb } from "../src/storage.js";
import type { SyncBatch, SyncIdentity } from "../src/sync-protocol.js";
import type { Db } from "../src/types.js";

const tokens = { laptop: "alice", second: "bob", personal: "human:alice" };
const identity = "/sync/identity";
const batch = "/sync/batch";
const never = () => {
  throw new Error("Sync must not enter the tool API");
};

function payload(target: SyncIdentity): SyncBatch {
  return {
    ...target,
    deviceId: "a".repeat(32),
    project: "demo",
    batchId: crypto.randomUUID(),
    events: [
      {
        op: "put",
        id: "b".repeat(64),
        harness: "pi",
        sessionId: "old",
        sourceId: "1",
        role: "user",
        body: "private transcript",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
  };
}

function post(
  path: string,
  body: unknown,
  token = "laptop",
  headers: Record<string, string> = {},
) {
  return new Request("http://localhost" + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function local(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  return db;
}

test("sync requires direct authenticated nonhuman requests with bounded JSON", async (t) => {
  const db = local(t);
  for (const path of [identity, batch]) {
    const check = async (req: Request, code: number) => {
      const response = await handler(req, tokens, never, db);
      assert.equal(response.status, code);
      assert.doesNotMatch(await response.text(), /private transcript/);
    };
    await check(
      new Request("http://localhost" + path, {
        headers: { Authorization: "Bearer laptop" },
      }),
      405,
    );
    await check(post(path, {}, "invalid"), 401);
    await check(post(path, {}, "personal"), 403);
    await check(
      post(path, {}, "laptop", { Origin: "https://example.org" }),
      403,
    );
    await check(post(path, {}, "laptop", { "X-Philotic-Client": "mcp" }), 403);
    await check(post(path, {}, "laptop", { "X-Previous-Client": "mcp" }), 403);
    await check(post(path, "?".repeat(512 * 1024 + 1)), 413);
    await check(post(path, "["), 400);
    await check(post(path, { author: "private transcript" }), 400);
  }
});

test("sync pins the server and principal; retries do not duplicate transcript rows", async (t) => {
  const db = local(t);
  const send = (path: string, body: unknown, token = "laptop") =>
    handler(post(path, body, token), tokens, never, db);
  const response = await send(identity, {});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { result } = (await response.json()) as { result: SyncIdentity };
  assert.match(result.serverId, /^[0-9a-f]{32}$/);
  assert.equal(result.principal, "alice");
  assert.equal(result.version, 1);
  const input = payload(result);
  for (const denied of [
    await send(batch, input, "second"),
    await send(batch, { ...input, serverId: "c".repeat(32) }),
  ]) {
    assert.equal(denied.status, 409);
    assert.doesNotMatch(await denied.text(), /private transcript|alice/);
  }
  for (let i = 0; i < 2; i++) {
    const ok = await send(batch, input);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      result: {
        ...result,
        project: "demo",
        deviceId: input.deviceId,
        batchId: input.batchId,
        accepted: 1,
      },
    });
  }
  assert.deepEqual(
    await db
      .all(
        "SELECT author, origin, visibility FROM docs WHERE kind='transcript'",
      )
      .then((rows) => rows.map((row) => ({ ...row }))),
    [{ author: "alice", origin: "unknown", visibility: "private" }],
  );
});

test("sync errors never expose database or payload details", async () => {
  const fail = async () => {
    throw new Error("private details");
  };
  const db: Db = { all: fail, batch: fail };
  const input = payload({
    version: 1,
    serverId: "d".repeat(32),
    principal: "alice",
  });
  for (const req of [post(identity, {}), post(batch, input)]) {
    const response = await handler(req, tokens, never, db);
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /private/);
  }
});

test(
  "Node shutdown drains direct sync storage writes outside the tool API",
  { timeout: 15000 },
  async (t) => {
    const db = local(t);
    let started!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const server = await serve({
      port: 0,
      host: "127.0.0.1",
      tokens,
      models: {},
      db: {
        ...db,
        async batch(statements) {
          started();
          await release;
          await db.batch(statements);
        },
      },
    });
    t.after(() => {
      resume();
      server.closeAllConnections();
      server.close();
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = "http://127.0.0.1:" + addr.port;
    const send = (path: string, body: unknown) =>
      fetch(base + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer laptop",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const { result } = (await (await send(identity, {})).json()) as {
      result: SyncIdentity;
    };
    const sending = send(batch, payload(result));
    await entered;
    let done = false;
    const draining = server.drain().then(() => {
      done = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(done, false);
    resume();
    await draining;
    assert.equal((await sending).status, 200);
    assert.equal(
      (await db.all("SELECT id FROM docs WHERE kind='transcript'")).length,
      1,
    );
  },
);
