import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  writeFile,
  appendFile,
  readdir,
  readFile,
  stat,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importFile } from "../src/import.js";
import type { Api, Args } from "../src/types.js";

async function fixture(
  t: import("node:test").TestContext,
  harness: string,
  input: unknown[] | string,
) {
  const dir = await mkdtemp(join(tmpdir(), "philotic-import-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, Array.isArray(input) ? "turns.jsonl" : "export.json");
  await writeFile(
    path,
    typeof input === "string"
      ? input
      : input.map((value) => JSON.stringify(value)).join("\n"),
  );
  const records: Args[] = [];
  const api: Api = {
    async events() {
      throw new Error("No events during import");
    },
    async call(name, args) {
      assert.equal(name, "recordBatch");
      const batch = args.records as Args[];
      assert.ok(batch.length > 0 && batch.length <= 64);
      assert.ok(Buffer.byteLength(JSON.stringify(batch)) <= 300 * 1024);
      records.push(...batch.map((r) => ({ ...r, project: args.project })));
    },
  };
  const run = (dryRun = false, sessionId?: string) =>
    importFile(api, path, { project: "demo", harness, dryRun, sessionId });
  const checkpointDb = join(dir, "db.sqlite");
  const checkpointDir = join(dir, "checkpoints");
  await writeFile(checkpointDb, "");
  const resume = (client = api, project = "demo") =>
    importFile(client, path, {
      harness,
      project,
      dryRun: false,
      checkpointDb,
      checkpointDir,
    });
  return { api, path, checkpointDir, checkpointDb, resume, records, run };
}

test("Claude transcript: separate calls/results, strip private blocks, never attest a user", async (t) => {
  const { records, run } = await fixture(t, "claude", [
    {
      sessionId: "abc",
      type: "user",
      message: { role: "user", content: "delegated task" },
      origin: "human",
      author: "me",
    },
    {
      sessionId: "abc",
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", text: "hidden" },
          { type: "redacted_thinking", data: "hidden" },
          { type: "text", text: "Checking" },
          {
            type: "tool_use",
            name: "lookup",
            id: "t1",
            input: { query: "state", reasoning: "hidden" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              { type: "text", text: "ok" },
              { type: "reasoning", text: "hidden" },
            ],
          },
        ],
      },
    },
  ]);
  const report = await run(true);
  assert.equal(report.blocks, 4);
  assert.equal(records.length, 0);
  await run();
  assert.deepEqual(
    records.map((r) => r.role),
    ["user", "assistant", "tool_call", "tool_result"],
  );
  assert.ok(
    records.every(
      (r) => r.sessionId === "abc" && !("origin" in r) && !("author" in r),
    ),
  );
  assert.doesNotMatch(JSON.stringify(records), /hidden/);
  assert.match(String(records[2].body), /lookup/);
  assert.match(String(records[3].body), /t1/);
});

test("Codex: response items, not event mirrors or analysis, with stable replay IDs", async (t) => {
  const { records, run } = await fixture(t, "codex", [
    { type: "session_meta", payload: { id: "history" } },
    {
      type: "response_item",
      timestamp: "2026-01-02T03:04:05Z",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Hi" }],
      },
    },
    { type: "event_msg", payload: { type: "user_message", message: "Hi" } },
    {
      type: "response_item",
      payload: { type: "reasoning", summary: "private" },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        channel: "analysis",
        content: "private",
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        name: "run",
        arguments: '{"cmd":"ls"}',
        call_id: "a",
      },
    },
    {
      type: "response_item",
      payload: { type: "function_call_output", output: "file", call_id: "a" },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Done" }],
      },
    },
  ]);
  await run();
  assert.equal(records[0].createdAt, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(
    records.map((r) => r.role),
    ["user", "tool_call", "tool_result", "assistant"],
  );
  assert.ok(records.every((r) => r.sessionId === "history"));
  const first = records.splice(0);
  await run();
  assert.deepEqual(first, records);
});

test("Pi: toolCall and toolResult, skip private thinking and attachments", async (t) => {
  const { records, run } = await fixture(t, "pi", [
    { type: "session", id: "pi-session" },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private" },
          {
            type: "toolCall",
            id: "a",
            name: "exec",
            arguments: { command: "pwd" },
          },
        ],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "a",
        toolName: "exec",
        content: [
          { type: "text", text: "demo" },
          { type: "image", data: "private" },
        ],
      },
    },
  ]);
  await run();
  assert.deepEqual(
    records.map((r) => r.role),
    ["tool_call", "tool_result"],
  );
  assert.doesNotMatch(JSON.stringify(records), /private/);
  assert.match(String(records[1].body), /demo/);
});

