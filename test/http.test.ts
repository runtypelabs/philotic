import { InputError } from "../src/repository.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { handler } from "../src/http.js";
import { remoteApi } from "../src/client.js";
import { memoryBus } from "../src/bus.js";
import type { Api } from "../src/types.js";

const tokens = { client: "alice", other: "bob", person: "human:alice" };
const call = { name: "read", args: { id: "abc" } };
function api(author: string): Api {
  return {
    call: async (name, args) => ({ name, args, author }),
    events: async (project, sessionId, after, waitMs, maxEvents) => ({
      cursor: "1",
      items: [],
      project,
      sessionId,
      after,
      waitMs,
      maxEvents,
      author,
    }),
  };
}
function post(
  path: string,
  token: string,
  input: unknown = call,
  headers: Record<string, string> = {},
) {
  return new Request("http://localhost" + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...headers,
    },
    body: typeof input === "string" ? input : JSON.stringify(input),
  });
}

test("health is unauthenticated; data routes fail closed for invalid credentials", async () => {
  const never = () => {
    throw new Error("created unauthorized API");
  };
  const health = await handler(
    new Request("http://localhost/health"),
    {},
    never,
  );
  assert.deepEqual(await health.json(), { ok: true });
  for (const path of ["/call", "/events", "/mcp"]) {
    for (const token of ["invalid", "toString", "__proto__", ""]) {
      assert.equal(
        (await handler(post(path, token), tokens, never)).status,
        401,
      );
    }
    assert.equal((await handler(post(path, "client"), {}, never)).status, 401);
    assert.equal(
      (await handler(post(path, "client"), { client: " " }, never)).status,
      401,
    );
    assert.equal(
      (
        await handler(
          post(path, "client", call, { Origin: "https://example.com" }),
          tokens,
          never,
        )
      ).status,
      403,
    );
  }
});

test("the bearer sets identity for one request, never the JSON body", async () => {
  await Promise.all(
    Object.entries(tokens).map(async ([token, author]) => {
      const r = await handler(
        post("/call", token, { ...call, author: "mallory" }),
        tokens,
        api,
      );
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { result: { ...call, author } });
      assert.equal(r.headers.get("cache-control"), "no-store");
    }),
  );
  assert.equal(
    (
      await handler(
        post("/call", "person", call, { "X-Philotic-Client": "mcp" }),
        tokens,
        api,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await handler(
        post("/call", "person", call, { "X-Previous-Client": "proxy, MCP" }),
        tokens,
        api,
      )
    ).status,
    403,
  );
  for (const path of ["/mcp", "/events"])
    assert.equal(
      (await handler(post(path, "person"), tokens, api)).status,
      403,
    );
});

test("invalid input is rejected before calling the API", async () => {
  for (const payload of [
    "[",
    [],
    null,
    { name: null },
    { ...call, args: "bad" },
  ])
    assert.equal(
      (await handler(post("/call", "client", payload), tokens, api)).status,
      400,
    );
  assert.equal(
    (
      await handler(
        post("/call", "client", ".".repeat(512 * 1024 + 1)),
        tokens,
        api,
      )
    ).status,
    413,
  );
  assert.equal(
    (
      await handler(
        post("/events", "client", {
          project: "p",
          sessionId: "c",
          waitMs: 999999,
        }),
        tokens,
        api,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await handler(
        post("/events", "client", {
          project: "p",
          sessionId: "c",
          maxEvents: -1,
        }),
        tokens,
        api,
      )
    ).status,
    400,
  );
});

test("event polling is scoped and bounded", async () => {
  const subscription = {
    project: "test",
    sessionId: "s",
    after: "0",
    waitMs: 1000,
    maxEvents: 3,
  };
  const response = await handler(
    post("/events", "other", subscription),
    tokens,
    api,
  );
  assert.deepEqual(await response.json(), {
    result: { cursor: "1", items: [], ...subscription, author: "bob" },
  });
});

test("wake all subscribers to one mailbox; never wake unrelated waiters", async () => {
  const bus = memoryBus();
  let other = false;
  const waits = [bus.wait("a", 1000), bus.wait("a", 1000)];
  const unrelated = bus.wait("b", 1000).then(() => {
    other = true;
  });
  await bus.notify("a");
  await Promise.all(waits);
  assert.equal(other, false);
  await bus.notify("b");
  await unrelated;
  await bus.wait("expired", 1);
  await bus.notify("expired");
});

test("the HTTP server accepts MCP over streamed JSON-RPC and closes cleanly", async (t) => {
  const { serve } = await import("../src/server.js");
  const { openDb } = await import("../src/storage.js");
  const db = openDb(":memory:");
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    tokens,
    db,
    models: {},
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const endpoint = "http://127.0.0.1:" + addr.port;
  const env = { PHILOTIC_TOKEN: "person" };
  const args = { project: "demo", title: "Review", body: "Confirmed by Alice" };
  await assert.rejects(
    remoteApi(endpoint, env, true).call("remember", args),
    /Human credentials/,
  );
  const humanNote = await remoteApi(endpoint, env).call("remember", args);
  const agentNote = await remoteApi(endpoint, {
    PHILOTIC_TOKEN: "client",
  }).call("remember", { ...args, body: "Agent inference" });
  assert.equal((humanNote as Record<string, unknown>).origin, "human");
  assert.equal((agentNote as Record<string, unknown>).origin, "agent");
  assert.deepEqual(
    await remoteApi(endpoint, { PHILOTIC_TOKEN: "other" }).call("find", {
      project: "demo",
    }),
    [],
  );
  const response = await fetch(endpoint + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer client",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"serverInfo"/);
});

test("event failures distinguish rejected input from storage outages without leaking diagnostics", async () => {
  for (const [error, expected] of [
    [new InputError("private details"), 400],
    [new Error("private details"), 503],
  ] as const) {
    const response = await handler(
      post("/events", "client", { project: "p", sessionId: "s" }),
      tokens,
      (author) => ({
        ...api(author),
        events: async () => {
          throw error;
        },
      }),
    );
    assert.equal(response.status, expected);
    assert.doesNotMatch(await response.text(), /private details/);
  }
});
