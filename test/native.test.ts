import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { native } from "../src/native.js";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "philotic plugins "));
  const cli = join(home, "test ' cli.mjs");
  writeFileSync(
    cli,
    `
 import {writeFileSync} from "node:fs"
 let input = "";for await(const bytes of process.stdin)input+=bytes
 writeFileSync('output.json',JSON.stringify({args:process.argv.slice(2),input}))
 `,
  );
  const old = process.env;
  process.env = { ...old };
  delete process.env.PHILOTIC_CAPTURE;
  delete process.env.PHILOTIC_URL;
  delete process.env.PHILOTIC_DB;
  t.after(() => {
    process.env = old;
    rmSync(home, { recursive: true, force: true });
  });
  return { home, cli, dryRun: false, remove: false };
}
async function load(path: string) {
  const js = readFileSync(path, "utf8");
  return (
    await import(
      "data:text/javascript;base64," + Buffer.from(js).toString("base64")
    )
  ).default;
}

test("Pi captures the current saved session only with explicit local opt-in", async (t) => {
  const options = fixture(t);
  const { path } = native("pi", options);
  const output = join(options.home, "output.json");
  const plugin = await load(path);
  let capture!: (event: unknown, ctx: unknown) => Promise<void>;
  plugin({
    on(name: string, fn: typeof capture) {
      assert.equal(name, "agent_settled");
      capture = fn;
    },
  });
  const filename = join(options.home, "saved session ' ; .jsonl");
  const ctx = {
    cwd: options.home,
    sessionManager: { getSessionFile: () => filename },
  };
  await capture({}, ctx);
  assert(!existsSync(output));
  process.env.PHILOTIC_CAPTURE = "1";
  process.env.PHILOTIC_URL = "https://example.com";
  await capture({}, ctx);
  assert(!existsSync(output));
  process.env.PHILOTIC_URL = "";
  await capture({}, ctx);
  assert(!existsSync(output));
  delete process.env.PHILOTIC_URL;
  await capture(
    {},
    { ...ctx, sessionManager: { getSessionFile: () => undefined } },
  );
  assert(!existsSync(output));
  await capture({}, ctx);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).args, [
    "import",
    filename,
    "--harness",
    "pi",
  ]);
});

test("OpenCode listens only to settled sessions at this location; sends context via stdin", async (t) => {
  const options = fixture(t);
  const { path } = native("opencode", options);
  const plugin = await load(path);
  const output = join(options.home, "output.json");
  let done!: () => void;
  const complete = new Promise<void>((resolve) => {
    done = resolve;
  });
  const location = { directory: options.home, workspaceID: "workspace" };
  const event = {
    type: "session.execution.succeeded",
    data: { sessionID: "demo" },
    location,
  };
  const messages = [{ type: "user", text: "hello" }];
  const calls: string[] = [];
  let signal: AbortSignal | undefined;
  const ctx = {
    location,
    event: {
      async *subscribe(options: { signal: AbortSignal }) {
        signal = options.signal;
        yield {
          ...event,
          location: { directory: location.directory, workspaceID: "other" },
        };
        yield { ...event, type: "session.execution.started" };
        yield event;
        done();
      },
    },
    session: {
      context({ sessionID }: { sessionID: string }) {
        calls.push(sessionID);
        return messages;
      },
    },
  };
  assert.equal(plugin.setup(ctx), undefined);
  process.env.PHILOTIC_CAPTURE = "1";
  process.env.PHILOTIC_URL = "https://example.com";
  assert.equal(plugin.setup(ctx), undefined);
  process.env.PHILOTIC_URL = "";
  assert.equal(plugin.setup(ctx), undefined);
  delete process.env.PHILOTIC_URL;
  const cleanup = plugin.setup(ctx);
  await complete;
  cleanup();
  assert(signal?.aborted);
  assert.deepEqual(calls, ["demo"]);
  const result = JSON.parse(readFileSync(output, "utf8"));
  assert.deepEqual(result.args, ["import", "-", "--harness", "opencode"]);
  assert.deepEqual(JSON.parse(result.input), {
    info: { id: "demo" },
    messages,
  });
});
test("native dry-run, removal, edit protection", (t) => {
  const opts = fixture(t);
  const { path } = native("pi", { ...opts, dryRun: true });
  assert(!existsSync(path));
  native("pi", opts);
  assert.equal(native("pi", opts).status, "unchanged");
  assert.equal(
    native("pi", { ...opts, remove: true, cli: "" }).status,
    "remove",
  );
  assert(!existsSync(path));
  writeFileSync(path, "custom plugin");
  assert.throws(() => native("pi", opts), /unmanaged/);
  native("opencode", opts);
  const pluginPath = native("opencode", opts).path;
  writeFileSync(pluginPath, "edited plugin");
  assert.throws(() => native("opencode", { ...opts, remove: true }), /edited/);
});

test("native reinstalls recognize legacy receipts and recover a missing managed file", (t) => {
  const opts = fixture(t);
  const { path } = native("opencode", opts);
  const receipt = join(opts.home, ".philotic", "native-opencode.sha256");
  const digest = createHash("sha256")
    .update(path)
    .update("\0")
    .update(readFileSync(path))
    .digest("hex");
  writeFileSync(receipt, digest);
  assert.equal(native("opencode", opts).status, "unchanged");
  rmSync(path);
  assert.equal(native("opencode", opts).status, "install");
  assert(existsSync(path));
});
