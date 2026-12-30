import { readOrWait } from "./bus.js";
import { Context, Effect, Layer, DateTime } from "effect";
import { z } from "zod";
import {
  Corpus,
  decode,
  check,
  InputError,
  stableId,
  type Row,
} from "./repository.js";
import { writeRecords } from "./records.js";
import { spec } from "./tools.js";
import type { Api, Args, Db, Bus, Doc, Models, Statement } from "./types.js";

type Config = { author: string; db: Db; bus: Bus; models: Models };
type Request = {
  [K in keyof typeof spec]: {
    name: K;
    args: z.infer<(typeof spec)[K]["schema"]>;
  };
}[keyof typeof spec];

class Workspace extends Context.Service<Workspace, Config>()(
  "philotic/Workspace",
) {}
const validate = Effect.fn("validate")(function* (name: string, args: Args) {
  if (!Object.hasOwn(spec, name))
    return yield* Effect.fail(new InputError("Unknown tool"));
  const result = spec[name as keyof typeof spec].schema.safeParse(args);
  if (!result.success)
    return yield* Effect.fail(
      new InputError(
        "Invalid " +
          name +
          " arguments: " +
          result.error.issues.map((i) => i.path.join(".") || i.code).join(", "),
      ),
    );
  return { name, args: result.data } as Request;
});

function safe(error: unknown) {
  if (error instanceof InputError) return error;
  if (
    error instanceof Error &&
    /unique constraint|stale predecessor|stale question/i.test(error.message)
  )
    return new InputError(
      "Conflict: refresh the current ID or revision before writing",
    );
  return new InputError(
    "Operation failed. Check storage or optional model configuration.",
  );
}

function key(project: string, session: string) {
  return JSON.stringify([project, session]);
}

// Run user- or agent-designed retrieval plans over a scoped view only.
// Return source pointers, not a merged story or executable planner code.
const investigate = Effect.fn("investigate")(function* (
  args: z.infer<typeof spec.investigate.schema>,
) {
  const { db, author } = yield* Workspace;
  const corpus = new Corpus(db, args.project ?? "default", author);
  const limit = args.perProbe ?? 3;
  const groups = yield* Effect.forEach(
    args.probes,
    ({ label, ...filters }) =>
      Effect.tryPromise({
        try: async () => {
          const rows = await corpus.search({ ...filters, limit: limit + 1 });
          return {
            label,
            hasMore: rows.length > limit,
            hits: rows
              .slice(0, limit)
              .map(
                ({
                  id,
                  origin,
                  basis,
                  sessionId,
                  author,
                  harness,
                  kind,
                  role,
                  createdAt,
                  title,
                  body,
                }) => ({
                  id,
                  origin,
                  basis,
                  sessionId,
                  author,
                  harness,
                  kind,
                  role,
                  createdAt,
                  title,
                  excerpt: body.slice(0, 400),
                }),
              ),
          };
        },
        catch: safe,
      }),
    { concurrency: 4 },
  );
  return {
    groups,
    unique: new Set(groups.flatMap((group) => group.hits.map((hit) => hit.id)))
      .size,
  };
});

const readEvents = Effect.fn("events")(function* (
  project: string,
  sessionId: string,
  after: string | null,
  waitMs: number,
  maxEvents: number,
  signal?: AbortSignal,
) {
  const { db, bus, author } = yield* Workspace;
  return yield* Effect.tryPromise({
    try: async () => {
      signal?.throwIfAborted();
      const store = new Corpus(db, project, author);
      await store.session(sessionId);
      signal?.throwIfAborted();
      if (after === null) {
        const [r] = await db.all<{ cursor: number }>(
          "SELECT coalesce(max(seq),0) AS cursor FROM events WHERE project=? AND recipient=?",
          project,
          sessionId,
        );
        return { cursor: String(r.cursor), items: [] };
      }
      check(
        /^\d+$/.test(after) && Number.isSafeInteger(Number(after)),
        "Invalid cursor",
      );
      const limit = Math.min(Math.max(maxEvents, 1), 100);
      const [scope, ...params] = store.scope();
      const page = async () => {
        // A later MAX query could skip messages inserted just after the page read.
        // Use the same SQLite snapshot for the high-water mark and visible items.
        const rows = await db.all<{
          high: number;
          seq: number | null;
          id: string | null;
          createdAt: string | null;
        }>(
          `WITH head AS (
  SELECT coalesce(max(seq),0) AS high FROM events WHERE project=? AND recipient=?
), visible AS (
  SELECT e.seq,e.docId AS id,e.createdAt FROM events e JOIN docs d ON d.id=e.docId
  WHERE e.project=? AND e.recipient=? AND e.seq>? AND ${scope} ORDER BY e.seq LIMIT ?
)
SELECT head.high, visible.* FROM head LEFT JOIN visible ON TRUE ORDER BY visible.seq`,
          project,
          sessionId,
          project,
          sessionId,
          Number(after),
          ...params,
          limit + 1,
        );
        const hasMore = rows.length > limit;
        const cursor = hasMore
          ? rows[limit - 1].seq!
          : Math.max(Number(after), rows[0].high);
        const items = rows
          .slice(0, limit)
          .flatMap(({ id, createdAt }) =>
            id === null || createdAt === null ? [] : [{ id, createdAt }],
          );
        return { cursor: String(cursor), items, hasMore };
      };
      return readOrWait(
        bus,
        key(project, sessionId),
        waitMs,
        signal,
        page,
        (result) => result.cursor !== after || result.items.length > 0,
      );
    },
    catch: (error) =>
      signal?.aborted
        ? new DOMException("Request cancelled", "AbortError")
        : error instanceof InputError
          ? error
          : new Error("Inbox temporarily unavailable"),
  });
});

