import type { Db, Doc, Statement } from "./types.js";

export class InputError extends Error {}
export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new InputError(message);
}

export async function stableId(fields: string[]) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(fields)),
  );
  return Array.from(new Uint8Array(bytes), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}

export type Row = Omit<Doc, "evidence"> & {
  seq: number;
  evidence: string;
  syncDeviceId?: string | null;
};
export type RetrievedDoc = Doc & { syncDeviceId?: string };
export function decode(row: Row): RetrievedDoc {
  const { seq, evidence, syncDeviceId, ...data } = row;
  return {
    ...data,
    ...(syncDeviceId ? { syncDeviceId } : {}),
    evidence: JSON.parse(evidence),
  };
}

// The same harness session ID may exist on multiple laptops and on the server.
// NULL denotes a native document. Join only by the already scoped document ID.
const sourcedDocs = "docs d LEFT JOIN sync_received r ON r.docId=d.id";
const fullDoc = "d.*,r.deviceId AS syncDeviceId";

type SearchFilters = {
  query?: string;
  kind?: string;
  role?: string;
  author?: string;
  origin?: string;
  sessionId?: string;
  parentId?: string;
  since?: string;
  mode?: string;
  limit?: number;
  offset?: number;
};

export class Corpus {
  constructor(
    readonly db: Db,
    readonly project: string,
    readonly author: string,
  ) {}

  // A deployment is one team. Shared board/session documents are visible team-wide.
  // A mailbox's ID is a routing address, never an authentication mechanism.
  scope(archived = false): Statement {
    const read = `d.project=? AND (d.author=? OR d.visibility='shared' OR
  (d.kind IN ('message','reply') AND EXISTS (
    SELECT 1 FROM docs s WHERE s.id=d.recipient AND s.kind='session' AND s.project=d.project AND s.author=?)))`;
    const params = [this.project, this.author, this.author];
    if (archived) return [read, ...params];
    return [
      read +
        ` AND d.state NOT IN ('archived','superseded')
 AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.project=d.project AND f.docId=d.id AND f.author=?)
 AND (d.kind NOT IN ('memory','handoff') OR d.evidence='[]' OR NOT EXISTS (
   WITH RECURSIVE cited(id) AS (
     SELECT value FROM json_each(d.evidence)
     UNION
     SELECT link.value FROM cited JOIN docs src ON src.id=cited.id JOIN json_each(src.evidence) link
   )
   SELECT 1 FROM cited JOIN docs src ON src.id=cited.id
   WHERE src.state IN ('archived','superseded') OR EXISTS (
     SELECT 1 FROM feedback f WHERE f.project=src.project AND f.docId=src.id AND f.author=?)
 ))
 AND (d.parentId='' OR NOT EXISTS (SELECT 1 FROM docs p WHERE p.id=d.parentId AND p.kind IN ('thread','message')
 AND (p.state='archived' OR EXISTS (SELECT 1 FROM feedback f WHERE f.project=p.project AND f.docId=p.id AND f.author=?))))`,
      ...params,
      this.author,
      this.author,
      this.author,
    ];
  }

  async row(id: string, archived = false) {
    const [scope, ...params] = this.scope(archived);
    const [row] = await this.db.all<Row>(
      `SELECT ${fullDoc} FROM ${sourcedDocs} WHERE d.id=? AND ${scope}`,
      id,
      ...params,
    );
    check(row, "Record not found or unavailable");
    return row;
  }
  async read(id: string, archived = false) {
    return decode(await this.row(id, archived));
  }
  async session(id: string, own = true) {
    const d = await this.read(id);
    check(
      d.kind === "session" && (!own || d.author === this.author),
      "Session not available",
    );
    return d;
  }

  private searchScope(filters: SearchFilters) {
    const [scope, ...p] = this.scope();
    const parts = [scope];
    for (const k of [
      "kind",
      "sessionId",
      "parentId",
      "origin",
      "author",
      "role",
    ] as const) {
      if (filters[k]) {
        parts.push("d." + k + "=?");
        p.push(filters[k]!);
      }
    }
    if (filters.since) {
      parts.push("d.createdAt>=?");
      p.push(new Date(filters.since).toISOString());
    }
    return { parts, p };
  }

  async semanticWindow(filters: SearchFilters) {
    const { parts, p } = this.searchScope(filters);
    const db = this.db;
    const where = parts.join(" AND ");
    const order = "ORDER BY d.updatedAt DESC, d.seq DESC";
    // Pin only sequence numbers before planning. Never collect 500 large bodies
    // in D1 or in the Worker. Recheck access for every page, including retries.
    const ids = await db.all<{ seq: number }>(
      `SELECT d.seq FROM docs d WHERE ${where} ${order} LIMIT 500 OFFSET ?`,
      ...p,
      filters.offset ?? 0,
    );
    return {
      count: ids.length,
      async *records() {
        for (let i = 0; i < ids.length; i += 32) {
          const page = ids.slice(i, i + 32).map((row) => row.seq);
          const rows = await db.all<Row>(
            `SELECT ${fullDoc} FROM ${sourcedDocs} WHERE d.seq IN (${page.map(() => "?").join(",")}) AND ${where} ${order}`,
            ...page,
            ...p,
          );
          for (const row of rows) yield { seq: row.seq, doc: decode(row) };
        }
      },
    };
  }

