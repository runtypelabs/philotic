import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const model = "qwen3.5:4b-mlx",
  root = import.meta.dirname + "/..";
function hostedTarget(actors) {
  const {
    PHILOTIC_TEST_URL: url,
    PHILOTIC_TEST_PROJECT: project,
    PHILOTIC_TEST_TOKENS: raw,
  } = process.env;
  if ([url, project, raw].every((x) => x === undefined)) return;
  if (
    !url ||
    !/^https:\/\/[a-zA-Z0-9.-]+(:[0-9]{1,5})?\/?$/.test(url) ||
    !project ||
    !/^[a-zA-Z0-9_.:-]{1,64}$/.test(project) ||
    !raw
  )
    throw new Error(
      "Hosted runs require an HTTPS PHILOTIC_TEST_URL, a disposable PHILOTIC_TEST_PROJECT and PHILOTIC_TEST_TOKENS",
    );
  let keys;
  try {
    keys = JSON.parse(raw);
  } catch {
    throw new Error("Invalid PHILOTIC_TEST_TOKENS");
  }
  const values = actors.map((name) => keys?.[name]);
  if (
    !values.every(
      (token) => typeof token === "string" && /^[!-~]+$/.test(token),
    ) ||
    new Set(values).size !== actors.length
  )
    throw new Error(
      "Supply a distinct test token for each of " + actors.join(", "),
    );
  return { url: new URL(url).origin, project, keys };
}

