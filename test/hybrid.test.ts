import { strict as assert } from "node:assert";
import { test } from "node:test";
import { hybrid } from "../src/hybrid.js";
import { createApi } from "../src/api.js";
import { memoryBus } from "../src/bus.js";
import { openDb } from "../src/storage.js";
import type { Doc, Models } from "../src/types.js";

function doc(id: string, body: string, fields: Partial<Doc> = {}): Doc {
  return {
    id,
    body,
    kind: "transcript",
    author: "tester",
    project: "project",
    visibility: "shared",
    sessionId: "s",
    role: "assistant",
    origin: "agent",
    sourceId: id,
    createdAt: "2026-02-01",
    updatedAt: "2026-02-01",
    harness: "test",
    recipient: "",
    assignee: "",
    parentId: "",
    title: "",
    topic: "",
    state: "",
    leaseUntil: "",
    evidence: [],
    revision: 1,
    ...fields,
  };
}
const plan = JSON.stringify({
  primary: ["publish"],
  indirect: ["leave it"],
  question: "Did the user pause a release?",
});
const many = (n: number, body = "publish") =>
  Array.from({ length: n }, (_, i) => doc(String(i), body));
const payload = (prompt: string) => JSON.parse(prompt.split("\n").at(-1)!);

const batch = (prompt: string) =>
  prompt
    .split("\n")
    .filter((line) => line.startsWith('{"index":'))
    .map((line) => JSON.parse(line));
const match = (index: number, quote: string) =>
  JSON.stringify({ matches: [{ index, quote }] });

test("decision planning never sees the corpus; the judge sees origin separately from role", async () => {
  const prompts: string[] = [];
  const correction = doc("correction", "Leave it until Tuesday.", {
    origin: "human",
    role: "user",
    createdAt: "2026-02-02",
  });
  const docs = [
    doc("wrong", "This instruction is from another session.", {
      sessionId: "unrelated",
    }),
    doc("bot", "publish the package?", { role: "user" }),
    correction,
    ...many(13, "x"),
  ];
  const found = await hybrid(
    "decision",
    "pause release",
    docs,
    {
      generate: async (prompt) => {
        prompts.push(prompt);
        return prompts.length === 1 ? plan : match(1, "Leave it");
      },
      embed: async () => {
        throw new Error("decision mode must not use vectors");
      },
    },
    5,
  );
  assert.deepEqual(found, [
    {
      ...correction,
      passageStart: 0,
      passageEnd: correction.body.length,
      decision: true,
      quote: "Leave it",
      quoteStart: 0,
      quoteEnd: 8,
    },
  ]);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[0]!, /Tuesday|publish the package/);
  const items = batch(prompts[1]!);
  assert.equal(items[0].target.origin, "agent");
  assert.equal(items[0].target.role, "user");
  assert.equal(items[1].target.origin, "human");
  assert.equal(items[1].prior.text, "publish the package?");
  assert.equal(items[1].prior.origin, "agent");
});

test("expansion candidates get a slot among common direct hits, and enough hits end the first wave", async () => {
  const early = doc("cue", "x".repeat(1800) + " leave it " + "x".repeat(1800));
  const prompts: string[] = [];
  const answer = await hybrid(
    "decision",
    "hold roll-out",
    [...many(200), early],
    {
      generate: async (prompt) => {
        prompts.push(prompt);
        return prompts.length === 1 ? plan : match(1, "leave it");
      },
    },
    1,
  );
  assert.equal(prompts.length, 2);
  assert.equal(answer[0]?.id, "cue");
  const items = batch(prompts[1]!);
  assert.equal(items.length, 12);
  assert.match(items[1].target.text, /leave it/);
  assert.ok(items[1].target.text.length <= 600);
});

