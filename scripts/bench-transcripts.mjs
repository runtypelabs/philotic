// Benchmark a frozen, local transcript-search catalog, never the live index.
import { DatabaseSync } from "node:sqlite";
import { inflateSync } from "node:zlib";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  existsSync,
  realpathSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { createApi } from "../src/api.ts";
import { memoryBus } from "../src/bus.ts";
import { openDb } from "../src/storage.ts";

process.umask(0o077);
let phase =
  "usage: node --import tsx scripts/bench-transcripts.mjs PILOT_DIR [MAX_ROWS] [PROBES]";
function check(condition) {
  if (!condition) throw new Error();
}
const round = (x) => Math.round(x * 100) / 100;
const roles = ["user", "assistant", null, "tool_call", "tool_result"];
const project = "pilot";
const author = "benchmark";
const actor = (db, author) =>
  createApi({ db, author, bus: memoryBus(), models: {} });
const bytes = (dir) =>
  readdirSync(dir).reduce(
    (sum, name) => sum + statSync(join(dir, name)).size,
    0,
  );

function immutable(file) {
  const stat = lstatSync(file);
  check(stat.isFile() && !(stat.mode & 0o222) && realpathSync(file) === file);
  for (const suffix of ["-wal", "-journal"])
    check(!existsSync(file + suffix) || statSync(file + suffix).size === 0);
  return pathToFileURL(file).href + "?mode=ro&immutable=1";
}

function survey(sources) {
  const catalog = new DatabaseSync(immutable(join(sources, "catalog.db")), {
    readOnly: true,
  });
  // Skip retired doc IDs, even if a closed segment still holds their bodies.
  const sessions = new Set();
  try {
    const totals = catalog
      .prepare(
        "SELECT count(*) AS sessions, sum(n) AS messages FROM sessions WHERE n>0",
      )
      .get();
    totals.partitions = catalog
      .prepare("SELECT count(*) AS n FROM segments")
      .get().n;
    const partitions = [];
    const files = readdirSync(sources)
      .filter((f) => /^seg-\d+\.db$/.test(f))
      .sort();
    check(files.length > 0);
    for (const [i, file] of files.entries()) {
      const uri = immutable(join(sources, file));
      catalog.prepare("ATTACH DATABASE ? AS seg").run(uri);
      const counts = catalog
        .prepare(
          `
        SELECT count(*) AS raw, count(*) FILTER (WHERE s.n>0 AND d.id>=s.min_doc) AS current,
          count(*) FILTER (WHERE s.n>0 AND d.id>=s.min_doc AND role IN (0,1,3,4)) AS eligible
        FROM seg.docs d LEFT JOIN sessions s ON s.id=d.session_id`,
        )
        .get();
      const before = sessions.size;
      for (const { session_id } of catalog
        .prepare(
          `
          SELECT DISTINCT d.session_id FROM seg.docs d JOIN sessions s
          ON d.session_id=s.id WHERE s.n>0 AND d.id>=s.min_doc AND role IN (0,1,3,4)`,
        )
        .iterate()) {
        sessions.add(session_id);
      }
      partitions.push({
        index: i + 1,
        ...counts,
        newSessions: sessions.size - before,
      });
      catalog.exec("DETACH DATABASE seg");
    }
    return { totals, partitions, eligibleSessions: sessions.size, files };
  } finally {
    catalog.close();
  }
}

function* selected(sources, survey, n) {
  const eligible = survey.partitions.reduce((sum, p) => sum + p.eligible, 0);
  let seen = 0,
    taken = 0;
  for (const file of survey.files) {
    const reader = new DatabaseSync(immutable(join(sources, file)), {
      readOnly: true,
    });
    try {
      reader
        .prepare("ATTACH DATABASE ? AS cat")
        .run(immutable(join(sources, "catalog.db")));
      const unpack = reader.prepare("SELECT z FROM bodies WHERE id=?");
      for (const row of reader
        .prepare(
          `
        SELECT d.id,d.session_id,d.ts,d.role,s.agent
        FROM docs d JOIN cat.sessions s ON d.session_id=s.id
        WHERE s.n>0 AND d.id>=s.min_doc AND role IN (0,1,3,4) ORDER BY d.id`,
        )
        .iterate()) {
        if (++seen * n < (taken + 1) * eligible) continue;
        taken++;
        const { z } = unpack.get(row.id);
        const body = (
          z[0] === 0
            ? Buffer.from(z.subarray(1))
            : inflateSync(z, { maxOutputLength: 256 * 1024 })
        ).toString("utf8");
        check(body.length > 0 && body.length <= 60000);
        yield {
          sessionId: "s" + row.session_id,
          sourceId: "m" + row.id,
          harness: row.agent,
          role: roles[row.role],
          body,
          ...(row.ts > 0
            ? { createdAt: new Date(row.ts * 1000).toISOString() }
            : {}),
        };
      }
    } finally {
      reader.close();
    }
  }
  check(taken === n);
}

