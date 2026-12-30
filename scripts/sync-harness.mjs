// After pnpm build: no flags or --all sync exact synthetic user turns.
// --auto-pi checks native capture of both sides of a tightly restricted turn.
// --native-pi keeps the manual reviewed-batch test. No credentials go to a harness.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { importFile } from "../dist/import.js";
import { sandbox } from "./live-fixture.mjs";

const cli = join(import.meta.dirname, "../dist/cli.js");
const harnesses = ["pi", "opencode"];
const [mode, ...extra] = process.argv.slice(2);
assert(
  !extra.length &&
    [undefined, "--all", "--auto-pi", "--native-pi"].includes(mode),
  "Choose at most one of --all, --auto-pi, --native-pi",
);
if (mode === "--all") harnesses.push("claude", "codex");

function run(command, args, home, extra = {}) {
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    LANG: "en_US.UTF-8",
    USER: "tester",
    TMPDIR: join(home, "tmp"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"),
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "localhost,127.0.0.1",
    ...extra,
  };
  mkdirSync(env.TMPDIR, { recursive: true });
  const cwd = join(home, "work");
  mkdirSync(cwd, { recursive: true });
  const out = spawnSync(command, args, {
    env,
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 180000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (out.status !== 0)
    throw new Error(
      command +
        " failed: " +
        (out.error?.code ?? out.signal ?? out.status) +
        " (raw output suppressed)",
    );
  return out.stdout.trim();
}

function singleLog(directory) {
  const files = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  }).filter((f) => f.isFile() && f.name.endsWith(".jsonl"));
  assert.equal(files.length, 1, "Expected one disposable transcript");
  return join(files[0].parentPath, files[0].name);
}

function generate(harness, model, home, prompt, capture = {}) {
  const config = (relative, data) => {
    const path = join(home, relative);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
    return path;
  };
  const loop = "http://127.0.0.1:11434";
  if (harness === "pi") {
    const dir = join(home, "logs");
    mkdirSync(dir, { recursive: true });
    config(".pi/agent/models.json", {
      providers: {
        loop: {
          api: "openai-completions",
          baseUrl: loop + "/v1",
          apiKey: "ollama",
          models: [
            {
              id: model,
              contextWindow: 32768,
              maxTokens: 256,
              compat: {
                supportsDeveloperRole: false,
                supportsReasoningEffort: false,
              },
            },
          ],
        },
      },
    });
    run(
      "pi",
      [
        "--provider",
        "loop",
        "--model",
        model,
        "--thinking",
        "off",
        "--no-tools",
        "--no-mcp",
        "--session-dir",
        dir,
        "--mode",
        "json",
        prompt,
      ],
      home,
      { PI_OFFLINE: "1", ...capture },
    );
    return singleLog(dir);
  }
  if (harness === "opencode") {
    const ref = "ollama/" + model;
    config(".config/opencode/opencode.json", {
      model: ref,
      small_model: ref,
      enabled_providers: ["ollama"],
      autoupdate: false,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    });
    const oc = (args) =>
      run("opencode", args, home, {
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_TELEMETRY: "1",
      });
    const events = oc([
      "run",
      "--standalone",
      "--model",
      ref,
      "--title",
      "Philotic sync",
      "--format",
      "json",
      prompt,
    ])
      .split("\n")
      .filter((s) => s.startsWith("{"))
      .map((s) => JSON.parse(s));
    const id = events.find((e) => e.type === "step_finish")?.sessionID;
    assert(
      typeof id === "string" && /^ses_[a-zA-Z0-9_-]+$/.test(id),
      "Missing OpenCode session",
    );
    const result = JSON.parse(
      oc(["api", "--standalone", "GET", "/api/session/" + id + "/message"]),
    );
    const messages = result.data ?? result;
    assert(Array.isArray(messages), "Missing OpenCode history");
    return config("snapshot.json", { info: { id }, messages });
  }
  if (harness === "claude") {
    const modelEnv = {
      ANTHROPIC_API_KEY: "ollama",
      ANTHROPIC_BASE_URL: loop,
      ANTHROPIC_MODEL: model,
      ANTHROPIC_SMALL_FAST_MODEL: model,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "0",
    };
    run(
      "claude",
      [
        "--bare",
        "--model",
        model,
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--tools",
        "",
        "--permission-prompts",
        "none",
        "--max-turns",
        "2",
        "-p",
        prompt,
      ],
      home,
      modelEnv,
    );
    return singleLog(join(home, ".claude/projects"));
  }
  mkdirSync(join(home, ".codex"), { recursive: true, mode: 0o700 });
  run(
    "codex",
    [
      "--no-daemon",
      "-a",
      "never",
      "exec",
      "--oss",
      "--local-provider",
      "ollama",
      "--model",
      model,
      "--sandbox",
      "read-only",
      "--web-search",
      "disabled",
      "--skip-git-repo-check",
      "--no-subagents",
      "--no-read-memories",
      "--disable",
      "shell_tool",
      "--disable",
      "apps",
      "--disable",
      "shell_snapshot",
      "--disable",
      "in_app_browser",
      "-c",
      "analytics.enabled=false",
      "-c",
      "check_for_update_on_startup=false",
      "--json",
      prompt,
    ],
    home,
  );
  return singleLog(join(home, ".codex/sessions"));
}

