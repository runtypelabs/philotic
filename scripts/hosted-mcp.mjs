// Direct Streamable HTTP test: no stdio proxy, harness, model or cloud-admin key.
// Use dedicated principals and a disposable project. The caller owns cleanup.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const protocol = "2026-07-28";
const ext = "io.modelcontextprotocol/events";
const name = "inbox.changed";
const {
  PHILOTIC_TEST_URL,
  PHILOTIC_TEST_TOKENS,
  PHILOTIC_TEST_PROJECT: project,
} = process.env;
class CheckFailed extends Error {}
function check(condition, message) {
  if (!condition) throw new CheckFailed(message);
}

async function* messages(response) {
  if (response.headers.get("content-type")?.startsWith("application/json")) {
    yield await response.json();
    return;
  }
  check(
    response.headers.get("content-type")?.startsWith("text/event-stream"),
    "Expected JSON or SSE",
  );
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(
    new TextDecoderStream(),
  )) {
    buffer += chunk;
    let boundary;
    while ((boundary = buffer.match(/\r?\n\r?\n/))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5))
        .join("\n");
      if (data.trim()) yield JSON.parse(data);
    }
  }
}

async function exercise() {
  check(
    project?.trim() && PHILOTIC_TEST_URL && PHILOTIC_TEST_TOKENS,
    "Set PHILOTIC_TEST_URL, PHILOTIC_TEST_PROJECT and PHILOTIC_TEST_TOKENS",
  );
  const url = new URL(PHILOTIC_TEST_URL);
  check(
    url.origin === PHILOTIC_TEST_URL.replace(/\/$/, "") &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && url.hostname === "127.0.0.1")),
    "Use an HTTPS origin or local loopback fixture",
  );
  const tokens = JSON.parse(PHILOTIC_TEST_TOKENS);
  const credentials = ["pi", "opencode", "observer"].map((k) => tokens[k]);
  check(
    credentials.every((t) => typeof t === "string" && t.length > 0) &&
      new Set(credentials).size === 3,
    "Provide distinct pi, opencode and observer tokens",
  );
  let id = 0;
  const controller = new AbortController();
  async function rpc(who, method, params = {}) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer " + tokens[who],
      "Mcp-Protocol-Version": protocol,
      "Mcp-Method": method,
    };
    if (params.name) headers["Mcp-Name"] = params.name;
    const request = {
      jsonrpc: "2.0",
      id: ++id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocol,
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { [ext]: {} },
          },
        },
      },
    };
    const response = await fetch(new URL("/mcp", url), {
      method: "POST",
      headers,
      body: JSON.stringify(request),
      redirect: "error",
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(method === "events/stream" ? 90000 : 15000),
      ]),
    });
    check(response.ok, method + " HTTP " + response.status);
    const frames = messages(response);
    if (method === "events/stream") return frames;
    for await (const msg of frames) if (msg.id === request.id) return msg;
    throw new CheckFailed("No JSON-RPC response to " + method);
  }
  async function call(who, name, args, denied = false) {
    const { result } = await rpc(who, "tools/call", {
      name,
      arguments: { project, ...args },
    });
    if (denied) {
      check(result?.isError === true, "Unexpected access to a private record");
      return;
    }
    check(result && !result.isError, "Tool failed: " + name);
    return JSON.parse(result.content[0].text);
  }
  try {
    const { result: info } = await rpc("pi", "server/discover");
    check(
      info?.capabilities.extensions?.[ext] &&
        info.supportedVersions.includes(protocol),
      "Events not advertised",
    );
    const { result } = await rpc("opencode", "events/list");
    const modes = result?.events.find((e) => e.name === name)?.delivery;
    check(
      modes?.includes("push") && modes.includes("poll"),
      "Missing push or poll",
    );
    const join = async (who, title) =>
      (await call(who, "join", { name: title, harness: "http-test" }))
        .sessionId;
    const [sender, listener, other] = await Promise.all([
      join("pi", "Sender"),
      join("opencode", "Listener"),
      join("opencode", "Decoy"),
    ]);
    const args = { name, arguments: { project, sessionId: listener } };
    const poll = (who, cursor) => rpc(who, "events/poll", { ...args, cursor });
    const frames = await rpc("opencode", "events/stream", {
      ...args,
      cursor: null,
    });
    const { value: active } = await frames.next();
    check(
      active?.method === "notifications/events/active",
      "No active subscription",
    );
    const initial = active.params.cursor;
    check(typeof initial === "string", "Missing durable replay cursor");
    // Let the empty-inbox check enter its wait before writing from another request.
    await sleep(500);
    await call("pi", "ask", {
      sessionId: sender,
      to: other,
      body: "Unrelated mail",
    });
    const marker = randomUUID();
    const question = {
      sessionId: sender,
      to: listener,
      body: marker,
      idempotencyKey: randomUUID(),
    };
    const sent = await call("pi", "ask", question);
    const checkEvent = (e) =>
      check(
        e?.eventId === sent.id &&
          e.name === name &&
          e.data?.id === sent.id &&
          Object.keys(e.data).length === 1 &&
          !JSON.stringify(e).includes(marker),
        "Expected one ID-only notification for the addressed question",
      );
    const { value: live } = await frames.next();
    check(live?.method === "notifications/events/event", "Missing live event");
    checkEvent(live.params);
    const retry = await call("pi", "ask", question);
    check(retry.id === sent.id, "Lost idempotency");
    const { result: replay } = await poll("opencode", initial);
    check(
      replay?.events.length === 1 && replay.cursor === live.params.cursor,
      "Replay disagreed with push",
    );
    checkEvent(replay.events[0]);
    check(
      (await poll("opencode", replay.cursor)).result?.events.length === 0,
      "Duplicate event after replay",
    );
    check(
      (await poll("observer", initial)).error?.code === -32024,
      "Another principal could use the cursor",
    );
    await call("observer", "read", { id: sent.id }, true);
    console.log(
      "PASS direct MCP push, filtered reference-only event, replay and principal isolation",
    );
    const mail = await call("opencode", "read", { id: sent.id });
    check(
      mail.body === marker && mail.recipient === listener,
      "Wrong private message",
    );
    const reply = await call("opencode", "reply", {
      sessionId: listener,
      id: sent.id,
      body: "ACK " + mail.body,
    });
    const inbox = await call("pi", "inbox", { sessionId: sender });
    check(
      inbox.length === 1 &&
        inbox[0].id === reply.id &&
        inbox[0].parentId === sent.id &&
        inbox[0].body === "ACK " + marker,
      "Missing correlated reply",
    );
    await call("opencode", "forget", { id: listener });
    check(
      (await poll("opencode", initial)).error?.code === -32024,
      "Retired listener retained cursor access",
    );
    // An open subscription must also stop on revocation. A duplicate, leaked
    // decoy or unsolicited event before termination fails the test.
    const { value: terminal } = await frames.next();
    check(
      terminal?.method === "notifications/events/terminated" &&
        terminal.params.error?.code === -32024,
      "Expected exactly one event, then stream termination after retirement",
    );
    console.log(
      "PASS private tool read, correlated reply and stream revocation",
    );
  } finally {
    controller.abort();
  }
}
exercise().catch((e) => {
  // Never print server bodies, environment values or exceptions with request details.
  console.error(
    e instanceof CheckFailed
      ? e.message
      : "MCP smoke failed: invalid configuration, transport or response",
  );
  process.exitCode = 1;
});
