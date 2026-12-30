import { z } from "zod";

const key = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f]+$/);
const text = z.string().min(1).max(60_000);
const title = z.string().trim().min(1).max(300);
const scope = {
  project: key
    .optional()
    .describe("Repository or workspace key. Defaults to client project."),
};
const session = { sessionId: key };
const record = {
  ...session,
  sourceId: key,
  harness: key,
  role: key,
  body: text,
  createdAt: z.iso.datetime({ offset: true }).optional(),
};
const evidence = z
  .array(key)
  .max(16)
  .optional()
  .describe(
    "IDs of current source records. Cite human input instead of asserting human authorship.",
  );
const note = { body: text, sessionId: key.optional(), evidence };
const limit = z.int().min(1).max(50).optional();
const kind = z.enum([
  "session",
  "transcript",
  "memory",
  "handoff",
  "message",
  "reply",
  "thread",
  "post",
]);
function tool<S extends z.ZodRawShape>(description: string, shape: S) {
  return { description, schema: z.strictObject({ ...scope, ...shape }) };
}
export const spec = {
  join: tool(
    "Register a visible session or refresh an existing one. Give a short task, branch or PR in body. Returns pending questions and last handoff.",
    {
      name: title,
      body: text.optional(),
      harness: key,
      sessionId: key.optional(),
    },
  ),
  sessions: tool(
    "Find registered sessions by task, branch or name. Check updatedAt for staleness.",
    { query: title.optional(), limit },
  ),
  remember: tool(
    "Save an intentional fact. New facts default to private. Corrections with supersedes inherit the previous visibility, including shared. Check the audience before correcting.",
    {
      ...note,
      title,
      topic: key.optional(),
      supersedes: key.optional(),
      visibility: z.enum(["shared", "private"]).optional(),
    },
  ),
  handoff: tool(
    "Replace the checkpoint for this session. Separate from facts.",
    { ...note, ...session },
  ),
  record: tool(
    "Store one private transcript event as supplied, without file-import masking. Redact before sending. A role is not proof of authorship.",
    record,
  ),
  recordBatch: tool(
    "Store 1–64 private events as supplied, without file-import masking (atomic, 300 KiB JSON). Redact before sending. Returns IDs in order. A sourceId cannot be reused with a different body or role.",
    { records: z.array(z.strictObject(record)).min(1).max(64) },
  ),
  find: tool(
    "Search active evidence. FTS matches any term. grep matches a literal. Decision, embedding and hybrid can send queries and private excerpts to configured models. Returns snippets; read by id.",
    {
      query: title.optional(),
      mode: z
        .enum(["fts", "grep", "decision", "embedding", "hybrid"])
        .optional(),
      kind: kind.optional(),
      sessionId: key.optional(),
      parentId: key.optional(),
      role: key.optional(),
      origin: z
        .enum(["agent", "human", "operator", "tool", "unknown"])
        .optional(),
      author: key.optional(),
      since: z.iso.datetime({ offset: true }).optional(),
      limit,
      offset: z.int().min(0).max(1000000).optional(),
    },
  ),
  investigate: tool(
    "Run parallel, labeled search probes. Contrast hypotheses, inspect source IDs, then refine with window or read. No inference cost.",
    {
      probes: z
        .array(
          z.strictObject({
            label: key,
            query: title,
            mode: z.enum(["fts", "grep"]).optional(),
            kind: kind.optional(),
            sessionId: key.optional(),
            role: key.optional(),
            author: key.optional(),
            origin: z
              .enum(["agent", "human", "operator", "tool", "unknown"])
              .optional(),
            since: z.iso.datetime({ offset: true }).optional(),
          }),
        )
        .min(1)
        .max(8),
      perProbe: z.int().min(1).max(8).optional(),
    },
  ),
  read: tool(
    "Read one record. archived=true only for an explicit audit, never routine recall.",
    { id: key, archived: z.boolean().optional() },
  ),
  window: tool(
    "Read nearby private events around a transcript hit in ingestion order.",
    { id: key, radius: z.int().min(0).max(8).optional() },
  ),
  forget: tool(
    "On disagreement, remove this ID from future recall and operator context. Archive own record; mute another person’s for yourself.",
    {
      id: key,
      reason: title.optional(),
      reject: z
        .string()
        .trim()
        .min(8)
        .max(512)
        .optional()
        .describe(
          "Exact stale quote from this body. Also mute transcript echoes, including future imports, and existing duplicate facts for yourself in this project. Use only on explicit rejection.",
        ),
    },
  ),
  post: tool(
    "Start a shared board thread with title, or respond to an existing thread using parentId.",
    { ...note, title: title.optional(), parentId: key.optional() },
  ),
  claim: tool(
    "Atomically claim a thread. To renew, release or finish, include the revision returned by claim.",
    {
      ...session,
      id: key,
      action: z.enum(["claim", "renew", "release", "finish"]).optional(),
      revision: z.int().positive().optional(),
      seconds: z.int().min(30).max(86400).optional(),
    },
  ),
  ask: tool(
    "Queue a private question for an exact session address. Submission does not imply wake or receipt.",
    {
      ...session,
      body: text,
      to: key,
      idempotencyKey: key.optional(),
      evidence,
    },
  ),
  inbox: tool(
    "Read unanswered questions and replies. Set waitMs to briefly wait. Use ack on handled replies.",
    {
      ...session,
      waitMs: z.int().min(0).max(15000).optional(),
      ack: key.optional(),
      limit,
    },
  ),
  reply: tool(
    "Answer a pending question addressed to your session. Supply original message ID.",
    { ...session, id: key, body: text, evidence },
  ),
  operator: tool(
    "Investigate using the configured model, which may receive the question and private evidence. Only allowContact=true permits sending the exact question to another session if evidence is insufficient.",
    {
      question: z.string().trim().min(1).max(2000),
      sessionId: key.optional(),
      allowContact: z.boolean().optional(),
      operationId: key
        .optional()
        .describe(
          "Use a fresh ID for each investigation. Repeat with the same caller session, project and question after an inbox reply to resume.",
        ),
    },
  ),
};
export const tools = Object.entries(spec).map(
  ([name, { description, schema }]) => ({
    name,
    description,
    inputSchema: z.toJSONSchema(schema, { target: "draft-7" }),
  }),
);
