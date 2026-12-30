import { check, Corpus, stableId, decode, type Row } from "./repository.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineExtension,
  defineSignal,
  defineTask,
  Harness,
  MemoryStorage,
  type StorageWrite,
  type TaskId,
} from "@earendil-works/pi-durable";
import type { Doc } from "./types.js";

type Ref = Pick<Doc, "id" | "updatedAt" | "state"> & { sessionHash?: string };
type Checkpoint = {
  questionHash: string;
  recipient: string;
  messageId: string;
  checkpoint: string;
  phase: "waiting" | "answered" | "insufficient" | "withdrawn";
  answer: string | null;
  citations: string;
  sources: string;
};

// Recheck all evidence sent to the model, not only what the model chose to cite.
// One scoped query keeps the D1 request budget independent of the number of hits.
export async function current(
  corpus: Corpus,
  refs: Ref[],
  citations: string[] = [],
  sessionHashes = new Map<string, string>(),
) {
  if (!refs.length) return [];
  const [scope, ...args] = corpus.scope();
  const rows = await corpus.db.all<Row>(
    `SELECT d.id,d.kind,d.state,d.title,d.updatedAt,d.createdAt,d.origin,d.role,d.author,
      d.harness,d.sessionId,d.parentId,d.basis,d.evidence,d.assignee,d.leaseUntil,CASE WHEN d.kind='session' THEN d.body ELSE substr(d.body,1,650) END AS body
       FROM docs d WHERE d.id IN (SELECT value FROM json_each(?)) AND ${scope}`,
    JSON.stringify(refs.map((s) => s.id)),
    ...args,
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const ref of refs) {
    const d = byId.get(ref.id);
    if (!d) return null;
    // Reading immutable mail changes its delivery metadata, not its content.
    if (d.kind === "reply" && d.state === "read" && ref.state === "pending")
      continue;
    if (d.state !== ref.state) return null;
    if (d.kind === "session") {
      const expected = ref.sessionHash ?? sessionHashes.get(d.id);
      const hash = await stableId([
        d.title,
        d.body,
        d.author,
        d.harness,
        d.origin,
        d.sessionId,
      ]);
      if (expected ? expected !== hash : d.updatedAt !== ref.updatedAt)
        return null;
      sessionHashes.set(d.id, hash);
    } else if (d.updatedAt !== ref.updatedAt) return null;
  }
  return citations.map((id) => decode(byId.get(id)!));
}

// Automatic retries coalesce only while there is a pending delivery. A fresh
// caller-provided operation ID is the reliable way to start an independent check.
export async function autoOperation(
  corpus: Corpus,
  sessionId: string,
  to: string,
  question: string,
) {
  const hash = await stableId([question]);
  const [last] = await corpus.db.all<{
    operationId: string;
    createdAt: string;
    state: string | null;
    phase: string;
  }>(
    `SELECT i.operationId,i.createdAt,i.phase,d.state FROM operator_investigations i LEFT JOIN docs d ON d.id=i.messageId
     WHERE i.project=? AND i.author=? AND i.sessionId=? AND i.recipient=? AND i.questionHash=?
       AND i.operationId LIKE 'auto:%'
     ORDER BY i.createdAt DESC,i.rowid DESC LIMIT 1`,
    corpus.project,
    corpus.author,
    sessionId,
    to,
    hash,
  );
  if (
    last &&
    last.phase === "waiting" &&
    (last.state === null || last.state === "pending") &&
    Date.now() - Date.parse(last.createdAt) < 300_000
  )
    return last.operationId;
  return "auto:" + (await stableId([hash, to, last?.operationId ?? ""]));
}

export async function linkedReplies(corpus: Corpus, questions: Doc[]) {
  const ids = questions.map((d) => d.id);
  if (!ids.length) return [];
  const [scope, ...args] = corpus.scope();
  const rows = await corpus.db.all<Row>(
    `SELECT d.* FROM docs d WHERE d.kind='reply' AND d.parentId IN (SELECT value FROM json_each(?)) AND ${scope}`,
    JSON.stringify(ids),
    ...args,
  );
  return rows.map(decode);
}

export class Investigation {
  private readonly key;
  private readonly hash;
  constructor(
    private readonly corpus: Corpus,
    readonly sessionId: string,
    readonly operationId: string,
    question: string,
  ) {
    this.key = [corpus.project, corpus.author, sessionId, operationId] as const;
    this.hash = stableId([question]);
  }

  async get() {
    const [row] = await this.corpus.db.all<Checkpoint>(
      "SELECT * FROM operator_investigations WHERE project=? AND author=? AND sessionId=? AND operationId=?",
      ...this.key,
    );
    if (row)
      check(
        row.questionHash === (await this.hash),
        "Use a new operationId for a different question",
      );
    return row;
  }

  // Claim the recipient before contacting them. The deterministic message ID closes
  // the crash window between submitting the question and seeing its receipt.
  async reserve(to: string, idempotencyKey: string) {
    const { project, author, db } = this.corpus;
    const messageId = await stableId([
      "ask",
      project,
      author,
      "operator",
      this.sessionId,
      idempotencyKey,
    ]);
    const now = new Date().toISOString();
    await db.batch([
      [
        `INSERT INTO operator_investigations(project,author,sessionId,operationId,questionHash,recipient,messageId,checkpoint,phase,createdAt,updatedAt)
       VALUES (?,?,?,?,?,?,?,?,'waiting',?,?) ON CONFLICT DO NOTHING`,
        ...this.key,
        await this.hash,
        to,
        messageId,
        await park(messageId),
        now,
        now,
      ],
    ]);
    const row = await this.get();
    check(
      row &&
        row.recipient === to &&
        row.messageId === messageId &&
        row.phase === "waiting",
      "Investigation already routed; resume the original operation",
    );
  }