export async function sandbox(test, { syncOnly = false } = {}) {
  const name = "philotic-test-" + randomBytes(6).toString("hex");
  const actors = syncOnly
    ? ["pi", "observer"]
    : ["pi", "claude", "opencode", "codex", "observer"];
  const remote = hostedTarget(actors);
  const tmp = mkdtempSync(join(tmpdir(), "philotic-live-"));
  const project = remote?.project ?? "harness-e2e";
  const keys =
    remote?.keys ??
    Object.fromEntries(actors.map((a) => [a, randomBytes(24).toString("hex")]));
  let url = remote?.url;
  const json = JSON.stringify;
  function run(command, args, env, cwd = root, timeout = 180000) {
    const result = spawnSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.status !== 0)
      throw new Error(
        command +
          " failed (" +
          (result.error?.code ?? result.signal ?? result.status) +
          "): " +
          (remote
            ? "Hosted run: diagnostic output suppressed"
            : (result.stderr ?? "")
          )
            .slice(-450)
            .replace(/[a-f0-9]{48}/gi, "[redacted]"),
      );
    return result.stdout.trim();
  }
  const docker = (...args) => run("docker", args);
  async function connect() {
    const port = docker("port", name, "8789/tcp");
    assert.match(port, /^127\.0\.0\.1:\d+$/);
    url = "http://" + port;
    for (let i = 0; i < 50; i++) {
      if (
        await fetch(url + "/health", { headers: { connection: "close" } })
          .then((r) => r.ok)
          .catch(() => false)
      )
        return;
      await sleep(200);
    }
    throw new Error("Container did not become ready");
  }
  function install(who) {
    const home = join(tmp, who);
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      LANG: "en_US.UTF-8",
      USER: "tester",
      TMPDIR: tmp,
      XDG_CONFIG_HOME: home + "/.config",
      XDG_CACHE_HOME: home + "/.cache",
      XDG_DATA_HOME: home + "/.local/share",
      XDG_STATE_HOME: home + "/.local/state",
      CODEX_HOME: home + "/.codex",
      CLAUDE_CONFIG_DIR: home + "/.claude",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: ["127.0.0.1", "localhost", new URL(url).hostname].join(","),
      PHILOTIC_PROJECT: project,
      PHILOTIC_TOKEN: keys[who],
      PHILOTIC_URL: url,
    };
    const cwd = join(home, "work");
    mkdirSync(cwd, { recursive: true });
    run(process.execPath, [root + "/dist/cli.js", "install", who], env, cwd);
    return { env, cwd };
  }
  function profile(who) {
    const { env, cwd } = install(who);
    return (args, extra = {}) => {
      console.log("Running", who);
      const output = run(
        who,
        args,
        { ...env, ...extra, PHILOTIC_URL: url },
        cwd,
      );
      return output
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l));
    };
  }
  function patch(path, fn) {
    const data = JSON.parse(readFileSync(path, "utf8"));
    fn(data);
    writeFileSync(path, json(data));
  }
  // Use a fresh observer process. Long synchronous model turns can outlive HTTP keep-alives.
  function call(who, tool, args, timeout) {
    return JSON.parse(
      run(
        process.execPath,
        [root + "/dist/cli.js", "call", tool, json({ project, ...args })],
        {
          PATH: process.env.PATH,
          HOME: tmp,
          PHILOTIC_TOKEN: keys[who],
          PHILOTIC_URL: url,
        },
        tmp,
        timeout,
      ),
    );
  }
  const makePrompt = (tool, args) =>
    "Call " +
    tool +
    " exactly once with " +
    json({ project, ...args }) +
    ". Do not use any other tools or guess. Return the tool result and stop.";
  let container = false,
    built = false;
  try {
    const tags = await (await fetch("http://127.0.0.1:11434/api/tags")).json();
    assert(
      tags.models.some((m) => m.name === model),
      "Install the local Ollama model " + model,
    );
    if (remote) {
      console.log("Using hosted Philotic", url, project);
      const data = await fetch(url + "/health", {
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      assert(data.ok, "Worker is unavailable");
      assert.equal(
        call("observer", "find", { limit: 1 }).length,
        0,
        "Choose an empty test project",
      );
    } else {
      console.log("Building Docker server", name);
      docker("build", "-q", "-t", name, ".");
      built = true;
      const file = tmp + "/server.env";
      writeFileSync(
        file,
        "PHILOTIC_TOKENS=" +
          json(Object.fromEntries(actors.map((a) => [keys[a], a]))) +
          "\n",
        { mode: 0o600 },
      );
      docker(
        "run",
        "-d",
        "--name",
        name,
        "--env-file",
        file,
        "--read-only",
        "--tmpfs",
        "/tmp",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=768m",
        "--cpus=2",
        "-v",
        "/data",
        "-p",
        "127.0.0.1::8789",
        name,
      );
      container = true;
      await connect();
    }
    assert.equal(
      (await fetch(url + "/call", { headers: { connection: "close" } })).status,
      401,
    );
    if (syncOnly) {
      // Only synchronization commands and their detached worker receive this
      // credential. The capture harness has a separate home and no endpoint.
      const sync = (home, db, action, ...args) =>
        JSON.parse(
          run(
            process.execPath,
            [
              root + "/dist/cli.js",
              "sync",
              action,
              "--project",
              project,
              "--db",
              db,
              ...(action === "enable"
                ? ["--to", url, "--principal", "pi", "--confirm"]
                : []),
              ...args,
            ],
            {
              PATH: process.env.PATH,
              HOME: home,
              ...(["enable", "flush"].includes(action)
                ? { PHILOTIC_SYNC_TOKEN: keys.pi }
                : {}),
            },
            home,
          ),
        );
      const routes = [];
      try {
        return await test({
          model,
          project,
          tmp,
          call,
          sync(home, db, action, ...args) {
            if (action === "enable")
              routes.push({ home, db, auto: !args.includes("--manual") });
            return sync(home, db, action, ...args);
          },
        });
      } finally {
        for (const { home, db, auto } of routes) {
          const { state } = sync(home, db, "status");
          if (state === "unconfigured") continue;
          if (state !== "disabled")
            assert.equal(sync(home, db, "disable").state, "disabled");
          if (auto) {
            // Disable invalidates the lease. Let the child see that before
            // removing its SQLite file and the Docker endpoint.
            await sleep(2200);
            assert.equal(
              sync(home, db, "status").worker.running,
              false,
              "Sync worker still has a live lease after disable",
            );
          }
        }
      }
    }
    const pi = profile("pi");
    const piDir = tmp + "/pi/.pi/agent";
    writeFileSync(
      piDir + "/models.json",
      json({
        providers: {
          loop: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "ollama",
            models: [
              {
                id: model,
                contextWindow: 32768,
                maxTokens: 1500,
                compat: {
                  supportsDeveloperRole: false,
                  supportsReasoningEffort: false,
                },
              },
            ],
          },
        },
      }),
    );
    patch(piDir + "/mcp.json", (v) => {
      v.mcpServers.philotic.exposure = "direct";
    });
    function piCall(tool, args) {
      const k = "mcp__philotic__" + tool;
      const events = pi(
        [
          "--provider",
          "loop",
          "--model",
          model,
          "--thinking",
          "off",
          "--no-session",
          "--mode",
          "json",
          "--tools",
          k,
          "--system-prompt",
          "Use the specified Philotic MCP tool directly. Do not repeat calls.",
          makePrompt(k, args),
        ],
        { PI_OFFLINE: "1" },
      );
      const result = events.find(
        (e) =>
          e.type === "tool_execution_end" && e.toolName === k && !e.isError,
      );
      assert(result, "No successful Pi " + tool + " tool event");
      return JSON.parse(result.result.content[0].text);
    }
    await test({
      hosted: !!remote,
      model,
      project,
      tmp,
      profile,
      install,
      patch,
      call,
      makePrompt,
      piCall,
      restart: async () => {
        if (remote) {
          if (process.argv.includes("--pause-for-redeploy")) {
            assert(
              process.stdin.isTTY,
              "Redeploy gate needs an interactive terminal",
            );
            const rl = createInterface({
              input: process.stdin,
              output: process.stdout,
            });
            try {
              await rl.question(
                "Reply stored. Redeploy the Worker, then press Enter to resume: ",
              );
            } finally {
              rl.close();
            }
          } else
            console.log(
              "Hosted: reconnecting the CLI without restarting the Worker",
            );
          return;
        }
        docker("restart", "--timeout", "2", name);
        await connect();
      },
    });
  } finally {
    if (container) docker("rm", "-f", "-v", name);
    if (built) docker("image", "rm", name);
    rmSync(tmp, { recursive: true, force: true });
  }
}