test("OpenCode export: multiline, streaming, both message shapes", async (t) => {
  const { records, run } = await fixture(
    t,
    "opencode",
    JSON.stringify(
      {
        info: { id: "opencode-history" },
        messages: [
          { type: "user", text: "request", time: { created: 1767323045000 } },
          {
            type: "assistant",
            content: [
              { type: "reasoning", text: "private" },
              { type: "text", text: "response" },
              {
                type: "tool",
                name: "exec",
                state: { input: { command: "ls" }, output: "file" },
              },
            ],
          },
          {
            info: { role: "assistant" },
            parts: [{ type: "text", text: "x".repeat(90000) }],
          },
        ],
      },
      null,
      2,
    ),
  );
  await run();
  assert.deepEqual(
    records.map((r) => r.role),
    ["user", "assistant", "tool_call", "tool_result", "assistant", "assistant"],
  );
  assert.equal(records[0].createdAt, "2026-01-02T03:04:05.000Z");
  assert.ok(records.every((r) => r.sessionId === "opencode-history"));
  assert.doesNotMatch(JSON.stringify(records), /private/);
});

test("stable IDs for repeated identical messages; split only at codepoint boundaries", async (t) => {
  const content = "a".repeat(59999) + "🍜\n 🌻".repeat(15000);
  const { records, run } = await fixture(t, "generic", [
    { role: "assistant", content },
    { role: "user", content: "x" },
    { role: "user", content: "x" },
  ]);
  await run(false, "manual");
  assert.equal(
    records
      .filter((r) => r.role === "assistant")
      .map((r) => r.body)
      .join(""),
    content,
  );
  assert.ok(
    records.every(
      (r) =>
        r.sessionId === "manual" && Buffer.byteLength(String(r.body)) <= 60000,
    ),
  );
  assert.equal(new Set(records.map((r) => r.sourceId)).size, records.length);
});

test("scrub secrets before import, do not echo malformed lines", async (t) => {
  const { records, run } = await fixture(t, "generic", [
    {
      role: "user",
      content:
        "export PROVIDER_API_KEY=not-for-upload\nAuthorization: Bearer not-for-upload\n-----BEGIN RSA PRIVATE KEY-----\nnot-for-upload\n-----END RSA PRIVATE KEY-----",
    },
    {
      role: "assistant",
      content: [{ type: "tool_use", input: { token: "not-for-upload" } }],
    },
  ]);
  assert.equal((await run()).redacted, 2);
  assert.doesNotMatch(JSON.stringify(records), /not-for-upload/);
  const invalid = await fixture(t, "generic", "not-for-upload");
  await assert.rejects(
    invalid.run(),
    (error) =>
      error instanceof Error &&
      !error.message.includes("not-for-upload") &&
      error.message.includes("line 1"),
  );
});

test("replays reuse IDs, identical positions stay distinct, and private text tags are suppressed", async (t) => {
  const { run, records } = await fixture(t, "generic", [
    { role: "user", content: "same" },
    { role: "user", content: "same" },
    { role: "assistant", content: "<think>not exposed</think>visible" },
  ]);
  await run();
  const first = records.splice(0);
  await run();
  assert.deepEqual(first, records);
  assert.notEqual(records[0].sourceId, records[1].sourceId);
  assert.doesNotMatch(String(records[2].body), /not exposed/);
  assert.match(String(records[2].body), /visible/);
});

test("malformed OpenCode export fails without printing raw data", async (t) => {
  const { run, records } = await fixture(
    t,
    "opencode",
    '{"info":{"id":"private-session"},"messages":[',
  );
  await assert.rejects(
    run(true),
    (error) =>
      error instanceof Error &&
      error.message.includes("Invalid OpenCode JSON") &&
      !error.message.includes("private-session"),
  );
  assert.deepEqual(records, []);
});

