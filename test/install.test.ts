import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { parse } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { install } from "../src/install.js";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "philotic install "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, dryRun: false, remove: false };
}

function cli(home: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return execFileSync(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
      "install",
      ...args,
    ],
    {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, ...env },
      encoding: "utf8",
      stdio: "pipe",
    },
  );
}

test("relative config overrides never install into a working checkout", (t) => {
  const { home } = fixture(t);
  for (const [harness, key] of [
    ["pi", "PI_CODING_AGENT_DIR"],
    ["opencode", "XDG_CONFIG_HOME"],
    ["codex", "CODEX_HOME"],
    ["claude", "CLAUDE_CONFIG_DIR"],
  ]) {
    assert.throws(
      () => cli(home, { [key]: "workspace" }, harness, "--capture"),
      /absolute/,
    );
    assert(!existsSync(join(home, "workspace")));
    assert(!existsSync(join(home, ".philotic")));
  }
});

test("switching config directories cannot strand a managed capture plugin", (t) => {
  const { home } = fixture(t);
  const [result] = JSON.parse(cli(home, {}, "pi", "--capture"));
  const plugin = result.capture.path;
  const switched = { PI_CODING_AGENT_DIR: join(home, "alternate") };
  assert.throws(
    () => cli(home, switched, "pi", "--remove"),
    /location changed/,
  );
  assert(existsSync(plugin));
  cli(home, {}, "pi", "--remove");
  assert(!existsSync(plugin));
});

test("empty config overrides use the default user directory for both integrations", (t) => {
  const { home } = fixture(t);
  const [result] = JSON.parse(
    cli(home, { CODEX_HOME: "" }, "codex", "--capture"),
  );
  assert.equal(result.config, join(home, ".codex/config.toml"));
  assert.equal(result.capture.config, join(home, ".codex/hooks.json"));
  assert(!existsSync(join(home, "hooks.json")));
});
const targets = [
  [
    "codex",
    ".codex/config.toml",
    '# favorite comment\n[mcp_servers.keep]\ncommand = "unchanged"\n',
  ],
  [
    "opencode",
    ".config/opencode/opencode.jsonc",
    '{\n // favorite comment\n "mcp":{"servers":{"keep":{"type":"local","command":["unchanged"]}}},\n}\n',
  ],
  [
    "claude",
    ".claude.json",
    '{"mcpServers":{"keep":{"command":"unchanged"}},"active":true}',
  ],
  [
    "pi",
    ".pi/agent/mcp.json",
    '{"mcpServers":{"keep":{"command":"unchanged"}}}',
  ],
];
for (const [client, filename, content] of targets) {
  test(
    "installer preserves " +
      client +
      " settings and removes only managed entry",
    async (t) => {
      const opt = fixture(t);
      const path = join(opt.home, filename);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      const dry = await install(client, { ...opt, dryRun: true });
      assert.equal(dry.status, "install");
      assert.equal(readFileSync(path, "utf8"), content);
      assert(!existsSync(join(opt.home, ".philotic")));
      const result = await install(client, opt);
      assert.equal(result.config, path);
      assert.equal(readFileSync(result.backup!, "utf8"), content);
      assert.equal(statSync(result.backup!).mode & 0o777, 0o600);
      const data = readFileSync(path, "utf8");
      assert(data.includes("unchanged"));
      if (client !== "codex") assert.match(data, /"philotic": \{\s*\n +"/);
      const entry =
        client === "codex"
          ? (parseToml(data).mcp_servers as any).philotic
          : client === "opencode"
            ? parse(data).mcp.servers.philotic
            : parse(data).mcpServers.philotic;
      assert.deepEqual(
        client === "opencode" ? entry.command : [entry.command, ...entry.args],
        [process.execPath, result.cli, "mcp"],
      );
      assert(readFileSync(result.skill!, "utf8").includes("forget"));
      assert.equal((await install(client, opt)).status, "unchanged");
      assert.equal(
        (await install(client, { ...opt, remove: true })).status,
        "remove",
      );
      assert(!existsSync(result.skill!));
      const after = readFileSync(path, "utf8");
      assert(!after.includes("philotic"));
      assert(after.includes("unchanged"));
      if (content.includes("favorite comment"))
        assert(after.includes("favorite comment"));
      assert.equal(
        (await install(client, { ...opt, remove: true })).status,
        "not installed",
      );
    },
  );
}
test("shared skill survives removal of one harness", async (t) => {
  const opt = fixture(t);
  const result = await install("pi", opt);
  await install("opencode", opt);
  await install("pi", { ...opt, remove: true });
  assert(existsSync(result.skill!));
  await install("opencode", { ...opt, remove: true });
  assert(!existsSync(result.skill!));
});
test("unmanaged, malformed and edited configs are not replaced", async (t) => {
  const opt = fixture(t);
  const path = join(opt.home, ".claude.json");
  for (const content of [
    "{oops",
    '{"mcpServers":{"philotic":{"command":"existing"}}}',
  ]) {
    writeFileSync(path, content);
    await assert.rejects(install("claude", opt));
    assert.equal(readFileSync(path, "utf8"), content);
  }
  rmSync(path);
  await install("claude", opt);
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.mcpServers.philotic.command = "edited";
  writeFileSync(path, JSON.stringify(config));
  await assert.rejects(install("claude", { ...opt, remove: true }), /edited/);
});
