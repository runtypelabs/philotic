import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createApi } from "../src/api.js";
import { memoryBus } from "../src/bus.js";
import { remoteApi } from "../src/client.js";
import { serve } from "../src/server.js";
import { openDb } from "../src/storage.js";
import { SyncQueue } from "../src/sync-queue.js";
import { syncIdentitySchema } from "../src/sync-protocol.js";
import type { Doc } from "../src/types.js";

const project = "synthetic-auto";
const host = "127.0.0.1";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const exec = promisify(execFile);

function origin(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://" + host + ":" + address.port;
}

async function until(description: string, ready: () => Promise<boolean>) {
  const end = Date.now() + 25_000;
  do {
    if (await ready()) return;
    await sleep(150);
  } while (Date.now() < end);
  assert.fail("Timed out waiting for " + description);
}

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "philotic-auto-"));
  const file = join(home, "source.sqlite");
  const source = openDb(file);
  const destination = openDb(":memory:");
  const local = createApi({
    author: "local",
    db: source,
    models: {},
    bus: memoryBus(),
  });
  const first = randomUUID();
  const replacement = randomUUID();
  const other = randomUUID();
  const receiver = await serve({
    host,
    port: 0,
    db: destination,
    models: {},
    tokens: { [first]: "alice", [replacement]: "alice", [other]: "bob" },
  });
  const api = (token: string) =>
    remoteApi(origin(receiver), { PHILOTIC_TOKEN: token });
  const find = async (token = first) =>
    ((await api(token).call("find", { project, kind: "transcript" })) as Doc[])
      .map((d) => d.body)
      .sort();

  // A loopback relay keeps the URL pinned while we simulate an outage or
  // reassign one synthetic credential at the server. All writes go to serve().
  const route = {
    offline: false,
    reassigned: false,
    intercept: undefined as undefined | (() => Promise<void>),
  };
  const batches: string[] = [];
  const relay = createServer(async (req, res) => {
    try {
      const body = await text(req);
      const auth = req.headers.authorization!;
      if (req.url === "/sync/batch")
        batches.push(
          auth === "Bearer " + first
            ? "initial"
            : auth === "Bearer " + replacement
              ? "rotated"
              : "unexpected",
        );
      if (route.offline) {
        res.writeHead(503).end();
        return;
      }
      const response = await fetch(origin(receiver) + req.url, {
        method: req.method,
        body,
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Authorization:
            route.reassigned && auth === "Bearer " + first
              ? "Bearer " + other
              : auth,
        },
      });
      if (req.url === "/sync/identity" && route.intercept)
        await route.intercept();
      res
        .writeHead(response.status, { "Content-Type": "application/json" })
        .end(await response.text());
    } catch {
      res.destroy();
    }
  });
  relay.listen(0, host);
  await once(relay, "listening");
  t.after(async () => {
    relay.close();
    relay.closeAllConnections();
    receiver.close();
    receiver.closeAllConnections();
    await receiver.drain();
    destination.close();
    source.close();
    rmSync(home, { recursive: true, force: true });
  });

  const command = async (args: string[], token?: string) => {
    const { stdout, stderr } = await exec(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        cli,
        "sync",
        ...args,
        "--project",
        project,
        "--db",
        file,
      ],
      {
        cwd: home,
        timeout: 35_000,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          PHILOTIC_DB: file,
          PHILOTIC_SYNC_TOKEN: token,
        },
      },
    );
    for (const secret of [first, replacement])
      assert.ok(
        !(stdout + stderr).includes(secret),
        "credential in CLI output",
      );
    return JSON.parse(stdout);
  };
  const enable = (token = first, ...flags: string[]) =>
    command(
      [
        "enable",
        "--to",
        origin(relay),
        "--principal",
        "alice",
        "--confirm",
        ...flags,
      ],
      token,
    );
  const status = () => command(["status"]);
  const record = async (body: string) =>
    (await local.call("record", {
      project,
      harness: "pi",
      sessionId: "synthetic-session",
      role: "assistant",
      body,
      sourceId: randomUUID(),
    })) as { id: string };
  const forget = (id: string) => local.call("forget", { project, id });
  const noStoredTokens = () => {
    for (const entry of readdirSync(home, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile()) continue;
      const data = readFileSync(join(entry.parentPath, entry.name));
      for (const secret of [first, replacement])
        assert.ok(!data.includes(secret), "credential in " + entry.name);
    }
  };
  const disable = async () => {
    const stopped = await command(["disable"]);
    assert.equal(stopped.state, "disabled");
    if (stopped.worker.running)
      await until(
        "sender shutdown",
        async () => !(await status()).worker.running,
      );
  };
  const supervise = () =>
    spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        cli,
        "sync",
        "watch",
        "--project",
        project,
        "--db",
        file,
      ],
      {
        cwd: home,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          PHILOTIC_SYNC_TOKEN: first,
        },
        stdio: "ignore",
      },
    );
  return {
    file,
    supervise,
    queue: new SyncQueue(source, project),
    to: origin(relay),
    command,
    enable,
    status,
    record,
    forget,
    disable,
    find,
    batches,
    first,
    replacement,
    other,
    route,
    noStoredTokens,
  };
}