export function createApi(config: Config): Api {
  const isHuman = config.author.startsWith("human:");
  const author = isHuman ? config.author.slice(6) : config.author;
  check(author.trim(), "Principal required");
  const layer = Layer.succeed(Workspace, { ...config, author });
  const call = (
    name: string,
    args: Args,
    signal?: AbortSignal,
    operator = false,
  ): Promise<unknown> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const env = yield* Workspace;
        if (signal?.aborted)
          return yield* Effect.fail(
            new DOMException("Request cancelled", "AbortError"),
          );
        const request = yield* validate(name, args);
        if (request.name === "investigate")
          return yield* investigate(request.args);
        const now = DateTime.formatIso(yield* DateTime.now);
        const origin = operator ? "operator" : isHuman ? "human" : "agent";
        return yield* Effect.tryPromise({
          try: () =>
            run(
              request,
              env,
              origin,
              now,
              {
                ...api,
                call: (name, args) => call(name, args, signal, true),
              },
              signal,
            ),
          catch: (error) =>
            signal?.aborted
              ? new DOMException("Request cancelled", "AbortError")
              : safe(error),
        });
      }).pipe(Effect.provide(layer)),
    );
  const api: Api = {
    call: (name, args, signal) => call(name, args, signal),
    events: (project, sessionId, after, waitMs, maxEvents = 100, signal) =>
      Effect.runPromise(
        readEvents(project, sessionId, after, waitMs, maxEvents, signal).pipe(
          Effect.provide(layer),
        ),
      ),
  };
  return api;
}