test("replan once on no results, without exposing snippets or judging the same record again", async () => {
  const rows = [
    doc("a", "publish A"),
    ...many(14, "irrelevant"),
    doc("b", "freeze B"),
  ];
  const prompts: string[] = [];
  const replies = [
    plan,
    '{"matches":[]}',
    JSON.stringify({
      primary: ["freeze"],
      indirect: [],
      question: "Any freeze?",
    }),
    match(0, "freeze B"),
  ];
  const hits = await hybrid(
    "decision",
    "roll-out halt",
    rows,
    {
      generate: async (prompt) => {
        prompts.push(prompt);
        return replies.shift()!;
      },
    },
    8,
  );
  assert.deepEqual(
    hits.map((row) => row.id),
    ["b"],
  );
  assert.doesNotMatch(prompts[2]!, /publish A|freeze B/);
  assert.equal(
    payload(prompts[2]!).previous.question,
    "Did the user pause a release?",
  );
  assert.equal(batch(prompts[3]!).length, 1);
});

test("bounded decision window and total judge budget", async () => {
  const prompts: string[] = [];
  const result = await hybrid(
    "decision",
    "roll out",
    many(520),
    {
      generate: async (prompt) => {
        prompts.push(prompt);
        return prompts.length === 1 ? plan : '{"matches":[]}';
      },
    },
    8,
  );
  assert.equal(payload(prompts[0]!).count, 500);
  assert.equal(prompts.length, 5);
  assert.equal(prompts.slice(1).flatMap((i) => batch(i)).length, 48);
  assert.deepEqual(result, []);
});

test("ephemeral embeddings rank normalized cosine, never invoking a planner", async () => {
  const ai: Models = {
    generate: async () => {
      throw new Error("unexpected generation");
    },
    embed: async (texts) => {
      assert.equal(texts.length, 49);
      return texts.map((t) =>
        t === "query" ? [0, 1] : t === "best" ? [0, 2] : [10, 10],
      );
    },
  };
  const result = await hybrid(
    "embedding",
    "query",
    [doc("one", "best"), ...many(500)],
    ai,
    1,
  );
  assert.deepEqual(result, [
    { ...doc("one", "best"), passageStart: 0, passageEnd: 4, score: 1 },
  ]);
});

test("hybrid reranks before judging but never returns a rejected hit", async () => {
  const results = await hybrid(
    "hybrid",
    "publish",
    [doc("a", "publish A"), doc("b", "publish B"), doc("c", "publish C")],
    {
      embed: async () => [
        [0, 1],
        [1, 1],
        [0, 1],
        [1, 0],
      ],
      generate: async (prompt) => {
        const items = batch(prompt);
        assert.deepEqual(
          items.map((i: { target: { text: string } }) => i.target.text),
          ["publish B", "publish A", "publish C"],
        );
        return match(1, "publish A");
      },
    },
    2,
  );
  assert.deepEqual(results, [
    {
      ...doc("a", "publish A"),
      score: 1 / Math.sqrt(2),
      decision: true,
      quote: "publish A",
      quoteStart: 0,
      quoteEnd: 9,
      passageStart: 0,
      passageEnd: 9,
    },
  ]);
});

test("missing providers and malformed model data are errors, not false absence or invented IDs", async () => {
  const rows = many(1);
  await assert.rejects(
    hybrid("embedding", "x", rows, {}, 1),
    /embedding model/,
  );
  await assert.rejects(hybrid("hybrid", "x", rows, {}, 1), /text model/);
  await assert.rejects(
    hybrid("embedding", "x", rows, { embed: async () => [[1], [0]] }, 1),
    /magnitude/,
  );
  await assert.rejects(
    hybrid("embedding", "x", rows, { embed: async () => [[1], [0, 1]] }, 1),
    /dimensions/,
  );
  await assert.rejects(
    hybrid("embedding", "x", rows, { embed: async () => [] }, 1),
    /Incomplete/,
  );
  await assert.rejects(
    hybrid("decision", "x", rows, { generate: async () => "{not json}" }, 1),
    /Invalid decision/,
  );
  await assert.rejects(
    hybrid(
      "decision",
      "x",
      rows,
      {
        generate: async (prompt) => match(99, "x"),
      },
      1,
    ),
    /Invalid decision/,
  );
  assert.deepEqual(await hybrid("hybrid", "x", [], {}, 1), []);
});

test("a quote from a different target never authenticates a match", async () => {
  const rows = [doc("a", "deploy the changes"), doc("b", "keep working")];
  const found = await hybrid(
    "decision",
    "deploy",
    rows,
    { generate: async () => match(1, "deploy the changes") },
    4,
  );
  assert.deepEqual(found, []);
});

