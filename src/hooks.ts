import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  createScanner,
  SyntaxKind,
  parseTree,
  type Node,
  type ParseError,
} from "jsonc-parser";
import { defaultProject } from "./client.js";
import { importFile } from "./import.js";

type HookOptions = {
  home?: string;
  dryRun: boolean;
  remove: boolean;
  cli?: string;
};

function configHome(harness: string, home?: string) {
  const env = home ? {} : process.env;
  const base = harness === "claude" ? env.CLAUDE_CONFIG_DIR : env.CODEX_HOME;
  if (base && !isAbsolute(base))
    throw new Error("Expected an absolute harness config directory");
  return base || join(home ?? homedir(), "." + harness);
}

function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error("Expected a regular file: " + path);
  return readFileSync(path, "utf8");
}

function replace(
  path: string,
  before: string | undefined,
  next: string | undefined,
  backUp = false,
) {
  if (next === before) return;
  if (read(path) !== before)
    throw new Error("File changed while updating hooks: " + path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const backup =
    backUp && before !== undefined
      ? path + ".philotic-" + randomUUID() + ".bak"
      : undefined;
  const flags = { flag: "wx", mode: 0o600 };
  if (backup) writeFileSync(backup, before!, flags);
  if (next === undefined) rmSync(path);
  else {
    const temp = path + "." + randomUUID() + ".tmp";
    writeFileSync(temp, next, flags);
    renameSync(temp, path);
  }
  return backup;
}

function child(parent: Node, name: string, type: "object" | "array") {
  const matches =
    parent.children?.filter((c) => c.children?.[0]?.value === name) ?? [];
  const node = matches[0]?.children?.[1];
  if (matches.length > 1 || (node && node.type !== type))
    throw new Error("Ambiguous or invalid hook property: " + name);
  return node;
}

function tree(text: string) {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  if (!root || errors.length || root.type !== "object")
    throw new Error("Invalid hook configuration; no changes made.");
  const hooks = child(root, "hooks", "object");
  const entries = hooks && child(hooks, "SessionEnd", "array");
  return { root, hooks, entries };
}

function strictJson(text: string) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// Hosts can reindent the command. Match tokens without normalizing strings or dropping duplicate keys.
function compact(text: string) {
  const tokens = createScanner(text);
  let out = "";
  for (
    let kind = tokens.scan();
    kind !== SyntaxKind.EOF;
    kind = tokens.scan()
  ) {
    if (kind !== SyntaxKind.Trivia && kind !== SyntaxKind.LineBreakTrivia)
      out += text.slice(tokens.getTokenOffset(), tokens.getPosition());
  }
  return out;
}

function removeGroup(text: string, node: Node) {
  const start = node.offset;
  const end = start + node.length;
  const scanner = createScanner(text, true);
  scanner.setPosition(end);
  // Remove only the delimiter, not intervening comments, even for the last item.
  if (scanner.scan() === SyntaxKind.CommaToken) {
    return (
      text.slice(0, start) +
      text.slice(end, scanner.getTokenOffset()) +
      text.slice(scanner.getPosition())
    );
  }
  const siblings = node.parent!.children!;
  const previous = siblings[siblings.indexOf(node) - 1];
  if (!previous) return text.slice(0, start) + text.slice(end);
  scanner.setPosition(previous.offset + previous.length);
  if (scanner.scan() !== SyntaxKind.CommaToken)
    throw new Error("Missing hook separator");
  return (
    text.slice(0, scanner.getTokenOffset()) +
    text.slice(scanner.getPosition(), start) +
    text.slice(end)
  );
}

function handler(harness: string, cli: string | undefined) {
  if (
    !cli ||
    !isAbsolute(cli) ||
    /[\r\n\0]/.test(cli) ||
    process.platform === "win32"
  )
    throw new Error(
      "Capture hooks require an absolute CLI path and a POSIX shell.",
    );
  const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
  const command = [
    quote(process.execPath),
    "--disable-warning=ExperimentalWarning",
    quote(cli),
    "hook",
    harness,
  ].join(" ");
  return JSON.stringify({ hooks: [{ type: "command", command, timeout: 30 }] });
}

export function hooks(harness: string, options: HookOptions) {
  const { home, remove, dryRun } = options;
  if (harness !== "claude" && harness !== "codex")
    throw new Error("Unsupported hook harness");
  const config = join(
    configHome(harness, home),
    harness === "claude" ? "settings.json" : "hooks.json",
  );
  const receipt = join(home ?? homedir(), ".philotic", harness + "-hook.json");
  const saved = read(receipt);
  const previous = saved === undefined ? undefined : JSON.parse(saved);
  if (!previous && remove) return { harness, dryRun, status: "not installed" };
  if (previous && previous.config !== config)
    throw new Error(
      "Capture hook config path changed; restore the previous home first.",
    );
  const before = read(config);
  const text = before ?? "{}\n";
  const { root, hooks, entries } = tree(text);
  const group = remove ? "" : handler(harness, options.cli);
  let after: string;

  if (previous) {
    const managed =
      entries?.children?.filter(
        (c) =>
          compact(text.slice(c.offset, c.offset + c.length)) === previous.group,
      ) ?? [];
    if (managed.length !== 1)
      throw new Error(
        "Installed hook was edited, duplicated or removed; refusing to overwrite.",
      );
    const node = managed[0];
    after = remove
      ? removeGroup(text, node)
      : group === previous.group
        ? text
        : text.slice(0, node.offset) +
          group +
          text.slice(node.offset + node.length);
  } else {
    if (
      entries?.children?.some(
        (c) => compact(text.slice(c.offset, c.offset + c.length)) === group,
      )
    )
      throw new Error(
        "Refusing to take ownership of an unmanaged capture hook.",
      );
    // Insert only new bytes. Reformatting the array may discard a neighbor's comments.
    const target = entries ?? hooks ?? root;
    const value = entries
      ? group
      : hooks
        ? '"SessionEnd":[' + group + "]"
        : '"hooks":{"SessionEnd":[' + group + "]}";
    const at = target.offset + 1;
    after =
      text.slice(0, at) +
      value +
      (target.children?.length ? "," : "") +
      text.slice(at);
  }
  if (strictJson(text) && !strictJson(after))
    throw new Error("Invalid hook configuration; no changes made.");
  tree(after);
  let backup;
  if (!dryRun) {
    backup = replace(config, before, after, true);
    replace(
      receipt,
      saved,
      remove ? undefined : JSON.stringify({ config, group }),
    );
  }
  return {
    harness,
    dryRun,
    config,
    backup,
    status: before === after ? "unchanged" : remove ? "remove" : "install",
  };
}

function transcript(harness: string, event: Record<string, unknown>) {
  const {
    session_id: id,
    transcript_path: path,
    hook_event_name: eventName,
  } = event;
  if (
    eventName !== "SessionEnd" ||
    typeof path !== "string" ||
    !isAbsolute(path) ||
    typeof id !== "string" ||
    !/^[-\w]{1,128}$/.test(id)
  )
    return;
  const file = basename(path);
  if (
    harness === "claude"
      ? file !== id + ".jsonl"
      : !file.startsWith("rollout-") || !file.endsWith("-" + id + ".jsonl")
  )
    return;
  const root = join(
    configHome(harness),
    harness === "claude" ? "projects" : "sessions",
  );
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    return;
  const canonical = realpathSync(path);
  const base = realpathSync(root);
  const inside = (rel: string) =>
    rel !== "" &&
    rel !== ".." &&
    !isAbsolute(rel) &&
    !rel.startsWith(".." + sep);
  if (!inside(relative(base, canonical)) || path.split(sep).includes(".."))
    return;
  // The harness may resolve a symlinked home first. Accept either root spelling,
  // but not a symlink within the transcript tree, even to another local session.
  const prefix = [root, base].find((candidate) =>
    inside(relative(candidate, path)),
  );
  if (!prefix) return;
  let directory = prefix;
  for (const part of relative(prefix, path).split(sep).slice(0, -1)) {
    directory = join(directory, part);
    if (!lstatSync(directory).isDirectory()) return;
  }
  return { id, path: canonical };
}

export async function capture(harness: string): Promise<void> {
  if (
    (harness !== "claude" && harness !== "codex") ||
    process.env.PHILOTIC_CAPTURE !== "1" ||
    process.env.PHILOTIC_URL !== undefined ||
    process.stdin.isTTY
  )
    return;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const bytes of process.stdin) {
      size += bytes.length;
      if (size > 1024 * 1024) return;
      chunks.push(bytes);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const source = transcript(harness, input);
    if (!source) return;
    const path =
      process.env.PHILOTIC_DB ??
      join(homedir(), ".philotic", "philotic.sqlite");
    if (!isAbsolute(path)) return;
    const project =
      process.env.PHILOTIC_PROJECT ?? defaultProject(process.cwd());
    const [{ openDb }, { createApi }, { memoryBus }] = await Promise.all([
      import("./storage.js"),
      import("./api.js"),
      import("./bus.js"),
    ]);
    const db = openDb(path);
    try {
      const api = createApi({
        author: "local",
        db,
        bus: memoryBus(),
        models: {},
      });
      await importFile(api, source.path, {
        project,
        harness,
        sessionId: source.id,
        checkpointDb: path,
        dryRun: false,
      });
    } finally {
      db.close();
    }
  } catch {
    // Hook errors must not echo private input or block the terminal.
  }
}
