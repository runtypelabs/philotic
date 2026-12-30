import { createServer, type IncomingMessage, type Server } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createApi } from "./api.js";
import { memoryBus } from "./bus.js";
import { apiLifetime } from "./mcp.js";
import { handler } from "./http.js";
import type { Db, Models } from "./types.js";

interface Options {
  port: number;
  host: string;
  tokens: Record<string, string>;
  db: Db;
  models: Models;
}

function webRequest(req: IncomingMessage, signal: AbortSignal) {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2)
    headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
  const init = {
    method: req.method,
    headers,
    signal,
    ...(req.method === "POST"
      ? {
          body: Readable.toWeb(req) as ReadableStream<Uint8Array>,
          duplex: "half" as const,
        }
      : {}),
  };
  return new Request("http://localhost" + req.url, init);
}

export async function serve({
  port,
  host,
  tokens,
  db,
  models,
}: Options): Promise<Server & { drain(): Promise<void> }> {
  const lifetime = apiLifetime();
  const credentials = Object.freeze({ ...tokens });
  const bus = memoryBus();
  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    try {
      // Direct sync requests use the database outside the MCP/tool API.
      const response = await lifetime.track(abort.signal, (signal) =>
        handler(
          webRequest(req, signal),
          credentials,
          (author) => lifetime.wrap(createApi({ db, bus, models, author })),
          db,
        ),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return res.end();
      res.flushHeaders();
      await pipeline(response.body, res, { signal: abort.signal });
    } catch {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error" }));
      } else if (!res.writableEnded) res.destroy();
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(Object.assign(server, { drain: lifetime.drain }));
    });
  });
}
