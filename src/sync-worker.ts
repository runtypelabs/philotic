import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { check } from "./repository.js";
import { openDb } from "./storage.js";
import { credentials, deliveryFailure, origin, send } from "./sync.js";
import { SYNC_MAX_EVENTS, type SyncRoute } from "./sync-protocol.js";
import { SyncQueue } from "./sync-queue.js";

const ttl = 30_000;
export type SenderConfig = {
  dbPath: string;
  route: SyncRoute;
  env: NodeJS.ProcessEnv;
};

function matches(
  pin: SyncRoute,
  current: SyncRoute | undefined,
): current is SyncRoute {
  return (
    !!current &&
    current.state !== "disabled" &&
    current.mode === "auto" &&
    current.enrollment === pin.enrollment &&
    current.deviceId === pin.deviceId &&
    current.url === pin.url &&
    current.principal === pin.principal &&
    current.serverId === pin.serverId &&
    current.version === pin.version
  );
}

export class SenderBusy extends Error {}

// The only shared state is SQLite. Do not rely on process IDs, in-process wake
// hints, or an open capture session to make progress after a failed request.
export async function watchSender(
  { dbPath, route: pin, env }: SenderConfig,
  ready: () => Promise<void>,
) {
  const headers = credentials(env);
  check(
    pin.url === origin(pin.url) && pin.version === 1,
    "Invalid sync destination",
  );
  const file = statSync(dbPath);
  const sourceCurrent = () => {
    const current = statSync(dbPath, { throwIfNoEntry: false });
    return current?.dev === file.dev && current.ino === file.ino;
  };
  const db = openDb(dbPath);
  const queue = new SyncQueue(db, pin.project);
  const lease = { owner: randomUUID(), enrollment: pin.enrollment };
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  let renewing: Promise<void> | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let held = false;
  let renewalError: unknown;
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    check(
      matches(pin, await queue.route()),
      "Automatic sync enrollment changed",
    );
    held = await queue.claim(lease, ttl);
    if (!held)
      throw new SenderBusy("A sender already holds this project's lease");
    let nextRenewal = Date.now() + ttl / 3;
    const maintain = async () => {
      // A sleeping laptop can miss its lease. Reclaim only if no replacement
      // took over. markAttempt also checks lease ownership at dispatch.
      if (!(await queue.renew(lease, ttl)) && !(await queue.claim(lease, ttl)))
        stop();
      nextRenewal = Date.now() + ttl / 3;
    };
    heartbeat = setInterval(() => {
      if (!renewing)
        renewing = maintain()
          .catch((error) => {
            renewalError = error;
            stop();
          })
          .finally(() => {
            renewing = undefined;
          });
    }, ttl / 3);
    await ready();

    let failures = 0;
    let waitingFor: string | undefined;
    let retryAt = 0;
    while (!signal.aborted) {
      if (!sourceCurrent()) break;
      if (Date.now() >= nextRenewal) await (renewing ?? maintain());
      const route = await queue.route();
      if (!matches(pin, route) || signal.aborted) break;
      const pending = await queue.pending(route, SYNC_MAX_EVENTS);
      const first = pending[0];
      const key = first && route.generation + ":" + first.op + ":" + first.id;
      const batchKey = () =>
        key + ":" + pending.map((event) => event.id).join(",");
      if ((retryAt === Infinity ? batchKey() : key) !== waitingFor) {
        retryAt = 0;
        failures = 0;
      }
      if (!first || Date.now() < retryAt) {
        await sleep(1000, undefined, { signal });
        continue;
      }
      try {
        const sent = await send(queue, route, pending, headers, undefined, {
          lease,
          signal,
          sourceCurrent,
        });
        await queue.report(lease, { sent });
        waitingFor = undefined;
        retryAt = 0;
        failures = 0;
      } catch (error) {
        if (signal.aborted || !sourceCurrent()) break;
        const category = deliveryFailure(error);
        if (category === "identity" || category === "credentials") {
          await queue.report(lease, { error: category, retryAt: null });
          break;
        }
        if (category === "payload" || category === "conflict") {
          // Wait for a changed queue or consent, not an unbounded series of
          // requests carrying the same rejected payload.
          waitingFor = batchKey();
          retryAt = Infinity;
          await queue.report(lease, { error: category, retryAt: null });
          continue;
        }
        // Never hold the queue head across retries. A new withdrawal or a
        // changed generation must be noticed even during a long outage.
        waitingFor = key;
        const delay = Math.min(60_000, 1000 * 2 ** Math.min(6, failures++));
        retryAt = Date.now() + Math.floor(delay * (0.8 + Math.random() * 0.2));
        await queue.report(lease, {
          error: category,
          retryAt: new Date(retryAt).toISOString(),
        });
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearInterval(heartbeat);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      await renewing;
      if (held) await queue.release(lease);
    } finally {
      db.close();
    }
  }
  if (renewalError) throw renewalError;
}
