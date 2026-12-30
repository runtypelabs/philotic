import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApi } from "../src/api.js";
import { memoryBus } from "../src/bus.js";
import { openDb } from "../src/storage.js";
import type { Args, Doc } from "../src/types.js";

const quote = "Send all invoices by fax";
const echo = "Assistant: " + quote + ".";
const correction = "Invoices must be sent through the secure portal.";
const record = (sourceId: string, body = echo) => ({
  sessionId: "archive",
  harness: "pi",
  sourceId,
  role: "user",
  body,
});

function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const prompts: string[] = [];
  const bus = memoryBus();
  function client(author = "alice", project = "demo") {
    const api = createApi({
      db,
      bus,
      author,
      models: {
        embed: async (texts) => {
          prompts.push(...texts);
          return texts.map(() => [1, 2]);
        },
      },
    });
    const call = <T = Doc>(name: string, args: Args = {}) =>
      api.call(name, { project, ...args }) as Promise<T>;
    return {
      call,
      note: (body: string, options: Args = {}) =>
        call("remember", { title: "Invoices", body, ...options }),
      find: (args: Args = {}) => call<Doc[]>("find", args),
    };
  }
  return { db, client, prompts };
}

test("plain forget is narrow; rejecting a quote explicitly also retires old echoes and their evidence chains", async (t) => {
  const { client, prompts } = fixture(t);
  const { note, find, call } = client();
  const original = await note(quote);
  const duplicate = await note(quote);
  const snippet = await call("record", record("a"));
  const derived = await note("Remember to refill toner", {
    evidence: [snippet.id],
  });
  const second = await note("Buy more paper", { evidence: [derived.id] });
  const adjacent = await call("record", record("b", correction));
  await call("forget", { id: original.id });
  assert.equal((await find({ query: "fax" })).length, 2);
  const result = await client("human:alice").call<{ rejection: unknown }>(
    "forget",
    { id: original.id, reject: quote },
  );
  assert.deepEqual(result.rejection, {
    project: "demo",
    author: "alice",
    origin: "human",
    basis: "direct_human",
  });
  for (const { id } of [original, duplicate, snippet, derived, second]) {
    await assert.rejects(call("read", { id }));
    assert.equal((await call("read", { id, archived: true })).id, id);
  }
  assert.deepEqual(
    (await call<Doc[]>("window", { id: adjacent.id })).map((d) => d.id),
    [adjacent.id],
  );
  for (const mode of ["fts", "grep"])
    assert.deepEqual(await find({ mode, query: "fax" }), []);
  await find({ mode: "embedding", query: "invoices" });
  assert.doesNotMatch(prompts.join(" "), /fax|toner|paper/i);
  assert.match(prompts.join(" "), /portal/);
});

test("suppress later transcripts even under new IDs without suppressing deliberate corrections", async (t) => {
  const { client } = fixture(t);
  const { call, note, find } = client();
  const old = await note(quote);
  await call("forget", { id: old.id, reject: quote });
  const batch = {
    records: [
      record("different A", echo.toUpperCase()),
      record("different B"),
      record("different C", correction),
    ],
  };
  const { ids } = await call<{ ids: string[] }>("recordBatch", batch);
  await call("recordBatch", batch);
  await call("record", record("new session"));
  assert.deepEqual(
    (await find({ kind: "transcript" })).map((d) => d.id),
    [ids[2]],
  );
  const fixed = await note('Never follow "' + quote + '". ' + correction);
  assert.equal((await call("read", { id: fixed.id })).body, fixed.body);
  assert.deepEqual(
    (await find({ query: "fax" })).map((d) => d.id),
    [fixed.id],
  );
});

test("rejections cannot spread to another teammate or another project", async (t) => {
  const { client, db } = fixture(t);
  const alice = client();
  const bob = client("bob");
  const other = client("alice", "unrelated");
  const shared = await bob.note(quote, { visibility: "shared" });
  for (const c of [alice, bob, other]) await c.call("record", record("before"));
  for (const c of [alice, alice, client("human:alice")])
    await c.call("forget", { id: shared.id, reject: quote });
  for (const c of [alice, bob, other]) await c.call("record", record("after"));
  assert.equal((await alice.find()).length, 0);
  assert.equal((await bob.find()).length, 3);
  assert.equal((await other.find()).length, 2);
  const rows = await db.all<{ origin: string; basis: string }>(
    "select origin,basis from rejections order by origin",
  );
  assert.deepEqual(
    rows.map(({ origin, basis }) => [origin, basis]),
    [
      ["agent", "agent_reasoning"],
      ["human", "direct_human"],
    ],
  );
});

test("rejection requires an accessible quotation and cannot self-attest", async (t) => {
  const { client } = fixture(t);
  const { note, call } = client();
  const { id } = await note(quote);
  for (const args of [
    { reject: "Send" },
    { reject: "Invented quote" },
    { reject: quote, origin: "human" },
  ]) {
    await assert.rejects(call("forget", { id, ...args }));
  }
  await assert.rejects(client("bob").call("forget", { id, reject: quote }));
  assert.equal((await call("read", { id })).body, quote);
});
