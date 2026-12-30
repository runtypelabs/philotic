// Run with node scripts/live-harness.mjs after pnpm build. Requires Docker (local mode),
// Ollama (qwen3.5:4b-mlx), Pi, Codex, OpenCode 2 and Claude Code on PATH.
// Hosted mode targets an existing Worker. Host CLIs run with empty profiles and local inference.
import assert from "node:assert/strict";
import { tools } from "../dist/tools.js";
import { sandbox } from "./live-fixture.mjs";

const json = JSON.stringify;
await sandbox(
  async ({
    model,
    project,
    hosted,
    tmp,
    profile,
    patch,
    call,
    makePrompt,
    piCall,
    restart,
  }) => {
    const claude = profile("claude"),
      codex = profile("codex"),
      oc = profile("opencode");
    function claudeFind(kind, query, expected) {
      const tool = "mcp__philotic__find";
      const output = claude(
        [
          "--bare",
          "--no-session-persistence",
          "--strict-mcp-config",
          "--mcp-config",
          tmp + "/claude/.claude/.claude.json",
          "--tools",
          "",
          "--allowedTools",
          tool,
          "--disallowedTools",
          ...tools
            .filter((t) => t.name !== "find")
            .map((t) => "mcp__philotic__" + t.name),
          "--permission-prompts",
          "none",
          "--model",
          model,
          "--system-prompt",
          "Use the named tool. Copy the entire body field from the first record verbatim. For an empty list return [].",
          "--output-format",
          "stream-json",
          "--verbose",
          "--max-turns",
          "3",
          "-p",
          "Call " +
            tool +
            " once with this input: " +
            json({ project, query, kind }),
        ],
        {
          ANTHROPIC_API_KEY: "ollama",
          ANTHROPIC_BASE_URL: "http://127.0.0.1:11434",
          ANTHROPIC_MODEL: model,
          ANTHROPIC_SMALL_FAST_MODEL: model,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          ENABLE_TOOL_SEARCH: "false",
          CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "0",
        },
      );
      const block = output
        .flatMap((e) => (e.type === "user" ? e.message.content : []))
        .find((b) => b.type === "tool_result" && !b.is_error);
      assert(block, "Claude did not return a tool result");
      const rows = JSON.parse(
        typeof block.content === "string"
          ? block.content
          : block.content[0].text,
      );
      assert.deepEqual(
        rows.map((r) => r.id),
        expected ? [expected.id] : [],
      );
      if (expected) assert.equal(rows[0].body, expected.body);
      const prose = output.find((e) => e.type === "result")?.result ?? "";
      console.log(
        "PASS Claude MCP " + kind + " lookup; final prose matches:",
        prose.includes(expected?.body ?? "[]"),
      );
    }
    const { sessionId } = piCall("join", {
      harness: "pi",
      name: "Lantern",
      body: "Lighthouse owner",
    });
    const memory = piCall("remember", {
      sessionId,
      title: "Weather station",
      body: "The copper weather station uses callsign MESA-846.",
      visibility: "shared",
    });
    assert.equal(memory.author, "pi");
    assert.match(memory.body, /MESA-846/);
    claudeFind("memory", "copper", memory);
    const board = codex([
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
      "--ephemeral",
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
      "--disable",
      "mcp_lazy_stdio_startup",
      "-c",
      "analytics.enabled=false",
      "-c",
      "check_for_update_on_startup=false",
      "--json",
      "-c",
      'mcp_servers.philotic.enabled_tools=["post"]',
      "-c",
      'mcp_servers.philotic.tools.post.approval_mode="approve"',
      "-c",
      'approval_policy="never"',
      `Use only the Philotic MCP post tool to create a new thread. Call it exactly once with {"project":"${project}","title":"Lighthouse","body":"Dock code AZURE-793"}. Do not provide any additional fields. Return only the id field from the successful tool result. No shell commands or other actions.`,
    ]);
    const [thread] = await call("observer", "find", { kind: "thread" });
    assert.equal(
      thread?.author,
      "codex",
      "Codex failed to post: " +
        json(
          board.map((e) => [
            e.type,
            e.item?.type,
            e.item?.status,
            e.error?.message,
          ]),
        ),
    );
    assert.match(thread.body, /AZURE-793/);
    assert(json(board).includes(thread.id));
    claudeFind("thread", "Lighthouse", thread);
    patch(tmp + "/opencode/.config/opencode/opencode.json", (v) => {
      v.mcp.servers.philotic.codemode = false;
      Object.assign(v, {
        model: "ollama/" + model,
        small_model: "ollama/" + model,
        enabled_providers: ["ollama"],
        autoupdate: false,
        experimental: { full_codemode: false },
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "philotic_*", resource: "*", effect: "allow" },
        ],
      });
    });
    let conversation;
    function opencode(tool, args) {
      const k = "philotic_" + tool;
      const events = oc(
        [
          "run",
          "--standalone",
          "--model",
          "ollama/" + model,
          "--format",
          "json",
          ...(conversation
            ? ["--session", conversation]
            : ["--title", "Philotic test"]),
          makePrompt(k, args),
        ],
        {
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_DISABLE_MODELS_FETCH: "1",
          OPENCODE_DISABLE_TELEMETRY: "1",
        },
      );
      const e = events.find(
        (e) =>
          e.type === "tool_use" &&
          e.part.tool === k &&
          e.part.state.status === "completed",
      );
      assert(e?.sessionID, "No successful OpenCode " + tool + " event");
      conversation ??= e.sessionID;
      assert.equal(e.sessionID, conversation);
      return JSON.parse(e.part.state.output);
    }
    const sender = opencode("join", {
      name: "Kestrel",
      harness: "opencode",
    }).sessionId;
    const question = opencode("ask", {
      sessionId: sender,
      to: sessionId,
      body: "Which beacon shifts at 09:40?",
    });
    const [received] = piCall("inbox", { sessionId });
    assert.equal(received.id, question.id);
    const answer = piCall("reply", {
      id: received.id,
      sessionId,
      body: "The beacon is VIOLET-527.",
    });
    assert.match(answer.body, /VIOLET-527/);
    await restart();
    const [reply] = opencode("inbox", { sessionId: sender });
    assert.equal(reply.parentId, question.id);
    assert.equal(reply.id, answer.id);
    assert.equal(reply.body, answer.body);
    assert.deepEqual(await call("observer", "find", { kind: "reply" }), []);
    console.log(
      "PASS OpenCode → Pi → same OpenCode conversation after " +
        (hosted ? "reconnect" : "restart") +
        "; private reply isolated",
    );
    assert.equal(piCall("forget", { id: memory.id }).status, "archived");
    claudeFind("memory", "copper", null);
    console.log("PASS all transport assertions");
  },
);
