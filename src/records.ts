import type { z } from "zod";
import { check, type Corpus, InputError, stableId } from "./repository.js";
import type { spec } from "./tools.js";
import type { Doc, Statement } from "./types.js";

type Block = z.infer<typeof spec.recordBatch.schema>["records"][number];

export function transcriptOrigin(role: string): Doc["origin"] {
  if (role === "assistant" || role === "tool_call") return "agent";
  if (role === "tool" || role === "tool_result") return "tool";
  return "unknown";
}

// Nine rows × eleven parameters stay under D1's 100-variable limit.
// One Db.batch transaction preserves ingestion order, including on retries.
const rowsPerStatement = 9;
const values = "(?,'transcript',?,?,?,?,?,?,?,?,?,?,'unverified')";
const insert = `INSERT INTO docs
  (id,kind,project,author,harness,sessionId,sourceId,role,body,createdAt,updatedAt,origin,basis)
  VALUES `;

export async function writeRecords(
  store: Corpus,
  input: Block | Block[],
  now: string,
) {
  const { author, project, db } = store;
  if (Array.isArray(input))
    check(
      new TextEncoder().encode(JSON.stringify(input)).byteLength <= 300 * 1024,
      "Transcript batch exceeds 300 KiB",
    );
  const records = Array.isArray(input) ? input : [input];
  const ids = await Promise.all(
    records.map(({ harness, sessionId, sourceId }) =>
      stableId(["transcript", project, author, harness, sessionId, sourceId]),
    ),
  );
  const statements: Statement[] = [];
  for (let start = 0; start < records.length; start += rowsPerStatement) {
    const part = records.slice(start, start + rowsPerStatement);
    statements.push([
      insert + part.map(() => values).join(",") + " ON CONFLICT(id) DO NOTHING",
      ...part.flatMap(
        ({ harness, sessionId, sourceId, role, body, createdAt }, i) => [
          ids[start + i],
          project,
          author,
          harness,
          sessionId,
          sourceId,
          role,
          body,
          createdAt ? new Date(createdAt).toISOString() : now,
          now,
          transcriptOrigin(role),
        ],
      ),
    ]);
  }
  try {
    await db.batch(statements);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("transcript source conflict")
    )
      throw new InputError(
        "Transcript sourceId reused with a different body or role",
      );
    throw error;
  }
  return ids;
}