  async resume() {
    const row = await this.get();
    if (!row) return;
    if (row.phase === "withdrawn") return { phase: "withdrawn" } as const;
    if (row.phase !== "waiting") {
      const refs = JSON.parse(row.sources) as Ref[];
      const citations = JSON.parse(row.citations) as string[];
      const docs = await current(this.corpus, refs, citations);
      if (!docs) return this.withdraw();
      return { phase: row.phase, answer: row.answer, docs } as const;
    }
    const [sent] = await this.corpus.db.all<{ id: string }>(
      "SELECT id FROM docs WHERE id=?",
      row.messageId,
    );
    if (!sent) return;
    const [scope, ...args] = this.corpus.scope();
    const mail = await this.corpus.db.all<Row>(
      `SELECT d.* FROM docs d WHERE (d.id=? OR (d.kind='reply' AND d.parentId=?)) AND ${scope} ORDER BY d.seq`,
      row.messageId,
      row.messageId,
      ...args,
    );
    const [outbound, reply] = mail;
    if (
      outbound?.id !== row.messageId ||
      (outbound.state === "answered" && !reply)
    )
      return this.withdraw();
    if (!reply)
      return {
        phase: "waiting",
        receipt: { id: outbound.id, to: row.recipient, state: outbound.state },
      } as const;
    return {
      phase: "resume",
      docs: [decode(outbound), decode(reply)],
      sleep: JSON.parse(row.checkpoint) as Sleep,
    } as const;
  }

  async finish(
    refs: Ref[],
    answer: string | null,
    cites: string[],
    sessionHashes: Map<string, string>,
  ) {
    const pointers = refs.map(({ id, state, updatedAt }) => ({
      id,
      sessionHash: sessionHashes.get(id),
      state,
      updatedAt,
    }));
    await this.corpus.db.batch([
      [
        `UPDATE operator_investigations SET checkpoint=NULL,phase=?,answer=?,citations=?,sources=?,updatedAt=?
       WHERE project=? AND author=? AND sessionId=? AND operationId=? AND phase='waiting'`,
        answer ? "answered" : "insufficient",
        answer,
        JSON.stringify(cites),
        JSON.stringify(pointers),
        new Date().toISOString(),
        ...this.key,
      ],
    ]);
    // Two callers can synthesize concurrently. Only return the committed winner.
    const winner = await this.resume();
    check(
      winner && winner.phase !== "resume" && winner.phase !== "waiting",
      "Investigation has not settled",
    );
    return winner;
  }

  async withdraw() {
    await this.corpus.db.batch([
      [
        `UPDATE operator_investigations SET checkpoint=NULL,phase='withdrawn',answer=NULL,citations='[]',sources='[]',updatedAt=?
       WHERE project=? AND author=? AND sessionId=? AND operationId=?`,
        new Date().toISOString(),
        ...this.key,
      ],
    ]);
    return { phase: "withdrawn" } as const;
  }
}

// Only the waiting task survives a request. The model's prior evidence may have
// been withdrawn in the meantime, so no conversation text enters this journal.
export type Sleep = { task: TaskId<string>; batches: StorageWrite[][] };
export const incoming = defineSignal({
  name: "philotic.reply",
  version: 1,
  schema: { type: "string" } as const,
});

export function mailbox(onPark?: () => void) {
  return defineTask<string, { phase: "wait" } | { phase: "collect" }, string>({
    name: "philotic.question",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, ctx) => {
        await runtime.commit(
          () => ({
            status: "sleeping",
            signals: [incoming.key(task.input)],
            checkpoint: { phase: "collect" },
          }),
          ctx,
        );
        onPark?.();
      },
      collect: async (task, runtime, ctx) => {
        const signal = await runtime.readSignal(incoming, task.input, ctx);
        check(
          signal?.kind === "value" && typeof signal.value === "string",
          "Invalid operator reply",
        );
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "completed", result: signal.value as string },
          }),
          ctx,
        );
      },
    },
    abort: (_, runtime, ctx) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        ctx,
      ),
  });
}

async function park(messageId: string) {
  const ctx = BACKGROUND_CONTEXT;
  const batches: (readonly StorageWrite[])[] = [];
  const storage = new (class extends MemoryStorage {
    override async commit(
      ...[writes, receive, context]: Parameters<MemoryStorage["commit"]>
    ) {
      return super.commit(
        writes,
        (i, seq) => {
          batches.push(writes[i]);
          receive(i, seq);
        },
        context,
      );
    }
  })();
  let parked!: () => void;
  const ready = new Promise<void>((resolve) => {
    parked = resolve;
  });
  const task = mailbox(parked);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "mail", tasks: [task] }));
  const harness = await Harness.open(
    storage,
    { models: createModels(), registry },
    ctx,
  );
  try {
    const root = await harness.root(ctx);
    const id = await root.commit(
      (tx) =>
        tx.createTask(task, messageId, { ownership: { kind: "conversation" } }),
      ctx,
    );
    await Promise.race([
      ready,
      harness.waitForTask(id, ctx).then(() => {
        throw new Error("Operator wait failed");
      }),
    ]);
    return JSON.stringify({ task: id, batches });
  } finally {
    await harness.close(ctx);
  }
}
