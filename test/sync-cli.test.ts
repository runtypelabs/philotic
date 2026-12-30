import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openDb } from "../src/storage.js";
import type { SyncBatch } from "../src/sync-protocol.js";

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sync-cli-"));
  const file = join(dir, "local.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        ...args,
      ],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          PHILOTIC_DB: file,
          PHILOTIC_PROJECT: "inferred",
          ...env,
        },
        timeout: 20_000,
      },
    );
  return { command, file };
}

test("sync requires one explicit project and only accepts flags for its own action", async (t) => {
  const { command, file } = home(t);
  for (const action of ["status", "start", "watch"])
    await assert.rejects(command(["sync", action]), /explicit --project/);
  await assert.rejects(
    command(["sync", "enable", "--project", "demo", "--auto", "--manual"]),
    /Cannot combine --auto and --manual/,
  );
  await assert.rejects(
    command(["sync", "enable", "--project", "demo"]),
    /--to URL and --principal/,
  );
  await assert.rejects(
    command(["sync", "push", "--project", "demo"]),
    /Unknown sync action/,
  );
  for (const invalid of [
    ["status", "--project", "other"],
    ["enable", "--human"],
    ["enable", "--auto", "--auto"],
    ["start", "--to", "http://localhost"],
    ["watch", "--principal", "alice"],
    ["watch", "--manual"],
    ["resume", "--auto"],
    ["flush", "--to", "http://localhost"],
    ["pause", "--confirm"],
    ["resume", "--backfill"],
    ["disable", "--limit", "1"],
    ["flush", "--show-bodies"],
    ["preview", "--upload"],
    ["preview", "--review", "1." + "a".repeat(64)],
  ]) {
    await assert.rejects(
      command(["sync", ...invalid, "--project", "demo"]),
      /Unexpected or repeated option/,
    );
  }
  for (const [action, limit] of [
    ["preview", "33"],
    ["flush", "10001"],
    ["preview", "0"],
    ["flush", "1.2"],
  ]) {
    await assert.rejects(
      command(["sync", action, "--project", "demo", "--limit", limit]),
      /Expected --limit/,
    );
  }
  const flush = ["sync", "flush", "--project", "demo", "--review"];
  await assert.rejects(
    command([...flush, "1." + "a".repeat(64), "--limit", "1"]),
    /Cannot combine --review and --limit/,
  );
  await assert.rejects(
    command([...flush, "1." + "A".repeat(64)]),
    /Expected --review ID/,
  );
  await assert.rejects(
    command(["call", "find", "--confirm"]),
    /Unknown command or option/,
  );
  assert.equal(existsSync(file), false);
});

test("manual enable pins a local route only after confirmation; only flush sends records with the dedicated token", async (t) => {
  const { command, file } = home(t);
  const db = openDb(file);
  t.after(() => db.close());
  const calls: { path: string; auth?: string; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    const payload = JSON.parse(text);
    calls.push({
      path: req.url!,
      auth: req.headers.authorization,
      body: payload,
    });
    let result;
    if (req.url === "/sync/identity")
      result = { version: 1, principal: "alice", serverId: "a".repeat(32) };
    else if (req.url === "/sync/batch") {
      const { events, ...batch } = payload as SyncBatch;
      result = { ...batch, accepted: events.length };
    } else res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const ordinary = {
    PHILOTIC_URL: "http://127.0.0.1:1",
    PHILOTIC_TOKEN: "ordinary-token-1",
  };
  const dedicated = { PHILOTIC_SYNC_TOKEN: "dedicated-token-2" };
  const sync = async (
    args: string[],
    env: NodeJS.ProcessEnv = { ...ordinary, ...dedicated },
  ) => {
    const out = await command(
      ["sync", ...args, "--project", "demo", "--db", file],
      env,
    );
    assert.doesNotMatch(
      out.stdout + out.stderr,
      /dedicated-token-2|ordinary-token-1/,
    );
    return out.stdout;
  };
  const route = ["enable", "--to", url, "--principal", "alice", "--backfill"];
  const enable = [...route, "--manual"];
  const record = (body: string) =>
    command(
      [
        "call",
        "record",
        JSON.stringify({
          harness: "pi",
          sessionId: "source",
          role: "assistant",
          body,
          sourceId: crypto.randomUUID(),
        }),
        "--project",
        "demo",
      ],
      dedicated,
    );
  await record("synthetic-prior");
  await assert.rejects(sync(enable, ordinary), /PHILOTIC_SYNC_TOKEN/);
  assert.equal(calls.length, 0);
  for (const args of [route, [...route, "--auto"], enable]) {
    const result = JSON.parse(await sync(args));
    assert.equal(result.dryRun, true);
    assert.equal(result.mode, args.includes("--manual") ? "manual" : "auto");
  }
  assert.deepEqual(await db.all("SELECT state FROM sync_routes"), []);
  await sync([...enable, "--confirm"]);
  const state = async () =>
    (
      await db.all<{ state: string }>(
        "SELECT state FROM sync_routes WHERE project='demo'",
      )
    )[0]?.state;
  assert.equal(await state(), "enabled");
  assert.equal(JSON.parse(await sync(route)).mode, "manual");
  for (const sender of ["start", "watch"]) {
    await assert.rejects(
      sync([sender]),
      (error: Error & { stdout: string; stderr: string }) => {
        assert.match(
          error.stderr,
          /Automatic sync is not enabled for this project/,
        );
        assert.doesNotMatch(
          error.stdout + error.stderr,
          /dedicated-token-2|ordinary-token-1/,
        );
        return true;
      },
    );
  }
  await record("synthetic-later");
  await sync(["status"], ordinary);
  await sync(["pause"], ordinary);
  assert.equal(await state(), "paused");
  await sync(["resume"]);
  assert.equal(await state(), "enabled");
  const hidden = await sync(["preview", "--limit", "1"], ordinary);
  assert.equal(JSON.parse(hidden).reviewId, undefined);
  assert.doesNotMatch(hidden, /synthetic-prior|synthetic-later/);
  const explicit = await sync(
    ["preview", "--limit", "1", "--show-bodies"],
    ordinary,
  );
  assert.match(explicit, /synthetic-prior/);
  assert.doesNotMatch(explicit, /synthetic-later/);
  assert.ok(calls.length >= 2);
  for (const req of calls) {
    assert.equal(req.path, "/sync/identity");
    assert.deepEqual(req.body, {});
  }
  const { reviewId } = JSON.parse(explicit);
  assert.match(reviewId, /^1\.[0-9a-f]{64}$/);
  await sync(["flush", "--review", reviewId]);
  const batches = calls.filter((c) => c.path === "/sync/batch");
  assert.equal(batches.length, 1);
  const payload = batches[0].body as SyncBatch;
  assert.equal(payload.project, "demo");
  assert.equal(payload.events.length, 1);
  assert.equal(payload.events[0].op, "put");
  assert.equal(payload.events[0].body, "synthetic-prior");
  await sync(["disable"], ordinary);
  assert.equal(await state(), "disabled");
  assert.ok(calls.every((c) => c.auth === "Bearer dedicated-token-2"));
});
