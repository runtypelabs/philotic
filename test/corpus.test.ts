import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createApi } from "../src/api.js";
import { memoryBus } from "../src/bus.js";
import { openDb } from "../src/storage.js";
import type { Args, Doc, Models } from "../src/types.js";

function fixture(t: TestContext, models: Models = {}) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = memoryBus();
  return (author = "alice", project = "demo") => {
    const api = createApi({ db, bus, author, models });
    const call = <T = Doc>(name: string, args: Args = {}) =>
      api.call(name, { project, ...args }) as Promise<T>;
    return {
      call,
      note: (body: string, options: Args = {}) =>
        call("remember", { title: "Convention", body, ...options }),
      find: (filters: Args = {}) => call<Doc[]>("find", filters),
      record: (sourceId: string, options: Args = {}) =>
        call<{ id: string; state: string }>("record", {
          harness: "pi",
          sessionId: "historical",
          sourceId,
          body: "event " + sourceId,
          role: "user",
          ...options,
        }),
    };
  };
}

test("FTS matches any word; grep matches literal punctuation; read keeps the full text", async (t) => {
  const { note, find, call } = fixture(t)();
  const body = "boilerplate ".repeat(400) + "Unicode café: 100%_v4.1 [x].\n";
  const doc = await note(body);
  await note("Unicode 100abc_v4.1 [x].");
  const hits = await find({ query: "absent café" });
  assert.deepEqual(
    hits.map((h) => h.id),
    [doc.id],
  );
  assert.ok(hits[0].body.includes("café"));
  assert.ok(hits[0].body.length < body.length);
  assert.equal((await call("read", { id: doc.id })).body, body);
  for (const query of ["100%_V4.1 [x]", "%_"]) {
    const literal = await find({ mode: "grep", query });
    assert.deepEqual(
      literal.map((h) => h.id),
      [doc.id],
    );
    assert.match(literal[0].body, /100%_v4/);
  }
});

test("correct a topic without mutating historical evidence or accepting stale writes", async (t) => {
  const { note, find, call } = fixture(t)();
  const v1 = await note("Use oldmethod", { topic: "migration" });
  await assert.rejects(note("An unrelated decision", { topic: v1.topic }));
  await assert.rejects(
    note("Wrong topic", { topic: "different", supersedes: v1.id }),
  );
  const v2 = await note("Use newmethod", { supersedes: v1.id });
  assert.deepEqual(
    [v2.topic, v2.parentId, v2.revision],
    ["migration", v1.id, 2],
  );
  await assert.rejects(note("Stale correction", { supersedes: v1.id }));
  assert.deepEqual(await find({ query: "oldmethod" }), []);
  await assert.rejects(call("read", { id: v1.id }));
  const old = await call("read", { id: v1.id, archived: true });
  assert.equal(old.state, "superseded");
  assert.equal(old.body, v1.body);
  assert.deepEqual(
    (await find()).map((h) => h.id),
    [v2.id],
  );
});

test("corrections inherit sharing unless the writer narrows the audience", async (t) => {
  const client = fixture(t);
  const alice = client();
  const bob = client("bob");
  const original = await alice.note("Team guidance", { visibility: "shared" });
  const shared = await alice.note("Updated guidance", {
    supersedes: original.id,
  });
  assert.equal(shared.visibility, "shared");
  assert.equal((await bob.call("read", { id: shared.id })).body, shared.body);

  const privateNote = await alice.note("Personal reminder", {
    supersedes: shared.id,
    visibility: "private",
  });
  assert.equal(privateNote.visibility, "private");
  assert.deepEqual(await bob.find(), []);
  await assert.rejects(
    bob.call("read", { id: privateNote.id, archived: true }),
  );
  assert.equal(
    (await bob.call("read", { id: shared.id, archived: true })).body,
    shared.body,
  );
});

