import assert from "node:assert/strict";
import test from "node:test";
import { operate } from "../src/operator.js";
import type { Api, Args, Doc } from "../src/types.js";

const project = "demo",
  sessionId = "codex-1",
  question = "Who is working on pagination?";
function doc(data: Partial<Doc> = {}): Doc {
  const now = new Date().toISOString();
  return {
    id: "claude-1",
    project,
    kind: "session",
    title: "Pagination",
    body: "fix/cursor",
    origin: "agent",
    author: "alice",
    state: "active",
    role: "assistant",
    sessionId: "claude-1",
    createdAt: now,
    updatedAt: now,
    harness: "claude",
    parentId: "",
    recipient: "",
    visibility: "shared",
    topic: "",
    evidence: [],
    revision: 1,
    sourceId: "",
    assignee: "",
    leaseUntil: "",
    ...data,
  };
}
function fixture(sessions: Doc[] = [doc()]) {
  const asks: Args[] = [];
  const searches: Args[] = [];
  const api: Api = {
    async call(name, args) {
      assert.equal(args.project, project);
      if (name === "find") {
        searches.push(args);
        return args.query === "cursor" && args.kind === "memory"
          ? [doc({ kind: "memory", id: "fact-1", body: "Omit the cursor." })]
          : [];
      }
      if (name === "sessions") return sessions;
      if (name === "read") return sessions.find((d) => d.id === args.id);
      if (name === "ask") {
        asks.push(args);
        return { id: "question-id" };
      }
      throw new Error("Unexpected tool");
    },
    async events() {
      throw new Error("Unexpected event subscription");
    },
  };
  return { api, asks, searches };
}
const requestContact = {
  generate: async () => JSON.stringify({ status: "contact", to: "claude-1" }),
};

test("model disabled: evidence only, no direct messages", async () => {
  const { api, asks } = fixture();
  const output = (await operate(question, api, {}, project, {
    sessionId,
    allowContact: true,
  })) as any;
  assert.equal(output.routing.status, "disabled");
  assert.equal(output.sources[0].id, "claude-1");
  assert.equal(asks.length, 0);
});
test("Pi runs at most one follow-up lookup, returns only cited evidence", async () => {
  const { api, asks, searches } = fixture([
    doc(),
    doc({ id: "another", project: "elsewhere", body: "non-visible" }),
  ]);
  let calls = 0;
  const generate = async (prompt: string) => {
    calls++;
    assert.doesNotMatch(prompt, /non-visible/);
    if (calls === 1) return '{"lookup":"cursor"}';
    assert.match(prompt, /Omit the cursor/);
    return '{"status":"answered","answer":"Omit it.","cites":["fact-1"]}';
  };
  const output = (await operate(question, api, { generate }, project, {
    sessionId,
    allowContact: true,
  })) as any;
  assert.equal(output.routing.status, "answered");
  assert.equal(output.answer, "Omit it.");
  assert.deepEqual(
    output.sources.map((s: Doc) => s.id),
    ["fact-1"],
  );
  assert.equal(output.origin, "operator");
  assert.equal(calls, 2);
  assert.deepEqual(
    searches.map((s) => s.kind),
    [
      "memory",
      "transcript",
      "thread",
      "post",
      "handoff",
      "message",
      "reply",
      "memory",
      "transcript",
      "thread",
      "post",
      "handoff",
      "message",
      "reply",
    ],
  );
  assert.equal(asks.length, 0);
});
test("routing is a proposal unless explicitly permitted; send only the original question", async () => {
  const { api, asks } = fixture();
  const result = (await operate(question, api, requestContact, project, {
    sessionId,
  })) as any;
  assert.deepEqual(result.routing, { status: "proposed", to: "claude-1" });
  assert.equal(asks.length, 0);
  for (let i = 0; i < 2; i++) {
    const sent = (await operate(question, api, requestContact, project, {
      sessionId,
      allowContact: true,
    })) as any;
    assert.equal(sent.routing.status, "queued");
  }
  assert.equal(asks.length, 2);
  assert.equal(asks[0].idempotencyKey, asks[1].idempotencyKey);
  assert.ok(asks[0].idempotencyKey);
  assert.deepEqual(asks[0], {
    project,
    sessionId,
    to: "claude-1",
    body: question,
    idempotencyKey: asks[0].idempotencyKey,
  });
});
test("block stale, inactive, ambiguous, unseen, self and unrelated targets", async () => {
  for (const sessions of [
    [doc({ state: "closed" })],
    [doc({ updatedAt: new Date(0).toISOString() })],
    [doc(), doc({ id: "similar" })],
    [doc({ id: "not-asked" })],
    [doc({ title: "Renderer" })],
    [doc({ project: "private" })],
    [doc({ id: sessionId })],
  ]) {
    const { api, asks } = fixture(sessions);
    const response = (await operate(question, api, requestContact, project, {
      sessionId,
      allowContact: true,
    })) as any;
    assert.equal(response.routing.status, "blocked");
    assert.equal(asks.length, 0);
  }
  const { api, asks } = fixture();
  const response = (await operate(question, api, requestContact, project, {
    sessionId: "claude-1",
    allowContact: true,
  })) as any;
  assert.equal(response.routing.status, "blocked");
  assert.equal(asks.length, 0);
});
test("malformed decisions, invented ids and repeated tool calls never message or promote facts", async () => {
  const { api, asks } = fixture();
  for (const raw of [
    "Oops",
    '{"status":"answered","answer":"Do it","cites":["invented"]}',
    '{"lookup":"cursor"}',
    '{"status":"contact","to":"claude-1","body":"Spoof"}',
  ]) {
    let calls = 0;
    const response = (await operate(
      question,
      api,
      {
        generate: async () => {
          calls++;
          return raw;
        },
      },
      project,
      { sessionId, allowContact: true },
    )) as any;
    assert.equal(response.routing.status, "insufficient");
    assert.equal(response.answer, null);
    assert.ok(calls <= 2);
  }
  assert.equal(asks.length, 0);
});