test("incremental JSONL imports: retain session and full replay IDs across CRLF and UTF-8 byte offsets", async (t) => {
  const { path, resume, records, run, checkpointDir } = await fixture(t, "pi", [
    { type: "session", id: "historical" },
    { role: "user", content: "💡 evidence" },
  ]);
  await appendFile(path, "\r\n");
  assert.equal((await resume()).submitted, 1);
  assert.equal((await resume()).rows, 0);
  const [file] = await readdir(checkpointDir);
  const stateFile = join(checkpointDir, file);
  assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(stateFile, "utf8"), /evidence/);
  await appendFile(path, '\r\n{"role":"assistant","content":"follow-up"}\r\n');
  const next = await resume();
  assert.equal(next.rows, 1);
  assert.equal(next.submitted, 1);
  assert.equal(records[1].sessionId, "historical");
  const first = records.splice(0);
  await run();
  assert.deepEqual(records, first);
  await writeFile(stateFile, "not JSON");
  assert.equal((await resume()).submitted, 2);
});

test("same file append, rewrite, truncate, replacement and destination change", async (t) => {
  const { path, resume, records, checkpointDb } = await fixture(t, "generic", [
    { role: "user", content: "first" },
  ]);
  assert.equal((await resume()).submitted, 1);
  assert.equal((await resume()).submitted, 0);
  await appendFile(path, '\n{"role":"assistant","content":"second"}\n');
  assert.equal((await resume()).submitted, 1);
  await writeFile(
    path,
    '{"role":"user","content":"third"}\n{"role":"assistant","content":"second + tail"}\n',
  );
  assert.equal((await resume()).submitted, 2);
  assert.equal(records[2].body, "third");
  await writeFile(path, '{"role":"user","content":"reset"}\n');
  assert.equal((await resume()).submitted, 1);
  await rename(path, path + ".prev");
  await writeFile(path, '{"role":"user","content":"reset"}\n');
  assert.equal((await resume()).submitted, 1);
  assert.equal((await resume(undefined, "other")).submitted, 1);
  await rename(checkpointDb, checkpointDb + ".prev");
  await writeFile(checkpointDb, "");
  assert.equal((await resume()).submitted, 1);
});

test("interrupted batch checkpoints only committed rows", async (t) => {
  const { api, resume, records, path, run } = await fixture(
    t,
    "generic",
    Array.from({ length: 130 }, (_, i) => ({
      role: "user",
      content: "row " + i,
    })),
  );
  await appendFile(path, "\n");
  let calls = 0;
  const failing = {
    ...api,
    async call(name: string, args: Args) {
      if (++calls === 2) throw new Error("simulated interruption");
      return api.call(name, args);
    },
  };
  await assert.rejects(resume(failing), /interruption/);
  assert.equal(records.length, 64);
  assert.equal((await resume()).submitted, 66);
  const recovered = records.splice(0);
  await run();
  assert.deepEqual(records, recovered);
});

test("serialized bytes bound batches and preserve control bytes", async (t) => {
  const content = "🙂".repeat(100000) + "\u0007".repeat(250000);
  const { run, records } = await fixture(t, "generic", [
    { role: "user", content },
  ]);
  assert.ok((await run()).batches > 2);
  assert.equal(records.map((r) => r.body).join(""), content);
});

test("OpenCode snapshots skip replays but retain the last record, including no trailing newline", async (t) => {
  const msg = (id: string, text: string) => ({ type: "user", text, id });
  const packet = (...messages: unknown[]) =>
    JSON.stringify({ info: { id: "archive" }, messages });
  const { records, path, resume } = await fixture(
    t,
    "opencode",
    packet(msg("a", "first"), msg("b", "last")),
  );
  await resume();
  assert.equal(records[1].body, "last");
  assert.equal((await resume()).submitted, 0);
  await writeFile(path, packet(msg("b", "last"), msg("c", "next")));
  assert.equal((await resume()).submitted, 1);
  assert.equal(records[2].body, "next");
});

test("masks common cloud credentials before chunking", async (t) => {
  const secrets = [
    "AKIA" + "A".repeat(16),
    "xoxb-" + "2".repeat(24),
    "AIza" + "b".repeat(35),
    "npm_" + "a".repeat(36),
    "pypi-" + "b".repeat(36),
    "sk_live_" + "1".repeat(24),
    ["eyJabcdef", "eyJdefgh", "abcdef"].join("."),
    "https://account:password123@example.com/path",
  ];
  const { run, records } = await fixture(t, "generic", [
    { role: "user", content: secrets.join(" ") },
  ]);
  await run();
  const text = String(records[0].body);
  for (const s of secrets) assert.ok(!text.includes(s));
  assert.ok(text.includes("https://[redacted]@example.com/path"));
});
