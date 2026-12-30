import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

const root = fileURLToPath(new URL("../", import.meta.url));
const harnesses = ["pi", "opencode", "codex", "claude"];
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
type Options = { dryRun: boolean; remove: boolean; home?: string };
type Receipt = { config: string; entry: string; skill: string };
type State = {
  clients: Record<string, Receipt>;
  skills: Record<string, string>;
};

function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error("Expected regular file: " + path);
  return readFileSync(path, "utf8");
}

function write(
  path: string,
  before: string | undefined,
  after: string | undefined,
  backup = false,
) {
  if (before === after) return;
  if (read(path) !== before)
    throw new Error("File changed during install: " + path);
  const id = randomUUID();
  const opts = { flag: "wx", mode: 0o600 };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const saved =
    backup && before !== undefined
      ? path + ".philotic-" + id + ".bak"
      : undefined;
  if (saved) writeFileSync(saved, before!, opts);
  if (after === undefined) rmSync(path);
  else {
    const temp = path + "." + id + ".tmp";
    writeFileSync(temp, after, opts);
    renameSync(temp, path);
  }
  return saved;
}

// npx may evict a cached package immediately after installation. Never point a host there.
function runtime(home: string) {
  const source = join(root, "dist", "cli.js");
  if (!/[/\\](?:_npx|dlx)[/\\]/.test(root))
    return { cli: source, prepare: () => {} };
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const dir = join(home, ".philotic", "runtime");
  const dest = join(
    dir,
    manifest.version +
      "-" +
      digest(JSON.stringify(manifest.dependencies)).slice(0, 12),
  );
  const cli = join(dest, "dist", "cli.js");
  return {
    cli,
    prepare() {
      if (existsSync(cli)) return;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const staging = mkdtempSync(join(dir, ".stage-"));
      try {
        for (const name of ["dist", "skills", "migrations"]) {
          const src = join(root, name);
          if (existsSync(src))
            cpSync(src, join(staging, name), { recursive: true });
        }
        writeFileSync(
          join(staging, "package.json"),
          JSON.stringify({
            private: true,
            name: manifest.name,
            version: manifest.version,
            type: "module",
            dependencies: manifest.dependencies,
          }),
        );
        const options = {
          cwd: staging,
          stdio: ["ignore", 2, 2] as ["ignore", number, number],
        };
        const pnpm = spawnSync(
          "pnpm",
          [
            "install",
            "--prod",
            "--ignore-scripts",
            "--ignore-workspace",
            "--no-lockfile",
          ],
          options,
        );
        const result =
          (pnpm.error as NodeJS.ErrnoException)?.code === "ENOENT"
            ? spawnSync(
                "npm",
                [
                  "install",
                  "--omit=dev",
                  "--ignore-scripts",
                  "--no-fund",
                  "--no-audit",
                  "--no-package-lock",
                ],
                options,
              )
            : pnpm;
        if (result.status !== 0)
          throw new Error("Could not install persistent Philotic runtime");
        renameSync(staging, dest);
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    },
  };
}

const marker = "# philotic managed stdio";
const block =
  /^# philotic managed stdio\r?\n\[mcp_servers\.philotic\]\r?\ncommand = [^\n]+\nargs = [^\n]+\n(?:env_vars = [^\n]+\n)?# end philotic\r?\n?/m;

function patch(
  harness: string,
  before: string | undefined,
  cli: string,
  receipt: Receipt | undefined,
  remove: boolean,
) {
  const toml = harness === "codex";
  const opencode = harness === "opencode";
  const key = toml ? "mcp_servers" : opencode ? "mcp" : "mcpServers";
  const current = before ?? (toml ? "" : "{}\n");
  function server(text: string) {
    const errors: ParseError[] = [];
    const doc = toml
      ? parseToml(text)
      : parse(text, errors, {
          allowTrailingComma: opencode,
          disallowComments: !opencode,
        });
    const object = (v: unknown) =>
      v !== null && typeof v === "object" && !Array.isArray(v);
    if (errors.length || !object(doc) || (key in doc && !object(doc[key])))
      throw new Error("Invalid " + harness + " config; no changes made");
    if (opencode && doc.mcp) {
      if ("philotic" in doc.mcp)
        throw new Error(
          "Existing OpenCode v1 entry. Migrate it to mcp.servers before installing.",
        );
      if ("servers" in doc.mcp && !object(doc.mcp.servers))
        throw new Error("Invalid OpenCode mcp.servers");
      return doc.mcp.servers?.philotic;
    }
    return doc[key]?.philotic;
  }
  const old = server(current);
  if (old !== undefined && receipt?.entry !== digest(JSON.stringify(old)))
    throw new Error(
      "Refusing to overwrite an unmanaged or edited philotic entry in " +
        harness,
    );
  if (remove && old === undefined) return { text: before, entry: "" };
  const args = [cli, "mcp"];
  const entry = opencode
    ? { type: "local", command: [process.execPath, ...args] }
    : { command: process.execPath, args };
  let text: string;
  if (toml) {
    if (old !== undefined && !block.test(current))
      throw new Error(
        "Managed Codex block has changed; inspect it before retrying.",
      );
    text = old === undefined ? current : current.replace(block, "");
    if (!remove) {
      const env = [
        "PHILOTIC_MODEL",
        "PHILOTIC_EMBED_MODEL",
        "PHILOTIC_OLLAMA",
        "PHILOTIC_URL",
        "PHILOTIC_TOKEN",
        "PHILOTIC_DB",
        "PHILOTIC_PROJECT",
        "CF_ACCESS_CLIENT_ID",
        "CF_ACCESS_CLIENT_SECRET",
      ];
      text +=
        (text && !text.endsWith("\n") ? "\n" : "") +
        [
          marker,
          "[mcp_servers.philotic]",
          "command = " + JSON.stringify(process.execPath),
          "args = " + JSON.stringify(args),
          "env_vars = " + JSON.stringify(env),
          "# end philotic",
          "",
        ].join("\n");
    }
  } else {
    text = applyEdits(
      current,
      modify(
        current,
        opencode ? [key, "servers", "philotic"] : [key, "philotic"],
        remove ? undefined : entry,
        { formattingOptions: { insertSpaces: true, tabSize: 2 } },
      ),
    );
  }
  const result = server(text);
  if (remove ? result !== undefined : !result)
    throw new Error("Could not safely update " + harness + " config");
  return { text, entry: remove ? "" : digest(JSON.stringify(result)) };
}

export async function install(harness: string, options: Options) {
  if (!harnesses.includes(harness))
    throw new Error("Choose " + harnesses.join(", "));
  const { dryRun, remove } = options;
  const home = resolve(options.home ?? homedir());
  const env = options.home ? {} : process.env;
  const open = join(
    env.XDG_CONFIG_HOME || join(home, ".config"),
    "opencode",
    "opencode.json",
  );
  const config = (
    {
      pi: join(
        env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"),
        "mcp.json",
      ),
      claude: env.CLAUDE_CONFIG_DIR
        ? join(env.CLAUDE_CONFIG_DIR, ".claude.json")
        : join(home, ".claude.json"),
      codex: join(env.CODEX_HOME || join(home, ".codex"), "config.toml"),
      opencode: existsSync(open + "c") ? open + "c" : open,
    } as Record<string, string>
  )[harness];
  if (!isAbsolute(config))
    throw new Error("Expected an absolute harness config directory");
  const skill = join(
    harness === "claude"
      ? env.CLAUDE_CONFIG_DIR || join(home, ".claude")
      : join(home, ".agents"),
    "skills",
    "philotic",
    "SKILL.md",
  );
  const stateFile = join(home, ".philotic", "installs.json");
  const saved = read(stateFile);
  const state: State = saved ? JSON.parse(saved) : { clients: {}, skills: {} };
  const receipt = state.clients[harness];
  if (remove && !receipt) return { harness, dryRun, status: "not installed" };
  if (receipt && (receipt.config !== config || receipt.skill !== skill))
    throw new Error(
      "Config location changed; uninstall using the previous home first.",
    );
  const { cli, prepare } = runtime(home);
  const before = read(config);
  const { text, entry } = patch(harness, before, cli, receipt, remove);
  const previous = read(skill);
  if (previous !== undefined && digest(previous) !== state.skills[skill])
    throw new Error("Existing skill is unmanaged or edited: " + skill);
  if (remove) delete state.clients[harness];
  else state.clients[harness] = { config, entry, skill };
  const keep = Object.values(state.clients).some((r) => r.skill === skill);
  const target = !keep
    ? undefined
    : remove
      ? previous
      : readFileSync(join(root, "skills", "philotic", "SKILL.md"), "utf8");
  if (!keep) delete state.skills[skill];
  else if (target !== undefined) state.skills[skill] = digest(target);
  const changed = before !== text || target !== previous;
  let backup: string | undefined;
  if (!dryRun) {
    if (!remove) prepare();
    backup = write(config, before, text, true);
    write(skill, previous, target);
    write(stateFile, saved, JSON.stringify(state, null, 2) + "\n");
  }
  return {
    harness,
    dryRun,
    status: !changed ? "unchanged" : remove ? "remove" : "install",
    config,
    skill,
    cli,
    backup,
  };
}