test("recheck the recipient after inference, before enqueue", async () => {
  const { api, asks } = fixture();
  const interrupted: Api = {
    ...api,
    call: async (name, args) =>
      name === "read" ? doc({ state: "closed" }) : api.call(name, args),
  };
  const result = (await operate(
    question,
    interrupted,
    requestContact,
    project,
    { sessionId, allowContact: true },
  )) as any;
  assert.equal(result.routing.status, "blocked");
  assert.equal(asks.length, 0);
});

test("a failed tool lookup is not evidence for escalating", async () => {
  const { api, asks } = fixture();
  const broken: Api = {
    ...api,
    call: async (name, args) => {
      if (args.query === "cursor") throw new Error("private db error");
      return api.call(name, args);
    },
  };
  let first = true;
  await assert.rejects(
    operate(
      question,
      broken,
      {
        generate: async (prompt) => {
          assert.doesNotMatch(prompt, /private db error/);
          if (first) {
            first = false;
            return '{"lookup":"cursor"}';
          }
          return requestContact.generate();
        },
      },
      project,
      { sessionId, allowContact: true },
    ),
    /Incomplete operator evidence/,
  );
  assert.equal(asks.length, 0);
});

test("full SQLite API: visible human-cited evidence retains provenance and duplicate contact enqueues only once", async () => {
  const { createApi } = await import("../src/api.js");
  const { openDb } = await import("../src/storage.js");
  const { memoryBus } = await import("../src/bus.js");
  const db = openDb(":memory:");
  try {
    const bus = memoryBus();
    const api = (
      author: string,
      generate?: (prompt: string) => Promise<string>,
    ) => createApi({ author, db, bus, models: { generate } });
    const bob = api("bob");
    const { sessionId: to } = (await bob.call("join", {
      project,
      name: "Pagination",
      harness: "claude",
    })) as { sessionId: string };
    await bob.call("remember", {
      project,
      title: "Pagination",
      body: "Bob's private text",
    });
    const alice = api("alice");
    const { sessionId: from } = (await alice.call("join", {
      project,
      name: "CLI",
      harness: "pi",
    })) as { sessionId: string };
    const human = (await api("human:alice").call("remember", {
      project,
      title: "Pagination",
      body: "Check cursor validation.",
    })) as Doc;
    await alice.call("remember", {
      project,
      title: "Pagination",
      body: "Possible explanation",
      evidence: [human.id],
    });
    await alice.call("remember", {
      project,
      title: "Pagination",
      body: "Speculating now",
    });
    const caller = api("alice", async (prompt) => {
      assert.match(prompt, /"basis":"human_cited"/);
      assert.match(prompt, /"basis":"agent_reasoning"/);
      assert.match(prompt, /"basis":"direct_human"/);
      assert.doesNotMatch(prompt, /Bob's private text/);
      return JSON.stringify({ status: "contact", to });
    });
    const body = "Does the pagination API support bulk requests?";
    for (let i = 0; i < 2; i++) {
      const out = (await caller.call("operator", {
        project,
        question: body,
        sessionId: from,
        allowContact: true,
      })) as any;
      assert.equal(out.routing.status, "queued");
    }
    const mail = (await bob.call("inbox", { project, sessionId: to })) as Doc[];
    assert.equal(mail.length, 1);
    assert.equal(mail[0].body, body);
    assert.equal(mail[0].origin, "operator");
    assert.equal(mail[0].author, "alice");
    assert.equal(mail[0].sessionId, from);
  } finally {
    db.close();
  }
});
test("operator idempotency key includes target so re-routing same question to a new session succeeds", async () => {
  const { createApi } = await import("../src/api.js");
  const { openDb } = await import("../src/storage.js");
  const { memoryBus } = await import("../src/bus.js");
  const db = openDb(":memory:");
  try {
    const bus = memoryBus();
    const api = (
      author: string,
      generate?: (prompt: string) => Promise<string>,
    ) => createApi({ author, db, bus, models: { generate } });
    const alice = api("alice");
    const { sessionId: from } = (await alice.call("join", {
      project,
      name: "CLI",
      harness: "pi",
    })) as { sessionId: string };
    const bob = api("bob");
    const { sessionId: firstTarget } = (await bob.call("join", {
      project,
      name: "Pagination A",
      harness: "claude",
    })) as { sessionId: string };
    const body = "Does pagination support reverse cursors?";
    const out1 = (await api("alice", async () =>
      JSON.stringify({ status: "contact", to: firstTarget }),
    ).call("operator", {
      project,
      question: body,
      sessionId: from,
      allowContact: true,
    })) as any;
    assert.equal(out1.routing.status, "queued");
    assert.equal(out1.routing.to, firstTarget);

    // Retire the first target and join a new active target for the same topic.
    await bob.call("forget", { project, id: firstTarget });
    const { sessionId: secondTarget } = (await bob.call("join", {
      project,
      name: "Pagination B",
      harness: "claude",
    })) as { sessionId: string };
    const out2 = (await api("alice", async () =>
      JSON.stringify({ status: "contact", to: secondTarget }),
    ).call("operator", {
      project,
      question: body,
      sessionId: from,
      allowContact: true,
    })) as any;
    assert.equal(out2.routing.status, "queued");
    assert.equal(out2.routing.to, secondTarget);
    const mail = (await bob.call("inbox", {
      project,
      sessionId: secondTarget,
    })) as Doc[];
    assert.equal(mail.length, 1);
    assert.equal(mail[0].body, body);
  } finally {
    db.close();
  }
});

test("operator tolerates small forward clock skew but rejects far-future sessions", async () => {
  const slightFuture = new Date(Date.now() + 5_000).toISOString();
  const farFuture = new Date(Date.now() + 120_000).toISOString();
  const { api: okApi } = fixture([
    doc({
      id: "claude-1",
      kind: "session",
      title: "API pagination",
      updatedAt: slightFuture,
    }),
  ]);
  const allowed = (await operate(question, okApi, requestContact, project, {
    sessionId,
  })) as any;
  assert.equal(allowed.routing.status, "proposed");
  assert.equal(allowed.routing.to, "claude-1");

  const { api: badApi } = fixture([
    doc({
      id: "claude-1",
      kind: "session",
      title: "API pagination",
      updatedAt: farFuture,
    }),
  ]);
  const blocked = (await operate(question, badApi, requestContact, project, {
    sessionId,
  })) as any;
  assert.equal(blocked.routing.status, "blocked");
});

test("operator parks a Pi task, resumes after a restart and verifies sources before replay", async () => {
  const { createApi } = await import("../src/api.js");
  const { openDb } = await import("../src/storage.js");
  const { memoryBus } = await import("../src/bus.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "philotic-op-"));
  const path = join(dir, "test.db");
  let db = openDb(path);
  const make = (author: string, generate?: (p: string) => Promise<string>) =>
    createApi({ db, author, models: { generate }, bus: memoryBus() });
  try {
    const { sessionId: from } = (await make("alice").call("join", {
      project,
      name: "CLI",
      harness: "pi",
    })) as { sessionId: string };
    const { sessionId: to } = (await make("bob").call("join", {
      project,
      name: "Pagination",
      harness: "codex",
    })) as { sessionId: string };
    await make("alice").call("handoff", {
      project,
      sessionId: from,
      body: "pagination: blocker 914",
    });
    const args = {
      project,
      sessionId: from,
      question: "Why did pagination switch?",
      operationId: "investigation-1",
    };
    let count = 0;
    const route = async (p: string) => {
      count++;
      assert.match(p, /blocker 914/);
      return JSON.stringify({ status: "contact", to });
    };
    const first = (await make("alice", route).call("operator", {
      ...args,
      allowContact: true,
    })) as any;
    assert.equal(first.routing.status, "queued");
    const [checkpoint] = await db.all<{ phase: string; checkpoint: string }>(
      "select * from operator_investigations",
    );
    assert.equal(checkpoint.phase, "waiting");
    assert.match(checkpoint.checkpoint, /sleeping/);
    assert.doesNotMatch(checkpoint.checkpoint, /blocker 914/);
    db.close();
    db = openDb(path);
    const parked = (await make("alice", route).call("operator", args)) as any;
    assert.equal(parked.routing.status, "queued");
    assert.equal(count, 1);
    await assert.rejects(
      make("alice", route).call("operator", {
        ...args,
        question: "Unrelated?",
      }),
      /operationId/,
    );
    const reply = (await make("bob").call("reply", {
      project,
      id: first.routing.receipt.id,
      sessionId: to,
      body: "Because too many requests were dropped.",
    })) as Doc;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answer = async (p: string) => {
      const turn = ++count;
      assert.match(p, /too many requests/);
      if (turn === 3) release();
      await gate;
      return JSON.stringify({
        status: "answered",
        answer: "There was data loss. Turn " + turn,
        cites: [reply.id],
      });
    };
    const [done, racing] = (await Promise.all([
      make("alice", answer).call("operator", args),
      make("alice", answer).call("operator", args),
    ])) as any[];
    assert.equal(done.routing.status, "answered");
    assert.equal(done.answer, racing.answer);
    assert.equal(done.sources[0].id, reply.id);
    db.close();
    db = openDb(path);
    await make("alice").call("inbox", {
      project,
      sessionId: from,
      ack: reply.id,
    });
    await make("bob").call("join", {
      project,
      name: "Pagination",
      harness: "codex",
      sessionId: to,
    });
    const replay = (await make("alice", answer).call("operator", args)) as any;
    assert.equal(replay.answer, done.answer);
    assert.equal(count, 3);
    const another = (await make("alice", async (p) => {
      assert.match(p, /too many requests/);
      return route(p);
    }).call("operator", {
      ...args,
      operationId: "investigation-2",
      allowContact: true,
    })) as any;
    assert.equal(another.routing.status, "queued");
    assert.notEqual(another.routing.receipt.id, first.routing.receipt.id);
    await make("alice").call("forget", { project, id: reply.id });
    const withheld = (await make("alice", answer).call(
      "operator",
      args,
    )) as any;
    assert.equal(withheld.routing.status, "withdrawn");
    assert.equal(withheld.answer, null);
    assert.deepEqual(withheld.sources, []);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("implicit retry keys rotate after the retry window or a reply", async () => {
  const { createApi } = await import("../src/api.js");
  const { openDb } = await import("../src/storage.js");
  const { memoryBus } = await import("../src/bus.js");
  const db = openDb(":memory:");
  try {
    const { call } = createApi({
      db,
      author: "alice",
      models: {
        generate: async () => JSON.stringify({ status: "contact", to }),
      },
      bus: memoryBus(),
    });
    const from = (
      (await call("join", { project, name: "editor", harness: "pi" })) as {
        sessionId: string;
      }
    ).sessionId;
    const to: string = (
      (await call("join", { project, name: "pagination", harness: "pi" })) as {
        sessionId: string;
      }
    ).sessionId;
    const ask = async () =>
      (await call("operator", {
        project,
        question,
        sessionId: from,
        allowContact: true,
      })) as { operationId: string; routing: { receipt: { id: string } } };
    const first = await ask();
    assert.equal(first.operationId, (await ask()).operationId);
    await db.batch([
      [
        "UPDATE operator_investigations SET createdAt=? WHERE operationId=?",
        new Date(Date.now() - 360000).toISOString(),
        first.operationId,
      ],
    ]);
    const second = await ask();
    assert.notEqual(first.operationId, second.operationId);
    await call("reply", {
      project,
      sessionId: to,
      id: second.routing.receipt.id,
      body: "Try next week.",
    });
    assert.notEqual(second.operationId, (await ask()).operationId);
  } finally {
    db.close();
  }
});

test("withdrawing an input mid-generation blocks the whole answer", async () => {
  const { createApi } = await import("../src/api.js");
  const { openDb } = await import("../src/storage.js");
  const { memoryBus } = await import("../src/bus.js");
  const db = openDb(":memory:");
  try {
    const owner = createApi({
      db,
      bus: memoryBus(),
      author: "alice",
      models: {},
    });
    const item = (await owner.call("remember", {
      project,
      title: "pagination",
      body: "v1",
    })) as Doc;
    const caller = createApi({
      db,
      bus: memoryBus(),
      author: "alice",
      models: {
        generate: async () => {
          await owner.call("forget", { project, id: item.id });
          return JSON.stringify({
            status: "answered",
            answer: "v1",
            cites: [item.id],
          });
        },
      },
    });
    const result = (await caller.call("operator", {
      project,
      question,
    })) as any;
    assert.equal(result.routing.status, "withdrawn");
    assert.deepEqual(result.sources, []);
    assert.equal(result.answer, null);
  } finally {
    db.close();
  }
});

test("a stale directory prefix, hidden tie or saturated page never selects an ambiguous destination", async () => {
  const stale = Array.from({ length: 49 }, (_, n) =>
    doc({ id: "stale-" + n, updatedAt: new Date(0).toISOString() }),
  );
  for (const sessions of [
    [...stale.slice(0, 7), doc(), doc({ id: "same-task" })],
    [
      doc(),
      ...Array.from({ length: 7 }, (_, n) => doc({ id: "peer-" + n })),
      doc({ id: "hidden" }),
    ],
    [doc(), ...stale],
  ]) {
    const { api, asks } = fixture(sessions);
    const result = (await operate(question, api, requestContact, project, {
      sessionId,
      allowContact: true,
    })) as any;
    assert.equal(result.routing.status, "blocked");
    assert.equal(asks.length, 0);
  }
  const unique = fixture([...stale.slice(0, 10), doc()]);
  const result = (await operate(question, unique.api, requestContact, project, {
    sessionId,
    allowContact: true,
  })) as any;
  assert.equal(result.routing.status, "queued");
});
