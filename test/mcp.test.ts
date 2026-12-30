import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mcp } from "../src/mcp.js";
import { remoteApi } from "../src/client.js";
import { InputError } from "../src/repository.js";
import { tools } from "../src/tools.js";
import type { Api, Args } from "../src/types.js";

const event = "inbox.changed";
const args = { project: "main", sessionId: "s1" };
const version = "2026-07-28";
const ext = "io.modelcontextprotocol/events";

function api(owner = "s1"): Api {
  return {
    async call(name, args) {
      return { name, args, owner };
    },
    async events(project, sessionId, cursor, wait, limit) {
      assert.equal(project, "main");
      if (sessionId !== owner) throw new InputError("Hidden diagnostic");
      assert.equal(wait, 0);
      assert.equal(limit, 1);
      return {
        cursor: "2",
        items:
          cursor === null
            ? []
            : [{ id: "only-the-id", createdAt: "2026-12-18T09:00:00.000Z" }],
        hasMore: false,
      };
    },
  };
}

function rpc(
  client: Api,
  method: string,
  params: Args = {},
  legacy = false,
  signal?: AbortSignal,
) {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  });
  if (!legacy) {
    headers.set("Mcp-Protocol-Version", version);
    headers.set("Mcp-Method", method);
    if (typeof params.name === "string") headers.set("Mcp-Name", params.name);
    params = {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { [ext]: {} },
        },
      },
    };
  }
  const request = new Request("https://philotic.test/mcp", {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: 42, method, params }),
  });
  return mcp(request, client);
}

async function read(response: Response) {
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const data = body.match(/^data: (.+)$/m)?.[1] ?? body;
  const message = JSON.parse(data);
  assert.equal(message.id, 42);
  return message;
}

test("MCP negotiates both protocol generations with one tool surface", async () => {
  const legacy = await read(
    await rpc(
      api(),
      "initialize",
      {
        clientInfo: { name: "tester", version: "1" },
        capabilities: {},
        protocolVersion: "2025-11-25",
      },
      true,
    ),
  );
  assert.equal(legacy.result.protocolVersion, "2025-11-25");
  assert.equal(legacy.result.capabilities.extensions?.[ext], undefined);
  const modern = await read(await rpc(api(), "server/discover"));
  assert.ok(modern.result.supportedVersions.includes(version));
  assert.deepEqual(modern.result.capabilities.extensions[ext], {});
  for (const old of [true, false]) {
    const listed = await read(await rpc(api(), "tools/list", {}, old));
    assert.deepEqual(
      listed.result.tools.map((t: { name: string }) => t.name),
      tools.map((t) => t.name),
    );
    const name = tools[0].name;
    const call = await read(
      await rpc(api("alex"), "tools/call", { name, arguments: args }, old),
    );
    assert.deepEqual(JSON.parse(call.result.content[0].text), {
      name,
      args,
      owner: "alex",
    });
    const bad = await read(
      await rpc(api(), "tools/call", { name: "unknown" }, old),
    );
    assert.equal(bad.result.isError, true);
  }
});

test("poll uses durable cursors; a second caller cannot reuse the first caller's subscription", async () => {
  const listed = await read(await rpc(api(), "events/list"));
  const first = listed.result.events[0];
  assert.equal(first.name, event);
  assert.deepEqual(first.delivery.sort(), ["poll", "push"]);
  const params = { name: event, arguments: args, maxEvents: 1 };
  const start = await read(
    await rpc(api(), "events/poll", { ...params, cursor: null }),
  );
  assert.deepEqual(start.result.events, []);
  assert.equal(start.result.cursor, "2");
  const page = await read(
    await rpc(api(), "events/poll", { ...params, cursor: "1" }),
  );
  assert.equal(page.result.cursor, "2");
  assert.deepEqual(page.result.events[0].data, { id: "only-the-id" });
  const denied = await read(
    await rpc(api("s2"), "events/poll", { ...params, cursor: "1" }),
  );
  assert.equal(denied.error.code, -32024);
  assert.doesNotMatch(JSON.stringify(denied), /Hidden diagnostic|only-the-id/);
});

