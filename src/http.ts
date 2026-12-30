import { createHash, timingSafeEqual } from "node:crypto";
import { InputError } from "./repository.js";
import { mcp } from "./mcp.js";
import { syncBatchSchema } from "./sync-protocol.js";
import { receiveSync, SyncConflict, syncIdentity } from "./sync-receiver.js";
import type { Api, Args, Db } from "./types.js";

const MAX_BYTES = 512 * 1024;
function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}
function fail(status: number, error: string) {
  return json({ error }, status);
}

function object(value: unknown): value is Args {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const digest = (key: string) => createHash("sha256").update(key).digest();
type Identity = { hash: Uint8Array; id: string };
const tables = new WeakMap<Record<string, string>, Identity[]>();

function authorFor(
  request: Request,
  tokens: Record<string, string>,
): string | undefined {
  if (!object(tokens)) return;
  const token = /^Bearer ([^\s,]+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token) return;
  let entries = tables.get(tokens);
  if (!entries) {
    entries = [];
    for (const [key, id] of Object.entries(tokens)) {
      if (
        !key ||
        /[\s,]/.test(key) ||
        typeof id !== "string" ||
        !id ||
        id.trim() !== id ||
        /^human:(?:\s|$)/.test(id)
      )
        continue;
      entries.push({ hash: digest(key), id });
    }
    if (Object.isFrozen(tokens)) tables.set(tokens, entries);
  }
  const candidate = digest(token);
  let principal: string | undefined;
  for (const entry of entries) {
    if (timingSafeEqual(candidate, entry.hash)) principal = entry.id;
  }
  return principal;
}

// Enforce the limit while reading: Content-Length is optional for streamed bodies.
async function readPost(
  request: Request,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    length += chunk.value.byteLength;
    if (length > MAX_BYTES) {
      await reader.cancel();
      return;
    }
    chunks.push(chunk.value);
  }
  const data = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

export async function handler(
  request: Request,
  tokens: Record<string, string>,
  create: (author: string) => Api,
  db?: Db,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/health" && request.method === "GET") return json({ ok: true });
  // There is no browser client. Never accept an origin based on a caller-controlled Host header.
  if (
    request.headers.has("origin") ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return fail(403, "Browser requests are not allowed");
  const author = authorFor(request, tokens);
  if (!author) return fail(401, "Authentication required");
  // Older bridges also mark forwarded calls with an X-<product>-Client
  // header. Treat any MCP marker as a restriction, never as proof of identity.
  let forwarded = false;
  request.headers.forEach((value, key) => {
    if (
      /^x-.+-client$/i.test(key) &&
      value.split(",").some((v) => v.trim().toLowerCase() === "mcp")
    )
      forwarded = true;
  });
  if (
    author.startsWith("human:") &&
    (path !== "/call" || forwarded || !author.slice(6).trim())
  )
    return fail(403, "Human credentials require a direct /call request");
  const sync = path === "/sync/identity" || path === "/sync/batch";
  if (sync && forwarded) return fail(403, "Sync requires a direct request");
  if (!sync && !["/call", "/events", "/mcp"].includes(path))
    return fail(404, "Not found");
  if (request.method !== "POST" && path !== "/mcp")
    return fail(405, "Expected POST");
  const bytes =
    request.method === "POST" ? await readPost(request) : new Uint8Array();
  if (!bytes) return fail(413, "Request too large");
  if (path === "/mcp") {
    const rpc =
      request.method === "POST"
        ? new Request(request.url, {
            method: "POST",
            body: bytes,
            headers: request.headers,
            signal: request.signal,
          })
        : request;
    return mcp(rpc, create(author));
  }

  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return fail(400, "Expected UTF-8 JSON");
  }
  if (!object(input)) return fail(400, "Expected an object");
  if (sync) {
    if (!db) return fail(404, "Sync unavailable");
    if (request.signal.aborted) return fail(499, "Request cancelled");
    try {
      if (path === "/sync/identity") {
        if (Object.keys(input).length)
          return fail(400, "Expected an empty object");
        return json({ result: await syncIdentity(db, author) });
      }
      const batch = syncBatchSchema.safeParse(input);
      if (!batch.success) return fail(400, "Invalid sync batch");
      return json({ result: await receiveSync(db, author, batch.data) });
    } catch (error) {
      if (error instanceof SyncConflict) return fail(409, "Sync conflict");
      if (error instanceof InputError) return fail(400, "Invalid sync request");
      return fail(503, "Sync temporarily unavailable");
    }
  }
  const api = create(author);
  try {
    if (path === "/call") {
      const { name, args = {} } = input;
      if (typeof name !== "string" || !name || !object(args))
        return fail(400, "Expected name and args");
      return json({ result: await api.call(name, args, request.signal) });
    }
    const {
      project,
      sessionId,
      after = null,
      waitMs = 0,
      maxEvents = 100,
    } = input;
    if (
      typeof project !== "string" ||
      !project ||
      typeof sessionId !== "string" ||
      !sessionId ||
      (after !== null && typeof after !== "string") ||
      !integer(waitMs, 0, 30000) ||
      !integer(maxEvents, 1, 100)
    ) {
      return fail(
        400,
        "Expected project, sessionId, cursor after, waitMs (0–30000), maxEvents (1–100)",
      );
    }
    return json({
      result: await api.events(
        project,
        sessionId,
        after,
        waitMs,
        maxEvents,
        request.signal,
      ),
    });
  } catch (error) {
    if (request.signal.aborted) return fail(499, "Request cancelled");
    if (path === "/events")
      return error instanceof InputError
        ? fail(400, "Cannot read this inbox or cursor")
        : fail(503, "Inbox temporarily unavailable");
    return fail(400, error instanceof Error ? error.message : "Request failed");
  }
}