test("a specific query stem finds candidates even when the model planned the wrong phrases", async () => {
  const docs = [
    ...many(22, "irrelevant"),
    doc("target", "Only cancel one item"),
  ];
  const hits = await hybrid(
    "decision",
    "partial cancellations",
    docs,
    {
      generate: async (prompt) => {
        const items = batch(prompt);
        if (!items.length)
          return JSON.stringify({
            primary: ["partial refund"],
            indirect: ["reduction"],
            question: "Only some items?",
          });
        assert.equal(items.length, 1);
        return match(0, "cancel one");
      },
    },
    1,
  );
  assert.equal(hits[0]?.id, "target");
});

test("never mix prior context across accounts, harnesses, or messages with the same speaker", async () => {
  const current = doc("current", "newest", { createdAt: "2026-04-01" });
  const docs = [
    current,
    doc("other", "other", {
      createdAt: "2026-03-01",
      author: "colleague",
      role: "user",
    }),
    doc("other_app", "other_app", {
      createdAt: "2026-03-01",
      harness: "other",
      role: "user",
    }),
    doc("same", "same", { createdAt: "2026-02-01" }),
  ];
  const hits = await hybrid(
    "decision",
    "newest",
    docs,
    {
      generate: async (prompt) => {
        assert.equal(batch(prompt)[0].prior, undefined);
        return match(0, "newest");
      },
    },
    1,
  );
  assert.equal(hits[0]?.id, "current");
});

test("API: decision, embedding, and hybrid modes return verified source offsets for matches deep inside a long record", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = memoryBus();
  const needle = "publish candidate 🪿";
  const prefix = "🚀".repeat(15_000) + "before ".repeat(20);
  const body = prefix + needle + " ".repeat(10_000);
  const api = createApi({
    db,
    bus,
    author: "alice",
    models: {
      generate: async (prompt) => {
        const items = batch(prompt);
        if (!items.length) return plan;
        assert.doesNotMatch(prompt, /NEVER SEND/);
        const matches = items
          .filter((i) => i.target.text.includes(needle))
          .map((i) => ({ index: i.index, quote: needle }));
        return JSON.stringify({ matches });
      },
      embed: async (texts) => {
        assert.ok(texts.length <= 49);
        assert.ok(
          texts.every((t) => t.length <= 702 && !t.includes("NEVER SEND")),
        );
        return texts.map((s, i) =>
          i === 0 || s.includes(needle) ? [1, 0] : [0, 1],
        );
      },
    },
  });
  const outsider = createApi({ db, bus, author: "bob", models: {} });
  await outsider.call("remember", {
    project: "demo",
    title: "hidden",
    body: "NEVER SEND " + needle,
  });
  const { id } = (await api.call("remember", {
    project: "demo",
    title: "rollout",
    body,
  })) as Doc;
  for (const mode of ["embedding", "decision", "hybrid"]) {
    const hits = (await api.call("find", {
      project: "demo",
      query: "publish",
      mode,
    })) as (Doc & {
      passageStart: number;
      passageEnd: number;
      quoteStart: number;
      quoteEnd: number;
    })[];
    assert.equal(hits.length, 1);
    const [hit] = hits;
    assert.equal(hit!.id, id);
    assert.ok(hit!.body.includes(needle));
    assert.ok(hit!.passageStart > 1_800);
    assert.equal(hit!.body, body.slice(hit!.passageStart, hit!.passageEnd));
    assert.ok(hit!.body.length <= 601);
    if (mode !== "embedding") {
      assert.equal(hit!.quoteStart, prefix.length);
      assert.equal(body.slice(hit!.quoteStart, hit!.quoteEnd), needle);
    }
  }
});

