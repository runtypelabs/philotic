import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defaultProject, remoteApi } from "../src/client.js";

function local(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "philotic-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prefix = [
    "--import",
    import.meta.resolve("tsx"),
    fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
  ];
  const options = (extra: NodeJS.ProcessEnv) => ({
    cwd: dir,
    env: { HOME: dir, PATH: process.env.PATH, ...extra },
  });
  const command = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    promisify(execFile)(process.execPath, [...prefix, ...args], {
      ...options(extra),
      timeout: 30_000,
    });
  const start = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const child = spawn(process.execPath, [...prefix, ...args], options(extra));
    t.after(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
    return child;
  };
  return { dir, command, start };
}

test("locates projects by owner/repo without exposing credentials", (t) => {
  const { dir } = local(t);
  execFileSync("git", ["init", "--quiet"], { cwd: dir });
  for (const origin of [
    "git@github.com:lab/research.git",
    "https://token@example.org/lab/research/",
    "ssh://git@localhost:4040/lab/research.git",
  ]) {
    execFileSync("git", ["config", "remote.origin.url", origin], { cwd: dir });
    assert.equal(defaultProject(dir), "lab/research");
  }
});

test("local memory persists across CLI processes and honors project scope", async (t) => {
  const { dir, command } = local(t);
  const db = join(dir, "test.sqlite");
  await command([
    "call",
    "remember",
    JSON.stringify({ title: "A decision", body: "example" }),
    "--db",
    db,
    "--project",
    "demo",
  ]);
  const { stdout } = await command(["call", "find", '{"query":"example"}'], {
    PHILOTIC_DB: db,
    PHILOTIC_PROJECT: "demo",
  });
  const [memory] = JSON.parse(stdout);
  assert.equal(memory.title, "A decision");
  assert.equal(memory.origin, "agent");
  assert.equal(memory.author, "local");
  const different = await command([
    "call",
    "find",
    "--db",
    db,
    "--project",
    "other",
  ]);
  assert.deepEqual(JSON.parse(different.stdout), []);
  assert.ok(!existsSync(join(dir, ".philotic")));
});

test("CLI fails closed on missing credentials, non-interactive human flag, and accidental uploads", async (t) => {
  const { dir, command } = local(t);
  await assert.rejects(command(["serve"]), /PHILOTIC_TOKENS/);
  for (const invalid of ["human:", "human: ", "human: alice"]) {
    await assert.rejects(
      command(["serve"], {
        PHILOTIC_TOKENS: JSON.stringify({ token: invalid }),
      }),
      /nonempty principals/,
    );
  }
  await assert.rejects(
    command(["call", "find", '{"project":"different"}', "--project", "demo"]),
    /conflicts with --project/,
  );
  await assert.rejects(
    command(["call", "remember", "--human"]),
    /interactive terminal/,
  );
  await assert.rejects(
    command(["mcp", "--human"]),
    /Unknown command or option/,
  );
  const remote = { PHILOTIC_URL: "https://example.invalid" };
  await assert.rejects(
    command(["import", "transcript.jsonl", "--harness", "pi"], remote),
    /explicit --upload/,
  );
  writeFileSync(
    join(dir, "transcript.jsonl"),
    '{"role":"user","content":"test"}\n',
  );
  const { stdout } = await command(
    ["import", "transcript.jsonl", "--harness", "pi", "--dry-run"],
    remote,
  );
  assert.equal(JSON.parse(stdout).blocks, 1);
  assert.ok(!existsSync(join(dir, ".philotic")));
});

test("local imports resume by default and --replay reads the original file", async (t) => {
  const { dir, command } = local(t);
  writeFileSync(
    join(dir, "messages.jsonl"),
    '{"role":"user","content":"trial"}\n',
  );
  const args = [
    "import",
    "messages.jsonl",
    "--harness",
    "generic",
    "--db",
    "corpus.sqlite",
  ];
  const submitted = async (...flags: string[]) =>
    JSON.parse((await command([...args, ...flags])).stdout).submitted;
  assert.equal(await submitted(), 1);
  assert.equal(await submitted(), 0);
  assert.equal(await submitted("--replay"), 1);
});

test("remote calls require HTTPS, token, complete Access credentials, and no URL path", () => {
  const env = { PHILOTIC_TOKEN: "stub" };
  assert.throws(
    () => remoteApi("https://example.org", { PHILOTIC_TOKEN: "sample\n" }),
    /Invalid characters/,
  );
  assert.throws(() => remoteApi("http://example.org", env), /HTTPS/);
  assert.throws(
    () => remoteApi("https://user:secret@example.org", env),
    /HTTPS/,
  );
  assert.throws(() => remoteApi("https://example.org/mcp", env), /HTTPS/);
  assert.throws(() => remoteApi("https://example.org", {}), /PHILOTIC_TOKEN/);
  assert.throws(
    () =>
      remoteApi("https://example.org", {
        ...env,
        CF_ACCESS_CLIENT_ID: "client",
      }),
    /Set both/,
  );
});

