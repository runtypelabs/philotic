// Isolated storage projection for measurement, not an Engram migration.
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  existsSync,
} from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createApi } from "../src/api.ts";
import { memoryBus } from "../src/bus.ts";
import { openDb } from "../src/storage.ts";

let phase = "check snapshot and scratch root";
const ensure = (condition) => {
  if (!condition) throw new Error("Check failed");
};
const digest = (...parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const round = (n) => Math.round(n * 100) / 100;
const timed = async (operation) => {
  const start = performance.now();
  const value = await operation();
  return { value, ms: performance.now() - start };
};
const summary = (times) => {
  times.sort((a, b) => a - b);
  const at = (p) => round(times[Math.ceil(p * times.length) - 1]);
  return { n: times.length, p50Ms: at(0.5), p95Ms: at(0.95) };
};

function snapshot(root) {
  const source = join(root, "sources", "engram.db");
  const file = statSync(source);
  ensure(
    realpathSync(source) === source && file.isFile() && !(file.mode & 0o222),
  );
  for (const sidecar of ["-wal", "-journal"]) {
    ensure(
      !existsSync(source + sidecar) || statSync(source + sidecar).size === 0,
    );
  }
  const sourceUrl = pathToFileURL(source);
  sourceUrl.search = "?mode=ro&immutable=1";
  return new DatabaseSync(sourceUrl.href, { readOnly: true });
}

function projectRow(row) {
  const project = digest("project", row.project);
  const kind = ["session_summary", "passive"].includes(row.type)
    ? "transcript"
    : "memory";
  ensure(row.sync_id && row.title != null && row.content != null);
  const id = digest("observation", row.sync_id);
  return {
    id,
    kind,
    project,
    title: row.title,
    body: row.content,
    session: digest("session", project, row.session_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const insert = `INSERT INTO docs
  (id, project, kind, title, body, sessionId, author, harness, origin, basis, visibility, createdAt, updatedAt)
  VALUES (?,?,?,?,?,?,'pilot','engram','unknown','unverified','private',?,?)
  ON CONFLICT(id) DO NOTHING`;

async function load(source, db) {
  const statement =
    source.prepare(`SELECT sync_id, project, type, title, content, session_id, created_at, updated_at
    FROM observations
    WHERE deleted_at IS NULL AND superseded_by_sync_id IS NULL
      AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))
    ORDER BY id`);
  let count = 0;
  let bytes = 0;
  let batch = [];
  for (const row of statement.iterate()) {
    const doc = projectRow(row);
    bytes += Buffer.byteLength(doc.title) + Buffer.byteLength(doc.body);
    batch.push([
      insert,
      doc.id,
      doc.project,
      doc.kind,
      doc.title,
      doc.body,
      doc.session,
      doc.createdAt,
      doc.updatedAt,
    ]);
    count++;
    if (batch.length === 100) {
      await db.batch(batch);
      batch = [];
    }
  }
  if (batch.length) await db.batch(batch);
  return { count, bytes };
}

async function probes(db, kind) {
  const [{ total }] = await db.all(
    "SELECT count(*) AS total FROM docs WHERE kind=?",
    kind,
  );
  const rows = [];
  const size = Math.min(total, 50);
  for (let index = 0; index < size; index++) {
    const offset = Math.floor((total * (index + 0.5)) / size);
    const [doc] = await db.all(
      "SELECT id,project,title,body FROM docs WHERE kind=? ORDER BY seq LIMIT 1 OFFSET ?",
      kind,
      offset,
    );
    const words = [...doc.body.matchAll(/[\p{L}\p{N}]+/gu)];
    const first = Math.max(0, Math.floor((words.length - 4) / 2));
    const last = Math.min(words.length - 1, first + 3);
    const query = words.length
      ? doc.body.slice(
          words[first].index,
          words[last].index + words[last][0].length,
        )
      : doc.title;
    if (query.trim() && query.length <= 300)
      rows.push({ kind, id: doc.id, project: doc.project, query });
  }
  ensure(rows.length > 0);
  return rows;
}

async function measure(api, rows) {
  const reads = [];
  const modes = {
    fts: { ms: [], hit1: 0, hit20: 0 },
    grep: { ms: [], hit1: 0, hit20: 0 },
  };
  for (const [index, { query, id, project, kind }] of rows.entries()) {
    for (const mode of index % 2 ? ["grep", "fts"] : ["fts", "grep"]) {
      const { value, ms } = await timed(() =>
        api.call("find", { project, kind, query, mode, limit: 20 }),
      );
      const result = modes[mode];
      result.ms.push(ms);
      result.hit1 += Number(value[0]?.id === id);
      result.hit20 += Number(value.some((hit) => hit.id === id));
    }
    const { value, ms } = await timed(() => api.call("read", { project, id }));
    reads.push(ms);
    ensure(
      value.id === id &&
        value.origin === "unknown" &&
        value.basis === "unverified",
    );
    ensure(value.body.includes(query) || value.title.includes(query));
  }
  const report = ({ ms, hit1, hit20 }) => ({
    ...summary(ms),
    hit1,
    hit20,
    recallAt20Pct: round((hit20 * 100) / ms.length),
  });
  return {
    fts: report(modes.fts),
    grep: report(modes.grep),
    read: summary(reads),
  };
}

async function denied(operation, reason) {
  try {
    await operation();
  } catch (error) {
    ensure(String(error.message).includes(reason));
    return;
  }
  ensure(false);
}

async function validate(db, source, api, peer, rows) {
  const [first, second] = rows;
  ensure(second);
  const other = { project: digest("separate") };
  const matching = { title: "Validation", body: first.query };
  const a = await peer.call("remember", {
    ...matching,
    project: first.project,
  });
  const b = await api.call("remember", { ...matching, ...other });
  for (const mode of ["fts", "grep"]) {
    const query = { mode, query: first.query };
    const allowed = await api.call("find", {
      project: first.project,
      ...query,
      limit: 50,
    });
    ensure(!allowed.some((doc) => doc.id === a.id || doc.id === b.id));
    for (const [client, expected] of [
      [peer, a],
      [api, b],
    ]) {
      const own = await client.call("find", {
        project: expected.project,
        ...query,
      });
      ensure(own.length === 1 && own[0].id === expected.id);
    }
  }
  for (const { id, project, query } of rows.slice(0, 5)) {
    for (const [client, scope] of [
      [peer, { project }],
      [api, other],
    ]) {
      await denied(
        () => client.call("read", { ...scope, id, archived: true }),
        "not found",
      );
      for (const mode of ["fts", "grep"])
        ensure(
          (await client.call("find", { ...scope, mode, query })).every(
            (row) =>
              row.author === (client === peer ? "second" : "pilot") &&
              row.project === scope.project,
          ),
        );
    }
  }
  phase = "correction and forget";
  const note = {
    title: "Validation",
    body: "Revised benchmark note",
    project: first.project,
  };
  const derived = await api.call("remember", { ...note, evidence: [first.id] });
  const revision = await api.call("remember", {
    ...note,
    supersedes: first.id,
  });
  ensure(revision.parentId === first.id && revision.revision === 2);
  await denied(
    () => api.call("remember", { ...note, supersedes: first.id }),
    "current record",
  );
  await api.call("forget", {
    project: second.project,
    id: second.id,
    reason: "I disagree",
  });
  phase = "replay after rejection";
  const count = async () =>
    (await db.all("SELECT count(*) AS n FROM docs"))[0].n;
  const before = await count();
  const replay = await timed(() => load(source, db));
  ensure((await count()) === before);
  ensure(
    (await api.call("read", { project: first.project, id: revision.id })).id ===
      revision.id,
  );
  for (const doc of [first, second, derived]) {
    await denied(
      () => api.call("read", { project: doc.project, id: doc.id }),
      "not found",
    );
    const archived = await api.call("read", {
      project: doc.project,
      id: doc.id,
      archived: true,
    });
    ensure(
      archived.state ===
        (doc === first ? "superseded" : doc === second ? "archived" : "active"),
    );
    for (const mode of ["fts", "grep"]) {
      const hits = await api.call("find", {
        project: doc.project,
        query: doc.query ?? doc.body,
        mode,
        limit: 50,
      });
      ensure(!hits.some((d) => d.id === doc.id));
    }
  }
  return {
    replayRows: replay.value.count,
    replayMs: round(replay.ms),
    extraRows: 0,
    isolation: "pass",
    correction: "pass",
    forget: "pass",
    citationRetirement: "pass",
  };
}

async function benchmark(root) {
  const input = snapshot(root);
  const scratch = mkdtempSync(join(root, "bench-engram-"));
  try {
    const file = join(scratch, "db.sqlite");
    const db = openDb(file);
    try {
      phase = "projection";
      const total = input
        .prepare("SELECT count(*) AS n FROM observations")
        .get().n;
      const {
        value: { count, bytes },
        ms,
      } = await timed(() => load(input, db));
      const [counts] =
        await db.all(`SELECT count(*) AS imported, count(distinct project) AS scopes,
        sum(kind='transcript') AS historical, sum(kind='memory') AS memories,
        sum(origin='unknown' AND basis='unverified' AND visibility='private') AS privateUnverified
        FROM docs`);
      ensure(count === counts.imported && count === counts.privateUnverified);
      await db.all("PRAGMA wal_checkpoint(TRUNCATE)");
      const storage = statSync(file).size;
      const bus = memoryBus();
      const client = (author) => createApi({ db, bus, author, models: {} });
      const api = client("pilot");
      phase = "private active evidence retrieval";
      const memories = await probes(db, "memory");
      const recall = {
        memory: await measure(api, memories),
        historical: await measure(api, await probes(db, "transcript")),
      };
      phase = "scope checks";
      const checks = await validate(db, input, api, client("second"), memories);
      ensure(checks.replayRows === count);
      return {
        node: process.version,
        observations: total,
        excluded: total - count,
        ...counts,
        textBytes: bytes,
        dbBytes: storage,
        projectionMs: round(ms),
        rowsPerSecond: round((1000 * count) / ms),
        recall,
        checks,
        maxRssKiB: process.resourceUsage().maxRSS,
      };
    } finally {
      db.close();
    }
  } finally {
    input.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  process.umask(0o077);
  const root = realpathSync(process.argv[2]);
  ensure((statSync(root).mode & 0o077) === 0);
  ensure(!(root + sep).startsWith(realpathSync(".") + sep));
  console.log(JSON.stringify(await benchmark(root), null, 2));
} catch {
  console.error(
    "Engram benchmark failed: " + phase + " (private details omitted)",
  );
  process.exitCode = 1;
}
