import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { scrub } from "./import.js";
import { check, InputError, stableId } from "./repository.js";
import { openDb } from "./storage.js";
import { SyncQueue, type SyncLease } from "./sync-queue.js";
import {
  SYNC_MAX_BYTES,
  SYNC_MAX_EVENTS,
  syncBatchSchema,
  syncIdentitySchema,
  syncReceiptSchema,
  type SyncBatch,
  type SyncEvent,
  type SyncIdentity,
  type SyncRoute,
} from "./sync-protocol.js";

export type SyncOptions = {
  action:
    "enable" | "pause" | "resume" | "disable" | "status" | "preview" | "flush";
  project: string;
  dbPath: string;
  to?: string;
  principal?: string;
  confirm?: boolean;
  backfill?: boolean;
  mode?: SyncRoute["mode"];
  showBodies?: boolean;
  limit?: number;
  review?: string;
};

export function origin(input: string) {
  const target = URL.parse(input);
  check(
    target &&
      !target.username &&
      !target.password &&
      target.pathname === "/" &&
      !target.search &&
      !target.hash &&
      /^https?:\/\/[^/?#\\\s@]+\/?$/i.test(input) &&
      (target.protocol === "https:" ||
        (target.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))),
    "Sync requires an HTTPS origin or HTTP on loopback, without a path or credentials",
  );
  return target.origin;
}

export function credentials(env: NodeJS.ProcessEnv) {
  const token = env.PHILOTIC_SYNC_TOKEN;
  const id = env.PHILOTIC_SYNC_ACCESS_CLIENT_ID;
  const secret = env.PHILOTIC_SYNC_ACCESS_CLIENT_SECRET;
  check(
    token && /^[!-~]+$/.test(token) && !token.includes(","),
    "Set PHILOTIC_SYNC_TOKEN to a dedicated agent credential",
  );
  check(
    (!id && !secret) ||
      (id && secret && /^[!-~]+$/.test(id) && /^[!-~]+$/.test(secret)),
    "Set both PHILOTIC_SYNC_ACCESS_CLIENT_ID and PHILOTIC_SYNC_ACCESS_CLIENT_SECRET",
  );
  const headers = new Headers({
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
  });
  if (id && secret) {
    headers.set("CF-Access-Client-Id", id);
    headers.set("CF-Access-Client-Secret", secret);
  }
  return headers;
}

// Never surface response text, URLs from redirects, or input validation payloads.
class Transient extends Error {}
async function post(
  url: string,
  headers: Headers,
  path: "identity" | "batch",
  body: string,
  signal?: AbortSignal,
) {
  const failure = "Sync request failed; check the destination and retry";
  const timeout = AbortSignal.timeout(30_000);
  try {
    const response = await fetch(url + "/sync/" + path, {
      method: "POST",
      redirect: "error",
      headers,
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      const message = "Sync " + path + " failed (HTTP " + response.status + ")";
      if (response.status === 429 || response.status >= 500)
        throw new Transient(message);
      throw new InputError(message);
    }
    check(response.status === 200 && response.body, "Invalid sync response");
    // Neither identity nor receipt contains a transcript. Bound the response
    // even when a proxy or an incorrectly configured server sends a stream.
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 16384) {
        await reader.cancel();
        throw new InputError("Sync response too large");
      }
      chunks.push(value);
    }
    return (
      JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        result?: unknown;
      } | null
    )?.result;
  } catch (error) {
    if (error instanceof InputError || error instanceof Transient) throw error;
    throw new Transient(failure);
  }
}

async function identify(
  url: string,
  headers: Headers,
  principal: string,
  signal?: AbortSignal,
) {
  const parsed = syncIdentitySchema.safeParse(
    await post(url, headers, "identity", "{}", signal),
  );
  check(parsed.success, "Invalid sync destination identity");
  check(
    parsed.data.principal === principal,
    "Sync principal mismatch; check the dedicated token",
  );
  return parsed.data;
}

function destination({ serverId, principal, version }: SyncIdentity) {
  return { serverId, principal, version };
}