async function ingest(db, rows, n, probeCount) {
  const start = performance.now();
  const api = actor(db, author);
  const sessions = new Set(),
    probes = [];
  const counts = { rows: 0, batches: 0, bodyBytes: 0 };
  let records = [],
    size = 2;
  const flush = async () => {
    if (!records.length) return;
    const { ids } = await api.call("recordBatch", { project, records });
    check(ids.length === records.length);
    counts.batches++;
    for (const [i, row] of records.entries()) {
      counts.rows++;
      if (counts.rows % 50000 === 0) console.error(phase, counts.rows);
      if (
        probes.length >= probeCount ||
        counts.rows < ((probes.length + 0.5) * n) / probeCount
      )
        continue;
      const words = [...row.body.matchAll(/[\p{L}\p{N}]+/gu)];
      if (!words.length) continue;
      const first = Math.max(0, Math.floor((words.length - 4) / 2));
      const last = words[Math.min(words.length - 1, first + 3)];
      const query = row.body.slice(
        words[first].index,
        last.index + last[0].length,
      );
      if (query.length <= 300) probes.push({ id: ids[i], query });
    }
    records = [];
    size = 2;
  };
  for (const record of rows) {
    sessions.add(record.sessionId);
    counts.bodyBytes += Buffer.byteLength(record.body);
    const len = Buffer.byteLength(JSON.stringify(record)) + 1;
    if (records.length === 64 || size + len > 300 * 1024) await flush();
    records.push(record);
    size += len;
  }
  await flush();
  const elapsed = (performance.now() - start) / 1000;
  check(counts.rows === n);
  return {
    probes,
    metrics: {
      ...counts,
      sessions: sessions.size,
      seconds: round(elapsed),
      rowsPerSecond: round(counts.rows / elapsed),
    },
  };
}

async function measure(api, probes, mode) {
  let found = 0,
    firstHits = 0,
    sourceHits = 0;
  const latencies = [];
  for (const { query, id } of probes) {
    const start = performance.now();
    const hits = await api.call("find", {
      project,
      kind: "transcript",
      query,
      mode,
      limit: 20,
    });
    latencies.push(performance.now() - start);
    found += Number(hits.length > 0);
    firstHits += Number(hits[0]?.id === id);
    sourceHits += Number(hits.some((hit) => hit.id === id));
  }
  latencies.sort((a, b) => a - b);
  const quantile = (q) => round(latencies[Math.ceil(q * latencies.length) - 1]);
  return {
    queries: probes.length,
    found,
    sourceHitsAt20: sourceHits,
    sourceHitsAt1: firstHits,
    p50ms: quantile(0.5),
    p95ms: quantile(0.95),
  };
}

async function denied(api, project, id) {
  const hits = await api.call("find", {
    project,
    kind: "transcript",
    limit: 1,
  });
  check(!hits.length);
  const blocked = await api.call("read", { project, id }).then(
    () => false,
    () => true,
  );
  check(blocked);
}

async function pilot() {
  const [, , dir, maxRows = "30000", probeCount = "30"] = process.argv;
  const max = Number(maxRows),
    count = Number(probeCount);
  check(
    dir &&
      Number.isSafeInteger(max) &&
      max > 0 &&
      Number.isSafeInteger(count) &&
      count > 0 &&
      count <= Math.min(max, 1000),
  );
  const root = resolve(dir),
    sources = join(root, "sources");
  phase = "verify private directory and frozen snapshots";
  for (const path of [root, sources]) {
    const s = lstatSync(path);
    check(s.isDirectory() && !(s.mode & 0o077) && s.uid === process.getuid());
  }
  const { files, ...coverage } = survey(sources);
  const n = Math.min(
    max,
    coverage.partitions.reduce((sum, p) => sum + p.eligible, 0),
  );
  check(n > 0);
  const scratch = mkdtempSync(join(root, "bench-transcripts-"));
  const filename = join(scratch, "pilot.db");
  let db;
  try {
    phase = "ingestion";
    db = openDb(filename);
    const run = (probes) =>
      ingest(db, selected(sources, { files, ...coverage }, n), n, probes);
    const { metrics: ingestStats, probes } = await run(count);
    check(probes.length > 0);
    const liveBytes = bytes(scratch);
    db.close();
    db = undefined;
    const storedBytes = bytes(scratch);
    phase = "reopen, isolation and correction";
    db = openDb(filename);
    let api = actor(db, author);
    const id = probes[0].id;
    const doc = await api.call("read", { project, id });
    check(doc.basis === "unverified" && doc.visibility === "private");
    await denied(actor(db, "other"), project, id);
    await denied(api, "other", id);
    const a = await api.call("remember", {
      project,
      title: "Pilot",
      body: "Before",
      topic: "pilot",
    });
    const b = await api.call("remember", {
      project,
      title: "Pilot",
      body: "After",
      topic: "pilot",
      supersedes: a.id,
    });
    const records = await api.call("find", {
      project,
      kind: "memory",
      limit: 2,
    });
    check(records.length === 1 && records[0].id === b.id);
    phase = "retrieval";
    if (n >= 50000)
      console.error("Ingested", n, "in", ingestStats.seconds, "s");
    const fts = await measure(api, probes, "fts");
    const grep = await measure(api, probes, "grep");
    phase = "archive and replay";
    await api.call("forget", { project, id });
    const { metrics: replayStats } = await run(0);
    db.close();
    db = undefined;
    phase = "recovery";
    db = openDb(filename);
    api = actor(db, author);
    const [result] = await db.all(
      "SELECT count(*) AS total, sum(state='active') AS active FROM docs WHERE kind='transcript'",
    );
    check(result.total === n && result.active === n - 1);
    check(
      (await api.call("read", { project, id, archived: true })).state ===
        "archived",
    );
    check(
      await api.call("read", { project, id }).then(
        () => false,
        () => true,
      ),
    );
    check((await api.call("read", { project, id: b.id })).body === "After");
    check((await db.all("PRAGMA quick_check"))[0].quick_check === "ok");
    return {
      coverage,
      ingest: ingestStats,
      replay: replayStats,
      liveBytes,
      storedBytes,
      fts,
      grep,
      isolation: true,
      correction: true,
      recovery: true,
      maxRssKiB: process.resourceUsage().maxRSS,
    };
  } finally {
    try {
      db?.close();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

pilot()
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch(() => {
    // Private corpus: never forward exceptions, SQLite messages, IDs or source text.
    console.error("Benchmark failed: " + phase);
    process.exitCode = 1;
  });
