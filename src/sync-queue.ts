import { check, InputError } from "./repository.js";
import {
  SYNC_MAX_EVENTS,
  syncIdentitySchema,
  type SyncEvent,
  type SyncIdentity,
  type SyncRoute,
} from "./sync-protocol.js";
import type { Db, Statement } from "./types.js";

export type SyncLease = { owner: string; enrollment: string };
const nowMs = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
const ownerWhere = `project=? AND owner=? AND enrollment=? AND expiresAt>${nowMs}`;
const errors = new Set([
  "network",
  "credentials",
  "identity",
  "conflict",
  "payload",
  "storage",
]);
const refresh = "lower(hex(randomblob(16)))";
const pin = `r.project=? AND r.url=? AND r.serverId=? AND r.principal=? AND r.version=?
  AND r.deviceId=? AND r.generation=? AND r.state=? AND r.mode=? AND r.enrollment=?`;

// The preview and the atomic preflight use exactly the same eligibility check.
// A withdrawal is a reference even if the source row no longer exists.
const dispatchable = (source = "sync_outbox q") => `FROM ${source}
  JOIN sync_routes r ON r.project=q.project
  LEFT JOIN sync_exportable d ON q.phase<>'withdraw' AND d.id=q.docId AND d.project=q.project
  WHERE ${pin} AND q.phase IN ('queued','attempted','withdraw')
  AND ((q.phase='withdraw' AND r.state<>'paused') OR (r.state='enabled' AND d.id IS NOT NULL))`;

export class SyncQueue {
  constructor(
    private readonly db: Db,
    private readonly project: string,
  ) {}

  async route(): Promise<SyncRoute | undefined> {
    const [route] = await this.db.all<SyncRoute>(
      `SELECT project,version,url,serverId,principal,deviceId,state,generation,mode,enrollment
       FROM sync_routes WHERE project=?`,
      this.project,
    );
    return route && { ...route };
  }

  async status() {
    const [row] = await this.db.all<{
      state: SyncRoute["state"] | "unconfigured";
      pending: number;
      withdrawals: number;
      acknowledged: number;
      uncertain: number;
      oldestPendingAt: string | null;
    }>(
      `SELECT coalesce((SELECT state FROM sync_routes WHERE project=?),'unconfigured') AS state,
      count(*) FILTER(WHERE phase IN ('queued','attempted')) AS pending,
      count(*) FILTER(WHERE phase='withdraw') AS withdrawals,
      count(*) FILTER(WHERE phase='acknowledged') AS acknowledged,
      count(*) FILTER(WHERE phase='uncertain') AS uncertain,
      min(queuedAt) FILTER(WHERE phase IN ('queued','attempted','withdraw')) AS oldestPendingAt
      FROM sync_outbox WHERE project=?`,
      this.project,
      this.project,
    );
    return { ...row };
  }

