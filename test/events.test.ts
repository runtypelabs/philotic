import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test, type TestContext } from "node:test";
import { createApi } from "../src/api.js";
import { memoryBus, readOrWait } from "../src/bus.js";
import { handler } from "../src/http.js";
import { apiLifetime } from "../src/mcp.js";
import { openDb } from "../src/storage.js";
import type { Api, Bus, Db, Doc } from "../src/types.js";

const project = "mail";
async function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = memoryBus();
  const principal = (author: string, changes: { bus?: Bus; db?: Db } = {}) =>
    createApi({ db, bus, author, models: {}, ...changes });
  const alice = principal("alice");
  const bob = principal("bob");
  const join = async (api: Api, name: string) =>
    ((await api.call("join", { project, name, harness: "test" })) as Doc)
      .sessionId;
  const sender = await join(alice, "A");
  const receiver = await join(bob, "B");
  const send = async () =>
    (await alice.call("ask", {
      project,
      sessionId: sender,
      to: receiver,
      body: "Question",
    })) as Doc;
  return { alice, bob, receiver, principal, send, db, bus };
}

test("cursor advances across muted and archived rows but never skips a concurrent insert", async (t) => {
  const { alice, bob, receiver, principal, send, db } = await fixture(t);
  const muted = await send();
  await bob.call("forget", { project, id: muted.id });
  const archived = await send();
  await alice.call("forget", { project, id: archived.id });
  let inserted: Doc | undefined;
  const read = principal("bob", {
    db: {
      ...db,
      async all<T>(sql: string, ...params: (number | string | null)[]) {
        const rows = await db.all<T>(sql, ...params);
        if (!inserted && sql.includes("FROM events")) inserted = await send();
        return rows;
      },
    },
  });
  const empty = await read.events(project, receiver, "0", 0);
  assert.equal(empty.cursor, "2");
  assert.deepEqual(empty.items, []);
  assert.ok(inserted);
  const second = await send();
  await alice.call("forget", { project, id: (await send()).id });
  const page = await bob.events(project, receiver, empty.cursor, 0, 1);
  assert.equal(page.items[0].id, inserted.id);
  assert.equal(page.hasMore, true);
  assert.equal(page.cursor, "3");
  const last = await bob.events(project, receiver, page.cursor, 0, 1);
  assert.equal(last.items[0].id, second.id);
  assert.equal(last.cursor, "5");
  assert.equal(last.hasMore, false);
});

for (const route of ["events", "inbox"]) {
  for (const failure of ["checkpoint", "wait"]) {
    test(
      route + " reads SQL even if the bus " + failure + " fails",
      async (t) => {
        const { principal, receiver, bus, send } = await fixture(t);
        let inserted = failure === "checkpoint" ? await send() : undefined;
        const api = principal("bob", {
          bus: {
            ...bus,
            async checkpoint(key) {
              if (failure === "checkpoint") throw new Error("unavailable");
              return bus.checkpoint(key);
            },
            async wait() {
              inserted = await send();
              throw new Error("lost wake");
            },
          },
        });
        const items =
          route === "events"
            ? (await api.events(project, receiver, "0", 10000)).items
            : ((await api.call("inbox", {
                project,
                sessionId: receiver,
                waitMs: 10000,
              })) as Doc[]);
        assert.ok(inserted);
        assert.deepEqual(
          items.map((row) => row.id),
          [inserted.id],
        );
      },
    );
  }

  test(
    route + " registration closes the gap between SQL read and bus wait",
    { timeout: 4000 },
    async (t) => {
      const { principal, receiver, bus, send } = await fixture(t);
      let inserted: Doc | undefined;
      const api = principal("bob", {
        bus: {
          ...bus,
          async wait(...args) {
            inserted = await send();
            return bus.wait(...args);
          },
        },
      });
      const items =
        route === "events"
          ? (await api.events(project, receiver, "0", 10000)).items
          : ((await api.call("inbox", {
              project,
              sessionId: receiver,
              waitMs: 10000,
            })) as Doc[]);
      assert.ok(inserted);
      assert.deepEqual(
        items.map((row) => row.id),
        [inserted.id],
      );
    },
  );

  test(
    route + " abort removes a live waiter without disclosing the abort reason",
    { timeout: 4000 },
    async (t) => {
      const { principal, receiver, bus } = await fixture(t);
      const abort = new AbortController();
      const api = principal("bob", {
        bus: {
          ...bus,
          wait(...args) {
            const waiter = bus.wait(...args);
            assert.equal(getEventListeners(abort.signal, "abort").length, 1);
            abort.abort("secret");
            return waiter;
          },
        },
      });
      const result =
        route === "events"
          ? api.events(project, receiver, "0", 10000, 1, abort.signal)
          : api.call(
              "inbox",
              { project, sessionId: receiver, waitMs: 10000 },
              abort.signal,
            );
      await assert.rejects(result, {
        name: "AbortError",
        message: "Request cancelled",
      });
      assert.equal(getEventListeners(abort.signal, "abort").length, 0);
    },
  );
}

for (const failure of ["checkpoint", "wait"]) {
  test(
    "a cancelled " + failure + " does not perform another SQL read",
    async () => {
      const controller = new AbortController();
      let reads = 0;
      const fail = async (): Promise<never> => {
        controller.abort();
        throw new Error("error");
      };
      await assert.rejects(
        readOrWait(
          { ...memoryBus(), [failure]: fail },
          "box",
          100,
          controller.signal,
          async () => ++reads,
          () => false,
        ),
        { name: "AbortError" },
      );
      assert.equal(reads, failure === "checkpoint" ? 0 : 1);
    },
  );
}

test("server shutdown aborts outstanding waits but drains storage operations", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const scope = apiLifetime();
  const api = scope.wrap({
    async call(_name, _args, signal) {
      await held;
      assert.equal(signal?.aborted, true);
      entered = true;
    },
    async events() {
      throw new Error("not expected");
    },
  });
  const call = api.call("read", {});
  const draining = scope.drain();
  release();
  await draining;
  assert.equal(entered, true);
  await call;
  await assert.rejects(api.call("read", {}), { name: "AbortError" });
});

test("malformed human principals fail closed and credential snapshots remain independent", async () => {
  const get = async (id: string) =>
    handler(
      new Request("https://example.org/call", {
        method: "POST",
        headers: { Authorization: "Bearer secret" },
        body: JSON.stringify({ name: "read" }),
      }),
      Object.freeze({ secret: id }),
      (author) => ({
        call: async () => author,
        events: async () => {
          throw new Error("not expected");
        },
      }),
    );
  for (const name of ["alice", "bob"])
    assert.deepEqual(await (await get(name)).json(), { result: name });
  for (const name of ["human:", "human: ", "human: alice"])
    assert.equal((await get(name)).status, 401);
});