test("remote CLI and event clients forward only the expected envelope", async (t) => {
  const { dir, command } = local(t);
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const result = {
      path: req.url,
      token: req.headers.authorization,
      clientId: req.headers["cf-access-client-id"],
      secret: req.headers["cf-access-client-secret"],
      client: req.headers["x-philotic-client"],
      ...JSON.parse(raw),
    };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ result }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const env = {
    PHILOTIC_URL: url,
    PHILOTIC_TOKEN: "sample",
    CF_ACCESS_CLIENT_ID: "id",
    CF_ACCESS_CLIENT_SECRET: "secret",
  };
  const auth = { token: "Bearer sample", clientId: "id", secret: "secret" };
  const { stdout } = await command(
    ["call", "find", '{"project":"demo"}', "--project", "demo"],
    env,
  );
  assert.deepEqual(JSON.parse(stdout), {
    path: "/call",
    ...auth,
    name: "find",
    args: { project: "demo" },
  });
  assert.deepEqual(
    await remoteApi(url, env, true).events("demo", "xyz", null, 1000, 10),
    {
      path: "/events",
      client: "mcp",
      ...auth,
      project: "demo",
      sessionId: "xyz",
      after: null,
      waitMs: 1000,
      maxEvents: 10,
    },
  );
  assert.ok(!existsSync(join(dir, ".philotic")));
});

test("one install command previews, installs and removes all integrations in isolation", async (t) => {
  const { dir, command } = local(t);
  const args = ["install", "all", "--capture"];
  const plan = JSON.parse((await command([...args, "--dry-run"])).stdout);
  assert.equal(plan.length, 4);
  assert.ok(!existsSync(join(dir, ".philotic")));
  const receipts = JSON.parse((await command(args)).stdout);
  for (const r of receipts) {
    assert.ok(r.capture);
    assert.ok(existsSync(r.config));
    assert.ok(existsSync(r.skill));
  }
  await command(["install", "all", "--remove"]);
  for (const r of receipts) assert.ok(!existsSync(r.skill));
});

function subscribe(project: string, receiver: string) {
  return (
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "events/stream",
      params: {
        name: "inbox.changed",
        arguments: { project, sessionId: receiver },
        cursor: null,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/events": {} },
          },
        },
      },
    }) + "\n"
  );
}

test(
  "ending stdin cancels an in-flight remote MCP event wait",
  { timeout: 15_000 },
  async (t) => {
    const { start } = local(t);
    let waiting: () => void;
    const poll = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (JSON.parse(body).waitMs > 0) {
        waiting();
        return; // Leave the long poll open until the CLI cancels it.
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ result: { cursor: "0", items: [] } }));
    });
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const child = start(["mcp"], {
      PHILOTIC_URL: "http://127.0.0.1:" + address.port,
      PHILOTIC_TOKEN: "client",
    });
    const exit = once(child, "exit");
    child.stdin.write(subscribe("demo", "session"));
    await poll;
    child.stdin.end();
    assert.deepEqual(
      await Promise.race([exit, sleep(2500, null, { ref: false })]),
      [0, null],
    );
  },
);

test(
  "a local MCP stream notices cross-process SQLite mail without the server's long wait",
  { timeout: 30000 },
  async (t) => {
    const { dir, start } = local(t);
    const [{ openDb }, { createApi }, { memoryBus }] = await Promise.all([
      import("../src/storage.js"),
      import("../src/api.js"),
      import("../src/bus.js"),
    ]);
    const path = join(dir, "shared.sqlite");
    const project = "test";
    const db = openDb(path);
    const writer = createApi({
      author: "local",
      db,
      bus: memoryBus(),
      models: {},
    });
    const register = async (name: string) =>
      (
        (await writer.call("join", { project, name, harness: "test" })) as {
          sessionId: string;
        }
      ).sessionId;

    const sender = await register("sender");
    const receiver = await register("receiver");
    const child = start(["mcp", "--db", path, "--project", project]);
    const exit = once(child, "exit");
    try {
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      const read = async () => JSON.parse((await lines.next()).value!);
      child.stdin.write(subscribe(project, receiver));
      assert.equal((await read()).method, "notifications/events/active");
      // Let the SDK's 250ms interval enter an empty inbox wait in the reader.
      await sleep(500);
      const message = (await writer.call("ask", {
        project,
        sessionId: sender,
        to: receiver,
        body: "hello",
      })) as { id: string };
      const event = await Promise.race([
        read(),
        sleep(4000, null, { ref: false }),
      ]);
      assert.equal(event?.method, "notifications/events/event");
      assert.equal(event.params.data.id, message.id);
      child.stdin.end();
      assert.deepEqual(
        await Promise.race([exit, sleep(2500, null, { ref: false })]),
        [0, null],
      );
    } finally {
      if (child.exitCode === null) child.kill();
      await exit;
      db.close();
    }
  },
);

test(
  "serve lets a request in progress finish after SIGTERM",
  { timeout: 20_000 },
  async (t) => {
    const { start } = local(t);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    assert.ok(address && typeof address !== "string");
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const { port } = address;
    const child = start(["serve", "--port", String(port)], {
      PHILOTIC_TOKENS: '{"sample":"alice","personal":"human:alice"}',
    });
    const exit = once(child, "exit");
    const lines = createInterface({ input: child.stderr });
    for await (const line of lines) {
      if (line.startsWith("Philotic listening")) break;
    }
    assert.equal(child.exitCode, null);
    const req = request({
      method: "POST",
      host: "127.0.0.1",
      port,
      path: "/call",
      headers: {
        Authorization: "Bearer sample",
        Expect: "100-continue",
        Connection: "close",
      },
    });
    const continued = once(req, "continue");
    req.flushHeaders();
    await continued;
    const response = once(req, "response");
    child.kill("SIGTERM");
    await sleep(100);
    req.end(
      JSON.stringify({
        name: "remember",
        args: { project: "demo", title: "Task", body: "Ready" },
      }),
    );
    const [res] = await response;
    let result = "";
    for await (const chunk of res) result += chunk;
    assert.equal(res.statusCode, 200, result);
    assert.equal(JSON.parse(result).result.title, "Task");
    assert.deepEqual(await exit, [0, null]);
  },
);
