import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createApi } from "../src/api.js";
import { memoryBus } from "../src/bus.js";
import { openDb } from "../src/storage.js";
import type { Api, Doc } from "../src/types.js";

const project = "sandbox/a";
const mirror = "sandbox/b";

async function setup(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = memoryBus();
  const principal = (author: string) =>
    createApi({ db, bus, models: {}, author });
  const alice = principal("alice");
  const bob = principal("bob");
  const observer = principal("observer");
  const join = async (api: Api, harness: string) =>
    (
      (await api.call("join", { project, name: "pagination", harness })) as {
        sessionId: string;
      }
    ).sessionId;
  const from = await join(alice, "claude");
  const to = await join(bob, "codex");
  const sibling = await join(bob, "codex");
  return { db, principal, alice, bob, observer, from, to, sibling };
}

test("mail routes by exact address, not display name or harness", async (t) => {
  const { alice, bob, observer, from, to, sibling } = await setup(t);
  const args = {
    project,
    sessionId: from,
    to,
    body: "pagination clarification",
  };
  const message = (await alice.call("ask", args)) as { id: string };
  assert.deepEqual(
    await bob.call("inbox", { project, sessionId: sibling }),
    [],
  );
  const [received] = (await bob.call("inbox", {
    project,
    sessionId: to,
  })) as Doc[];
  assert.equal(received.id, message.id);
  assert.equal(received.author, "alice");
  assert.equal(received.state, "pending");
  assert.equal(received.harness, "claude");
  await assert.rejects(alice.call("ask", { ...args, to: from }));
  await assert.rejects(observer.call("ask", args));
  await assert.rejects(observer.call("inbox", { project, sessionId: to }));
  await assert.rejects(observer.events(project, to, null, 0));
  await assert.rejects(
    observer.call("read", { project, id: message.id, archived: true }),
  );
  assert.deepEqual(
    await observer.call("find", { project, kind: "message" }),
    [],
  );
  await assert.rejects(bob.call("inbox", { project: mirror, sessionId: to }));
  await assert.rejects(
    bob.call("reply", {
      project,
      sessionId: sibling,
      id: message.id,
      body: "wrong session",
    }),
  );

  const replies = await Promise.allSettled(
    ["omit", "send"].map((body) =>
      bob.call("reply", { project, sessionId: to, id: message.id, body }),
    ),
  );
  assert.equal(replies.filter((r) => r.status === "fulfilled").length, 1);
  assert.deepEqual(await bob.call("inbox", { project, sessionId: to }), []);
  const [reply] = (await alice.call("inbox", {
    project,
    sessionId: from,
  })) as Doc[];
  assert.equal(reply.parentId, message.id);
  assert.equal(reply.kind, "reply");
  assert.equal(reply.recipient, from);
  assert.equal((await alice.events(project, from, "0", 0)).items.length, 1);
  assert.deepEqual(
    await alice.call("inbox", { project, sessionId: from, ack: reply.id }),
    [],
  );
  assert.equal(
    ((await bob.call("read", { project, id: reply.id })) as Doc).state,
    "read",
  );
});

test("duplicate submission yields one delivery; durable cursors paginate after reconnect", async (t) => {
  const { alice, bob, db, from, to, sibling } = await setup(t);
  const start = await bob.events(project, to, null, 0);
  const args = {
    project,
    sessionId: from,
    to,
    body: "check this",
    idempotencyKey: "same-retry",
  };
  const [one, two] = (await Promise.all([
    alice.call("ask", args),
    alice.call("ask", args),
  ])) as { id: string }[];
  assert.equal(one.id, two.id);
  await assert.rejects(alice.call("ask", { ...args, body: "different" }));
  await assert.rejects(alice.call("ask", { ...args, to: sibling }));
  await assert.rejects(alice.call("ask", { ...args, evidence: [from] }));
  const next = (await alice.call("ask", {
    ...args,
    idempotencyKey: "different-key",
  })) as { id: string };
  const reconnected = createApi({
    db,
    bus: memoryBus(),
    models: {},
    author: "bob",
  });
  const page = await reconnected.events(project, to, start.cursor, 0, 1);
  assert.equal(page.hasMore, true);
  assert.deepEqual(
    page.items.map((e) => e.id),
    [one.id],
  );
  assert.deepEqual(Object.keys(page.items[0]).sort(), ["createdAt", "id"]);
  const last = await reconnected.events(project, to, page.cursor, 0, 1);
  assert.equal(last.hasMore, false);
  assert.deepEqual(
    last.items.map((e) => e.id),
    [next.id],
  );
  assert.deepEqual(
    (await reconnected.events(project, to, last.cursor, 0)).items,
    [],
  );
  assert.deepEqual((await reconnected.events(project, to, null, 0)).items, []);
  assert.deepEqual(
    (await reconnected.events(project, sibling, "0", 0)).items,
    [],
  );
});