test("concurrent corrections cannot fork an unkeyed fact", async (t) => {
  const { note, find } = fixture(t)();
  const initial = await note("outdated");
  const results = await Promise.allSettled(
    ["first", "second"].map((body) => note(body, { supersedes: initial.id })),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const active = await find();
  assert.equal(active.length, 1);
  assert.equal(active[0].parentId, initial.id);
});

test("forget archives your own memory and mutes another person's only for you", async (t) => {
  const client = fixture(t);
  const alice = client(),
    bob = client("bob"),
    other = client("alice", "other");
  const shared = await alice.note("shared fact", { visibility: "shared" });
  const priv = await alice.note("private fact");
  assert.deepEqual(
    (await bob.find()).map((d) => d.id),
    [shared.id],
  );
  assert.deepEqual(await other.find(), []);
  for (const id of [shared.id, priv.id]) {
    await assert.rejects(other.call("read", { id, archived: true }));
    await assert.rejects(other.call("forget", { id }));
  }
  await assert.rejects(bob.call("read", { id: priv.id, archived: true }));
  await assert.rejects(bob.note("changed", { supersedes: shared.id }));
  await bob.call("forget", { id: shared.id, reason: "not applicable" });
  await assert.rejects(bob.call("read", { id: shared.id }));
  assert.deepEqual(await bob.find({ query: "shared" }), []);
  assert.equal(
    (await alice.call("read", { id: shared.id })).body,
    "shared fact",
  );
  await alice.call("forget", { id: shared.id });
  assert.deepEqual(
    await client("charlie").find({ mode: "grep", query: "shared" }),
    [],
  );
  assert.equal(
    (await alice.call("read", { id: shared.id, archived: true })).state,
    "archived",
  );
});

test("a human statement, an agent citing it and a replay labeled user are distinct", async (t) => {
  const client = fixture(t);
  const alice = client(),
    human = client("human:alice");
  const statement = await human.note("Omit empty values");
  const report = await alice.note("Omit empty values in CLI", {
    evidence: [statement.id],
  });
  const replay = await human.record("42", { role: "user" });
  const imported = await alice.call("read", { id: replay.id });
  const inference = await alice.note("Agent inference", {
    evidence: [replay.id],
  });
  assert.deepEqual(
    [statement.author, statement.origin, statement.basis],
    ["alice", "human", "direct_human"],
  );
  assert.deepEqual(
    [report.author, report.origin, report.basis],
    ["alice", "agent", "human_cited"],
  );
  assert.deepEqual(
    [imported.role, imported.origin, imported.basis],
    ["user", "unknown", "unverified"],
  );
  assert.equal(inference.basis, "agent_reasoning");
  assert.deepEqual(
    (await alice.find({ origin: "human" })).map((d) => d.id),
    [statement.id],
  );
  await assert.rejects(alice.note("False attribution", { origin: "human" }));
  await assert.rejects(
    alice.note("Private citation", {
      visibility: "shared",
      evidence: [statement.id],
    }),
  );
});

test("an agent updating a session does not inherit human attribution", async (t) => {
  const client = fixture(t);
  const alice = client();
  const { sessionId } = await client("human:alice").call("join", {
    harness: "pi",
    name: "First",
  });
  await alice.call("join", {
    sessionId,
    harness: "pi",
    name: "Updated by agent",
  });
  const cite = await alice.note("Cites current session", {
    evidence: [sessionId],
  });
  assert.notEqual(cite.basis, "human_cited");
});

test("transcript windows respect harness, principal, project and session, including on replay", async (t) => {
  const client = fixture(t);
  const { record, call, find } = client();
  const before = await record("1", { role: "assistant" });
  await record("1", { harness: "codex" });
  await client("alice", "other").record("1");
  await record("1", { sessionId: "different" });
  await client("bob").record("1");
  const hit = await record("2", { body: "  draft\n  " });
  const after = await record("3", { role: "tool_result" });
  const around = () => call<Doc[]>("window", { id: hit.id, radius: 5 });
  assert.deepEqual(
    (await around()).map((d) => d.id),
    [before.id, hit.id, after.id],
  );
  assert.equal((await around())[1].body, "  draft\n  ");
  assert.equal(
    (await find({ kind: "transcript", role: "tool_result" }))[0].origin,
    "tool",
  );
  await assert.rejects(client("bob").call("window", { id: hit.id }));
  await assert.rejects(record("2", { body: "rewritten" }));
  await call("forget", { id: before.id });
  assert.equal((await record("1", { role: "assistant" })).state, "archived");
  assert.deepEqual(
    (await around()).map((d) => d.id),
    [hit.id, after.id],
  );
  await assert.rejects(call("window", { id: before.id }));
});

test("only the latest unforgotten checkpoint follows a resumed session", async (t) => {
  const client = fixture(t),
    { call, find } = client();
  const input = { name: "Importer", harness: "codex" };
  const { sessionId } = await call("join", input);
  const resume = () =>
    call<{ handoff: Doc | null }>("join", { ...input, sessionId });
  const first = await call("handoff", { sessionId, body: "Run tests" });
  const second = await call("handoff", { sessionId, body: "Review failures" });
  assert.equal((await resume()).handoff?.id, second.id);
  assert.deepEqual(await find({ kind: "memory" }), []);
  await assert.rejects(call("read", { id: first.id }));
  await assert.rejects(client("bob").call("join", { ...input, sessionId }));
  await call("forget", { id: second.id });
  assert.equal((await resume()).handoff, null);
});

test("scope and forget filters run before optional inference", async (t) => {
  const inputs: string[] = [];
  const client = fixture(t, {
    embed: async (texts) => {
      inputs.push(...texts);
      return texts.map(() => [1, 2]);
    },
  });
  const { note, find, call } = client();
  await client("bob").note("otherprincipal");
  await client("alice", "other").note("otherproject");
  const forgotten = await note("forgotten");
  await call("forget", { id: forgotten.id });
  const current = await note("current");
  const filters = { query: "convention" };
  await find(filters);
  assert.equal(inputs.length, 0);
  assert.deepEqual(
    (await find({ ...filters, mode: "embedding" })).map((d) => d.id),
    [current.id],
  );
  assert.match(inputs.join(" "), /current/);
  assert.doesNotMatch(
    inputs.join(" "),
    /otherprincipal|otherproject|forgotten/,
  );
});

test("retiring evidence also removes dependent facts and checkpoints from normal recall", async (t) => {
  const client = fixture(t),
    a = client();
  const original = await a.note("Bring the chart");
  const indirect = await a.note("Pack a map", { evidence: [original.id] });
  const { sessionId } = await a.call("join", { name: "notes", harness: "pi" });
  const checkpoint = await a.call("handoff", {
    sessionId,
    body: "Review the chart",
    evidence: [indirect.id],
  });
  await a.call("forget", { id: original.id });
  await assert.rejects(a.call("read", { id: indirect.id }));
  await assert.rejects(a.call("read", { id: checkpoint.id }));
  assert.equal((await a.find({ query: "chart" })).length, 0);
  const next = await a.call("handoff", { sessionId, body: "Start fresh" });
  assert.equal(next.revision, 2);
  assert.equal(
    (await a.call("read", { id: indirect.id, archived: true })).body,
    "Pack a map",
  );
});

test("contrast independent hypotheses on the same authorized corpus without model calls", async (t) => {
  const client = fixture(t);
  const { call, note } = client();
  const visible = await note("rejected product 1.4.0");
  await client("bob").note("accepted product 1.4.0");
  const { groups, unique } = await call<{
    groups: { hits: { id: string }[] }[];
    unique: number;
  }>("investigate", {
    probes: [
      { label: "release", mode: "grep", query: "1.4.0" },
      { label: "positive", query: "accepted" },
      { label: "negative", query: "rejected" },
    ],
  });
  assert.equal(unique, 1);
  assert.deepEqual(
    groups.map((g) => g.hits.map((h) => h.id)),
    [[visible.id], [], [visible.id]],
  );
});