function projectBatch(route: SyncRoute, pending: SyncEvent[]) {
  const batch: SyncBatch = {
    ...destination(route),
    project: route.project,
    deviceId: route.deviceId,
    batchId: randomUUID(),
    events: [],
  };
  let size = Buffer.byteLength(JSON.stringify(batch));
  for (const event of pending) {
    // A malformed or conflicting put must not block a withdrawal.
    if (event.op !== pending[0].op) break;
    const projected =
      event.op === "put" ? { ...event, body: scrub(event.body) } : event;
    size +=
      Buffer.byteLength(JSON.stringify(projected)) +
      (batch.events.length ? 1 : 0);
    if (size > SYNC_MAX_BYTES) break;
    batch.events.push(projected);
  }
  check(
    syncBatchSchema.safeParse(batch).success,
    "A pending record cannot be sent. Review its size and metadata locally before retrying.",
  );
  return batch;
}

// A review covers exactly one masked projection and its consent generation.
// New events behind it do not get included; a changed head requires re-review.
async function reviewId(route: SyncRoute, events: SyncEvent[]) {
  return (
    events.length +
    "." +
    (await stableId([
      "sync-preview-v1",
      route.project,
      route.url,
      route.deviceId,
      route.serverId,
      route.principal,
      route.generation,
      JSON.stringify(events),
    ]))
  );
}

// Persist only bounded categories; never a response, body or credential.
export function deliveryFailure(error: unknown) {
  if (error instanceof Transient) return "network";
  if (!(error instanceof InputError)) return "storage";
  if (/HTTP (401|403)/.test(error.message)) return "credentials";
  if (/identity|principal/i.test(error.message)) return "identity";
  if (/HTTP 409/.test(error.message)) return "conflict";
  return "payload";
}

export async function send(
  queue: SyncQueue,
  route: SyncRoute,
  pending: SyncEvent[],
  headers: Headers,
  review?: string,
  worker?: {
    lease: SyncLease;
    signal: AbortSignal;
    sourceCurrent: () => boolean;
  },
) {
  const batch = projectBatch(route, pending);
  if (review !== undefined)
    check(
      (await reviewId(route, batch.events)) === review,
      "Sync preview changed; review the next batch again",
    );
  const source = pending.slice(0, batch.events.length);
  const body = JSON.stringify(batch);
  for (let attempt = 0; ; attempt++) {
    try {
      const identity = await identify(
        route.url,
        headers,
        route.principal,
        worker?.signal,
      );
      check(
        identity.serverId === route.serverId &&
          identity.version === route.version,
        "Sync destination identity changed; no transcript was sent",
      );
      // Check the original rows, not their masked outbound representation.
      // Repeat the check after every backoff, including a lost acknowledgement.
      worker?.signal.throwIfAborted();
      check(!worker || worker.sourceCurrent(), "Sync database changed");
      await queue.markAttempt(route, source, worker?.lease);
      check(!worker || worker.sourceCurrent(), "Sync database changed");
      const receipt = syncReceiptSchema.safeParse(
        await post(route.url, headers, "batch", body, worker?.signal),
      );
      check(
        receipt.success &&
          receipt.data.serverId === batch.serverId &&
          receipt.data.principal === batch.principal &&
          receipt.data.deviceId === batch.deviceId &&
          receipt.data.project === batch.project &&
          receipt.data.batchId === batch.batchId &&
          receipt.data.accepted === batch.events.length,
        "Invalid sync receipt; retry to confirm delivery",
      );
      await queue.acknowledge(route, source);
      return batch.events.length;
    } catch (error) {
      // The background sender backs off between batches and reloads the
      // queue so a withdrawal can preempt a retry.
      if (worker || !(error instanceof Transient) || attempt >= 2) throw error;
      await sleep(250 * 2 ** attempt);
    }
  }
}