async function run(
  req: Exclude<Request, { name: "investigate" }>,
  env: Config,
  origin: Doc["origin"],
  now: string,
  operatorApi: Api,
  signal?: AbortSignal,
): Promise<unknown> {
  const { author, db, models, bus } = env;
  const project = req.args.project ?? "default";
  const store = new Corpus(db, project, author);
  const own = async (id: string) => store.session(id);
  const contact = async (recipient: string) =>
    bus.notify(key(project, recipient)).catch(() => {});
  const pending = async (id: string, limit = 15) => {
    const [scope, ...params] = store.scope();
    const rows = await db.all<Row>(
      `SELECT d.* FROM docs d WHERE ${scope} AND d.recipient=? AND d.state='pending' ORDER BY d.seq LIMIT ?`,
      ...params,
      id,
      limit,
    );
    return rows.map(decode);
  };
  const provenance = async (
    a: { sessionId?: string; evidence?: string[] },
    shared = false,
  ) => {
    const sender = a.sessionId ? await own(a.sessionId) : undefined;
    const sources = await Promise.all(
      (a.evidence ?? []).map((id) => store.read(id)),
    );
    check(
      !shared || sources.every((d) => d.visibility === "shared"),
      "Cannot publish private evidence references",
    );
    const basis: Doc["basis"] =
      origin === "human"
        ? "direct_human"
        : sources.some(
              (d) =>
                d.origin === "human" &&
                d.basis === "direct_human" &&
                d.kind !== "session",
            )
          ? "human_cited"
          : "agent_reasoning";
    return {
      sessionId: a.sessionId ?? "",
      harness: sender?.harness ?? "",
      origin,
      basis,
      evidence: a.evidence ?? [],
    };
  };

  switch (req.name) {
    case "join": {
      const { name, body, harness, sessionId } = req.args;
      const id = sessionId ?? crypto.randomUUID();
      if (sessionId) {
        const session = await own(id);
        check(
          session.harness === harness,
          "A different harness must join with a new session",
        );
        await db.all(
          "UPDATE docs SET updatedAt=?,title=?,body=COALESCE(?,body),origin=? WHERE id=? AND author=? AND state='active'",
          now,
          name,
          body ?? null,
          origin,
          id,
          author,
        );
      } else {
        await store.insert(
          {
            kind: "session",
            id,
            sessionId: id,
            title: name,
            body: body ?? "",
            harness,
            origin,
            visibility: "shared",
          },
          now,
        );
      }
      const [scope, ...params] = store.scope();
      const [mail, [checkpoint]] = await Promise.all([
        pending(id, 5),
        db.all<Row>(
          `SELECT d.* FROM docs d WHERE ${scope}
            AND d.kind='handoff' AND d.author=? AND d.topic=? AND d.state='active'`,
          ...params,
          author,
          id,
        ),
      ]);
      return {
        project,
        sessionId: id,
        inbox: mail,
        handoff: checkpoint ? decode(checkpoint) : null,
      };
    }
    case "sessions":
      return store.search({ ...req.args, kind: "session" });
    case "find": {
      const a = req.args;
      if (!a.mode || a.mode === "fts" || a.mode === "grep")
        return store.search(a);
      check(a.query, "Supply a search goal");
      if (a.mode === "embedding")
        check(models.embed, "Configure an embedding model first");
      else check(models.generate, "Configure a decision model first");
      const { hybrid } = await import("./hybrid.js");
      const hits = await hybrid(
        a.mode,
        a.query,
        await store.semanticWindow(a),
        models,
        a.limit ?? 12,
      );
      return store.currentHits(a, hits);
    }
    case "read":
      return store.read(req.args.id, req.args.archived);
    case "window":
      return store.window(req.args.id, req.args.radius ?? 2);
    case "record": {
      const [id] = await writeRecords(store, req.args, now);
      return { id, state: (await store.read(id, true)).state };
    }
    case "recordBatch":
      return { ids: await writeRecords(store, req.args.records, now) };
    case "remember":
    case "handoff": {
      const a = req.args;
      const checkpoint = req.name === "handoff";
      const kind = checkpoint ? "handoff" : "memory";
      const topic = checkpoint
        ? req.args.sessionId!
        : (("topic" in a ? a.topic : "") ?? "");
      const replaces = "supersedes" in a ? a.supersedes : undefined;
      const priorId = checkpoint
        ? (
            await db.all<{ id: string }>(
              "SELECT id FROM docs WHERE kind='handoff' AND state='active' AND project=? AND author=? AND topic=?",
              project,
              author,
              topic,
            )
          )[0]?.id
        : replaces;
      const previous = priorId ? await store.read(priorId, true) : undefined;
      if (previous) {
        check(
          previous.kind === kind &&
            previous.author === author &&
            previous.state === "active",
          "Can only replace your own current record",
        );
        check(
          !topic || !previous.topic || previous.topic === topic,
          "Topic mismatch",
        );
      }
      const visibility =
        ("visibility" in a ? a.visibility : undefined) ??
        previous?.visibility ??
        "private";
      const attribution = await provenance(a, visibility === "shared");
      if (previous)
        check(
          !attribution.evidence.includes(previous.id),
          "Reference the replacement source, not the record being retired",
        );
      return store.insert(
        {
          ...attribution,
          kind,
          body: a.body,
          title: "title" in a ? a.title : "Handoff",
          topic: topic || previous?.topic || "",
          visibility,
          parentId: previous?.id ?? "",
          revision: (previous?.revision ?? 0) + 1,
        },
        now,
      );
    }
    case "forget": {
      const { id, reason = "", reject } = req.args;
      const doc = await store.read(id, true);
      const mine = doc.author === author;
      const basis = origin === "human" ? "direct_human" : "agent_reasoning";
      const statements: Statement[] = [
        [
          `INSERT INTO feedback(project,docId,author,reason,createdAt,origin,basis)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(project,docId,author) DO UPDATE SET
            reason=excluded.reason,createdAt=excluded.createdAt,origin=excluded.origin,
            basis=excluded.basis,rejectedBy=NULL`,
          project,
          id,
          author,
          reason,
          now,
          origin,
          basis,
        ],
      ];
      if (reject) {
        check(
          doc.body.includes(reject),
          "Reject requires an exact quote from the selected record body",
        );
        statements.push([
          `INSERT INTO rejections(project,author,docId,quote,origin,basis,reason,createdAt)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
          project,
          author,
          id,
          reject,
          origin,
          basis,
          reason,
          now,
        ]);
      }
      if (mine)
        statements.push([
          "UPDATE docs SET state='archived',updatedAt=? WHERE id=? AND author=?",
          now,
          id,
          author,
        ]);
      await db.batch(statements);
      return {
        id,
        status: mine ? "archived" : "muted",
        ...(reject ? { rejection: { project, author, origin, basis } } : {}),
        instruction:
          "Exclude this record from further reasoning and future handoffs.",
      };
    }
    case "post": {
      const a = req.args;
      if (a.parentId)
        check(
          (await store.read(a.parentId)).kind === "thread",
          "Expected board thread",
        );
      else check(a.title, "Give the thread a title");
      return store.insert(
        {
          ...(await provenance(a, true)),
          kind: a.parentId ? "post" : "thread",
          title: a.title ?? "",
          body: a.body,
          visibility: "shared",
          parentId: a.parentId ?? "",
        },
        now,
      );
    }
    case "claim": {
      const {
        id,
        sessionId,
        action = "claim",
        seconds = 1800,
        revision,
      } = req.args;
      await own(sessionId);
      const doc = await store.read(id);
      check(doc.kind === "thread", "Expected a thread");
      const taking = action === "claim";
      if (!taking) check(revision, "Supply current lease revision");
      const holding = taking || action === "renew";
      const until = holding
        ? new Date(Date.parse(now) + seconds * 1000).toISOString()
        : "";
      const [updated] = await db.all<Row>(
        `UPDATE docs SET assignee=?,leaseUntil=?,revision=revision+1,state=?,updatedAt=?
 WHERE id=? AND state='active' AND ${taking ? "(assignee='' OR leaseUntil<=?)" : "assignee=? AND revision=? AND leaseUntil>?"} RETURNING *`,
        holding ? sessionId : "",
        until,
        action === "finish" ? "done" : "active",
        now,
        id,
        ...(taking ? [now] : [sessionId, revision!, now]),
      );
      check(updated, "Thread closed, owned or lease stale");
      return decode(updated);
    }
    case "ask": {
      const a = req.args;
      const target = await store.session(a.to, false);
      check(a.to !== a.sessionId, "Cannot call yourself");
      const id = a.idempotencyKey
        ? await stableId([
            "ask",
            project,
            author,
            origin,
            a.sessionId,
            a.idempotencyKey,
          ])
        : crypto.randomUUID();
      const doc = await store.insert(
        {
          ...(await provenance(a, target.author !== author)),
          id,
          body: a.body,
          kind: "message",
          state: "pending",
          recipient: a.to,
        },
        now,
        { dedup: true },
      );
      await contact(a.to);
      return { id: doc.id, to: a.to, state: doc.state };
    }
    case "inbox": {
      const { sessionId, ack, waitMs, limit } = req.args;
      await own(sessionId);
      signal?.throwIfAborted();
      if (ack)
        await db.all(
          "UPDATE docs SET state='read',updatedAt=? WHERE project=? AND id=? AND recipient=? AND kind='reply' AND state='pending'",
          now,
          project,
          ack,
          sessionId,
        );
      return readOrWait(
        bus,
        key(project, sessionId),
        waitMs ?? 0,
        signal,
        () => pending(sessionId, limit),
        (mail) => mail.length > 0,
      );
    }
    case "reply": {
      const a = req.args;
      const parent = await store.read(a.id);
      check(
        parent.kind === "message" &&
          parent.state === "pending" &&
          parent.recipient === a.sessionId,
        "Question unavailable or answered",
      );
      const recipient = parent.sessionId;
      await store.session(recipient, false);
      const id = await stableId(["reply", parent.id]);
      const reply = await store.insert(
        {
          ...(await provenance(a, parent.author !== author)),
          id,
          parentId: parent.id,
          body: a.body,
          kind: "reply",
          recipient,
          state: "pending",
        },
        now,
      );
      await contact(recipient);
      return reply;
    }
    case "operator": {
      const a = req.args;
      if (a.allowContact || a.operationId)
        check(a.sessionId, "Provide a sessionId for investigation routing");
      if (a.sessionId) await own(a.sessionId);
      const { operate } = await import("./operator.js");
      return operate(a.question, operatorApi, models, project, {
        ...a,
        corpus: store,
      });
    }
  }
}