  // Inference can outlive a correction or a mute. Verify the final shortlist
  // in one scoped query and preserve the model's order, never its stale hits.
  async currentHits<T extends Doc>(filters: SearchFilters, hits: T[]) {
    if (!hits.length) return [];
    const { parts, p } = this.searchScope(filters);
    const rows = await this.db.all<Pick<Doc, "id" | "updatedAt" | "revision">>(
      `SELECT d.id,d.updatedAt,d.revision FROM docs d
       WHERE d.id IN (${hits.map(() => "?").join(",")}) AND ${parts.join(" AND ")}`,
      ...hits.map((hit) => hit.id),
      ...p,
    );
    const visible = new Map(rows.map((row) => [row.id, row]));
    return hits.filter((hit) => {
      const current = visible.get(hit.id);
      return (
        current?.updatedAt === hit.updatedAt &&
        current.revision === hit.revision
      );
    });
  }

  async search(filters: SearchFilters) {
    const { parts, p } = this.searchScope(filters);
    const q = filters.query?.trim();
    const terms = q?.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 20);
    const fts = q && terms?.length && filters.mode !== "grep";
    let preview = "substr(d.body,1,1800)";
    if (fts) {
      parts.push("docs_fts MATCH ?");
      p.push(terms!.map((t) => '"' + t + '"').join(" OR "));
      preview = "snippet(docs_fts,1,'','','…',45)";
    } else if (q) {
      parts.push(
        "(instr(lower(d.title),lower(?)) OR instr(lower(d.body),lower(?)))",
      );
      p.push(q, q);
      preview = "substr(d.body,max(1,instr(lower(d.body),lower(?))-200),1000)";
      p.unshift(q);
    }
    const rows = await this.db.all<Row>(
      `SELECT d.seq,d.id,d.project,d.kind,d.title,substr(${preview},1,1800) AS body,
 d.role,d.sessionId,d.createdAt,d.updatedAt,d.origin,d.basis,d.author,d.harness,d.state,d.parentId,d.recipient,
 d.visibility,d.topic,d.evidence,d.revision,d.sourceId,d.assignee,d.leaseUntil,r.deviceId AS syncDeviceId
 FROM ${sourcedDocs} ${fts ? "JOIN docs_fts ON d.seq=docs_fts.rowid" : ""} WHERE ${parts.join(" AND ")}
 ORDER BY ${fts ? "rank," : ""} d.updatedAt DESC, d.seq DESC LIMIT ? OFFSET ?`,
      ...p,
      filters.limit ?? 12,
      filters.offset ?? 0,
    );
    return rows.map(decode);
  }

  async window(id: string, radius: number) {
    const event = await this.row(id);
    check(event.kind === "transcript", "Expected a transcript hit");
    const [scope, ...params] = this.scope();
    const side = (before: boolean) =>
      this.db.all<Row>(
        `SELECT ${fullDoc} FROM ${sourcedDocs} WHERE ${scope}
 AND d.kind='transcript' AND d.author=? AND d.sessionId=? AND d.harness=? AND r.deviceId IS ? AND d.seq ${before ? "<" : ">"} ?
 ORDER BY d.seq ${before ? "DESC" : "ASC"} LIMIT ?`,
        ...params,
        event.author,
        event.sessionId,
        event.harness,
        event.syncDeviceId ?? null,
        event.seq,
        radius,
      );
    const [left, right] = await Promise.all([side(true), side(false)]);
    return [...left.reverse(), event, ...right].map(decode);
  }

  async insert(
    data: Partial<Doc> & Pick<Doc, "kind" | "origin">,
    now: string,
    options: { dedup?: boolean } = {},
  ) {
    const id = data.id ?? crypto.randomUUID();
    const entries = Object.entries({
      ...data,
      id,
      author: this.author,
      project: this.project,
      createdAt: data.createdAt ?? now,
      updatedAt: now,
      evidence: JSON.stringify(data.evidence ?? []),
    }).filter(([, value]) => value !== undefined);
    const sql = `INSERT INTO docs (${entries.map(([k]) => k).join(",")}) VALUES (${entries
      .map(() => "?")
      .join(",")})`;
    await this.db.batch([
      [
        sql + (options.dedup ? " ON CONFLICT(id) DO NOTHING" : ""),
        ...entries.map(([, value]) => value as string | number | null),
      ],
    ]);
    const doc = await this.read(id, options.dedup);
    if (options.dedup)
      check(
        doc.body === data.body &&
          doc.role === (data.role ?? "") &&
          doc.recipient === (data.recipient ?? "") &&
          JSON.stringify(doc.evidence) === JSON.stringify(data.evidence ?? []),
        "Source or request ID reused with different content",
      );
    return doc;
  }
}