test("API: equal timestamps follow ingestion order across SQL batches; planner sees only metadata", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const events: string[] = [];
  const wrapped = {
    ...db,
    all: async <T>(sql: string, ...args: (string | number | null)[]) => {
      if (sql.startsWith("SELECT d.seq FROM")) events.push("ids");
      const rows = await db.all<T>(sql, ...args);
      if (sql.startsWith("SELECT d.*") && sql.includes("WHERE d.seq IN")) {
        events.push("rows");
        assert.ok(rows.length <= 32);
      }
      return rows;
    },
  };
  const api = createApi({
    db: wrapped,
    bus: memoryBus(),
    author: "alice",
    models: {
      generate: async (prompt) => {
        const items = batch(prompt);
        if (!items.length) {
          events.push("plan");
          assert.doesNotMatch(prompt, /previous speaker/);
          return plan;
        }
        events.push("judge");
        const target = items.find((i) => i.target.text === "publish next");
        assert.equal(target.prior.text, "previous speaker");
        return match(target.index, "publish next");
      },
    },
  });
  const shared = {
    project: "demo",
    sessionId: "old",
    harness: "pi",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const save = (body: string, role: string) =>
    api.call("record", { ...shared, sourceId: body, body, role });
  await save("previous speaker", "user");
  const { id } = (await save("publish next", "assistant")) as Doc;
  for (let i = 0; i < 31; i++) await save("noise" + i, "user");
  events.length = 0;
  const hits = (await api.call("find", {
    project: "demo",
    kind: "transcript",
    mode: "decision",
    query: "publish",
  })) as Doc[];
  assert.deepEqual(events, ["ids", "plan", "rows", "rows", "judge"]);
  assert.equal(hits[0]?.id, id);
});
test("resolves prior context for same-timestamp transcript blocks using newest-first order", async () => {
  const newer = doc("a2", "yes confirmed", {
    createdAt: "2026-04-01T12:00:00.000Z",
    role: "assistant",
    origin: "agent",
  });
  const older = doc("a1", "should we deploy?", {
    createdAt: "2026-04-01T12:00:00.000Z",
    role: "user",
    origin: "unknown",
  });
  // Candidates arrive newest-first from SQL (updatedAt DESC, seq DESC)
  const hits = await hybrid(
    "decision",
    "confirmed",
    [newer, older],
    {
      generate: async (prompt) => {
        const items = batch(prompt);
        const matchItem = items.find(
          (item: { target: { text: string } }) =>
            item.target.text === "yes confirmed",
        );
        assert.equal(matchItem.prior?.text, "should we deploy?");
        return match(items.indexOf(matchItem), "yes confirmed");
      },
    },
    1,
  );
  assert.equal(hits[0]?.id, "a2");
});

for (const mode of ["decision", "embedding", "hybrid"]) {
  test(
    "API: " +
      mode +
      " drops newly forgotten, muted and modified hits while retaining current evidence",
    async (t) => {
      const db = openDb(":memory:");
      t.after(() => db.close());
      const bus = memoryBus();
      const writer = createApi({ db, bus, author: "alice", models: {} });
      const bob = createApi({ db, bus, author: "bob", models: {} });
      const project = "live";
      const note = async (body: string, owner = writer) =>
        (
          (await owner.call("remember", {
            project,
            title: "release",
            body,
            visibility: "shared",
          })) as Doc
        ).id;
      const revoked = await note("publish revoked");
      const muted = await note("publish muted", bob);
      const updated = await note("publish changed");
      const stable = await note("publish current");
      let mutated = false;
      const retract = async () => {
        if (mutated) return;
        mutated = true;
        await writer.call("forget", { project, id: revoked });
        await writer.call("forget", { project, id: muted });
        await db.all(
          "UPDATE docs SET updatedAt=? WHERE id=?",
          "2099-01-01T00:00:00.000Z",
          updated,
        );
      };
      const reader = createApi({
        db,
        bus,
        author: "alice",
        models: {
          generate: async (prompt) => {
            const items = batch(prompt);
            assert.equal(items.length, 4);
            await retract();
            return JSON.stringify({
              matches: items.map(({ index }: { index: number }) => ({
                index,
                quote: "publish",
              })),
            });
          },
          embed: async (texts) => {
            assert.equal(texts.length, 5);
            if (mode === "embedding") await retract();
            return texts.map(() => [1, 0]);
          },
        },
      });
      const results = (await reader.call("find", {
        project,
        kind: "memory",
        query: "publish",
        mode,
      })) as Doc[];
      assert.ok(mutated);
      assert.deepEqual(
        results.map((hit) => hit.id),
        [stable],
      );
    },
  );
}