  async enable(
    url: string,
    identity: SyncIdentity,
    backfill: boolean,
    mode: SyncRoute["mode"] = "manual",
    guard?: { generation: string | null; enrollment: string },
  ) {
    const target = URL.parse(url);
    check(
      target &&
        target.origin === url &&
        (target.protocol === "https:" ||
          (target.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))),
      "Use an HTTPS origin or HTTP on loopback",
    );
    check(
      syncIdentitySchema.safeParse(identity).success,
      "Invalid sync identity",
    );
    // The destination identity request may have raced another local consent change.
    // Compare and swap the route and scope the backfill inside the same transaction.
    const enrollment =
      guard?.enrollment ?? crypto.randomUUID().replaceAll("-", "");
    const statements: Statement[] = [
      [
        `INSERT INTO sync_routes(project,version,url,serverId,principal,state,mode,enrollment,backfill)
       SELECT ?,?,?,?,?,'enabled',?,?,?
       WHERE ? OR (SELECT generation FROM sync_routes WHERE project=?) IS ?
       ON CONFLICT(project) DO UPDATE SET url=excluded.url,version=excluded.version,
       serverId=excluded.serverId,principal=excluded.principal,generation=excluded.generation,
       state=CASE WHEN sync_routes.state='paused' THEN 'paused' ELSE 'enabled' END,
       mode=excluded.mode,enrollment=excluded.enrollment,backfill=excluded.backfill`,
        this.project,
        identity.version,
        url,
        identity.serverId,
        identity.principal,
        mode,
        enrollment,
        Number(backfill),
        guard ? 0 : 1,
        this.project,
        guard?.generation ?? null,
      ],
    ];
    if (backfill)
      statements.push([
        `INSERT INTO sync_outbox(seq,docId,project,phase)
       SELECT seq,id,project,'queued' FROM sync_exportable WHERE project=?
       AND changes()=1 AND EXISTS(SELECT 1 FROM sync_routes WHERE project=? AND enrollment=?)
       ON CONFLICT(docId) DO UPDATE SET phase='attempted',queuedAt=excluded.queuedAt
       WHERE sync_outbox.phase='uncertain'`,
        this.project,
        this.project,
        enrollment,
      ]);
    try {
      await this.db.batch(statements);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("manual sync backlog")
      )
        throw new InputError(
          "Pending manual uploads: review and flush them, disable to clear, or explicitly approve --backfill before enabling automatic sync.",
        );
      if (
        error instanceof Error &&
        error.message.includes("sync destination locked")
      )
        throw new InputError(
          "Sync destination locked. A different route requires disabling before any upload attempt.",
        );
      throw error;
    }
    if (guard)
      check(
        (await this.route())?.enrollment === enrollment,
        "Sync enrollment changed",
      );
    return this.status();
  }

  private async transition(to: SyncRoute["state"]) {
    const rows = await this.db.all(
      `UPDATE sync_routes SET state=?,generation=${refresh},
       enrollment=CASE WHEN ?='disabled' THEN ${refresh} ELSE enrollment END WHERE project=?
       AND (state<>'disabled' OR ?='disabled') RETURNING state`,
      to,
      to,
      this.project,
      to,
    );
    check(rows.length, "Enable sync for this project first");
    return this.status();
  }

  pause() {
    return this.transition("paused");
  }
  resume() {
    return this.transition("enabled");
  }
  disable() {
    return this.transition("disabled");
  }

  private params(route: SyncRoute) {
    check(route.project === this.project, "Sync route project mismatch");
    return [
      route.project,
      route.url,
      route.serverId,
      route.principal,
      route.version,
      route.deviceId,
      route.generation,
      route.state,
      route.mode,
      route.enrollment,
    ];
  }

  async pending(route: SyncRoute, limit: number): Promise<SyncEvent[]> {
    check(Number.isSafeInteger(limit) && limit > 0, "Invalid sync limit");
    if (route.state === "paused") return [];
    const rows = await this.db.all<
      Omit<Extract<SyncEvent, { op: "put" }>, "op"> & { phase: string }
    >(
      `SELECT q.phase,q.docId AS id,d.sessionId,d.harness,d.sourceId,d.role,d.body,d.createdAt
       ${dispatchable()} ORDER BY (q.phase='withdraw') DESC,q.seq LIMIT ?`,
      ...this.params(route),
      Math.min(limit, SYNC_MAX_EVENTS),
    );
    return rows.map(({ phase, ...data }) =>
      phase === "withdraw"
        ? { op: "withdraw", id: data.id }
        : { op: "put", ...data },
    );
  }

  async markAttempt(
    route: SyncRoute,
    events: SyncEvent[],
    lease?: SyncLease,
  ): Promise<void> {
    const workerGuard = lease
      ? `AND r.mode='auto' AND r.state='enabled' AND EXISTS (
      SELECT 1 FROM sync_worker w WHERE w.project=r.project AND w.enrollment=r.enrollment
      AND w.owner=? AND w.enrollment=? AND w.expiresAt>${nowMs})`
      : "";
    check(
      events.length > 0 && events.length <= SYNC_MAX_EVENTS,
      "Invalid sync batch size",
    );
    // A concurrent mute or consent change invalidates the whole preview. Do not
    // mark even a subset as exposed when this batch cannot leave the machine.
    // Keep the bounded JSON batch on the outside of the join: one indexed
    // docId lookup per event, even for a long offline backlog.
    const marked = await this.db.all(
      `WITH valid AS MATERIALIZED (
        SELECT q.docId ${dispatchable("json_each(?) e CROSS JOIN sync_outbox q ON q.docId=e.value->>'$.id'")}
        ${workerGuard}
        AND ((q.phase='withdraw' AND e.value->>'$.op'='withdraw') OR
          (q.phase<>'withdraw' AND e.value->>'$.op'='put'
          AND NOT EXISTS (SELECT 1 FROM sync_outbox WHERE project=r.project AND phase='withdraw')
          AND d.sessionId=e.value->>'$.sessionId' AND d.harness=e.value->>'$.harness'
          AND d.sourceId=e.value->>'$.sourceId' AND d.role=e.value->>'$.role'
          AND d.body=e.value->>'$.body' AND d.createdAt=e.value->>'$.createdAt'))
      )
      UPDATE sync_outbox SET phase=CASE WHEN phase='withdraw' THEN phase ELSE 'attempted' END
      WHERE (SELECT count(DISTINCT docId) FROM valid)=? AND docId IN (SELECT docId FROM valid)
      RETURNING docId`,
      JSON.stringify(events),
      ...this.params(route),
      ...(lease ? [lease.owner, lease.enrollment] : []),
      events.length,
    );
    check(
      marked.length === events.length,
      "Sync consent or pending records changed; refresh and retry",
    );
  }

  async acknowledge(route: SyncRoute, events: SyncEvent[]): Promise<void> {
    const params = this.params(route);
    await this.db.batch(
      events.map(({ id, op }): Statement => [
        `UPDATE sync_outbox SET phase=? WHERE project=? AND docId=? AND phase=?
      AND EXISTS(SELECT 1 FROM sync_routes r WHERE ${pin})`,
        op === "put" ? "acknowledged" : "withdrawn",
        this.project,
        id,
        op === "put" ? "attempted" : "withdraw",
        ...params,
      ]),
    );
  }

  // Only the current enrollment can acquire this project. Pausing keeps the
  // existing worker alive but makes every delivery preflight fail closed.
  async claim(lease: SyncLease, ttlMs: number): Promise<boolean> {
    checkLease(lease, ttlMs);
    const rows = await this.db.all(
      `INSERT INTO sync_worker(project,enrollment,owner,expiresAt)
       SELECT project,enrollment,?,${nowMs}+? FROM sync_routes
       WHERE project=? AND enrollment=? AND mode='auto' AND state<>'disabled'
       ON CONFLICT(project) DO UPDATE SET owner=excluded.owner,expiresAt=excluded.expiresAt
       WHERE sync_worker.expiresAt<=${nowMs} AND sync_worker.enrollment=excluded.enrollment
       RETURNING project`,
      lease.owner,
      ttlMs,
      this.project,
      lease.enrollment,
    );
    return rows.length === 1;
  }

  async renew(lease: SyncLease, ttlMs: number): Promise<boolean> {
    checkLease(lease, ttlMs);
    const rows = await this.db.all(
      `UPDATE sync_worker SET expiresAt=${nowMs}+? WHERE ${ownerWhere} RETURNING project`,
      ttlMs,
      this.project,
      lease.owner,
      lease.enrollment,
    );
    return rows.length === 1;
  }

  async release(lease: SyncLease): Promise<void> {
    await this.db.all(
      "UPDATE sync_worker SET owner=NULL,expiresAt=0 WHERE project=? AND owner=? AND enrollment=?",
      this.project,
      lease.owner,
      lease.enrollment,
    );
  }

  async report(
    lease: SyncLease,
    report: { sent: number } | { error: string; retryAt: string | null },
  ): Promise<void> {
    const scope = [this.project, lease.owner, lease.enrollment];
    if ("sent" in report) {
      if (!(report.sent > 0)) return;
      await this.db.all(
        `UPDATE sync_worker SET lastSuccessAt=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        lastError=NULL,nextRetryAt=NULL WHERE ${ownerWhere}`,
        ...scope,
      );
    } else {
      const at = report.retryAt === null ? null : Date.parse(report.retryAt);
      check(at === null || Number.isFinite(at), "Invalid retry timestamp");
      await this.db.all(
        `UPDATE sync_worker SET lastError=?,nextRetryAt=? WHERE ${ownerWhere}`,
        errors.has(report.error) ? report.error : "unknown",
        at === null ? null : new Date(at).toISOString(),
        ...scope,
      );
    }
  }

  async workerStatus() {
    const [row] = await this.db.all<{
      running: number;
      lastSuccessAt: string | null;
      lastError: string | null;
      nextRetryAt: string | null;
    }>(
      `SELECT expiresAt>${nowMs} AS running,lastSuccessAt,lastError,nextRetryAt
       FROM sync_worker WHERE project=?`,
      this.project,
    );
    return {
      running: Boolean(row?.running),
      lastSuccessAt: row?.lastSuccessAt ?? null,
      lastError: row?.lastError ?? null,
      nextRetryAt: row?.nextRetryAt ?? null,
    };
  }
}

function checkLease(lease: SyncLease, ttlMs: number) {
  check(
    lease.owner.length > 0 &&
      lease.owner.length <= 256 &&
      Number.isSafeInteger(ttlMs) &&
      ttlMs > 0 &&
      ttlMs <= 86_400_000,
    "Invalid sync lease",
  );
}
