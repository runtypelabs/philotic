import { fork } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { check, InputError } from "./repository.js";
import { openDb } from "./storage.js";
import { credentials } from "./sync.js";
import type { SyncRoute } from "./sync-protocol.js";
import { SyncQueue } from "./sync-queue.js";
import { watchSender, type SenderConfig } from "./sync-worker.js";

function config(
  dbPath: string,
  route: SyncRoute,
  env: NodeJS.ProcessEnv,
): SenderConfig {
  const selected = {
    PHILOTIC_SYNC_TOKEN: env.PHILOTIC_SYNC_TOKEN,
    PHILOTIC_SYNC_ACCESS_CLIENT_ID: env.PHILOTIC_SYNC_ACCESS_CLIENT_ID,
    PHILOTIC_SYNC_ACCESS_CLIENT_SECRET: env.PHILOTIC_SYNC_ACCESS_CLIENT_SECRET,
  };
  credentials(selected);
  return { dbPath: realpathSync(dbPath), route, env: selected };
}

export async function launchSender(
  dbPath: string,
  route: SyncRoute,
  env: NodeJS.ProcessEnv,
) {
  const request = config(dbPath, route, env);
  const ts = import.meta.url.endsWith(".ts");
  const entry = new URL(
    ts ? "./sync-child.ts" : "./sync-child.js",
    import.meta.url,
  );
  // Do not inherit CLI flags, hooks, environment, stdio or the caller's
  // workspace. Only the private IPC channel carries the selected credentials.
  const child = fork(entry, [], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    cwd: fileURLToPath(new URL(".", entry)),
    env: {},
    execArgv: ts ? ["--import", import.meta.resolve("tsx")] : [],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => fail(), 20_000);
    let settled = false;
    function fail(busy = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && !busy) child.kill();
      reject(
        new InputError(
          busy
            ? "An automatic sender is already running or its lease has not yet expired"
            : "Sender startup failed; check sync status and retry sync start",
        ),
      );
    }
    child.once("error", () => fail());
    child.once("exit", () => fail());
    child.once("message", (message) => {
      if (message !== "ready") return fail(message === "busy");
      if (settled) return;
      child.send("start", (error) => {
        if (error) return fail();
        settled = true;
        clearTimeout(timer);
        child.unref();
        child.channel?.unref();
        resolve();
      });
    });
    child.send(request, (error) => {
      if (error) fail();
    });
  });
}

export async function runSender(
  action: "start" | "watch",
  { project, dbPath }: { project: string; dbPath: string },
  env: NodeJS.ProcessEnv = process.env,
) {
  check(
    dbPath && dbPath !== ":memory:",
    "Sync requires a persistent local database",
  );
  const db = openDb(dbPath);
  let route;
  try {
    route = await new SyncQueue(db, project).route();
  } finally {
    db.close();
  }
  check(
    route && route.mode === "auto" && route.state !== "disabled",
    "Automatic sync is not enabled for this project",
  );
  if (action === "start") {
    await launchSender(dbPath, route, env);
    return { project, started: true };
  }
  await watchSender(config(dbPath, route, env), async () => {
    console.error("Philotic automatic sender running");
  });
  return { project, stopped: true };
}
