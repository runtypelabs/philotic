import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

function source(harness: string, cli: string) {
  const shared = `// Philotic: explicit local-only transcript capture. Reinstall to update.
import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'

const enabled = () => process.env.PHILOTIC_CAPTURE === '1' && process.env.PHILOTIC_URL === undefined &&
  (process.env.PHILOTIC_DB === undefined || isAbsolute(process.env.PHILOTIC_DB))
const warn = () => console.error('Philotic: local transcript capture failed. Use manual import to retry.')
function capture(cwd, path, input) {
  if (!enabled()) return
  return new Promise((done) => {
    const child = spawn(${JSON.stringify(process.execPath)}, [
      ${JSON.stringify(cli)}, 'import', path, '--harness', ${JSON.stringify(harness)}
    ], {cwd, stdio:['pipe','ignore','ignore'], timeout:60000})
    child.stdin.on('error', () => {})
    child.on('error', () => {warn(); done()})
    child.on('close', code => {if (code !== 0) warn(); done()})
    child.stdin.end(input)
  })
}
`;
  if (harness === "pi")
    return (
      shared +
      `
export default function (pi) {
  pi.on('agent_settled', async (_event, ctx) => {
    if (!enabled()) return
    const file = ctx.sessionManager.getSessionFile()
    if (file && isAbsolute(file) && file.endsWith('.jsonl')) await capture(ctx.cwd, file).catch(warn)
  })
}
`
    );
  return (
    shared +
    `
export default {
  id: 'philotic-capture',
  setup(ctx) {
    if (!enabled()) return
    const controller = new AbortController()
    const types = ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']
    const drain = async () => {
      for await (const event of ctx.event.subscribe({types, signal:controller.signal})) {
        if (!enabled() || !types.includes(event.type)) continue
        const id = event.data?.sessionID
        const location = event.location
        if (!id || location?.directory !== ctx.location.directory ||
            location.workspaceID !== ctx.location.workspaceID) continue
        try {
          const messages = await ctx.session.context({sessionID:id})
          if (messages.length && !controller.signal.aborted) {
            await capture(location.directory, '-', JSON.stringify({info:{id}, messages}))
          }
        } catch { warn() }
      }
    }
    void drain().catch(() => { if (!controller.signal.aborted) warn() })
    return () => controller.abort()
  }
}
`
  );
}

function read(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error("Expected regular file: " + file);
  return readFileSync(file, "utf8");
}

function replace(file: string, contents: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, contents, { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

export function native(
  harness: string,
  options: { home?: string; dryRun: boolean; remove: boolean; cli: string },
) {
  if (harness !== "pi" && harness !== "opencode")
    throw new Error("Native capture is available for pi and opencode only");
  const { dryRun, remove, cli } = options;
  const home = resolve(options.home ?? homedir());
  const env = options.home ? {} : process.env;
  const path =
    harness === "pi"
      ? join(
          env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"),
          "extensions",
          "philotic-capture.js",
        )
      : join(
          env.XDG_CONFIG_HOME || join(home, ".config"),
          "opencode",
          "plugins",
          "philotic-capture.js",
        );
  if (!isAbsolute(path))
    throw new Error("Expected an absolute config directory");
  const receipt = join(home, ".philotic", "native-" + harness + ".sha256");
  const digest = (body: string) =>
    createHash("sha256").update(path).update("\0").update(body).digest("hex");
  const current = read(path);
  const saved = read(receipt);
  // A legacy digest alone can confirm the location only while the plugin exists.
  const record = saved?.startsWith("{") ? JSON.parse(saved) : undefined;
  if (
    saved !== undefined &&
    (record ? record.path !== path : current === undefined)
  )
    throw new Error(
      "Capture plugin location changed or missing; restore the previous config directory first.",
    );
  if (current !== undefined && (record?.sha256 ?? saved) !== digest(current))
    throw new Error(
      "Refusing to modify unmanaged or edited capture plugin: " + path,
    );
  if (!remove && !isAbsolute(cli))
    throw new Error("Install the Philotic CLI before enabling capture");
  const next = remove ? undefined : source(harness, cli);
  if (!dryRun) {
    if (next !== undefined) {
      if (current !== next) replace(path, next);
      const updated = JSON.stringify({ path, sha256: digest(next) });
      if (saved !== updated) replace(receipt, updated);
    } else if (remove) {
      if (current !== undefined) unlinkSync(path);
      if (saved !== undefined) unlinkSync(receipt);
    }
  }
  return {
    harness,
    dryRun,
    path,
    status: current === next ? "unchanged" : remove ? "remove" : "install",
    requires: "PHILOTIC_CAPTURE=1 and no PHILOTIC_URL",
  };
}
