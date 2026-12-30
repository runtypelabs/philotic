import { transcriptOrigin } from "./records.js";
import { check, InputError, stableId } from "./repository.js";
import {
  syncBatchSchema,
  syncIdentitySchema,
  type SyncBatch,
  type SyncIdentity,
  type SyncReceipt,
} from "./sync-protocol.js";
import type { Db, Statement } from "./types.js";

export class SyncConflict extends InputError {}

export async function syncIdentity(
  db: Db,
  author: string,
): Promise<SyncIdentity> {
  check(
    syncIdentitySchema.shape.principal.safeParse(author).success,
    "Invalid sync principal",
  );
  const [row] = await db.all<{ serverId: string }>(
    "SELECT serverId FROM sync_identity WHERE singleton=1",
  );
  if (
    !row ||
    !syncIdentitySchema.shape.serverId.safeParse(row.serverId).success
  )
    throw new Error("Missing sync server identity");
  return { version: 1, serverId: row.serverId, principal: author };
}

// The migration guards this upsert against changing a prior put's content.
// A first put after an early withdrawal may pin its digest but never its body.
const mapEvent = `INSERT INTO sync_received
  (docId,project,author,deviceId,sourceDocId,contentHash,withdrawn)
  VALUES (?,?,?,?,?,?,?)
  ON CONFLICT(docId) DO UPDATE SET
    withdrawn=max(sync_received.withdrawn,excluded.withdrawn),
    contentHash=coalesce(sync_received.contentHash,excluded.contentHash)
  WHERE sync_received.withdrawn<excluded.withdrawn
     OR (sync_received.contentHash IS NULL AND excluded.contentHash IS NOT NULL)`;

const put = `INSERT INTO docs
  (id,project,author,kind,harness,sessionId,sourceId,role,body,createdAt,updatedAt,origin,basis,visibility)
  SELECT docId,project,author,'transcript',?,?,?,?,?,?,?,?,'unverified','private'
  FROM sync_received WHERE docId=? AND withdrawn=0
  ON CONFLICT(id) DO NOTHING`;

export async function receiveSync(
  db: Db,
  author: string,
  batch: SyncBatch,
): Promise<SyncReceipt> {
  const parsed = syncBatchSchema.safeParse(batch);
  check(parsed.success, "Invalid sync batch");
  const { events, project, deviceId, batchId, principal, serverId } =
    parsed.data;
  const identity = await syncIdentity(db, author);
  if (principal !== identity.principal || serverId !== identity.serverId)
    throw new SyncConflict("Sync destination or principal changed");

  const rows = await Promise.all(
    events.map(async (event) => {
      const docId = await stableId([
        "sync:transcript:v1",
        author,
        project,
        deviceId,
        event.id,
      ]);
      const hash =
        event.op === "put"
          ? await stableId([
              event.harness,
              event.sessionId,
              event.sourceId,
              event.role,
              event.body,
              event.createdAt,
            ])
          : null;
      return { docId, hash, event };
    }),
  );
  const statements: Statement[] = rows.map(({ docId, hash, event }) => [
    mapEvent,
    docId,
    project,
    author,
    deviceId,
    event.id,
    hash,
    Number(event.op === "withdraw"),
  ]);
  const now = new Date().toISOString();
  const withdrawals: string[] = [];
  for (const { docId, event } of rows) {
    if (event.op === "withdraw") withdrawals.push(docId);
    else
      statements.push([
        put,
        event.harness,
        event.sessionId,
        event.sourceId,
        event.role,
        event.body,
        event.createdAt,
        now,
        transcriptOrigin(event.role),
        docId,
      ]);
  }
  if (withdrawals.length) {
    const ids = withdrawals.map(() => "?").join(",");
    statements.push(
      [
        `UPDATE docs SET state='archived',updatedAt=?
          WHERE project=? AND author=? AND kind='transcript' AND state<>'archived'
          AND id IN (${ids})`,
        now,
        project,
        author,
        ...withdrawals,
      ],
      [
        `INSERT INTO feedback(project,docId,author,createdAt)
          SELECT project,docId,author,? FROM sync_received WHERE withdrawn=1 AND docId IN (${ids})
          ON CONFLICT(project,docId,author) DO NOTHING`,
        now,
        ...withdrawals,
      ],
    );
  }
  try {
    await db.batch(statements);
  } catch (error) {
    if (
      error instanceof Error &&
      /sync event conflict|transcript source conflict/.test(error.message)
    )
      throw new SyncConflict("Sync event ID reused with different content");
    throw error;
  }
  return { ...identity, project, deviceId, batchId, accepted: events.length };
}
