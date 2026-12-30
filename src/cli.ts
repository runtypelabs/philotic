#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultProject, remoteApi } from "./client.js";
import type { Api, Args } from "./types.js";
import type { SyncOptions } from "./sync.js";

const usage = `Philotic — shared memory and agent messaging

  philotic call TOOL [JSON] [--project NAME] [--human]
  philotic mcp [--project NAME]
  philotic forget ID [--project NAME]
  philotic install pi|opencode|codex|claude|all [--dry-run] [--capture] [--remove]
  philotic import FILE --harness NAME [--project NAME] [--session-id ID] [--dry-run] [--upload] [--replay]
  philotic sync enable --project NAME --to URL --principal NAME [--confirm] [--backfill] [--auto | --manual]
  philotic sync start --project NAME [--db PATH]
  philotic sync watch --project NAME [--db PATH]
  philotic sync status|pause|resume|disable --project NAME
  philotic sync preview --project NAME [--show-bodies] [--limit 1-32]
  philotic sync flush --project NAME [--limit 1-10000 | --review ID]
  philotic audit-engram EXPORT.json
  philotic serve [--host 127.0.0.1] [--port 8789] [--db PATH]
  philotic --help | --version

Defaults to ~/.philotic/philotic.sqlite. Override with --db or PHILOTIC_DB.
Project defaults to PHILOTIC_PROJECT, Git owner/repository, or the directory name.
For remote clients set PHILOTIC_URL and PHILOTIC_TOKEN. For serve, set
PHILOTIC_TOKENS to a JSON object mapping each secret token to a principal.
Remote imports require --upload; --dry-run never uploads.
Sync requires an explicit --project. Use PHILOTIC_SYNC_TOKEN for network
access. Enable checks destination identity and counts only until --confirm.
New routes send automatically after confirmation. Use --manual for explicit
flushes. Existing manual routes stay manual unless you enable --auto --confirm.
Use start to restart the detached sender with current credentials for the same
principal, or watch to run it in the foreground. In manual mode, pass --review
to flush with the reviewId from sync preview --show-bodies to send only that
batch. Sync ignores PHILOTIC_URL and PHILOTIC_TOKEN.
`;

const commands: Record<string, string[]> = {
  call: ["project", "db", "human"],
  mcp: ["project", "db"],
  install: ["dry-run", "remove", "capture"],
  hook: [],
  forget: ["project", "db"],
  import: [
    "project",
    "db",
    "harness",
    "session-id",
    "dry-run",
    "upload",
    "replay",
  ],
  "audit-engram": [],
  serve: ["db", "port", "host"],
};

const syncFlags = {
  enable: ["to", "principal", "confirm", "backfill", "auto", "manual"],
  start: [],
  watch: [],
  status: [],
  preview: ["show-bodies", "limit"],
  flush: ["limit", "review"],
  pause: [],
  resume: [],
  disable: [],
} satisfies Record<SyncOptions["action"] | "start" | "watch", string[]>;

function syncAction(value: string): value is keyof typeof syncFlags {
  return Object.hasOwn(syncFlags, value);
}

function parseObject(text: string, description: string): Args {
  const message = "Expected " + description + " as a JSON object";
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(message);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(message);
  return value;
}

function serverTokens() {
  const tokens = parseObject(
    process.env.PHILOTIC_TOKENS ?? "",
    "PHILOTIC_TOKENS",
  );
  if (
    !Object.keys(tokens).length ||
    Object.entries(tokens).some(
      ([key, value]) =>
        !key ||
        /[\s,]/.test(key) ||
        typeof value !== "string" ||
        !value.trim() ||
        value.trim() !== value ||
        /^human:(?:\s|$)/.test(value),
    )
  )
    throw new Error(
      "PHILOTIC_TOKENS must map bearer tokens to nonempty principals",
    );
  return tokens as Record<string, string>;
}

async function confirmHuman(tool: string, args: Args) {
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new Error(
      "--human requires direct confirmation in a local interactive terminal",
    );
  const { createInterface } = await import("node:readline/promises");
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await prompt.question(
      "Record this request with direct human provenance?\n" +
        JSON.stringify({ tool, args }) +
        "\nType yes to confirm: ",
    );
    if (answer.trim() !== "yes") throw new Error("Cancelled");
  } finally {
    prompt.close();
  }
}