test("concurrent claim has one winner; stale renewals and expired owners cannot finish", async (t) => {
  const { alice, bob, db, from, to } = await setup(t);
  const { id } = (await alice.call("post", {
    project,
    body: "release",
    title: "Board",
    sessionId: from,
  })) as Doc;
  const contestants = [
    { api: alice, sessionId: from },
    { api: bob, sessionId: to },
  ];
  const race = await Promise.allSettled(
    contestants.map(({ api, sessionId }) =>
      api.call("claim", { project, id, sessionId }),
    ),
  );
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  const thread = (await bob.call("read", { project, id })) as Doc;
  const [winner, other] =
    thread.assignee === from ? contestants : [contestants[1], contestants[0]];
  const renew = {
    project,
    id,
    sessionId: winner.sessionId,
    revision: thread.revision,
    action: "renew",
  };
  const renewed = (await winner.api.call("claim", renew)) as Doc;
  assert.equal(renewed.revision, thread.revision + 1);
  await assert.rejects(winner.api.call("claim", renew));
  await assert.rejects(
    other.api.call("claim", {
      ...renew,
      revision: renewed.revision,
      sessionId: other.sessionId,
      action: "release",
    }),
  );
  await db.all(
    "UPDATE docs SET leaseUntil=? WHERE id=?",
    "2000-01-01T00:00:00.000Z",
    id,
  );
  await assert.rejects(
    winner.api.call("claim", {
      ...renew,
      revision: renewed.revision,
      action: "finish",
    }),
  );
  const taken = (await other.api.call("claim", {
    project,
    id,
    sessionId: other.sessionId,
  })) as Doc;
  const done = (await other.api.call("claim", {
    project,
    id,
    sessionId: other.sessionId,
    action: "finish",
    revision: taken.revision,
  })) as Doc;
  assert.equal(done.state, "done");
  await assert.rejects(
    winner.api.call("claim", { project, id, sessionId: winner.sessionId }),
  );
});

test("muting a board thread is personal; archiving it removes replies from every default view", async (t) => {
  const { alice, bob, observer } = await setup(t);
  const thread = (await alice.call("post", {
    project,
    title: "Design",
    body: "debate",
  })) as Doc;
  const comment = (await bob.call("post", {
    project,
    parentId: thread.id,
    body: "unresolved",
  })) as Doc;
  await bob.call("forget", { project, id: thread.id });
  assert.deepEqual(await bob.call("find", { project, kind: "post" }), []);
  assert.equal(
    ((await observer.call("read", { project, id: comment.id })) as Doc).body,
    "unresolved",
  );
  await alice.call("forget", { project, id: thread.id });
  await assert.rejects(observer.call("read", { project, id: comment.id }));
  assert.deepEqual(
    await observer.call("find", { project, query: "unresolved", mode: "grep" }),
    [],
  );
  assert.equal(
    (
      (await observer.call("read", {
        project,
        id: comment.id,
        archived: true,
      })) as Doc
    ).body,
    "unresolved",
  );
});

test("do not publish private references or label agent paraphrases as human speech", async (t) => {
  const { principal, alice, from, to } = await setup(t);
  const human = principal("human:alice");
  const privateFact = (await human.call("remember", {
    project,
    title: "intent",
    body: "private",
  })) as Doc;
  const evidence = [privateFact.id];
  await assert.rejects(
    alice.call("post", {
      project,
      title: "decision",
      body: "implement",
      evidence,
    }),
  );
  await assert.rejects(
    alice.call("ask", {
      project,
      sessionId: from,
      to,
      body: "implement",
      evidence,
    }),
  );
  const derived = (await alice.call("remember", {
    project,
    title: "decision",
    body: "implement",
    evidence,
  })) as Doc;
  assert.equal(privateFact.basis, "direct_human");
  assert.equal(derived.basis, "human_cited");
  assert.equal(derived.origin, "agent");
  assert.equal(derived.author, "alice");
  assert.deepEqual(derived.evidence, evidence);
});

test("muted mail and replayed submission stay out of inbox, events and resumed session", async (t) => {
  const { alice, bob, from, to } = await setup(t);
  const request = {
    project,
    sessionId: from,
    to,
    body: "old question",
    idempotencyKey: "retry",
  };
  const { id } = (await alice.call("ask", request)) as Doc;
  await bob.call("forget", { project, id });
  await alice.call("ask", request);
  assert.deepEqual(await bob.call("inbox", { project, sessionId: to }), []);
  assert.deepEqual((await bob.events(project, to, "0", 0)).items, []);
  const joined = (await bob.call("join", {
    project,
    sessionId: to,
    harness: "codex",
    name: "resumed",
  })) as { inbox: Doc[] };
  assert.deepEqual(joined.inbox, []);
  assert.equal(
    ((await alice.call("read", { project, id })) as Doc).body,
    request.body,
  );
});

test("refresh retains the current task and returns an untruncated private handoff", async (t) => {
  const { alice, from } = await setup(t);
  const resume = {
    project,
    name: "paging",
    harness: "claude",
    sessionId: from,
  };
  await alice.call("join", { ...resume, body: "Release cursor changes" });
  const body = "Previous context. ".repeat(130) + "Next: review the migration.";
  await alice.call("handoff", { project, sessionId: from, body });
  const refresh = (await alice.call("join", resume)) as { handoff: Doc };
  assert.equal(
    ((await alice.call("read", { project, id: from })) as Doc).body,
    "Release cursor changes",
  );
  assert.equal(refresh.handoff.body, body);
  await alice.call("join", { ...resume, body: "Check release" });
  assert.equal(
    ((await alice.call("read", { project, id: from })) as Doc).body,
    "Check release",
  );
});

for (const action of ["mute", "archive"]) {
  test(`cannot reply after ${action} of the caller session`, async (t) => {
    const { alice, bob, from, to } = await setup(t);
    const { id } = (await alice.call("ask", {
      project,
      sessionId: from,
      to,
      body: "Still active?",
    })) as Doc;
    await (action === "mute" ? bob : alice).call("forget", {
      project,
      id: from,
    });
    await assert.rejects(
      bob.call("reply", { project, sessionId: to, id, body: "Yes" }),
    );
    const question = (await alice.call("read", {
      project,
      id,
      archived: true,
    })) as Doc;
    assert.equal(question.state, "pending");
    assert.deepEqual(await alice.call("find", { project, kind: "reply" }), []);
  });
}