test("the HTTP bridge distinguishes denial from a retryable service failure", async (t) => {
  let status = 503;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Hidden diagnostic" }, { status }),
  );
  const remote = remoteApi(
    "https://philotic.test",
    { PHILOTIC_TOKEN: "example" },
    true,
  );
  const poll = async () =>
    read(
      await rpc(remote, "events/poll", {
        name: event,
        arguments: args,
        cursor: "1",
      }),
    );
  const unavailable = await poll();
  assert.equal(unavailable.error.code, -32603);
  assert.doesNotMatch(JSON.stringify(unavailable), /Hidden diagnostic/);
  for (status of [400, 401, 403]) {
    const denied = await poll();
    assert.equal(denied.error.code, -32024);
    assert.doesNotMatch(JSON.stringify(denied), /Hidden diagnostic/);
  }
});

// The SDK unrefs its retry timers. Unlike a real HTTP connection, an
// in-memory stream has no socket to keep Node alive between checks.
function streamClient(t: TestContext, deadline: number) {
  const client = new AbortController();
  const timer = setTimeout(
    () => client.abort(new Error("SSE test deadline")),
    deadline,
  );
  t.after(() => {
    clearTimeout(timer);
    client.abort();
  });
  return client;
}

test(
  "a transient failure keeps push active and replays from the same cursor",
  { timeout: 4000 },
  async (t) => {
    const before = "1";
    let checks = 0;
    const controller = streamClient(t, 3500);
    const response = await rpc(
      {
        ...api(),
        async events(project, session, after, waitMs) {
          assert.deepEqual([project, session], [args.project, args.sessionId]);
          if (after === null) return { cursor: before, items: [] };
          assert.equal(after, before);
          assert.ok(waitMs > 0);
          if (++checks === 1) throw new Error("Hidden diagnostic");
          return {
            cursor: "2",
            items: [{ id: "new-item", createdAt: new Date().toISOString() }],
          };
        },
      },
      "events/stream",
      { name: event, arguments: args, cursor: null },
      false,
      controller.signal,
    );
    assert.match(response.headers.get("content-type") ?? "", /event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    try {
      while (!text.includes("new-item")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value);
      }
      const messages = [...text.matchAll(/^data: (.+)$/gm)].map((m) =>
        JSON.parse(m[1]),
      );
      const active = messages.find(
        (m) => m.method === "notifications/events/active",
      );
      const evt = messages.find(
        (m) => m.method === "notifications/events/event",
      );
      const error = messages.find(
        (m) => m.method === "notifications/events/error",
      );
      assert.equal(error?.params.error.code, -32603);
      assert.doesNotMatch(
        text,
        /Hidden diagnostic|notifications\/events\/terminated/,
      );
      assert.equal(active.params.cursor, before);
      assert.equal(evt.params.cursor, "2");
      assert.deepEqual(evt.params.data, { id: "new-item" });
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
  },
);

test(
  "stdio serves a live connection, then shuts down at EOF",
  { timeout: 8000 },
  async (t) => {
    const child = spawn(process.execPath, [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      "import { stdio } from './src/stdio.ts'; await stdio({});",
    ]);
    const exited = once(child, "exit");
    t.after(() => {
      child.kill();
    });
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "tester", version: "1" },
        },
      }) + "\n",
    );
    const init = JSON.parse((await lines.next()).value!);
    assert.equal(init.result.serverInfo.name, "philotic");
    child.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
    const list = JSON.parse((await lines.next()).value!);
    assert.equal(list.result.tools.length, tools.length);
    child.stdin.end();
    const [code] = await exited;
    assert.equal(code, 0);
  },
);

test(
  "closing an SSE stream aborts its open inbox wait",
  { timeout: 8000 },
  async (t) => {
    const request = streamClient(t, 7500);
    let started!: (signal: AbortSignal) => void;
    const waiting = new Promise<AbortSignal>((resolve) => {
      started = resolve;
    });
    const response = await rpc(
      {
        ...api(),
        async events(_project, _session, after, _ms, _limit, signal) {
          if (after !== null) {
            assert.ok(signal);
            started(signal);
            await once(signal, "abort");
          }
          return { cursor: "3", items: [] };
        },
      },
      "events/stream",
      { name: event, arguments: args, cursor: null },
      false,
      request.signal,
    );
    const reader = response.body!.getReader();
    await reader.read();
    const signal = await waiting;
    assert.equal(signal.aborted, false);
    const stopped = once(signal, "abort");
    request.abort();
    await reader.cancel().catch(() => {});
    await stopped;
  },
);