async function main() {
  const { positionals, values, tokens } = parseArgs({
    tokens: true,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      project: { type: "string" },
      db: { type: "string" },
      human: { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
      harness: { type: "string" },
      "session-id": { type: "string" },
      "dry-run": { type: "boolean" },
      remove: { type: "boolean" },
      capture: { type: "boolean" },
      upload: { type: "boolean" },
      replay: { type: "boolean" },
      to: { type: "string" },
      principal: { type: "string" },
      confirm: { type: "boolean" },
      backfill: { type: "boolean" },
      auto: { type: "boolean" },
      manual: { type: "boolean" },
      "show-bodies": { type: "boolean" },
      limit: { type: "string" },
      review: { type: "string" },
    },
  });
  const [command, first, second] = positionals;
  if (values.version) {
    return console.log(
      JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      ).version,
    );
  }
  if (values.help || !command) return console.log(usage);
  if (
    command !== "sync" &&
    (!Object.hasOwn(commands, command) ||
      Object.keys(values).some((key) => !commands[command].includes(key)))
  )
    throw new Error("Unknown command or option. Run philotic --help");
  const count = positionals.length - 1;
  if (
    command === "call"
      ? count < 1 || count > 2
      : count !== (["mcp", "serve"].includes(command) ? 0 : 1)
  )
    throw new Error("Wrong argument count. Run philotic --help");
  const print = (data: unknown) => console.log(JSON.stringify(data, null, 2));
  const dryRun = values["dry-run"] ?? false;
  if (command === "install") {
    const { install } = await import("./install.js");
    const names =
      first === "all" ? ["pi", "opencode", "codex", "claude"] : [first];
    const results = [];
    for (const name of names) {
      const remove = values.remove ?? false;
      const adapter = async (cli: string) => {
        const options = { cli, dryRun, remove };
        return name === "pi" || name === "opencode"
          ? (await import("./native.js")).native(name, options)
          : (await import("./hooks.js")).hooks(name, options);
      };
      const cleanup = remove ? await adapter("") : undefined;
      const result = await install(name, { dryRun, remove });
      const capture =
        values.capture && !remove && result.cli
          ? await adapter(result.cli)
          : cleanup;
      results.push({ ...result, capture });
    }
    return print(results);
  }
  if (command === "hook") {
    process.umask(0o077);
    return (await import("./hooks.js")).capture(first);
  }
  if (command === "audit-engram") {
    const { audit } = await import("./audit.js");
    return print(await audit(first));
  }
  process.umask(0o077);
  const path =
    values.db ??
    process.env.PHILOTIC_DB ??
    join(homedir(), ".philotic", "philotic.sqlite");
  if (!path) throw new Error("Expected a database path");
  if (command === "sync") {
    if (!syncAction(first))
      throw new Error("Unknown sync action. Run philotic --help");
    const allowed = new Set(["project", "db", ...syncFlags[first]]);
    for (const token of tokens) {
      if (token.kind === "option" && !allowed.delete(token.name))
        throw new Error(
          "Unexpected or repeated option for sync " +
            first +
            ": --" +
            token.name,
        );
    }
    const project = values.project;
    if (!project || project.trim() !== project)
      throw new Error("Sync requires an explicit --project NAME");
    if (first === "start" || first === "watch") {
      const { runSender } = await import("./sync-launch.js");
      return print(await runSender(first, { project, dbPath: path }));
    }
    if (values.auto && values.manual)
      throw new Error("Cannot combine --auto and --manual");
    if (first === "enable" && (!values.to?.trim() || !values.principal?.trim()))
      throw new Error("Sync enable requires --to URL and --principal NAME");
    if (values.review !== undefined) {
      if (values.limit !== undefined)
        throw new Error("Cannot combine --review and --limit");
      if (!/^(?:[1-9]|[12][0-9]|3[0-2])\.[0-9a-f]{64}$/.test(values.review))
        throw new Error("Expected --review ID from sync preview --show-bodies");
    }
    let limit: number | undefined;
    if (values.limit !== undefined) {
      const max = first === "preview" ? 32 : 10000;
      limit = Number(values.limit);
      if (!/^[1-9][0-9]*$/.test(values.limit) || limit > max)
        throw new Error("Expected --limit between 1 and " + max);
    }
    const { runSync } = await import("./sync.js");
    return print(
      await runSync({
        action: first,
        project,
        dbPath: path,
        to: values.to,
        principal: values.principal,
        confirm: values.confirm,
        backfill: values.backfill,
        mode: values.auto ? "auto" : values.manual ? "manual" : undefined,
        showBodies: values["show-bodies"],
        review: values.review,
        limit,
      }),
    );
  }
  if (command === "serve") {
    const tokens = serverTokens();
    const host = values.host ?? "127.0.0.1";
    const port = Number(values.port ?? "8789");
    if (!host.trim() || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("Expected a host and port 1–65535");
    const [{ serve }, { openDb }, { localModels }] = await Promise.all([
      import("./server.js"),
      import("./storage.js"),
      import("./models.js"),
    ]);
    const models = localModels(process.env);
    const db = openDb(path);
    try {
      const server = await serve({ host, port, db, tokens, models });
      console.error("Philotic listening on " + host + ":" + port);
      let deadline: NodeJS.Timeout | undefined;
      const close = () => {
        if (deadline) return;
        server.close();
        server.closeIdleConnections();
        deadline = setTimeout(() => server.closeAllConnections(), 5000).unref();
      };
      process.on("SIGINT", close);
      process.on("SIGTERM", close);
      try {
        await new Promise<void>((resolve) => server.once("close", resolve));
        // A closed socket may still have a handler cleaning up a database wait.
        await server.drain();
      } finally {
        clearTimeout(deadline);
        process.off("SIGINT", close);
        process.off("SIGTERM", close);
      }
    } finally {
      db.close();
    }
    return;
  }

  const project =
    values.project ??
    process.env.PHILOTIC_PROJECT ??
    defaultProject(process.cwd());
  const url = process.env.PHILOTIC_URL;
  if (url && values.db) throw new Error("Choose either --db or PHILOTIC_URL");
  if (url && values.human) throw new Error("--human is local-only");
  if (command === "import" && !values.harness)
    throw new Error("An import requires --harness NAME");
  if (command === "import" && url && !dryRun && !values.upload)
    throw new Error("Remote transcript import requires explicit --upload");
  if (!url && values.upload) throw new Error("--upload requires PHILOTIC_URL");
  const args = {
    project,
    ...(command === "call"
      ? parseObject(second ?? "{}", "tool arguments")
      : {}),
  };
  if (values.project !== undefined && values.project !== args.project)
    throw new Error(
      "Tool project conflicts with --project. Supply one project name.",
    );
  if (values.human) await confirmHuman(first, args);
  let api: Api;
  let close: (() => void) | undefined;
  if (dryRun) {
    const offline = async (): Promise<never> => {
      throw new Error("Dry run cannot access Philotic");
    };
    api = { call: offline, events: offline };
  } else if (url) {
    api = remoteApi(url, process.env, command === "mcp");
  } else {
    const [{ createApi }, { memoryBus }, { openDb }, { localModels }] =
      await Promise.all([
        import("./api.js"),
        import("./bus.js"),
        import("./storage.js"),
        import("./models.js"),
      ]);
    const models = localModels(process.env);
    const db = openDb(path);
    close = db.close;
    api = createApi({
      author: values.human ? "human:local" : "local",
      db,
      bus: memoryBus(),
      models,
    });
  }
  try {
    if (command === "mcp") {
      const { stdio } = await import("./stdio.js");
      return await stdio({
        // Local stdio processes share SQLite, not the wake bus. Together with
        // the SDK's 250ms check interval, recheck idle mailboxes once a second.
        events: url
          ? api.events
          : (project, sessionId, after, waitMs, limit, signal) =>
              api.events(
                project,
                sessionId,
                after,
                Math.min(waitMs, 750),
                limit,
                signal,
              ),
        call: (name, args, signal) =>
          api.call(name, { project, ...args }, signal),
      });
    }
    if (command === "import") {
      const { importFile } = await import("./import.js");
      return print(
        await importFile(api, first, {
          harness: values.harness!,
          project,
          sessionId: values["session-id"],
          checkpointDb:
            !dryRun && !url && !values.replay && path !== ":memory:"
              ? resolve(path)
              : undefined,
          dryRun,
        }),
      );
    }
    if (command === "forget")
      return print(await api.call("forget", { project, id: first }));
    return print(await api.call(first, args));
  } finally {
    close?.();
  }
}

main().catch((error: unknown) => {
  console.error(
    "philotic:",
    error instanceof Error ? error.message : "Unknown error",
  );
  process.exitCode = 1;
});