export async function runSync(
  options: SyncOptions,
  env: NodeJS.ProcessEnv = process.env,
) {
  const { project, dbPath, action, limit } = options;
  check(
    project &&
      project === project.trim() &&
      project.length <= 256 &&
      !/[\x00-\x1f]/.test(project),
    "Sync requires an explicit --project NAME",
  );
  check(
    dbPath && dbPath !== ":memory:",
    "Sync requires a persistent local database",
  );
  if (limit !== undefined)
    check(
      Number.isSafeInteger(limit) &&
        limit > 0 &&
        limit <= (action === "preview" ? SYNC_MAX_EVENTS : 10000),
      "Invalid sync limit",
    );
  const db = openDb(dbPath);
  try {
    const queue = new SyncQueue(db, project);
    const status = async () => {
      const route = await queue.route();
      return {
        project,
        ...(await queue.status()),
        mode: route?.mode ?? null,
        worker: await queue.workerStatus(),
        ...(route
          ? {
              destination: {
                url: route.url,
                ...destination(route),
                deviceId: route.deviceId,
              },
            }
          : {}),
      };
    };
    if (action === "enable") {
      const url = origin(options.to ?? "");
      const principal = options.principal;
      check(
        principal &&
          syncIdentitySchema.shape.principal.safeParse(principal).success,
        "Expected an agent principal",
      );
      const current = await queue.route();
      const mode = options.mode ?? current?.mode ?? "auto";
      if (current && current.state !== "disabled")
        check(
          current.url === url && current.principal === principal,
          "Disable the existing sync destination first",
        );
      const identity = await identify(url, credentials(env), principal);
      if (!options.confirm) {
        const [count] = await db.all<{ n: number }>(
          "SELECT count(*) n FROM sync_exportable WHERE project=?",
          project,
        );
        return {
          ...(await status()),
          dryRun: true,
          mode,
          target: { url, ...identity },
          eligible: count.n,
          backfill: !!options.backfill,
        };
      }
      // Identity discovery can outlive a concurrent pause or revocation. A
      // delayed enrollment must never supersede that more recent decision.
      const enrollment = randomUUID();
      await queue.enable(url, identity, !!options.backfill, mode, {
        generation: current?.generation ?? null,
        enrollment,
      });
      if (mode === "auto") {
        const route = await queue.route();
        check(
          route &&
            route.mode === "auto" &&
            route.enrollment === enrollment &&
            route.state ===
              (current?.state === "paused" ? "paused" : "enabled") &&
            route.url === url &&
            route.principal === principal &&
            route.serverId === identity.serverId,
          "Sync enrollment changed; check status",
        );
        const { launchSender } = await import("./sync-launch.js");
        await launchSender(dbPath, route, env);
      }
      return { ...(await status()), dryRun: false };
    }
    if (action === "status") return await status();
    if (action === "pause" || action === "resume" || action === "disable") {
      await queue[action]();
      return await status();
    }
    const route = await queue.route();
    check(route, "Enable sync for this project first");
    check(
      route.url === origin(route.url) && route.version === 1,
      "Invalid stored sync destination",
    );
    if (action === "preview") {
      const pending = await queue.pending(route, limit ?? SYNC_MAX_EVENTS);
      const events = pending.length ? projectBatch(route, pending).events : [];
      return {
        ...(await status()),
        ...(options.showBodies && events.length
          ? { reviewId: await reviewId(route, events) }
          : {}),
        events: options.showBodies
          ? events
          : events.map((e) => ({
              id: e.id,
              op: e.op,
              bytes: e.op === "put" ? Buffer.byteLength(e.body) : 0,
            })),
      };
    }
    check(action === "flush", "Unknown sync action");
    check(route.state !== "paused", "Sync is paused; resume before flushing");
    const review = options.review;
    if (review !== undefined)
      check(
        limit === undefined &&
          /^([1-9]|[12][0-9]|3[0-2])\.[a-f0-9]{64}$/.test(review),
        "Expected --review from a full preview without --limit",
      );
    const max = review ? Number(review.split(".")[0]) : (limit ?? 256);
    let sent = 0;
    while (sent < max) {
      const pending = await queue.pending(
        route,
        Math.min(SYNC_MAX_EVENTS, max - sent),
      );
      if (!pending.length) {
        check(!review, "Sync preview changed; review the next batch again");
        break;
      }
      sent += await send(queue, route, pending, credentials(env), review);
    }
    return { ...(await status()), sent };
  } finally {
    db.close();
  }
}