// Read the actual native transcript through the product's parser into a
// one-field allowlist. Ignore all other fields, even native IDs and timestamps.
async function projection(harness, model, home) {
  const prompt = "Reply only OK. Synthetic test marker: " + randomUUID();
  const file = generate(harness, model, home, prompt);
  const selected = [];
  await importFile(
    {
      async call(tool, { records }) {
        assert.equal(tool, "recordBatch");
        for (const row of records)
          if (row.role === "user" && row.body === prompt)
            selected.push(row.body);
      },
    },
    file,
    { harness, project: "offline", dryRun: false },
  );
  assert.equal(
    selected.length,
    1,
    harness + " archive must contain one exact user marker",
  );
  return { harness, body: selected[0], sessionId: randomUUID() };
}

// Exercise the actual Pi extension, from turn completion to a reviewed receipt.
// No test token is passed to Pi. Only the first, exact user event is approved.
function nativePi({ model, project, tmp, call, sync }) {
  const home = join(tmp, "pi-hook");
  mkdirSync(home);
  const db = join(home, "hook.sqlite");
  const route = (...args) => sync(join(tmp, "sync-client"), db, ...args);
  mkdirSync(join(tmp, "sync-client"));
  const find = { kind: "transcript" };
  const remote = () => call("pi", "find", find);
  assert.equal(remote().length, 0, "Use a fresh project");
  run(process.execPath, [cli, "install", "pi", "--capture"], home);
  route("enable", "--manual");
  assert.equal(route("status").mode, "manual");
  const prompt = "Reply only OK. Synthetic extension test: " + randomUUID();
  generate("pi", model, home, prompt, {
    PHILOTIC_DB: db,
    PHILOTIC_CAPTURE: "1",
    PHILOTIC_PROJECT: project,
  });
  const { events, reviewId } = route(
    "preview",
    "--show-bodies",
    "--limit",
    "1",
  );
  const [turn] = events;
  assert(
    events.length === 1 &&
      turn.op === "put" &&
      turn.role === "user" &&
      turn.harness === "pi" &&
      turn.body === prompt &&
      /^[a-f0-9]{64}$/.test(turn.sourceId) &&
      /^[a-f0-9-]{36}$/.test(turn.sessionId) &&
      reviewId,
    "Expected the exact synthetic turn from Pi capture",
  );
  assert.equal(remote().length, 0, "Capture must not upload");
  assert.equal(route("flush", "--review", reviewId).sent, 1);
  const copies = remote();
  assert(
    copies.length === 1 &&
      copies[0].body === prompt &&
      copies[0].basis === "unverified" &&
      copies[0].visibility === "private",
    "Unexpected native capture replica",
  );
  assert.equal(call("observer", "find", find).length, 0);
  route("disable");
  run(
    process.execPath,
    [cli, "forget", turn.id, "--db", db, "--project", project],
    home,
  );
  assert.equal(route("flush").sent, 1);
  assert.equal(remote().length, 0);
  console.log(
    "PASS Pi native capture → reviewed user turn only → private replica → disabled-route withdrawal",
  );
}

// Preview intentionally returns no dispatchable events on a paused route.
// Check the exact queue in read-only mode instead, before permitting delivery.
function pausedRecords(db, project) {
  const view = new DatabaseSync(db, { readOnly: true });
  try {
    return view
      .prepare(
        `SELECT q.phase,q.docId AS id,d.body,d.role,d.harness,d.sourceId,d.sessionId
     FROM sync_outbox q LEFT JOIN sync_exportable d ON d.id=q.docId AND d.project=q.project
     WHERE q.project=? ORDER BY q.seq`,
      )
      .all(project);
  } finally {
    view.close();
  }
}

async function waitFor(label, route, observe) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const value = observe(() => Math.max(1, deadline - Date.now()));
    if (value) return value;
    await sleep(500);
  }
  const { pending, withdrawals, acknowledged, worker } = route("status");
  throw new Error(
    "Timed out waiting for " +
      label +
      " " +
      JSON.stringify({
        pending,
        withdrawals,
        acknowledged,
        running: worker.running,
        error: worker.lastError,
      }),
  );
}