test("confirmed CLI enable starts one detached sender for new capture, withdrawals and pause/resume", async (t) => {
  const f = await fixture(t);
  await f.record("before consent");
  try {
    await f.enable();
    const initial = await f.status();
    assert.equal(initial.mode, "auto");
    assert.equal(initial.worker.running, true);
    await assert.rejects(f.command(["start"], f.first), /running|active/i);

    // No command between capture and remote visibility: the CLI already exited.
    const fresh = await f.record("after consent");
    await until("automatic delivery", async () =>
      (await f.find()).includes("after consent"),
    );
    assert.deepEqual(await f.find(), ["after consent"]);
    const synced = await f.status();
    assert.equal(synced.pending, 0);
    assert.equal(synced.acknowledged, 1);
    assert.ok(synced.worker.lastSuccessAt);
    assert.equal(f.batches.length, 1);
    f.noStoredTokens();
    await f.forget(fresh.id);
    await until(
      "automatic withdrawal",
      async () => (await f.find()).length === 0,
    );
    assert.equal(f.batches.length, 2);

    await f.command(["pause"]);
    await f.record("queued while paused");
    await sleep(1500);
    const paused = await f.status();
    assert.equal(paused.state, "paused");
    assert.equal(paused.pending, 1);
    assert.equal(f.batches.length, 2);
    assert.deepEqual(await f.find(), []);
    await f.command(["resume"]);
    await until("resumed delivery without passing a credential", async () =>
      (await f.find()).includes("queued while paused"),
    );
  } finally {
    await f.disable();
  }
  await f.record("after disable");
  await sleep(1500);
  assert.equal((await f.status()).pending, 0);
  assert.deepEqual(await f.find(), ["queued while paused"]);
  assert.equal(f.batches.length, 3);
});

test("rotating credentials while paused starts a paused sender until resume", async (t) => {
  const f = await fixture(t);
  try {
    await f.enable();
    await f.command(["pause"]);
    await f.record("hold until explicit resume");
    const rotated = await f.enable(f.replacement);
    assert.equal(rotated.state, "paused");
    assert.equal(rotated.worker.running, true);
    assert.equal(rotated.pending, 1);
    assert.deepEqual(f.batches, []);
    await f.command(["resume"]);
    await until("delivery after explicit resume", async () =>
      (await f.find()).includes("hold until explicit resume"),
    );
    assert.deepEqual(f.batches, ["rotated"]);
  } finally {
    await f.disable();
  }
});