async function automatic({ model, project, tmp, call, sync }) {
  const extension = mode === "--auto-pi";
  const rows = [];
  if (!extension) {
    for (const harness of harnesses) {
      console.log("Generating isolated", harness, "session using local Ollama");
      rows.push(
        await projection(harness, model, join(tmp, "capture-" + harness)),
      );
      console.log("PASS extracted exact synthetic turn from", harness);
    }
  }
  const home = join(tmp, "replica");
  mkdirSync(home);
  const db = join(home, "fixture.sqlite");
  const local = (...args) =>
    JSON.parse(
      run(
        process.execPath,
        [cli, ...args, "--project", project, "--db", db],
        home,
      ),
    );
  const route = (...args) => sync(home, db, ...args);
  function ingest({ harness, body, sessionId }) {
    const file = join(home, sessionId + ".jsonl");
    writeFileSync(
      file,
      JSON.stringify({ role: "user", body, sessionId }) + "\n",
      { mode: 0o600 },
    );
    local("import", file, "--harness", harness, "--replay");
  }
  const find = { kind: "transcript", limit: 32 };
  const remote = (timeout) => call("pi", "find", find, timeout);
  const previous = {
    harness: "generic",
    body: "PRE-CONSENT-" + randomUUID(),
    sessionId: randomUUID(),
  };
  assert.equal(remote().length, 0, "Use a fresh project");
  ingest(previous);
  assert.equal(local("call", "find", JSON.stringify(find)).length, 1);
  assert.equal(route("status").state, "unconfigured");
  route("enable");
  await waitFor("default automatic worker", route, () => {
    const state = route("status");
    assert.equal(state.mode, "auto");
    assert.equal(state.pending, 0, "Consent must not backfill");
    return state.worker.running;
  });
  assert.equal(route("pause").state, "paused");

  const prompt =
    "Reply with just the word OK. Synthetic extension test: " + randomUUID();
  if (extension) {
    const isolated = join(tmp, "pi-hook");
    run(process.execPath, [cli, "install", "pi", "--capture"], isolated);
    generate("pi", model, isolated, prompt, {
      PHILOTIC_DB: db,
      PHILOTIC_CAPTURE: "1",
      PHILOTIC_PROJECT: project,
    });
  } else {
    for (const row of rows) ingest(row);
  }

  // Hold for two worker cycles. Pi has exited, so it cannot append after review.
  await sleep(2400);
  const queued = pausedRecords(db, project);
  const state = route("status");
  assert.equal(state.state, "paused");
  assert.equal(state.pending, queued.length);
  assert.equal(state.acknowledged, 0);
  assert.equal(remote().length, 0, "Paused capture must not upload");
  assert(
    queued.every(
      (r) =>
        r.phase === "queued" &&
        /^[a-f0-9]{64}$/.test(r.sourceId) &&
        /^[a-f0-9-]{36}$/.test(r.sessionId),
    ),
    "Refusing to resume: unexpected queued identity or phase",
  );
  if (extension) {
    const [user, answer] = queued;
    assert(
      queued.length === 2 &&
        user.harness === "pi" &&
        user.role === "user" &&
        user.body === prompt &&
        answer.harness === "pi" &&
        answer.role === "assistant" &&
        answer.sessionId === user.sessionId &&
        answer.body.trim() === "OK",
      "Refusing to resume: expected only the exact synthetic Pi prompt and OK answer",
    );
  } else {
    assert.equal(queued.length, rows.length);
    for (const row of rows)
      assert(
        queued.some(
          (e) =>
            e.sessionId === row.sessionId &&
            e.harness === row.harness &&
            e.body === row.body &&
            e.role === "user",
        ),
        "Refusing to resume: unapproved outbound event",
      );
  }
  console.log(
    "PASS future-only opt-in; pause held; verified exact allowlist",
    queued.length,
  );
  assert.equal(route("resume").state, "enabled");
  function delivered(count) {
    return waitFor(
      "automatic receipt and remote count " + count,
      route,
      (remaining) => {
        const status = route("status");
        assert.equal(status.mode, "auto");
        assert.equal(status.state, "enabled");
        if (
          status.pending ||
          status.withdrawals ||
          status.acknowledged !== count
        )
          return;
        assert.equal(status.uncertain, 0);
        const current = remote(remaining());
        if (current.length === count) return current;
      },
    );
  }
  const copies = await delivered(queued.length);
  for (const row of queued) {
    assert(
      copies.some(
        (c) =>
          c.sessionId === row.sessionId &&
          c.sourceId === row.sourceId &&
          c.harness === row.harness &&
          c.body === row.body &&
          c.role === row.role &&
          c.origin === (row.role === "user" ? "unknown" : "agent") &&
          c.basis === "unverified" &&
          c.author === "pi" &&
          c.visibility === "private",
      ),
      "Missing or misattributed private transcript",
    );
  }
  assert.equal(
    call("observer", "find", find).length,
    0,
    "Observer can see private records",
  );
  console.log(
    "PASS automatic private replication, provenance and observer isolation",
  );

  const ids = (records) => records.map((x) => x.id).sort();
  if (!extension) {
    for (const row of rows) ingest(row);
    assert.deepEqual(ids(await delivered(queued.length)), ids(copies));
    console.log("PASS reimport without duplicates");
  }

  const withdrawn = queued[0];
  local("forget", withdrawn.id);
  const kept = copies.filter((c) => c.sourceId !== withdrawn.sourceId);
  assert.equal(kept.length, copies.length - 1);
  assert.deepEqual(ids(await delivered(kept.length)), ids(kept));
  if (!extension) {
    ingest(rows[0]);
    assert.deepEqual(ids(await delivered(kept.length)), ids(kept));
  }
  console.log("PASS automatic withdrawal preserved unrelated turns");
}
await sandbox(mode === "--native-pi" ? nativePi : automatic, {
  syncOnly: true,
});