test("manual enable leaves capture queued without a background sender", async (t) => {
  const f = await fixture(t);
  try {
    await f.enable(f.first, "--manual");
    await f.record("needs approval");
    await sleep(1500);
    const status = await f.status();
    assert.equal(status.mode, "manual");
    assert.equal(status.worker.running, false);
    assert.equal(status.pending, 1);
    assert.equal(f.batches.length, 0);
    assert.deepEqual(await f.find(), []);
  } finally {
    await f.disable();
  }
});

test("automatic retry recovers from outage; mismatched identity blocks bodies until re-enrollment", async (t) => {
  const f = await fixture(t);
  try {
    await f.enable();
    f.route.offline = true;
    await f.record("offline");
    await until("recorded retry after outage", async () => {
      const status = await f.status();
      return (
        status.pending === 1 &&
        status.worker.lastError === "network" &&
        !!status.worker.nextRetryAt
      );
    });
    assert.equal(f.batches.length, 0);
    f.route.offline = false;
    await until("automatic retry", async () =>
      (await f.find()).includes("offline"),
    );
    const recovered = await f.status();
    assert.ok(recovered.worker.lastSuccessAt);
    assert.equal(recovered.worker.lastError, null);
    assert.equal(recovered.worker.nextRetryAt, null);
    assert.equal(f.batches.length, 1);

    f.route.reassigned = true;
    await f.record("after reassignment");
    await until("blocked identity", async () => {
      const status = await f.status();
      return status.pending === 1 && status.worker.lastError === "identity";
    });
    assert.equal(f.batches.length, 1);
    assert.deepEqual(await f.find(f.other), []);
    f.route.reassigned = false;
    await sleep(1700);
    const blocked = await f.status();
    assert.equal(blocked.worker.running, false);
    assert.equal(blocked.worker.nextRetryAt, null);
    assert.equal(f.batches.length, 1);
    await f.enable(f.replacement);
    await until(
      "delivery after rotating the credential",
      async () => (await f.find()).length === 2,
    );
    assert.deepEqual(await f.find(), ["after reassignment", "offline"]);
    assert.deepEqual(await f.find(f.other), []);
    assert.deepEqual(f.batches, ["initial", "rotated"]);
    f.noStoredTokens();
  } finally {
    await f.disable();
  }
});

test(
  "foreground supervision stops cleanly and sync start recovers a durable backlog",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const api = await fetch(f.to + "/sync/identity", {
      method: "POST",
      headers: { authorization: "Bearer " + f.first },
      body: "{}",
    });
    const envelope = await api.json();
    assert.ok(envelope && typeof envelope === "object" && "result" in envelope);
    await f.queue.enable(
      f.to,
      syncIdentitySchema.parse(envelope.result),
      false,
      "auto",
    );
    const child = f.supervise();
    const ended = once(child, "exit");
    try {
      await until(
        "foreground lease",
        async () => (await f.queue.workerStatus()).running,
      );
      await f.record("foreground");
      await until(
        "foreground delivery",
        async () => (await f.find()).length === 1,
      );
      child.kill("SIGTERM");
      assert.equal((await ended)[0], 0);
      assert.equal((await f.queue.workerStatus()).running, false);
      await f.record("backlog");
      assert.equal((await f.queue.status()).pending, 1);
      await f.command(["start"], f.first);
      await until(
        "restart drains backlog",
        async () => (await f.find()).length === 2,
      );
      f.noStoredTokens();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await f.disable();
    }
  },
);

test("disable wins against delayed automatic enable and backfill", async (t) => {
  const f = await fixture(t);
  await f.enable(f.first, "--manual");
  await f.record("must stay here");
  f.route.intercept = async () => {
    await f.queue.disable();
  };
  await assert.rejects(
    f.enable(f.first, "--auto", "--backfill"),
    /enrollment changed/,
  );
  const state = await f.status();
  assert.equal(state.state, "disabled");
  assert.equal(state.worker.running, false);
  assert.equal(state.pending, 0);
  assert.equal(f.batches.length, 0);
});
